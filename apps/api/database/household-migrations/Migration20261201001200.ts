import { Migration } from '@mikro-orm/migrations';

export class Migration20261201001200 extends Migration {
  override up(): void {
    this.addSql(`
      ALTER TABLE app.stock_movement DROP CONSTRAINT stock_movement_operation_check;
      ALTER TABLE app.stock_movement ADD COLUMN reverse_of uuid,
        ADD CONSTRAINT stock_movement_operation_check
          CHECK (operation IN ('ADD', 'CONSUME', 'DISCARD', 'THAW', 'MOVE', 'SPLIT', 'CORRECT', 'UNDO')),
        ADD CONSTRAINT stock_movement_undo_reference CHECK (
          (operation = 'UNDO') = (reverse_of IS NOT NULL) AND reverse_of IS DISTINCT FROM id),
        ADD CONSTRAINT stock_movement_undo_original FOREIGN KEY (household_id, reverse_of)
          REFERENCES app.stock_movement(household_id, id) DEFERRABLE INITIALLY DEFERRED;
      CREATE UNIQUE INDEX stock_movement_reverse_once ON app.stock_movement (household_id, reverse_of)
        WHERE reverse_of IS NOT NULL;
      CREATE INDEX stock_movement_command ON app.stock_movement (household_id, actor_id, command_id);
      CREATE INDEX stock_movement_reconciles ON app.stock_movement (household_id, (details->>'reconciles'))
        WHERE operation = 'CORRECT' AND details ? 'reconciles';

      ALTER TABLE app.stock_lot ADD COLUMN undo_equivalence_version bigint NOT NULL DEFAULT 0;
      CREATE TABLE app.stock_undo_snapshot (
        household_id uuid NOT NULL, movement_id uuid NOT NULL,
        lot_version integer NOT NULL CHECK (lot_version > 0),
        equivalence_version bigint NOT NULL CHECK (equivalence_version >= 0),
        before_state jsonb NOT NULL CHECK (jsonb_typeof(before_state) = 'array'),
        after_state jsonb NOT NULL CHECK (jsonb_typeof(after_state) = 'array'),
        PRIMARY KEY (household_id, movement_id),
        FOREIGN KEY (household_id, movement_id) REFERENCES app.stock_movement(household_id, id) ON DELETE CASCADE
      );
      ALTER TABLE app.stock_undo_snapshot ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.stock_undo_snapshot FORCE ROW LEVEL SECURITY;
      CREATE POLICY stock_undo_snapshot_member ON app.stock_undo_snapshot TO congelator_migrator
        USING (EXISTS (SELECT 1 FROM app.membership m WHERE m.household_id = stock_undo_snapshot.household_id
          AND m.user_id = nullif(current_setting('app.user_id', true), '')))
        WITH CHECK (EXISTS (SELECT 1 FROM app.membership m WHERE m.household_id = stock_undo_snapshot.household_id
          AND m.user_id = nullif(current_setting('app.user_id', true), '')));

      -- Equivalence edits have no stock movement. Track them separately from the public lot version.
      CREATE FUNCTION app.track_stock_equivalence_revision() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        affected app.stock_equivalence%ROWTYPE;
      BEGIN
        IF TG_OP = 'UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL; END IF;
        IF TG_OP = 'DELETE' THEN affected := OLD; ELSE affected := NEW; END IF;
        IF affected.product_id IS NOT NULL THEN
          UPDATE app.stock_lot l SET undo_equivalence_version = l.undo_equivalence_version + 1
            WHERE l.household_id = affected.household_id AND l.product_id = affected.product_id;
        ELSE
          UPDATE app.stock_lot l SET undo_equivalence_version = l.undo_equivalence_version + 1
            FROM app.stock_position p
            WHERE p.household_id = affected.household_id AND p.id = affected.position_id
              AND (l.household_id, l.id) = (p.household_id, p.lot_id);
        END IF;
        RETURN NULL;
      END $$;
      CREATE TRIGGER stock_equivalence_undo_revision AFTER INSERT OR UPDATE OR DELETE ON app.stock_equivalence
        FOR EACH ROW EXECUTE FUNCTION app.track_stock_equivalence_revision();

      CREATE FUNCTION app.stock_undo_positions(target_household uuid, position_ids uuid[]) RETURNS jsonb
        LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
        SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
          'positionId', p.id, 'freezerId', p.freezer_id, 'locationId', p.location_id,
          'quantity', CASE WHEN p.quantity_kind = 'UNKNOWN' THEN '{"kind":"UNKNOWN"}'::jsonb
            ELSE jsonb_build_object('kind', p.quantity_kind, 'value', trim_scale(p.quantity_value)::text, 'unit', p.unit) END,
          'initialQuantity', CASE WHEN p.initial_quantity_kind = 'UNKNOWN' THEN '{"kind":"UNKNOWN"}'::jsonb
            ELSE jsonb_build_object('kind', p.initial_quantity_kind,
              'value', trim_scale(p.initial_quantity_value)::text, 'unit', p.initial_unit) END,
          'individualContainer', p.individual_container, 'equivalence', e.rule
        )) ORDER BY p.id), '[]'::jsonb)
        FROM app.stock_position p
        LEFT JOIN app.stock_equivalence e ON (e.household_id, e.position_id) = (p.household_id, p.id)
        WHERE p.household_id = target_household AND p.id = ANY(position_ids);
      $$;

      CREATE FUNCTION app.capture_created_position_undo() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      BEGIN
        INSERT INTO app.stock_undo_snapshot (household_id, movement_id, lot_version, equivalence_version, before_state, after_state)
          SELECT l.household_id, NEW.id, l.version, l.undo_equivalence_version, '[]'::jsonb,
            app.stock_undo_positions(NEW.household_id, ARRAY[NEW.position_id])
          FROM app.stock_lot l WHERE (l.household_id, l.id) = (NEW.household_id, NEW.lot_id);
        RETURN NULL;
      END $$;
      CREATE TRIGGER capture_created_position_undo AFTER INSERT ON app.stock_movement
        FOR EACH ROW WHEN (NEW.operation = 'ADD' OR (NEW.operation = 'CORRECT' AND NEW.details ? 'reconciles'))
        EXECUTE FUNCTION app.capture_created_position_undo();

      -- Keep the established write functions as the source of validation and command results.
      ALTER FUNCTION app.change_stock(uuid, uuid, jsonb, jsonb) RENAME TO change_stock_inv005;
      ALTER FUNCTION app.correct_stock(uuid, uuid, jsonb, jsonb) RENAME TO correct_stock_inv005;
      ALTER FUNCTION app.split_stock(uuid, uuid, jsonb, jsonb) RENAME TO split_stock_inv005;
      REVOKE EXECUTE ON FUNCTION app.change_stock_inv005(uuid, uuid, jsonb, jsonb),
        app.correct_stock_inv005(uuid, uuid, jsonb, jsonb), app.split_stock_inv005(uuid, uuid, jsonb, jsonb)
        FROM congelator_runtime;

      CREATE FUNCTION app.capture_stock_undo(
        target_household uuid, change_id uuid, command_type text, payload jsonb, proposal jsonb
      ) RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor text := nullif(current_setting('app.user_id', true), '');
        capture boolean := false;
        source_id uuid;
        before_state jsonb := '[]'::jsonb;
        result jsonb;
        movement app.stock_movement%ROWTYPE;
        affected_ids uuid[];
      BEGIN
        IF actor IS NOT NULL AND target_household IS NOT NULL AND change_id IS NOT NULL AND proposal IS NOT NULL THEN
          PERFORM app.lock_household_lifecycle(target_household);
          capture := EXISTS (SELECT 1 FROM app.membership WHERE household_id = target_household AND user_id = actor)
            AND NOT EXISTS (SELECT 1 FROM app.stock_command c
              WHERE (c.household_id, c.actor_id, c.command_id) = (target_household, actor, change_id));
          IF capture THEN
            BEGIN
              source_id := (payload->>'positionId')::uuid;
            EXCEPTION WHEN invalid_text_representation THEN
              -- The original function handles input errors according to its contract.
              source_id := NULL;
            END;
            before_state := app.stock_undo_positions(target_household, ARRAY[source_id]);
          END IF;
        END IF;

        CASE command_type
          WHEN 'CHANGE' THEN result := app.change_stock_inv005(target_household, change_id, payload, proposal);
          WHEN 'CORRECT' THEN result := app.correct_stock_inv005(target_household, change_id, payload, proposal);
          WHEN 'SPLIT' THEN result := app.split_stock_inv005(target_household, change_id, payload, proposal);
        END CASE;
        IF capture AND result->>'status' = 'applied' THEN
          SELECT * INTO STRICT movement FROM app.stock_movement m
            WHERE (m.household_id, m.actor_id, m.command_id) = (target_household, actor, change_id);
          affected_ids := ARRAY[movement.position_id];
          IF movement.operation = 'SPLIT' THEN
            affected_ids := affected_ids || ARRAY(
              SELECT (child->>'positionId')::uuid FROM jsonb_array_elements(movement.details->'containers') AS children(child)
            );
          END IF;
          INSERT INTO app.stock_undo_snapshot (household_id, movement_id, lot_version, equivalence_version, before_state, after_state)
            SELECT l.household_id, movement.id, l.version, l.undo_equivalence_version,
              before_state, app.stock_undo_positions(target_household, affected_ids)
            FROM app.stock_lot l WHERE (l.household_id, l.id) = (target_household, movement.lot_id);
        END IF;
        RETURN result;
      END $$;

      CREATE FUNCTION app.change_stock(target_household uuid, change_id uuid, payload jsonb, proposed_after jsonb) RETURNS jsonb
        LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
        RETURN app.capture_stock_undo(target_household, change_id, 'CHANGE', payload, proposed_after);
      CREATE FUNCTION app.correct_stock(target_household uuid, change_id uuid, payload jsonb, proposed_after jsonb) RETURNS jsonb
        LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
        RETURN app.capture_stock_undo(target_household, change_id, 'CORRECT', payload, proposed_after);
      CREATE FUNCTION app.split_stock(target_household uuid, change_id uuid, payload jsonb, proposed_quantities jsonb) RETURNS jsonb
        LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
        RETURN app.capture_stock_undo(target_household, change_id, 'SPLIT', payload, proposed_quantities);

      CREATE FUNCTION app.correct_missing_stock(target_household uuid, change_id uuid, payload jsonb) RETURNS jsonb
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor text := nullif(current_setting('app.user_id', true), '');
        previous app.stock_command%ROWTYPE;
        original app.stock_movement%ROWTYPE;
        original_lot app.stock_lot%ROWTYPE;
        movement_id uuid;
        expected_version numeric;
        destination_freezer uuid;
        destination_location uuid;
        observed_quantity jsonb := payload->'quantity';
        individual_container boolean;
        command_payload jsonb;
        new_lot uuid;
        new_position uuid;
        applied CONSTANT jsonb := '{"status":"applied"}'::jsonb;
        unavailable CONSTANT jsonb := '{"status":"unavailable"}'::jsonb;
        conflict CONSTANT jsonb := '{"status":"conflict"}'::jsonb;
      BEGIN
        IF actor IS NULL OR target_household IS NULL OR change_id IS NULL THEN RETURN unavailable; END IF;
        PERFORM app.lock_household_lifecycle(target_household);
        IF NOT EXISTS (SELECT 1 FROM app.membership WHERE household_id = target_household AND user_id = actor) THEN
          RETURN unavailable;
        END IF;

        IF jsonb_typeof(payload) IS DISTINCT FROM 'object'
          OR (payload - ARRAY['movementId','expectedVersion','freezerId','locationId','quantity','individualContainer']) <> '{}'::jsonb
          OR jsonb_typeof(payload->'movementId') IS DISTINCT FROM 'string'
          OR jsonb_typeof(payload->'freezerId') IS DISTINCT FROM 'string'
          OR jsonb_typeof(payload->'locationId') IS DISTINCT FROM 'string'
          OR jsonb_typeof(payload->'expectedVersion') IS DISTINCT FROM 'number'
          OR jsonb_typeof(payload->'individualContainer') IS DISTINCT FROM 'boolean' THEN RETURN conflict; END IF;
        BEGIN
          movement_id := (payload->>'movementId')::uuid;
          destination_freezer := (payload->>'freezerId')::uuid;
          destination_location := (payload->>'locationId')::uuid;
        EXCEPTION WHEN invalid_text_representation THEN
          RETURN conflict;
        END;
        expected_version := (payload->>'expectedVersion')::numeric;
        IF expected_version NOT BETWEEN 1 AND 2147483647 OR expected_version <> trunc(expected_version) THEN
          RETURN conflict;
        END IF;
        IF observed_quantity IS DISTINCT FROM '{"kind":"UNKNOWN"}'::jsonb THEN
          IF jsonb_typeof(observed_quantity) IS DISTINCT FROM 'object'
            OR (observed_quantity - ARRAY['kind','value','unit']) <> '{}'::jsonb
            OR (observed_quantity->>'kind' IN ('EXACT', 'ESTIMATED')) IS NOT TRUE
            OR app.valid_stock_measure(observed_quantity->>'unit', observed_quantity->'value') IS NOT TRUE THEN
            RETURN conflict;
          END IF;
          observed_quantity := jsonb_set(observed_quantity, '{value}', to_jsonb(trim_scale((observed_quantity->>'value')::numeric)::text));
        END IF;
        individual_container := (payload->>'individualContainer')::boolean;
        command_payload := jsonb_build_object('operation', 'CORRECT_MISSING', 'movementId', movement_id,
          'expectedVersion', expected_version::integer, 'freezerId', destination_freezer,
          'locationId', destination_location, 'quantity', observed_quantity, 'individualContainer', individual_container);
        SELECT * INTO previous FROM app.stock_command c
          WHERE (c.household_id, c.actor_id, c.command_id) = (target_household, actor, change_id);
        IF FOUND THEN
          IF previous.payload IS DISTINCT FROM command_payload THEN RETURN conflict; END IF;
          RETURN previous.result;
        END IF;

        SELECT * INTO original FROM app.stock_movement m WHERE (m.household_id, m.id) = (target_household, movement_id);
        IF NOT FOUND THEN RETURN unavailable; END IF;
        IF original.operation NOT IN ('CONSUME', 'DISCARD', 'THAW', 'CORRECT')
          OR original.details->'after' IS DISTINCT FROM 'null'::jsonb THEN RETURN conflict; END IF;
        SELECT * INTO STRICT original_lot FROM app.stock_lot l
          WHERE (l.household_id, l.id) = (target_household, original.lot_id) FOR UPDATE;
        IF original_lot.version <> expected_version
          OR EXISTS (SELECT 1 FROM app.stock_position p
            WHERE (p.household_id, p.id) = (target_household, original.position_id))
          OR EXISTS (SELECT 1 FROM app.stock_movement m
            WHERE (m.household_id, m.reverse_of) = (target_household, original.id)) THEN RETURN conflict; END IF;

        -- A previous reconciliation of this position still counts after its replacement moves,
        -- splits, or is removed. An explicit undo of that reconciliation releases the claim.
        IF EXISTS (
          SELECT 1 FROM app.stock_movement source
          JOIN app.stock_movement correction ON correction.household_id = source.household_id
            AND correction.operation = 'CORRECT' AND correction.details ? 'reconciles'
            AND correction.details->>'reconciles' = source.id::text
          WHERE (source.household_id, source.position_id) = (target_household, original.position_id)
            AND NOT EXISTS (SELECT 1 FROM app.stock_movement undo
              WHERE (undo.household_id, undo.reverse_of) = (correction.household_id, correction.id))
        ) THEN RETURN conflict; END IF;
        IF NOT EXISTS (SELECT 1 FROM app.storage_location l
          WHERE (l.household_id, l.freezer_id, l.id) = (target_household, destination_freezer, destination_location))
          THEN RETURN unavailable; END IF;

        -- Resolve the product from history and take the new baseline from the user's observation.
        -- The original lot revision makes its earlier transitions stale for a later undo.
        UPDATE app.stock_lot l SET version = l.version + 1
          WHERE (l.household_id, l.id) = (target_household, original_lot.id);
        INSERT INTO app.stock_lot (household_id, product_id) VALUES (target_household, original_lot.product_id)
          RETURNING id INTO new_lot;
        INSERT INTO app.stock_position (household_id, lot_id, freezer_id, location_id,
          quantity_kind, quantity_value, unit, individual_container)
        VALUES (target_household, new_lot, destination_freezer, destination_location, observed_quantity->>'kind',
          (observed_quantity->>'value')::numeric, observed_quantity->>'unit', individual_container)
        RETURNING id INTO new_position;
        INSERT INTO app.stock_movement (household_id, lot_id, position_id, actor_id, operation, source, command_id, details)
          VALUES (target_household, new_lot, new_position, actor, 'CORRECT', 'MANUAL', change_id,
            jsonb_build_object('before', NULL, 'after', app.stock_undo_positions(target_household, ARRAY[new_position])->0,
              'reconciles', original.id));
        INSERT INTO app.stock_command (household_id, actor_id, command_id, lot_id, payload, result)
          VALUES (target_household, actor, change_id, new_lot, command_payload, applied);
        RETURN applied;
      END $$;

      CREATE FUNCTION app.undo_stock(target_household uuid, change_id uuid, movement_id uuid, proposed_after jsonb) RETURNS jsonb
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor text := nullif(current_setting('app.user_id', true), '');
        previous app.stock_command%ROWTYPE;
        original app.stock_movement%ROWTYPE;
        captured app.stock_undo_snapshot%ROWTYPE;
        current_lot app.stock_lot%ROWTYPE;
        command_payload jsonb := jsonb_build_object('operation', 'UNDO', 'movementId', movement_id);
        checked_at timestamptz;
        before_state jsonb;
        after_state jsonb;
        actual_after jsonb;
        affected_ids uuid[];
        restored_position jsonb;
        quantity jsonb;
        initial_quantity jsonb;
        destination_freezer uuid;
        destination_location uuid;
        applied CONSTANT jsonb := '{"status":"applied"}'::jsonb;
        unavailable CONSTANT jsonb := '{"status":"unavailable"}'::jsonb;
        conflict CONSTANT jsonb := '{"status":"conflict"}'::jsonb;
      BEGIN
        IF actor IS NULL OR target_household IS NULL OR change_id IS NULL OR movement_id IS NULL THEN
          RETURN unavailable;
        END IF;
        PERFORM app.lock_household_lifecycle(target_household);
        IF NOT EXISTS (SELECT 1 FROM app.membership WHERE household_id = target_household AND user_id = actor) THEN
          RETURN unavailable;
        END IF;

        SELECT * INTO previous FROM app.stock_command c
          WHERE (c.household_id, c.actor_id, c.command_id) = (target_household, actor, change_id);
        IF FOUND THEN
          IF previous.payload IS DISTINCT FROM command_payload THEN RETURN conflict; END IF;
          RETURN previous.result;
        END IF;

        SELECT * INTO original FROM app.stock_movement m WHERE (m.household_id, m.id) = (target_household, movement_id);
        IF NOT FOUND THEN RETURN unavailable; END IF;
        checked_at := clock_timestamp();
        IF original.operation = 'UNDO' OR original.occurred_at > checked_at
          OR original.occurred_at < checked_at - interval '720 hours'
          OR EXISTS (SELECT 1 FROM app.stock_movement m
            WHERE (m.household_id, m.reverse_of) = (target_household, original.id)) THEN
          RETURN conflict;
        END IF;

        SELECT * INTO STRICT current_lot FROM app.stock_lot l
          WHERE (l.household_id, l.id) = (target_household, original.lot_id) FOR UPDATE;
        SELECT * INTO captured FROM app.stock_undo_snapshot s
          WHERE (s.household_id, s.movement_id) = (target_household, original.id);
        -- Earlier movements have no evidence of unchanged position and product equivalence.
        IF NOT FOUND OR captured.equivalence_version <> current_lot.undo_equivalence_version
          OR captured.lot_version <> current_lot.version THEN RETURN conflict; END IF;
        before_state := captured.before_state;
        after_state := captured.after_state;
        IF before_state = after_state AND (
          original.operation NOT IN ('CONSUME', 'DISCARD', 'THAW')
          OR before_state->0->'quantity'->>'kind' IS DISTINCT FROM 'UNKNOWN'
        ) THEN RETURN conflict; END IF;

        affected_ids := ARRAY[original.position_id] || ARRAY(
          SELECT (position->>'positionId')::uuid FROM jsonb_array_elements(after_state) AS saved(position)
        );
        IF EXISTS (SELECT 1 FROM app.stock_position p WHERE p.household_id = target_household
          AND p.id = ANY(affected_ids) AND p.lot_id <> original.lot_id) THEN RETURN conflict; END IF;
        actual_after := app.stock_undo_positions(target_household, affected_ids);
        IF actual_after IS DISTINCT FROM after_state THEN RETURN conflict; END IF;

        -- Every supported operation has at most one original position to restore.
        restored_position := before_state->0;
        IF restored_position IS NOT NULL THEN
          destination_freezer := (restored_position->>'freezerId')::uuid;
          destination_location := (restored_position->>'locationId')::uuid;
          IF NOT EXISTS (SELECT 1 FROM app.storage_location l
            WHERE (l.household_id, l.freezer_id, l.id) = (target_household, destination_freezer, destination_location))
            THEN RETURN conflict; END IF;
        END IF;
        IF proposed_after IS NULL THEN
          RETURN jsonb_build_object('status', 'ready', 'operation', original.operation, 'before', before_state, 'after', actual_after,
            'version', captured.lot_version, 'currentVersion', current_lot.version);
        END IF;
        IF proposed_after IS DISTINCT FROM before_state THEN RETURN conflict; END IF;

        DELETE FROM app.stock_position p WHERE (p.household_id, p.lot_id) = (target_household, original.lot_id)
          AND p.id = ANY(affected_ids) AND (restored_position IS NULL OR p.id <> original.position_id);
        IF restored_position IS NOT NULL THEN
          quantity := restored_position->'quantity';
          UPDATE app.stock_position p SET freezer_id = destination_freezer, location_id = destination_location,
            quantity_kind = quantity->>'kind', quantity_value = (quantity->>'value')::numeric, unit = quantity->>'unit'
            WHERE (p.household_id, p.id) = (target_household, original.position_id);
          IF NOT FOUND THEN
            INSERT INTO app.stock_position (household_id, id, lot_id, freezer_id, location_id,
              quantity_kind, quantity_value, unit, individual_container)
            VALUES (target_household, original.position_id, original.lot_id, destination_freezer, destination_location,
              quantity->>'kind', (quantity->>'value')::numeric, quantity->>'unit',
              (restored_position->>'individualContainer')::boolean);
            -- The normal insert trigger sets a new baseline. A restored position retains its recorded baseline.
            initial_quantity := restored_position->'initialQuantity';
            UPDATE app.stock_position p SET initial_quantity_kind = initial_quantity->>'kind',
              initial_quantity_value = (initial_quantity->>'value')::numeric, initial_unit = initial_quantity->>'unit'
              WHERE (p.household_id, p.id) = (target_household, original.position_id);
            IF restored_position ? 'equivalence' THEN
              INSERT INTO app.stock_equivalence (household_id, position_id, rule)
                VALUES (target_household, original.position_id, restored_position->'equivalence');
            END IF;
          END IF;
        END IF;

        UPDATE app.stock_lot l SET version = l.version + 1 WHERE (l.household_id, l.id) = (target_household, original.lot_id);
        INSERT INTO app.stock_movement (household_id, lot_id, position_id, actor_id, operation, source, command_id, reverse_of, details)
          VALUES (target_household, original.lot_id, original.position_id, actor, 'UNDO', 'MANUAL', change_id, original.id,
            CASE WHEN original.operation = 'SPLIT'
              THEN jsonb_build_object('before', NULL, 'after', restored_position, 'removedContainers', actual_after)
              ELSE jsonb_build_object('before', actual_after->0, 'after', restored_position)
            END);
        INSERT INTO app.stock_command (household_id, actor_id, command_id, lot_id, payload, result)
          VALUES (target_household, actor, change_id, original.lot_id, command_payload, applied);
        RETURN applied;
      END $$;

      ALTER FUNCTION app.list_stock_history(uuid) RENAME TO list_stock_history_inv005;
      REVOKE EXECUTE ON FUNCTION app.list_stock_history_inv005(uuid) FROM congelator_runtime;
      CREATE FUNCTION app.list_stock_history(target_household uuid) RETURNS jsonb
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor text := nullif(current_setting('app.user_id', true), '');
      BEGIN
        IF actor IS NULL OR target_household IS NULL THEN RETURN 'null'::jsonb; END IF;
        PERFORM app.lock_household_lifecycle(target_household);
        IF NOT EXISTS (SELECT 1 FROM app.membership WHERE household_id = target_household AND user_id = actor) THEN
          RETURN 'null'::jsonb;
        END IF;
        RETURN (
          SELECT coalesce(jsonb_agg(jsonb_build_object(
            'id', m.id, 'lotId', m.lot_id, 'positionId', m.position_id, 'productId', l.product_id,
            'actorId', m.actor_id, 'operation', m.operation, 'source', m.source, 'reverseOf', m.reverse_of,
            'reconciles', m.details->'reconciles', 'lotVersion', l.version,
            'positionPresent', EXISTS (SELECT 1 FROM app.stock_position p
              WHERE (p.household_id, p.lot_id, p.id) = (m.household_id, m.lot_id, m.position_id)),
            'occurredAt', to_char(m.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            'details', m.details
          ) ORDER BY m.occurred_at DESC, m.id DESC), '[]'::jsonb)
          FROM app.stock_movement m
          JOIN app.stock_lot l ON (l.household_id, l.id) = (m.household_id, m.lot_id)
          WHERE m.household_id = target_household
        );
      END $$;

      REVOKE ALL ON FUNCTION app.track_stock_equivalence_revision(), app.stock_undo_positions(uuid, uuid[]),
        app.capture_created_position_undo(), app.capture_stock_undo(uuid, uuid, text, jsonb, jsonb),
        app.change_stock(uuid, uuid, jsonb, jsonb), app.correct_stock(uuid, uuid, jsonb, jsonb),
        app.correct_missing_stock(uuid, uuid, jsonb), app.split_stock(uuid, uuid, jsonb, jsonb), app.undo_stock(uuid, uuid, uuid, jsonb),
        app.list_stock_history(uuid) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.change_stock(uuid, uuid, jsonb, jsonb),
        app.correct_stock(uuid, uuid, jsonb, jsonb), app.split_stock(uuid, uuid, jsonb, jsonb),
        app.correct_missing_stock(uuid, uuid, jsonb), app.undo_stock(uuid, uuid, uuid, jsonb),
        app.list_stock_history(uuid) TO congelator_runtime;
    `);
  }

  override down(): void {
    // PostgreSQL rejects downgrade once compensating movements exist.
    this.addSql(`
      ALTER TABLE app.stock_movement DROP CONSTRAINT stock_movement_operation_check;
      ALTER TABLE app.stock_movement ADD CONSTRAINT stock_movement_operation_check
        CHECK (operation IN ('ADD', 'CONSUME', 'DISCARD', 'THAW', 'MOVE', 'SPLIT', 'CORRECT'));
      DROP FUNCTION app.change_stock(uuid, uuid, jsonb, jsonb),
        app.correct_stock(uuid, uuid, jsonb, jsonb), app.split_stock(uuid, uuid, jsonb, jsonb),
        app.correct_missing_stock(uuid, uuid, jsonb), app.undo_stock(uuid, uuid, uuid, jsonb), app.list_stock_history(uuid);
      DROP TRIGGER capture_created_position_undo ON app.stock_movement;
      DROP FUNCTION app.capture_created_position_undo(), app.capture_stock_undo(uuid, uuid, text, jsonb, jsonb),
        app.stock_undo_positions(uuid, uuid[]);
      ALTER FUNCTION app.change_stock_inv005(uuid, uuid, jsonb, jsonb) RENAME TO change_stock;
      ALTER FUNCTION app.correct_stock_inv005(uuid, uuid, jsonb, jsonb) RENAME TO correct_stock;
      ALTER FUNCTION app.split_stock_inv005(uuid, uuid, jsonb, jsonb) RENAME TO split_stock;
      ALTER FUNCTION app.list_stock_history_inv005(uuid) RENAME TO list_stock_history;
      GRANT EXECUTE ON FUNCTION app.change_stock(uuid, uuid, jsonb, jsonb),
        app.correct_stock(uuid, uuid, jsonb, jsonb), app.split_stock(uuid, uuid, jsonb, jsonb),
        app.list_stock_history(uuid) TO congelator_runtime;
      DROP TRIGGER stock_equivalence_undo_revision ON app.stock_equivalence;
      DROP FUNCTION app.track_stock_equivalence_revision();
      DROP TABLE app.stock_undo_snapshot;
      ALTER TABLE app.stock_lot DROP COLUMN undo_equivalence_version;
      DROP INDEX app.stock_movement_reverse_once, app.stock_movement_command, app.stock_movement_reconciles;
      ALTER TABLE app.stock_movement DROP COLUMN reverse_of;
    `);
  }
}
