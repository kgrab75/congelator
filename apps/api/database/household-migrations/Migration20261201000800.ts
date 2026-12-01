import { Migration } from '@mikro-orm/migrations';

export class Migration20261201000800 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE TABLE app.stock_equivalence (
        id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
        household_id uuid NOT NULL REFERENCES app.household(id) ON DELETE CASCADE,
        product_id uuid, position_id uuid, rule jsonb NOT NULL,
        CHECK (num_nonnulls(product_id, position_id) = 1),
        UNIQUE (household_id, product_id),
        UNIQUE (household_id, position_id),
        FOREIGN KEY (household_id, product_id) REFERENCES app.household_product(household_id, id) ON DELETE CASCADE,
        FOREIGN KEY (household_id, position_id) REFERENCES app.stock_position(household_id, id) ON DELETE CASCADE
      );
      ALTER TABLE app.stock_equivalence ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.stock_equivalence FORCE ROW LEVEL SECURITY;
      CREATE POLICY stock_equivalence_member ON app.stock_equivalence TO congelator_runtime, congelator_migrator
        USING (EXISTS (SELECT 1 FROM app.membership m WHERE m.household_id = stock_equivalence.household_id
          AND m.user_id = nullif(pg_catalog.current_setting('app.user_id', true), '')))
        WITH CHECK (EXISTS (SELECT 1 FROM app.membership m WHERE m.household_id = stock_equivalence.household_id
          AND m.user_id = nullif(pg_catalog.current_setting('app.user_id', true), '')));
      GRANT SELECT ON app.stock_equivalence TO congelator_runtime;

      CREATE FUNCTION app.stock_indivisible(unit text) RETURNS boolean
        LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
        RETURN unit IN ('piece','unit','packet','box','bag','jar');

      CREATE FUNCTION app.stock_base_unit(unit text) RETURNS text
        LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
        RETURN CASE unit WHEN 'kg' THEN 'g' WHEN 'l' THEN 'ml' WHEN 'cl' THEN 'ml' WHEN 'unit' THEN 'piece' ELSE unit END;

      CREATE FUNCTION app.stock_factor(unit text) RETURNS numeric
        LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
        RETURN CASE unit WHEN 'kg' THEN 1000 WHEN 'l' THEN 1000 WHEN 'cl' THEN 10 ELSE 1 END;

      CREATE FUNCTION app.valid_stock_measure(unit text, value jsonb) RETURNS boolean
        LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
        RETURN CASE WHEN jsonb_typeof(value) = 'string'
          AND (value #>> '{}') ~ '^(0|[1-9][0-9]{0,11})([.][0-9]{1,6})?$'
          AND unit IN ('g','kg','ml','cl','l','piece','unit','portion','packet','box','bag','jar')
          THEN (value #>> '{}')::numeric > 0
            AND (NOT app.stock_indivisible(unit) OR (value #>> '{}')::numeric = trunc((value #>> '{}')::numeric))
          ELSE false END;

      CREATE FUNCTION app.convert_stock_measure(value numeric, source text, target text, equivalence jsonb) RETURNS numeric
        LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
      DECLARE
        source_group text := app.stock_base_unit(source);
        target_group text := app.stock_base_unit(target);
        from_group text := app.stock_base_unit(equivalence->>'fromUnit');
        to_group text := app.stock_base_unit(equivalence->>'toUnit');
        from_size numeric := app.stock_factor(equivalence->>'fromUnit');
        to_size numeric := app.stock_factor(equivalence->>'toUnit') * (equivalence->>'value')::numeric;
        numerator numeric := value * app.stock_factor(source) * 1000000;
        denominator numeric := app.stock_factor(target);
      BEGIN
        IF source_group <> target_group THEN
          IF source_group = from_group AND target_group = to_group THEN
            numerator := numerator * to_size;
            denominator := denominator * from_size;
          ELSIF source_group = to_group AND target_group = from_group THEN
            numerator := numerator * from_size;
            denominator := denominator * to_size;
          ELSE RETURN NULL;
          END IF;
        END IF;
        IF mod(numerator, denominator) <> 0 THEN RETURN NULL; END IF;
        RETURN div(numerator, denominator) * 0.000001;
      END $$;

      CREATE FUNCTION app.set_stock_equivalence(target_household uuid, scope text, target uuid, rule jsonb)
        RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp SET row_security = on AS $$
      DECLARE
        actor text := nullif(pg_catalog.current_setting('app.user_id', true), '');
        from_unit text := rule->>'fromUnit';
        to_unit text := rule->>'toUnit';
      BEGIN
        IF actor IS NULL OR target_household IS NULL OR target IS NULL THEN RETURN false; END IF;
        PERFORM app.lock_household_lifecycle(target_household);
        IF NOT EXISTS (SELECT 1 FROM app.membership WHERE household_id = target_household AND user_id = actor) THEN
          RETURN false;
        END IF;
        IF rule IS NOT NULL AND (
          jsonb_typeof(rule) <> 'object' OR (rule - ARRAY['fromUnit','toUnit','value']) <> '{}'::jsonb
          OR NOT app.valid_stock_measure(from_unit, '"1"'::jsonb)
          OR NOT app.valid_stock_measure(to_unit, rule->'value')
          OR app.stock_base_unit(from_unit) = app.stock_base_unit(to_unit)
        ) THEN RAISE EXCEPTION 'Invalid stock equivalence' USING ERRCODE = '22023'; END IF;

        IF scope = 'PRODUCT' THEN
          IF NOT EXISTS (SELECT 1 FROM app.household_product p WHERE p.household_id = target_household AND p.id = target)
            THEN RETURN false; END IF;
          IF rule IS NULL THEN
            DELETE FROM app.stock_equivalence e WHERE e.household_id = target_household AND e.product_id = target;
          ELSE
            INSERT INTO app.stock_equivalence (household_id, product_id, rule) VALUES (target_household, target, $4)
              ON CONFLICT (household_id, product_id) DO UPDATE SET rule = EXCLUDED.rule;
          END IF;
        ELSIF scope = 'POSITION' THEN
          IF NOT EXISTS (SELECT 1 FROM app.stock_position p WHERE p.household_id = target_household AND p.id = target)
            THEN RETURN false; END IF;
          IF rule IS NULL THEN
            DELETE FROM app.stock_equivalence e WHERE e.household_id = target_household AND e.position_id = target;
          ELSE
            INSERT INTO app.stock_equivalence (household_id, position_id, rule) VALUES (target_household, target, $4)
              ON CONFLICT (household_id, position_id) DO UPDATE SET rule = EXCLUDED.rule;
          END IF;
        ELSE RETURN false;
        END IF;
        RETURN true;
      END $$;
      REVOKE ALL ON FUNCTION app.stock_indivisible(text), app.stock_base_unit(text), app.stock_factor(text),
        app.valid_stock_measure(text, jsonb), app.convert_stock_measure(numeric, text, text, jsonb),
        app.set_stock_equivalence(uuid, text, uuid, jsonb) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.set_stock_equivalence(uuid, text, uuid, jsonb) TO congelator_runtime;

      ALTER TABLE app.stock_position
        ADD COLUMN initial_quantity_kind text,
        ADD COLUMN initial_quantity_value numeric,
        ADD COLUMN initial_unit text;

      -- Only this migration transaction can read and backfill positions across tenants.
      CREATE POLICY inv003_initial_backfill ON app.stock_movement FOR SELECT TO congelator_migrator USING (true);
      CREATE POLICY inv003_initial_backfill ON app.stock_position TO congelator_migrator USING (true) WITH CHECK (true);
      UPDATE app.stock_position p
        SET initial_quantity_kind = m.details->'quantity'->>'kind',
            initial_quantity_value = (m.details->'quantity'->>'value')::numeric,
            initial_unit = m.details->'quantity'->>'unit'
        FROM app.stock_movement m
        WHERE m.household_id = p.household_id AND m.lot_id = p.lot_id AND m.position_id = p.id AND m.operation = 'ADD';
      DROP POLICY inv003_initial_backfill ON app.stock_position;
      DROP POLICY inv003_initial_backfill ON app.stock_movement;

      ALTER TABLE app.stock_position ALTER COLUMN initial_quantity_kind SET NOT NULL,
        ADD CONSTRAINT stock_position_initial_quantity CHECK (
          (initial_quantity_kind = 'UNKNOWN' AND initial_quantity_value IS NULL AND initial_unit IS NULL)
          OR (initial_quantity_kind IN ('EXACT', 'ESTIMATED') AND initial_quantity_value IS NOT NULL AND initial_unit IS NOT NULL
            AND app.valid_stock_measure(initial_unit, to_jsonb(initial_quantity_value::text)))
        );

      CREATE FUNCTION app.initialize_stock_position() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
      BEGIN
        NEW.initial_quantity_kind := NEW.quantity_kind;
        NEW.initial_quantity_value := NEW.quantity_value;
        NEW.initial_unit := NEW.unit;
        RETURN NEW;
      END $$;
      CREATE TRIGGER initialize_stock_position BEFORE INSERT ON app.stock_position
        FOR EACH ROW EXECUTE FUNCTION app.initialize_stock_position();
      REVOKE ALL ON FUNCTION app.initialize_stock_position() FROM PUBLIC;

      -- Retain the previous definition for downgrade, without runtime access.
      ALTER FUNCTION app.change_stock(uuid, uuid, jsonb, jsonb) RENAME TO change_stock_inv002;
      REVOKE EXECUTE ON FUNCTION app.change_stock_inv002(uuid, uuid, jsonb, jsonb) FROM congelator_runtime;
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
            IF fraction_base->>'kind' IS NULL OR fraction_base->>'kind' = 'UNKNOWN'
              OR fraction_base->>'unit' IS DISTINCT FROM position.unit THEN RETURN conflict; END IF;
            scaled := (fraction_base->>'value')::numeric * numerator * 1000000;
            IF mod(scaled, denominator) <> 0 THEN RETURN conflict; END IF;
            withdrawn := div(scaled, denominator) * 0.000001;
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
    `);
  }

  override down(): void {
    this.addSql(`
      DROP FUNCTION app.change_stock(uuid, uuid, jsonb, jsonb);
      ALTER FUNCTION app.change_stock_inv002(uuid, uuid, jsonb, jsonb) RENAME TO change_stock;
      GRANT EXECUTE ON FUNCTION app.change_stock(uuid, uuid, jsonb, jsonb) TO congelator_runtime;
      DROP TRIGGER initialize_stock_position ON app.stock_position;
      DROP FUNCTION app.initialize_stock_position();
      ALTER TABLE app.stock_position DROP CONSTRAINT stock_position_initial_quantity,
        DROP COLUMN initial_quantity_kind, DROP COLUMN initial_quantity_value, DROP COLUMN initial_unit;
      DROP FUNCTION app.set_stock_equivalence(uuid, text, uuid, jsonb),
        app.convert_stock_measure(numeric, text, text, jsonb), app.valid_stock_measure(text, jsonb),
        app.stock_factor(text), app.stock_base_unit(text), app.stock_indivisible(text);
      DROP TABLE app.stock_equivalence;
    `);
  }
}
