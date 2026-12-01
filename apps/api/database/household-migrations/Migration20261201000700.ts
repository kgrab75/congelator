import { Migration } from '@mikro-orm/migrations';

export class Migration20261201000700 extends Migration {
  override up(): void {
    this.addSql(`
      -- History retains the position UUID and snapshots after the active position is exhausted.
      ALTER TABLE app.stock_movement DROP CONSTRAINT stock_movement_household_id_position_id_fkey;
      ALTER TABLE app.stock_movement DROP CONSTRAINT stock_movement_operation_check;
      ALTER TABLE app.stock_movement ADD CONSTRAINT stock_movement_operation_check
        CHECK (operation IN ('ADD', 'CONSUME', 'DISCARD', 'THAW', 'MOVE'));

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
        IF proposed_after IS NULL THEN
          RETURN jsonb_build_object('status', 'ready', 'before', before_state);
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
          ELSIF amount->>'kind' = 'MEASURED'
            AND jsonb_typeof(amount->'value') = 'string'
            AND amount->>'value' ~ '^(0|[1-9][0-9]{0,11})([.][0-9]{1,6})?$'
            AND amount->>'unit' IN ('g','kg','ml','cl','l','piece','unit','portion','packet','box','bag','jar') THEN
            withdrawn := (amount->>'value')::numeric;
            IF withdrawn <= 0 OR (amount->>'unit' IN ('piece','unit','packet','box','bag','jar') AND withdrawn <> trunc(withdrawn)) THEN
              RETURN conflict;
            END IF;
            IF position.quantity_kind <> 'UNKNOWN' THEN
              IF amount->>'unit' IS DISTINCT FROM position.unit OR withdrawn > position.quantity_value THEN
                RETURN conflict;
              END IF;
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
    `);
  }

  override down(): void {
    // PostgreSQL rejects downgrade once incompatible movement history exists.
    this.addSql(`
      DROP FUNCTION app.change_stock(uuid, uuid, jsonb, jsonb);
      ALTER TABLE app.stock_movement DROP CONSTRAINT stock_movement_operation_check;
      ALTER TABLE app.stock_movement ADD CONSTRAINT stock_movement_operation_check CHECK (operation = 'ADD');
      ALTER TABLE app.stock_movement ADD CONSTRAINT stock_movement_household_id_position_id_fkey
        FOREIGN KEY (household_id, position_id) REFERENCES app.stock_position(household_id, id) DEFERRABLE INITIALLY DEFERRED;
    `);
  }
}
