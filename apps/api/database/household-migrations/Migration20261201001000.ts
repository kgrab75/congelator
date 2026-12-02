import { Migration } from '@mikro-orm/migrations';

export class Migration20261201001000 extends Migration {
  override up(): void {
    this.addSql(`
      ALTER TABLE app.stock_position ADD COLUMN individual_container boolean NOT NULL DEFAULT false;
      ALTER TABLE app.stock_movement DROP CONSTRAINT stock_movement_operation_check;
      ALTER TABLE app.stock_movement ADD CONSTRAINT stock_movement_operation_check
        CHECK (operation IN ('ADD', 'CONSUME', 'DISCARD', 'THAW', 'MOVE', 'SPLIT'));

      CREATE FUNCTION app.split_stock(target_household uuid, change_id uuid, payload jsonb, proposed_quantities jsonb)
        RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor text := nullif(current_setting('app.user_id', true), '');
        previous app.stock_command%ROWTYPE;
        source_position app.stock_position%ROWTYPE;
        source_id uuid;
        source_freezer uuid;
        source_location uuid;
        quantities jsonb := payload->'quantities';
        normalized_quantities jsonb;
        canonical_payload jsonb;
        source_quantity jsonb;
        source_equivalence jsonb;
        before_state jsonb;
        valid_quantities boolean;
        quantity_sum numeric;
        containers jsonb := '[]'::jsonb;
        container_id uuid;
        container_value numeric;
        applied CONSTANT jsonb := '{"status":"applied"}'::jsonb;
        unavailable CONSTANT jsonb := '{"status":"unavailable"}'::jsonb;
        conflict CONSTANT jsonb := '{"status":"conflict"}'::jsonb;
      BEGIN
        IF actor IS NULL OR target_household IS NULL OR change_id IS NULL THEN
          RETURN unavailable;
        END IF;
        -- Use the same transaction lock as stock, location, and membership changes.
        PERFORM app.lock_household_lifecycle(target_household);
        IF NOT EXISTS (SELECT 1 FROM app.membership WHERE household_id = target_household AND user_id = actor) THEN
          RETURN unavailable;
        END IF;

        IF jsonb_typeof(payload) IS DISTINCT FROM 'object'
          OR jsonb_typeof(quantities) IS DISTINCT FROM 'array' THEN RETURN conflict; END IF;
        IF (payload - ARRAY['positionId','sourceFreezerId','sourceLocationId','quantities']) <> '{}'::jsonb
          OR jsonb_array_length(quantities) NOT BETWEEN 2 AND 100 THEN RETURN conflict; END IF;
        BEGIN
          source_id := (payload->>'positionId')::uuid;
          source_freezer := (payload->>'sourceFreezerId')::uuid;
          source_location := (payload->>'sourceLocationId')::uuid;
        EXCEPTION WHEN invalid_text_representation THEN
          RETURN conflict;
        END;
        IF num_nulls(source_id, source_freezer, source_location) <> 0 THEN RETURN conflict; END IF;

        -- Normalize before reading the active position so a retry can find the original command.
        -- Use a divisible unit here to validate decimal syntax and range independently of the source unit.
        SELECT jsonb_agg(CASE WHEN app.valid_stock_measure('g', q.value)
          THEN trim_scale((q.value #>> '{}')::numeric)::text END ORDER BY q.ordinal)
          INTO normalized_quantities FROM jsonb_array_elements(quantities) WITH ORDINALITY AS q(value, ordinal);
        IF normalized_quantities @> '[null]'::jsonb THEN RETURN conflict; END IF;
        canonical_payload := jsonb_build_object('operation', 'SPLIT', 'positionId', source_id,
          'sourceFreezerId', source_freezer, 'sourceLocationId', source_location, 'quantities', normalized_quantities);
        SELECT * INTO previous FROM app.stock_command c
          WHERE c.household_id = target_household AND c.actor_id = actor AND c.command_id = change_id;
        IF FOUND THEN
          IF previous.payload IS DISTINCT FROM canonical_payload THEN RETURN conflict; END IF;
          RETURN previous.result;
        END IF;

        SELECT * INTO source_position FROM app.stock_position p
          WHERE p.household_id = target_household AND p.id = source_id FOR UPDATE;
        IF NOT FOUND THEN RETURN unavailable; END IF;
        IF (source_position.freezer_id, source_position.location_id) IS DISTINCT FROM (source_freezer, source_location)
          OR source_position.individual_container OR source_position.quantity_kind = 'UNKNOWN' THEN RETURN conflict; END IF;

        source_quantity := jsonb_build_object('kind', source_position.quantity_kind,
          'value', trim_scale(source_position.quantity_value)::text, 'unit', source_position.unit);
        IF proposed_quantities IS NULL THEN
          RETURN jsonb_build_object('status', 'ready', 'quantity', source_quantity);
        END IF;
        IF proposed_quantities IS DISTINCT FROM normalized_quantities THEN RETURN conflict; END IF;

        SELECT bool_and(app.valid_stock_measure(source_position.unit, q.value)), sum((q.value #>> '{}')::numeric)
          INTO valid_quantities, quantity_sum FROM jsonb_array_elements(normalized_quantities) AS q(value);
        IF NOT valid_quantities OR quantity_sum <> source_position.quantity_value THEN RETURN conflict; END IF;

        SELECT e.rule INTO source_equivalence FROM app.stock_equivalence e
          WHERE e.household_id = target_household AND e.position_id = source_id;
        before_state := jsonb_build_object('freezerId', source_freezer, 'locationId', source_location,
          'quantity', source_quantity, 'individualContainer', false,
          'initialQuantity', CASE WHEN source_position.initial_quantity_kind = 'UNKNOWN'
            THEN jsonb_build_object('kind', 'UNKNOWN')
            ELSE jsonb_build_object('kind', source_position.initial_quantity_kind,
              'value', trim_scale(source_position.initial_quantity_value)::text, 'unit', source_position.initial_unit)
            END);
        IF source_equivalence IS NOT NULL THEN
          before_state := before_state || jsonb_build_object('equivalence', source_equivalence);
        END IF;

        FOR container_value IN SELECT value::numeric FROM jsonb_array_elements_text(normalized_quantities) LOOP
          -- The existing insert trigger initializes each container from its own quantity.
          INSERT INTO app.stock_position
            (household_id, lot_id, freezer_id, location_id, quantity_kind, quantity_value, unit, individual_container)
          VALUES
            (target_household, source_position.lot_id, source_freezer, source_location,
              source_position.quantity_kind, container_value, source_position.unit, true)
          RETURNING id INTO container_id;
          IF source_equivalence IS NOT NULL THEN
            INSERT INTO app.stock_equivalence (household_id, position_id, rule)
              VALUES (target_household, container_id, source_equivalence);
          END IF;
          containers := containers || jsonb_build_array(jsonb_build_object(
            'positionId', container_id, 'freezerId', source_freezer, 'locationId', source_location,
            'quantity', jsonb_set(source_quantity, '{value}', to_jsonb(container_value::text)), 'individualContainer', true));
        END LOOP;

        DELETE FROM app.stock_position p WHERE p.household_id = target_household AND p.id = source_id;
        UPDATE app.stock_lot l SET version = l.version + 1
          WHERE l.household_id = target_household AND l.id = source_position.lot_id;
        INSERT INTO app.stock_movement (household_id, lot_id, position_id, actor_id, operation, source, command_id, details)
          VALUES (target_household, source_position.lot_id, source_id, actor, 'SPLIT', 'MANUAL', change_id,
            jsonb_build_object('before', before_state, 'after', NULL, 'containers', containers));
        INSERT INTO app.stock_command (household_id, actor_id, command_id, lot_id, payload, result)
          VALUES (target_household, actor, change_id, source_position.lot_id, canonical_payload, applied);
        RETURN applied;
      END $$;
      REVOKE ALL ON FUNCTION app.split_stock(uuid, uuid, jsonb, jsonb) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.split_stock(uuid, uuid, jsonb, jsonb) TO congelator_runtime;
    `);
  }

  override down(): void {
    // PostgreSQL rejects downgrade once split movements exist.
    this.addSql(`
      DROP FUNCTION app.split_stock(uuid, uuid, jsonb, jsonb);
      ALTER TABLE app.stock_movement DROP CONSTRAINT stock_movement_operation_check;
      ALTER TABLE app.stock_movement ADD CONSTRAINT stock_movement_operation_check
        CHECK (operation IN ('ADD', 'CONSUME', 'DISCARD', 'THAW', 'MOVE'));
      ALTER TABLE app.stock_position DROP COLUMN individual_container;
    `);
  }
}
