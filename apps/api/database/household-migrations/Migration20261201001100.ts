import { Migration } from '@mikro-orm/migrations';

export class Migration20261201001100 extends Migration {
  override up(): void {
    this.addSql(`
      ALTER TABLE app.stock_movement DROP CONSTRAINT stock_movement_operation_check;
      ALTER TABLE app.stock_movement ADD CONSTRAINT stock_movement_operation_check
        CHECK (operation IN ('ADD', 'CONSUME', 'DISCARD', 'THAW', 'MOVE', 'SPLIT', 'CORRECT'));

      -- Retain the prior withdrawal function for downgrade and convert initial fractions into the current unit.
      ALTER TABLE app.stock_movement ALTER COLUMN occurred_at SET DEFAULT clock_timestamp();
      ALTER FUNCTION app.change_stock(uuid, uuid, jsonb, jsonb) RENAME TO change_stock_inv003;
      REVOKE EXECUTE ON FUNCTION app.change_stock_inv003(uuid, uuid, jsonb, jsonb) FROM congelator_runtime;
      CREATE FUNCTION app.change_stock(target_household uuid, change_id uuid, payload jsonb, proposed_after jsonb)
        RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor text := nullif(pg_catalog.current_setting('app.user_id', true), '');
        previous app.stock_command%ROWTYPE;
        position app.stock_position%ROWTYPE;
        operation text := payload->>'operation';
        amount jsonb := payload->'amount';
        before_state jsonb;
        after_state jsonb;
        stock_quantity jsonb;
        destination_freezer uuid;
        destination_location uuid;
        withdrawn numeric;
        remaining numeric;
        initial_quantity jsonb;
        fraction_base jsonb;
        equivalence jsonb;
        numerator numeric;
        denominator numeric;
        scaled numeric;
        applied CONSTANT jsonb := '{"status":"applied"}'::jsonb;
        unavailable CONSTANT jsonb := '{"status":"unavailable"}'::jsonb;
        conflict CONSTANT jsonb := '{"status":"conflict"}'::jsonb;
      BEGIN
        IF actor IS NULL OR target_household IS NULL OR change_id IS NULL THEN
          RETURN unavailable;
        END IF;
        -- Serialize with stock additions, equipment changes and membership lifecycle mutations.
        PERFORM app.lock_household_lifecycle(target_household);
        IF NOT EXISTS (SELECT 1 FROM app.membership WHERE household_id = target_household AND user_id = actor) THEN
          RETURN unavailable;
        END IF;

        SELECT * INTO previous FROM app.stock_command c
          WHERE c.household_id = target_household AND c.actor_id = actor AND c.command_id = change_id;
        IF FOUND THEN
          IF previous.payload IS DISTINCT FROM payload THEN RETURN conflict; END IF;
          RETURN previous.result;
        END IF;

        SELECT * INTO position FROM app.stock_position p
          WHERE p.household_id = target_household AND p.id = (payload->>'positionId')::uuid;
        IF NOT FOUND THEN RETURN unavailable; END IF;
        IF (position.freezer_id, position.location_id) IS DISTINCT FROM
          ((payload->>'sourceFreezerId')::uuid, (payload->>'sourceLocationId')::uuid) THEN RETURN conflict; END IF;

        stock_quantity := CASE WHEN position.quantity_kind = 'UNKNOWN' THEN jsonb_build_object('kind', 'UNKNOWN')
          ELSE jsonb_build_object('kind', position.quantity_kind, 'value', trim_scale(position.quantity_value)::text, 'unit', position.unit)
          END;
        before_state := jsonb_build_object('freezerId', position.freezer_id, 'locationId', position.location_id,
          'quantity', stock_quantity);
        IF amount->>'kind' = 'FRACTION' AND amount->>'basis' = 'INITIAL' THEN
          initial_quantity := CASE WHEN position.initial_quantity_kind = 'UNKNOWN' THEN jsonb_build_object('kind', 'UNKNOWN')
            ELSE jsonb_build_object('kind', position.initial_quantity_kind, 'value', trim_scale(position.initial_quantity_value)::text,
              'unit', position.initial_unit) END;
        END IF;
        IF amount->>'kind' IN ('MEASURED', 'FRACTION') THEN
          SELECT coalesce(s.rule, p.rule) INTO equivalence FROM app.stock_lot l
            LEFT JOIN app.stock_equivalence s ON s.household_id = l.household_id AND s.position_id = position.id
            LEFT JOIN app.stock_equivalence p ON p.household_id = l.household_id AND p.product_id = l.product_id
            WHERE l.household_id = target_household AND l.id = position.lot_id;
        END IF;
        IF proposed_after IS NULL THEN
          RETURN jsonb_build_object('status', 'ready', 'before', before_state, 'context',
            jsonb_strip_nulls(jsonb_build_object('initialQuantity', initial_quantity, 'equivalence', equivalence)));
        END IF;

        -- The runtime cannot write tables directly. Check the proposed domain transition here too.
        after_state := before_state;
        IF operation = 'MOVE' THEN
          destination_freezer := (payload->>'freezerId')::uuid;
          destination_location := (payload->>'locationId')::uuid;
          IF (destination_freezer, destination_location) = (position.freezer_id, position.location_id) THEN
            RETURN conflict;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM app.storage_location l WHERE l.household_id = target_household
            AND l.freezer_id = destination_freezer AND l.id = destination_location) THEN
            RETURN unavailable;
          END IF;
          after_state := before_state || jsonb_build_object('freezerId', destination_freezer, 'locationId', destination_location);
        ELSIF operation IN ('CONSUME', 'DISCARD', 'THAW') THEN
          IF amount = '{"kind":"ALL"}'::jsonb THEN
            after_state := 'null'::jsonb;
          ELSIF amount = '{"kind":"UNMEASURED"}'::jsonb AND position.quantity_kind = 'UNKNOWN' THEN
            after_state := before_state;
          ELSIF amount->>'kind' = 'MEASURED' AND app.valid_stock_measure(amount->>'unit', amount->'value') THEN
            IF position.quantity_kind <> 'UNKNOWN' THEN
              withdrawn := app.convert_stock_measure((amount->>'value')::numeric, amount->>'unit', position.unit, equivalence);
              IF withdrawn IS NULL THEN RETURN conflict; END IF;
            END IF;
          ELSIF amount->>'kind' = 'FRACTION' AND position.quantity_kind <> 'UNKNOWN'
            AND (amount - ARRAY['kind','basis','numerator','denominator']) = '{}'::jsonb
            AND jsonb_typeof(amount->'numerator') = 'number' AND jsonb_typeof(amount->'denominator') = 'number'
            AND amount->>'basis' IN ('INITIAL', 'REMAINING') THEN
            numerator := (amount->>'numerator')::numeric;
            denominator := (amount->>'denominator')::numeric;
            IF numerator < 1 OR numerator > denominator OR denominator > 9007199254740991
              OR numerator <> trunc(numerator) OR denominator <> trunc(denominator) THEN RETURN conflict; END IF;
            fraction_base := CASE WHEN amount->>'basis' = 'INITIAL' THEN initial_quantity ELSE stock_quantity END;
            IF fraction_base->>'kind' IS NULL OR fraction_base->>'kind' = 'UNKNOWN' THEN RETURN conflict; END IF;
            scaled := (fraction_base->>'value')::numeric * numerator * 1000000;
            IF mod(scaled, denominator) <> 0 THEN RETURN conflict; END IF;
            withdrawn := div(scaled, denominator) * 0.000001;
            IF app.stock_indivisible(fraction_base->>'unit') AND withdrawn <> trunc(withdrawn) THEN RETURN conflict; END IF;
            withdrawn := app.convert_stock_measure(withdrawn, fraction_base->>'unit', position.unit, equivalence);
            IF withdrawn IS NULL THEN RETURN conflict; END IF;
          ELSE
            RETURN conflict;
          END IF;

          IF withdrawn IS NOT NULL THEN
            IF withdrawn <= 0 OR withdrawn > position.quantity_value
              OR (app.stock_indivisible(position.unit) AND withdrawn <> trunc(withdrawn)) THEN RETURN conflict; END IF;
            remaining := position.quantity_value - withdrawn;
            IF remaining = 0 THEN
              after_state := 'null'::jsonb;
            ELSE
              after_state := jsonb_set(before_state, '{quantity,value}', to_jsonb(trim_scale(remaining)::text));
            END IF;
          END IF;
        ELSE
          RETURN conflict;
        END IF;
        IF after_state IS DISTINCT FROM proposed_after THEN RETURN conflict; END IF;

        IF after_state = 'null'::jsonb THEN
          DELETE FROM app.stock_position p WHERE p.household_id = target_household AND p.id = position.id;
        ELSIF operation = 'MOVE' THEN
          UPDATE app.stock_position p SET freezer_id = destination_freezer, location_id = destination_location
            WHERE p.household_id = target_household AND p.id = position.id;
        ELSIF remaining IS NOT NULL THEN
          UPDATE app.stock_position p SET quantity_value = trim_scale(remaining)
            WHERE p.household_id = target_household AND p.id = position.id;
        END IF;
        UPDATE app.stock_lot l SET version = l.version + 1
          WHERE l.household_id = target_household AND l.id = position.lot_id;
        INSERT INTO app.stock_movement (household_id, lot_id, position_id, actor_id, operation, source, command_id, details)
          VALUES (target_household, position.lot_id, position.id, actor, operation, 'MANUAL', change_id,
            jsonb_build_object('before', before_state, 'after', after_state)
            || CASE WHEN operation = 'MOVE' THEN '{}'::jsonb ELSE jsonb_build_object('amount', amount) END);
        INSERT INTO app.stock_command (household_id, actor_id, command_id, lot_id, payload, result)
          VALUES (target_household, actor, change_id, position.lot_id, payload, applied);
        RETURN applied;
      END $$;
      REVOKE ALL ON FUNCTION app.change_stock(uuid, uuid, jsonb, jsonb) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.change_stock(uuid, uuid, jsonb, jsonb) TO congelator_runtime;

      CREATE FUNCTION app.correct_stock(target_household uuid, change_id uuid, payload jsonb, proposed_after jsonb)
        RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor text := nullif(current_setting('app.user_id', true), '');
        previous app.stock_command%ROWTYPE;
        position app.stock_position%ROWTYPE;
        target_position uuid;
        expected_version numeric;
        lot_version integer;
        quantity jsonb := payload->'quantity';
        current_quantity jsonb;
        canonical_payload jsonb;
        before_state jsonb;
        after_state jsonb;
        position_equivalence jsonb;
        metadata jsonb;
        applied CONSTANT jsonb := '{"status":"applied"}'::jsonb;
        unavailable CONSTANT jsonb := '{"status":"unavailable"}'::jsonb;
        conflict CONSTANT jsonb := '{"status":"conflict"}'::jsonb;
      BEGIN
        IF actor IS NULL OR target_household IS NULL OR change_id IS NULL THEN RETURN unavailable; END IF;
        PERFORM app.lock_household_lifecycle(target_household);
        IF NOT EXISTS (SELECT 1 FROM app.membership WHERE household_id = target_household AND user_id = actor) THEN
          RETURN unavailable;
        END IF;

        IF jsonb_typeof(payload) IS DISTINCT FROM 'object' THEN RETURN conflict; END IF;
        IF (payload - ARRAY['positionId','expectedVersion','quantity']) <> '{}'::jsonb
          OR jsonb_typeof(payload->'positionId') IS DISTINCT FROM 'string'
          OR jsonb_typeof(payload->'expectedVersion') IS DISTINCT FROM 'number' THEN RETURN conflict; END IF;
        BEGIN
          target_position := (payload->>'positionId')::uuid;
        EXCEPTION WHEN invalid_text_representation THEN
          RETURN conflict;
        END;
        expected_version := (payload->>'expectedVersion')::numeric;
        IF expected_version NOT BETWEEN 1 AND 2147483647 OR expected_version <> trunc(expected_version) THEN
          RETURN conflict;
        END IF;

        IF quantity IS DISTINCT FROM 'null'::jsonb AND quantity IS DISTINCT FROM '{"kind":"UNKNOWN"}'::jsonb THEN
          IF jsonb_typeof(quantity) IS DISTINCT FROM 'object' THEN RETURN conflict; END IF;
          IF (quantity - ARRAY['kind','value','unit']) <> '{}'::jsonb
            OR (quantity->>'kind' IN ('EXACT', 'ESTIMATED')) IS NOT TRUE
            OR app.valid_stock_measure(quantity->>'unit', quantity->'value') IS NOT TRUE THEN RETURN conflict; END IF;
          quantity := jsonb_set(quantity, '{value}', to_jsonb(trim_scale((quantity->>'value')::numeric)::text));
        END IF;

        canonical_payload := jsonb_build_object('operation', 'CORRECT', 'positionId', target_position,
          'expectedVersion', expected_version::integer, 'quantity', quantity);
        -- Retries must find the original result even after the position or version has changed.
        SELECT * INTO previous FROM app.stock_command c
          WHERE c.household_id = target_household AND c.actor_id = actor AND c.command_id = change_id;
        IF FOUND THEN
          IF previous.payload IS DISTINCT FROM canonical_payload THEN RETURN conflict; END IF;
          RETURN previous.result;
        END IF;

        SELECT * INTO position FROM app.stock_position p
          WHERE p.household_id = target_household AND p.id = target_position FOR UPDATE;
        IF NOT FOUND THEN
          IF EXISTS (SELECT 1 FROM app.stock_movement m WHERE m.household_id = target_household AND m.position_id = target_position) THEN
            RETURN conflict;
          END IF;
          RETURN unavailable;
        END IF;
        SELECT l.version INTO lot_version FROM app.stock_lot l
          WHERE l.household_id = target_household AND l.id = position.lot_id FOR UPDATE;
        IF lot_version IS DISTINCT FROM expected_version THEN RETURN conflict; END IF;

        current_quantity := CASE WHEN position.quantity_kind = 'UNKNOWN' THEN '{"kind":"UNKNOWN"}'::jsonb
          ELSE jsonb_build_object('kind', position.quantity_kind, 'value', trim_scale(position.quantity_value)::text, 'unit', position.unit)
          END;
        IF quantity = current_quantity THEN RETURN conflict; END IF;
        before_state := jsonb_build_object('freezerId', position.freezer_id, 'locationId', position.location_id,
          'quantity', current_quantity);
        IF proposed_after IS NULL THEN RETURN jsonb_build_object('status', 'ready', 'before', before_state); END IF;

        after_state := CASE WHEN quantity = 'null'::jsonb THEN 'null'::jsonb
          ELSE jsonb_set(before_state, '{quantity}', quantity) END;
        IF after_state IS DISTINCT FROM proposed_after THEN RETURN conflict; END IF;

        SELECT e.rule INTO position_equivalence FROM app.stock_equivalence e
          WHERE e.household_id = target_household AND e.position_id = position.id;
        metadata := jsonb_strip_nulls(jsonb_build_object('individualContainer', position.individual_container,
          'initialQuantity', CASE WHEN position.initial_quantity_kind = 'UNKNOWN' THEN '{"kind":"UNKNOWN"}'::jsonb
            ELSE jsonb_build_object('kind', position.initial_quantity_kind,
              'value', trim_scale(position.initial_quantity_value)::text, 'unit', position.initial_unit) END,
          'equivalence', position_equivalence));

        IF after_state = 'null'::jsonb THEN
          DELETE FROM app.stock_position p WHERE p.household_id = target_household AND p.id = position.id;
        ELSE
          UPDATE app.stock_position p SET quantity_kind = quantity->>'kind',
            quantity_value = (quantity->>'value')::numeric, unit = quantity->>'unit'
            WHERE p.household_id = target_household AND p.id = position.id;
          after_state := after_state || metadata;
        END IF;
        UPDATE app.stock_lot l SET version = l.version + 1
          WHERE l.household_id = target_household AND l.id = position.lot_id;
        INSERT INTO app.stock_movement (household_id, lot_id, position_id, actor_id, operation, source, command_id, details)
          VALUES (target_household, position.lot_id, position.id, actor, 'CORRECT', 'MANUAL', change_id,
            jsonb_build_object('before', before_state || metadata, 'after', after_state));
        INSERT INTO app.stock_command (household_id, actor_id, command_id, lot_id, payload, result)
          VALUES (target_household, actor, change_id, position.lot_id, canonical_payload, applied);
        RETURN applied;
      END $$;

      CREATE FUNCTION app.list_stock_history(target_household uuid) RETURNS jsonb
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor text := nullif(current_setting('app.user_id', true), '');
      BEGIN
        IF actor IS NULL OR target_household IS NULL THEN RETURN 'null'::jsonb; END IF;
        -- Check membership with a fresh snapshot after any in-flight lifecycle change.
        PERFORM app.lock_household_lifecycle(target_household);
        IF NOT EXISTS (SELECT 1 FROM app.membership WHERE household_id = target_household AND user_id = actor) THEN
          RETURN 'null'::jsonb;
        END IF;
        RETURN (
          SELECT coalesce(jsonb_agg(jsonb_build_object(
            'id', m.id, 'lotId', m.lot_id, 'positionId', m.position_id, 'productId', l.product_id,
            'actorId', m.actor_id, 'operation', m.operation, 'source', m.source,
            'occurredAt', to_char(m.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            'details', m.details
          ) ORDER BY m.occurred_at DESC, m.id DESC), '[]'::jsonb)
          FROM app.stock_movement m
          JOIN app.stock_lot l ON (l.household_id, l.id) = (m.household_id, m.lot_id)
          WHERE m.household_id = target_household
        );
      END $$;

      REVOKE ALL ON FUNCTION app.correct_stock(uuid, uuid, jsonb, jsonb), app.list_stock_history(uuid) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.correct_stock(uuid, uuid, jsonb, jsonb), app.list_stock_history(uuid) TO congelator_runtime;
    `);
  }

  override down(): void {
    // PostgreSQL rejects downgrade once correction movements exist.
    this.addSql(`
      ALTER TABLE app.stock_movement DROP CONSTRAINT stock_movement_operation_check;
      ALTER TABLE app.stock_movement ADD CONSTRAINT stock_movement_operation_check
        CHECK (operation IN ('ADD', 'CONSUME', 'DISCARD', 'THAW', 'MOVE', 'SPLIT'));
      DROP FUNCTION app.change_stock(uuid, uuid, jsonb, jsonb);
      ALTER FUNCTION app.change_stock_inv003(uuid, uuid, jsonb, jsonb) RENAME TO change_stock;
      GRANT EXECUTE ON FUNCTION app.change_stock(uuid, uuid, jsonb, jsonb) TO congelator_runtime;
      ALTER TABLE app.stock_movement ALTER COLUMN occurred_at SET DEFAULT now();
      DROP FUNCTION app.correct_stock(uuid, uuid, jsonb, jsonb), app.list_stock_history(uuid);
    `);
  }
}
