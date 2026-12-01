import { Migration } from '@mikro-orm/migrations';

export class Migration20261201000600 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE TABLE app.stock_lot (
        household_id uuid NOT NULL REFERENCES app.household(id) ON DELETE CASCADE,
        id uuid NOT NULL DEFAULT pg_catalog.uuidv7(), product_id uuid NOT NULL,
        version integer NOT NULL DEFAULT 1 CHECK (version > 0),
        PRIMARY KEY (household_id, id),
        FOREIGN KEY (household_id, product_id) REFERENCES app.household_product(household_id, id) DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TABLE app.stock_position (
        household_id uuid NOT NULL, id uuid NOT NULL DEFAULT pg_catalog.uuidv7(), lot_id uuid NOT NULL,
        freezer_id uuid NOT NULL, location_id uuid NOT NULL,
        quantity_kind text NOT NULL CHECK (quantity_kind IN ('EXACT', 'ESTIMATED', 'UNKNOWN')),
        quantity_value numeric, unit text,
        PRIMARY KEY (household_id, id),
        FOREIGN KEY (household_id, lot_id) REFERENCES app.stock_lot(household_id, id) ON DELETE CASCADE,
        CONSTRAINT stock_position_location FOREIGN KEY (household_id, freezer_id, location_id)
          REFERENCES app.storage_location(household_id, freezer_id, id) DEFERRABLE INITIALLY DEFERRED,
        CHECK ((quantity_kind = 'UNKNOWN' AND quantity_value IS NULL AND unit IS NULL)
          OR (quantity_kind IN ('EXACT', 'ESTIMATED') AND quantity_value IS NOT NULL AND unit IS NOT NULL
            AND quantity_value > 0 AND quantity_value < 1000000000000 AND scale(quantity_value) <= 6
            AND unit IN ('g','kg','ml','cl','l','piece','unit','portion','packet','box','bag','jar')
            AND (unit NOT IN ('piece','unit','packet','box','bag','jar') OR quantity_value = trunc(quantity_value))))
      );
      CREATE TABLE app.stock_movement (
        household_id uuid NOT NULL, id uuid NOT NULL DEFAULT pg_catalog.uuidv7(), lot_id uuid NOT NULL,
        position_id uuid NOT NULL, actor_id text NOT NULL, operation text NOT NULL CHECK (operation = 'ADD'),
        source text NOT NULL CHECK (source = 'MANUAL'), occurred_at timestamptz NOT NULL DEFAULT now(),
        command_id uuid NOT NULL, details jsonb NOT NULL,
        PRIMARY KEY (household_id, id),
        FOREIGN KEY (household_id, lot_id) REFERENCES app.stock_lot(household_id, id) ON DELETE CASCADE,
        FOREIGN KEY (household_id, position_id) REFERENCES app.stock_position(household_id, id) DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TABLE app.stock_command (
        household_id uuid NOT NULL, actor_id text NOT NULL, command_id uuid NOT NULL,
        lot_id uuid NOT NULL, payload jsonb NOT NULL, result jsonb NOT NULL,
        PRIMARY KEY (household_id, actor_id, command_id),
        FOREIGN KEY (household_id, lot_id) REFERENCES app.stock_lot(household_id, id) ON DELETE CASCADE
      );
      DO $$ DECLARE tab text; BEGIN
        FOREACH tab IN ARRAY ARRAY['stock_lot','stock_position','stock_movement','stock_command'] LOOP
          EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', tab);
          EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', tab);
          EXECUTE format('CREATE POLICY member_access ON app.%I TO congelator_runtime, congelator_migrator USING (EXISTS (SELECT 1 FROM app.membership m WHERE m.household_id = %I.household_id AND m.user_id = nullif(pg_catalog.current_setting(''app.user_id'', true), ''''))) WITH CHECK (EXISTS (SELECT 1 FROM app.membership m WHERE m.household_id = %I.household_id AND m.user_id = nullif(pg_catalog.current_setting(''app.user_id'', true), '''')))', tab, tab, tab);
        END LOOP;
      END $$;
      GRANT SELECT ON app.stock_lot, app.stock_position TO congelator_runtime;
      CREATE FUNCTION app.add_stock(target_household uuid, command_id uuid, payload jsonb) RETURNS jsonb
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor text := nullif(pg_catalog.current_setting('app.user_id', true), '');
        previous app.stock_command%ROWTYPE;
        lot uuid;
        position uuid;
        result jsonb;
        product uuid;
        freezer uuid;
        location uuid;
        quantity jsonb;
        canonical_payload jsonb;
      BEGIN
        IF actor IS NULL OR target_household IS NULL OR command_id IS NULL OR payload IS NULL THEN
          RETURN '{"status":"unavailable"}'::jsonb;
        END IF;
        PERFORM app.lock_household_lifecycle(target_household);
        IF NOT EXISTS (SELECT 1 FROM app.membership WHERE household_id = target_household AND user_id = actor) THEN
          RETURN '{"status":"unavailable"}'::jsonb;
        END IF;
        product := (payload->>'productId')::uuid; freezer := (payload->>'freezerId')::uuid;
        location := (payload->>'locationId')::uuid; quantity := payload->'quantity';
        IF quantity = '{"kind":"UNKNOWN"}'::jsonb THEN
          quantity := jsonb_build_object('kind', 'UNKNOWN');
        ELSIF quantity->>'kind' IN ('EXACT', 'ESTIMATED')
          AND pg_catalog.jsonb_typeof(quantity->'value') = 'string'
          AND (quantity->>'value') ~ '^(0|[1-9][0-9]{0,11})([.][0-9]{1,6})?$'
          AND pg_catalog.jsonb_typeof(quantity->'unit') = 'string' THEN
          quantity := jsonb_build_object('kind', quantity->>'kind',
            'value', pg_catalog.trim_scale((quantity->>'value')::numeric)::text, 'unit', quantity->>'unit');
        ELSE
          RAISE EXCEPTION 'Invalid stock quantity' USING ERRCODE = '22023';
        END IF;
        canonical_payload := jsonb_build_object('productId', product, 'freezerId', freezer,
          'locationId', location, 'quantity', quantity);
        SELECT * INTO previous FROM app.stock_command c
          WHERE c.household_id = target_household AND c.actor_id = actor AND c.command_id = add_stock.command_id;
        IF FOUND THEN
          IF previous.payload IS DISTINCT FROM canonical_payload THEN RETURN '{"status":"conflict"}'::jsonb; END IF;
          RETURN previous.result;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM app.household_product p WHERE p.household_id = target_household AND p.id = product)
          OR NOT EXISTS (SELECT 1 FROM app.storage_location l WHERE l.household_id = target_household AND l.freezer_id = freezer AND l.id = location) THEN
          RETURN '{"status":"unavailable"}'::jsonb;
        END IF;
        INSERT INTO app.stock_lot (household_id, product_id) VALUES (target_household, product) RETURNING id INTO lot;
        INSERT INTO app.stock_position (household_id, lot_id, freezer_id, location_id, quantity_kind, quantity_value, unit)
          VALUES (target_household, lot, freezer, location, quantity->>'kind', (quantity->>'value')::numeric, quantity->>'unit') RETURNING id INTO position;
        result := jsonb_build_object('status', 'created', 'stock', canonical_payload || jsonb_build_object('lotId', lot, 'positionId', position));
        INSERT INTO app.stock_movement (household_id, lot_id, position_id, actor_id, operation, source, command_id, details)
          VALUES (target_household, lot, position, actor, 'ADD', 'MANUAL', command_id, canonical_payload);
        INSERT INTO app.stock_command (household_id, actor_id, command_id, lot_id, payload, result)
          VALUES (target_household, actor, command_id, lot, canonical_payload, result);
        RETURN result;
      END $$;
      REVOKE ALL ON FUNCTION app.add_stock(uuid, uuid, jsonb) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.add_stock(uuid, uuid, jsonb) TO congelator_runtime;
    `);
  }
  override down(): void {
    this.addSql('DROP FUNCTION app.add_stock(uuid, uuid, jsonb); DROP TABLE app.stock_command, app.stock_movement, app.stock_position, app.stock_lot;');
  }
}
