import { Migration } from '@mikro-orm/migrations';

export class Migration20261201000500 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE TABLE app.household_product (
        household_id uuid NOT NULL REFERENCES app.household(id) ON DELETE CASCADE,
        id uuid NOT NULL DEFAULT pg_catalog.uuidv7(),
        name text NOT NULL CHECK (pg_catalog.btrim(name) <> '' AND pg_catalog.char_length(name) <= 200),
        PRIMARY KEY (household_id, id)
      );
      ALTER TABLE app.household_product ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.household_product FORCE ROW LEVEL SECURITY;
      CREATE POLICY household_product_member ON app.household_product TO congelator_runtime, congelator_migrator
        USING (EXISTS (SELECT 1 FROM app.membership AS membership
          WHERE membership.household_id = household_product.household_id
            AND membership.user_id = nullif(pg_catalog.current_setting('app.user_id', true), '')))
        WITH CHECK (EXISTS (SELECT 1 FROM app.membership AS membership
          WHERE membership.household_id = household_product.household_id
            AND membership.user_id = nullif(pg_catalog.current_setting('app.user_id', true), '')));
      GRANT SELECT ON app.household_product TO congelator_runtime;
      CREATE FUNCTION app.begin_catalog_edit(target_household uuid) RETURNS boolean
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
      DECLARE actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
      BEGIN
        IF actor_id IS NULL OR target_household IS NULL THEN RETURN false; END IF;
        PERFORM app.lock_household_lifecycle(target_household);
        RETURN EXISTS (SELECT 1 FROM app.membership WHERE household_id = target_household AND user_id = actor_id);
      END;
      $$;
      REVOKE ALL ON FUNCTION app.begin_catalog_edit(uuid) FROM PUBLIC;
      CREATE FUNCTION app.create_household_product(target_household uuid, product_name text)
        RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE product_id uuid;
      BEGIN
        IF NOT app.begin_catalog_edit(target_household) THEN RETURN NULL; END IF;
        INSERT INTO app.household_product (household_id, name) VALUES (target_household, pg_catalog.btrim(product_name))
          RETURNING id INTO product_id;
        RETURN product_id;
      END;
      $$;
      CREATE FUNCTION app.rename_household_product(target_household uuid, product_id uuid, product_name text)
        RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      BEGIN
        IF NOT app.begin_catalog_edit(target_household) THEN RETURN false; END IF;
        UPDATE app.household_product SET name = pg_catalog.btrim(product_name)
          WHERE household_id = target_household AND id = product_id;
        RETURN FOUND;
      END;
      $$;
      REVOKE ALL ON FUNCTION app.create_household_product(uuid, text), app.rename_household_product(uuid, uuid, text) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.create_household_product(uuid, text), app.rename_household_product(uuid, uuid, text) TO congelator_runtime;
    `);
  }
  override down(): void {
    this.addSql('DROP FUNCTION app.create_household_product(uuid, text), app.rename_household_product(uuid, uuid, text), app.begin_catalog_edit(uuid); DROP TABLE app.household_product;');
  }
}
