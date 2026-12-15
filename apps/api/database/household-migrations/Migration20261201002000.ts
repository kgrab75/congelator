import { Migration } from '@mikro-orm/migrations';

export class Migration20261201002000 extends Migration {
  override up(): void {
    this.addSql(`
      -- Type belongs to a physical container identity and survives temporary
      -- removal of its active stock position. Undo can restore the same ID.
      CREATE TABLE app.stock_container_type (
        household_id uuid NOT NULL, lot_id uuid NOT NULL, position_id uuid NOT NULL,
        type text NOT NULL CHECK (type IN ('box','bag','jar','packet','container','tray','pot')),
        PRIMARY KEY (household_id, position_id),
        FOREIGN KEY (household_id, lot_id) REFERENCES app.stock_lot(household_id, id) ON DELETE CASCADE
      );
      ALTER TABLE app.stock_container_type ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.stock_container_type FORCE ROW LEVEL SECURITY;
      CREATE POLICY stock_container_type_member ON app.stock_container_type TO congelator_runtime, congelator_migrator
        USING (EXISTS (SELECT 1 FROM app.membership m WHERE m.household_id = stock_container_type.household_id
          AND m.user_id = nullif(current_setting('app.user_id', true), '')))
        WITH CHECK (EXISTS (SELECT 1 FROM app.membership m WHERE m.household_id = stock_container_type.household_id
          AND m.user_id = nullif(current_setting('app.user_id', true), '')));
      GRANT SELECT ON app.stock_container_type TO congelator_runtime;

      ALTER TABLE app.stock_undo_snapshot ADD COLUMN created_in_transaction xid8;
      ALTER TABLE app.stock_undo_snapshot ALTER COLUMN created_in_transaction SET DEFAULT pg_current_xact_id();

      -- Keep the previous definition available for rollback. The established
      -- split wrapper still records the undo snapshots around this write.
      ALTER FUNCTION app.split_stock_inv005(uuid, uuid, jsonb, jsonb) RENAME TO split_stock_before_packaging;
      CREATE FUNCTION app.split_stock_inv005(target_household uuid, change_id uuid, payload jsonb, proposed_quantities jsonb)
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
        packaging jsonb := payload->'packaging';
        addition_command uuid;
        addition_movement uuid;
        container_type text;
        destinations jsonb;
        canonical_payload jsonb;
        source_quantity jsonb;
        source_equivalence jsonb;
        before_state jsonb;
        valid_quantities boolean;
        quantity_sum numeric;
        containers jsonb := '[]'::jsonb;
        container_id uuid;
        container_value numeric;
        destination_freezer uuid;
        destination_location uuid;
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
        IF (payload - ARRAY['positionId','sourceFreezerId','sourceLocationId','quantities','packaging','additionCommandId']) <> '{}'::jsonb
          OR jsonb_array_length(quantities) NOT BETWEEN (CASE WHEN packaging IS NULL THEN 2 ELSE 1 END) AND 100 THEN RETURN conflict; END IF;
        BEGIN
          source_id := (payload->>'positionId')::uuid;
          source_freezer := (payload->>'sourceFreezerId')::uuid;
          source_location := (payload->>'sourceLocationId')::uuid;
          IF payload ? 'additionCommandId' THEN
            IF packaging IS NULL OR jsonb_typeof(payload->'additionCommandId') IS DISTINCT FROM 'string' THEN
              RETURN conflict;
            END IF;
            addition_command := (payload->>'additionCommandId')::uuid;
          END IF;
          IF packaging IS NOT NULL THEN
            IF jsonb_typeof(packaging) IS DISTINCT FROM 'object'
              OR (packaging - ARRAY['type','destinations']) <> '{}'::jsonb
              OR (packaging->>'type' IN ('box','bag','jar','packet','container','tray','pot')) IS NOT TRUE
              OR jsonb_typeof(packaging->'destinations') IS DISTINCT FROM 'array' THEN RETURN conflict; END IF;
            IF jsonb_array_length(packaging->'destinations') <> jsonb_array_length(quantities)
              OR EXISTS (SELECT 1 FROM jsonb_array_elements(packaging->'destinations') AS d(location)
                WHERE jsonb_typeof(d.location) IS DISTINCT FROM 'object'
                  OR (d.location - ARRAY['freezerId','locationId']) <> '{}'::jsonb
                  OR jsonb_typeof(d.location->'freezerId') IS DISTINCT FROM 'string'
                  OR jsonb_typeof(d.location->'locationId') IS DISTINCT FROM 'string') THEN RETURN conflict; END IF;
            container_type := packaging->>'type';
            SELECT jsonb_agg(jsonb_build_object('freezerId', (d.location->>'freezerId')::uuid,
              'locationId', (d.location->>'locationId')::uuid) ORDER BY d.ordinal)
              INTO destinations FROM jsonb_array_elements(packaging->'destinations') WITH ORDINALITY AS d(location, ordinal);
          END IF;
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
        IF packaging IS NOT NULL THEN
          canonical_payload := canonical_payload || jsonb_build_object(
            'packaging', jsonb_build_object('type', container_type, 'destinations', destinations));
        END IF;
        IF addition_command IS NOT NULL THEN
          canonical_payload := canonical_payload || jsonb_build_object('additionCommandId', addition_command);
        END IF;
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

        IF packaging IS NOT NULL AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(destinations) AS d(location)
          WHERE NOT EXISTS (SELECT 1 FROM app.storage_location l
            WHERE (l.household_id, l.freezer_id, l.id) =
              (target_household, (d.location->>'freezerId')::uuid, (d.location->>'locationId')::uuid))
        ) THEN RETURN unavailable; END IF;

        IF addition_command IS NOT NULL THEN
          -- Bind the two movements to the same transaction, including when
          -- they are written in a savepoint. Audit times use the wall clock.
          SELECT m.id INTO addition_movement
          FROM app.stock_movement m
          JOIN app.stock_undo_snapshot s ON (s.household_id, s.movement_id) = (m.household_id, m.id)
          JOIN app.stock_lot l ON (l.household_id, l.id) = (m.household_id, m.lot_id)
          WHERE (m.household_id, m.lot_id, m.position_id, m.actor_id, m.command_id) =
            (target_household, source_position.lot_id, source_id, actor, addition_command)
            AND m.operation = 'ADD' AND m.source = 'ASSISTANT'
            AND s.created_in_transaction = pg_current_xact_id_if_assigned()
            AND l.version = 1 AND s.lot_version = l.version AND s.equivalence_version = l.undo_equivalence_version
            AND EXISTS (SELECT 1 FROM app.assistant_pending_action p
              WHERE (p.household_id, p.user_id) = (target_household, actor)
                AND p.state = 'EXECUTING' AND addition_command = ANY(p.command_ids));
          IF NOT FOUND THEN RETURN conflict; END IF;
        END IF;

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

        FOR container_value, destination_freezer, destination_location IN
          SELECT q.value::numeric, coalesce((d.location->>'freezerId')::uuid, source_freezer),
            coalesce((d.location->>'locationId')::uuid, source_location)
          FROM jsonb_array_elements_text(normalized_quantities) WITH ORDINALITY AS q(value, ordinal)
          LEFT JOIN jsonb_array_elements(destinations) WITH ORDINALITY AS d(location, ordinal) USING (ordinal)
          ORDER BY q.ordinal
        LOOP
          -- The existing insert trigger initializes each container from its own quantity.
          INSERT INTO app.stock_position
            (household_id, lot_id, freezer_id, location_id, quantity_kind, quantity_value, unit, individual_container)
          VALUES
            (target_household, source_position.lot_id, destination_freezer, destination_location,
              source_position.quantity_kind, container_value, source_position.unit, true)
          RETURNING id INTO container_id;
          IF container_type IS NOT NULL THEN
            INSERT INTO app.stock_container_type (household_id, lot_id, position_id, type)
              VALUES (target_household, source_position.lot_id, container_id, container_type);
          END IF;
          IF source_equivalence IS NOT NULL THEN
            INSERT INTO app.stock_equivalence (household_id, position_id, rule)
              VALUES (target_household, container_id, source_equivalence);
          END IF;
          containers := containers || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
            'positionId', container_id, 'freezerId', destination_freezer, 'locationId', destination_location,
            'quantity', jsonb_set(source_quantity, '{value}', to_jsonb(container_value::text)),
            'individualContainer', true, 'containerType', container_type)));
        END LOOP;

        DELETE FROM app.stock_position p WHERE p.household_id = target_household AND p.id = source_id;
        UPDATE app.stock_lot l SET version = l.version + 1
          WHERE l.household_id = target_household AND l.id = source_position.lot_id;
        IF addition_movement IS NOT NULL THEN
          UPDATE app.stock_movement m SET details = m.details || jsonb_build_object('containers', containers)
            WHERE (m.household_id, m.id) = (target_household, addition_movement);
          UPDATE app.stock_undo_snapshot s
            SET lot_version = l.version, equivalence_version = l.undo_equivalence_version,
              after_state = app.stock_undo_positions(target_household, ARRAY(
                SELECT (child->>'positionId')::uuid FROM jsonb_array_elements(containers) AS children(child)))
            FROM app.stock_lot l
            WHERE (s.household_id, s.movement_id) = (target_household, addition_movement)
              AND (l.household_id, l.id) = (target_household, source_position.lot_id);
        END IF;
        INSERT INTO app.stock_movement (household_id, lot_id, position_id, actor_id, operation, source, command_id, details)
          VALUES (target_household, source_position.lot_id, source_id, actor, 'SPLIT', 'MANUAL', change_id,
            jsonb_build_object('before', before_state, 'after', NULL, 'containers', containers));
        INSERT INTO app.stock_command (household_id, actor_id, command_id, lot_id, payload, result)
          VALUES (target_household, actor, change_id, source_position.lot_id, canonical_payload, applied);
        RETURN applied;
      END $$;

      CREATE OR REPLACE FUNCTION app.stock_undo_positions(target_household uuid, position_ids uuid[]) RETURNS jsonb
        LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
        SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
          'positionId', p.id, 'freezerId', p.freezer_id, 'locationId', p.location_id,
          'quantity', CASE WHEN p.quantity_kind = 'UNKNOWN' THEN '{"kind":"UNKNOWN"}'::jsonb
            ELSE jsonb_build_object('kind', p.quantity_kind, 'value', trim_scale(p.quantity_value)::text, 'unit', p.unit) END,
          'initialQuantity', CASE WHEN p.initial_quantity_kind = 'UNKNOWN' THEN '{"kind":"UNKNOWN"}'::jsonb
            ELSE jsonb_build_object('kind', p.initial_quantity_kind,
              'value', trim_scale(p.initial_quantity_value)::text, 'unit', p.initial_unit) END,
          'individualContainer', p.individual_container, 'equivalence', e.rule, 'containerType', container.type
        )) ORDER BY p.id), '[]'::jsonb)
        FROM app.stock_position p
        LEFT JOIN app.stock_equivalence e ON (e.household_id, e.position_id) = (p.household_id, p.id)
        LEFT JOIN app.stock_container_type container ON (container.household_id, container.lot_id, container.position_id)
          = (p.household_id, p.lot_id, p.id)
        WHERE p.household_id = target_household AND p.id = ANY(position_ids);
      $$;

      CREATE FUNCTION app.describe_packaged_addition_undo() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        removed jsonb;
      BEGIN
        SELECT m.details->'containers' INTO removed FROM app.stock_movement m
          WHERE (m.household_id, m.id) = (NEW.household_id, NEW.reverse_of) AND m.operation = 'ADD';
        IF removed IS NOT NULL THEN
          NEW.details := jsonb_build_object('before', NULL, 'after', NULL, 'removedContainers', removed);
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER describe_packaged_addition_undo BEFORE INSERT ON app.stock_movement
        FOR EACH ROW WHEN (NEW.operation = 'UNDO') EXECUTE FUNCTION app.describe_packaged_addition_undo();
      REVOKE ALL ON FUNCTION app.describe_packaged_addition_undo() FROM PUBLIC;
      REVOKE ALL ON FUNCTION app.split_stock_inv005(uuid, uuid, jsonb, jsonb) FROM PUBLIC;
    `);
  }

  override down(): void {
    this.addSql(`
      -- Existing typed snapshots need the container identity table for undo.
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolbypassrls) THEN
          EXECUTE 'CREATE POLICY packaging_down_check ON app.stock_container_type TO congelator_migrator USING (true)';
        END IF;
        IF EXISTS (SELECT 1 FROM app.stock_container_type) THEN
          RAISE EXCEPTION 'Cannot remove container tracking after typed containers have been recorded';
        END IF;
      END $$;
      DROP TRIGGER describe_packaged_addition_undo ON app.stock_movement;
      DROP FUNCTION app.describe_packaged_addition_undo();
      ALTER TABLE app.stock_undo_snapshot DROP COLUMN created_in_transaction;
      DROP FUNCTION app.split_stock_inv005(uuid, uuid, jsonb, jsonb);
      ALTER FUNCTION app.split_stock_before_packaging(uuid, uuid, jsonb, jsonb) RENAME TO split_stock_inv005;
      CREATE OR REPLACE FUNCTION app.stock_undo_positions(target_household uuid, position_ids uuid[]) RETURNS jsonb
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

      DROP TABLE app.stock_container_type;
    `);
  }
}
