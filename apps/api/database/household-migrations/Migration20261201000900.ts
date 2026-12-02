import { Migration } from '@mikro-orm/migrations';

export class Migration20261201000900 extends Migration {
  override up(): void {
    this.addSql(`
      -- Recheck the role before granting catalog privileges, even if an administrator already provisioned it.
      DO $$
      DECLARE maintainer_oid oid;
      BEGIN
        SELECT oid INTO maintainer_oid FROM pg_catalog.pg_roles WHERE rolname = 'congelator_catalog_maintainer'
          AND NOT (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls);
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Catalog maintainer role is missing or has unsafe attributes' USING ERRCODE = '42501';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = maintainer_oid)
          OR EXISTS (
            SELECT 1 FROM pg_catalog.pg_auth_members AS membership
            JOIN pg_catalog.pg_roles AS operator_role ON operator_role.oid = membership.member
            WHERE membership.roleid = maintainer_oid AND (
              operator_role.rolname IN ('congelator_runtime', 'congelator_migrator')
              OR NOT operator_role.rolcanlogin OR membership.admin_option
              OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE roleid = operator_role.oid)
            )
          ) THEN
          RAISE EXCEPTION 'Catalog maintainer role has unsafe memberships' USING ERRCODE = '42501';
        END IF;
      END;
      $$;

      CREATE TABLE app.global_product (
        id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
        name text NOT NULL CHECK (name <> '' AND char_length(name) <= 200),
        brand text CHECK (brand <> '' AND char_length(brand) <= 200),
        barcode text CHECK (barcode <> '' AND char_length(barcode) <= 100),
        merged_into_id uuid REFERENCES app.global_product(id) CHECK (merged_into_id <> id)
      );
      CREATE INDEX global_product_merged_into ON app.global_product (merged_into_id) WHERE merged_into_id IS NOT NULL;

      CREATE TABLE app.global_product_provenance (
        id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
        product_id uuid NOT NULL REFERENCES app.global_product(id),
        operation text NOT NULL CHECK (operation IN ('CREATE', 'CORRECT', 'MERGE')),
        target_product_id uuid REFERENCES app.global_product(id),
        source text NOT NULL CHECK (source <> '' AND char_length(source) <= 1000),
        recorded_by name NOT NULL DEFAULT session_user,
        recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        snapshot jsonb NOT NULL,
        CHECK ((operation = 'MERGE') = (target_product_id IS NOT NULL))
      );
      CREATE INDEX global_product_provenance_product ON app.global_product_provenance (product_id, id);

      CREATE TABLE app.global_catalog_lock (id boolean PRIMARY KEY DEFAULT true CHECK (id));
      INSERT INTO app.global_catalog_lock DEFAULT VALUES;

      -- A row update also rejects a maintainer transaction that has a stale repeatable-read snapshot.
      CREATE FUNCTION app.lock_global_catalog_edit() RETURNS void
        LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
        UPDATE app.global_catalog_lock SET id = true WHERE id;
      $$;
      REVOKE ALL ON FUNCTION app.lock_global_catalog_edit() FROM PUBLIC;

      CREATE FUNCTION app.valid_product_aliases(aliases text[])
        RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
        SELECT cardinality(aliases) <= 20 AND coalesce(array_ndims(aliases), 1) = 1 AND NOT EXISTS (
          SELECT 1 FROM unnest(aliases) AS local_alias(value)
          WHERE value IS NULL OR btrim(value) = '' OR btrim(value) <> value OR char_length(value) > 200
        );
      $$;
      REVOKE ALL ON FUNCTION app.valid_product_aliases(text[]) FROM PUBLIC;

      -- Household products keep their own IDs and metadata even when global references merge.
      ALTER TABLE app.household_product
        ADD COLUMN global_product_id uuid REFERENCES app.global_product(id),
        ADD COLUMN aliases text[] NOT NULL DEFAULT '{}' CHECK (app.valid_product_aliases(aliases));
      CREATE INDEX household_product_global_reference
        ON app.household_product (household_id, global_product_id) WHERE global_product_id IS NOT NULL;

      CREATE FUNCTION app.list_household_products(target_household uuid, search_term text)
        RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp SET row_security = on AS $$
        SELECT (
          SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
            'id', p.id, 'name', p.name, 'aliases', p.aliases, 'globalProductId', coalesce(g.merged_into_id, g.id)
          )) ORDER BY p.name, p.id), '[]'::jsonb)
          FROM app.household_product p
          LEFT JOIN app.global_product g ON g.id = p.global_product_id
          WHERE p.household_id = target_household AND (
            strpos(lower(p.name), lower(search_term)) > 0 OR EXISTS (
              SELECT 1 FROM unnest(p.aliases) AS local_alias(value) WHERE strpos(lower(value), lower(search_term)) > 0
            )
          )
        )
        WHERE EXISTS (SELECT 1 FROM app.membership m WHERE m.household_id = target_household
          AND m.user_id = nullif(current_setting('app.user_id', true), ''));
      $$;

      CREATE FUNCTION app.search_global_products(target_household uuid, search_term text)
        RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp SET row_security = on AS $$
        SELECT (
          SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
            'id', g.id, 'name', g.name, 'brand', g.brand, 'barcode', g.barcode
          )) ORDER BY g.name, g.id), '[]'::jsonb)
          FROM (
            SELECT id, name, brand, barcode FROM app.global_product
            WHERE merged_into_id IS NULL AND (strpos(lower(name), lower(search_term)) > 0
              OR strpos(lower(brand), lower(search_term)) > 0 OR strpos(barcode, search_term) > 0)
            ORDER BY name, id LIMIT 50
          ) AS g
        )
        WHERE EXISTS (SELECT 1 FROM app.membership m WHERE m.household_id = target_household
          AND m.user_id = nullif(current_setting('app.user_id', true), ''));
      $$;

      CREATE FUNCTION app.rename_household_product(target_household uuid, product_id uuid, product_name text, product_aliases text[])
        RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp SET row_security = on AS $$
      BEGIN
        IF NOT app.begin_catalog_edit(target_household) THEN RETURN false; END IF;
        UPDATE app.household_product SET name = btrim(product_name), aliases = coalesce(product_aliases, aliases)
          WHERE household_id = target_household AND id = product_id;
        RETURN FOUND;
      END;
      $$;

      CREATE FUNCTION app.link_global_product(target_household uuid, reference_id uuid, target_product uuid)
        RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp SET row_security = on AS $$
      DECLARE
        global_reference app.global_product%ROWTYPE;
        product app.household_product%ROWTYPE;
        product_reference uuid;
        unavailable CONSTANT jsonb := '{"status":"unavailable"}'::jsonb;
      BEGIN
        IF NOT app.begin_catalog_edit(target_household) THEN RETURN unavailable; END IF;
        -- Keep reference resolution and local reuse consistent with concurrent maintainer changes.
        PERFORM 1 FROM app.global_catalog_lock FOR SHARE;
        SELECT canonical.* INTO global_reference FROM app.global_product original
          JOIN app.global_product canonical ON canonical.id = coalesce(original.merged_into_id, original.id)
          WHERE original.id = reference_id;
        IF NOT FOUND THEN RETURN unavailable; END IF;

        IF target_product IS NOT NULL THEN
          SELECT p.* INTO product FROM app.household_product p
            WHERE p.household_id = target_household AND p.id = target_product;
          IF NOT FOUND THEN RETURN unavailable; END IF;
          IF product.global_product_id IS NOT NULL THEN
            SELECT coalesce(g.merged_into_id, g.id) INTO product_reference FROM app.global_product g
              WHERE g.id = product.global_product_id;
            IF product_reference <> global_reference.id THEN RETURN '{"status":"conflict"}'::jsonb; END IF;
          ELSE
            UPDATE app.household_product p SET global_product_id = global_reference.id
              WHERE p.household_id = target_household AND p.id = target_product;
          END IF;
        ELSE
          SELECT p.* INTO product FROM app.household_product p
            JOIN app.global_product g ON g.id = p.global_product_id
            WHERE p.household_id = target_household AND coalesce(g.merged_into_id, g.id) = global_reference.id
            ORDER BY p.id LIMIT 1;
          IF NOT FOUND THEN
            INSERT INTO app.household_product (household_id, name, global_product_id)
              VALUES (target_household, global_reference.name, global_reference.id)
              RETURNING * INTO product;
          END IF;
        END IF;
        RETURN jsonb_build_object('status', 'linked', 'product', jsonb_build_object(
          'id', product.id, 'name', product.name, 'aliases', product.aliases, 'globalProductId', global_reference.id
        ));
      END;
      $$;

      REVOKE ALL ON FUNCTION app.list_household_products(uuid, text), app.search_global_products(uuid, text),
        app.rename_household_product(uuid, uuid, text, text[]), app.link_global_product(uuid, uuid, uuid) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.list_household_products(uuid, text), app.search_global_products(uuid, text),
        app.rename_household_product(uuid, uuid, text, text[]), app.link_global_product(uuid, uuid, uuid) TO congelator_runtime;

      CREATE FUNCTION app.create_global_product(product_name text, product_brand text, product_barcode text, evidence_source text)
        RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp SET row_security = on AS $$
      DECLARE product app.global_product%ROWTYPE;
      BEGIN
        PERFORM app.lock_global_catalog_edit();
        INSERT INTO app.global_product (name, brand, barcode)
          VALUES (btrim(product_name), nullif(btrim(product_brand), ''), nullif(btrim(product_barcode), ''))
          RETURNING * INTO product;
        INSERT INTO app.global_product_provenance (product_id, operation, source, snapshot) VALUES (
          product.id, 'CREATE', btrim(evidence_source), to_jsonb(product) - ARRAY['id', 'merged_into_id']
        );
        RETURN product.id;
      END;
      $$;

      CREATE FUNCTION app.correct_global_product(product_id uuid, product_name text, product_brand text, product_barcode text, evidence_source text)
        RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp SET row_security = on AS $$
      DECLARE product app.global_product%ROWTYPE;
      BEGIN
        PERFORM app.lock_global_catalog_edit();
        UPDATE app.global_product g SET name = btrim(product_name), brand = nullif(btrim(product_brand), ''),
          barcode = nullif(btrim(product_barcode), '')
          WHERE g.id = product_id AND g.merged_into_id IS NULL RETURNING * INTO product;
        IF NOT FOUND THEN RETURN false; END IF;
        INSERT INTO app.global_product_provenance (product_id, operation, source, snapshot) VALUES (
          product.id, 'CORRECT', btrim(evidence_source), to_jsonb(product) - ARRAY['id', 'merged_into_id']
        );
        RETURN true;
      END;
      $$;

      CREATE FUNCTION app.merge_global_products(duplicate_id uuid, canonical_id uuid, evidence_source text)
        RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp SET row_security = on AS $$
      DECLARE duplicate app.global_product%ROWTYPE;
      BEGIN
        IF duplicate_id = canonical_id THEN RETURN false; END IF;
        PERFORM app.lock_global_catalog_edit();
        SELECT * INTO duplicate FROM app.global_product g WHERE g.id = duplicate_id;
        IF NOT FOUND OR NOT EXISTS (
          SELECT 1 FROM app.global_product g WHERE g.id = canonical_id AND g.merged_into_id IS NULL
        ) THEN RETURN false; END IF;
        IF duplicate.merged_into_id IS NOT NULL THEN RETURN duplicate.merged_into_id = canonical_id; END IF;

        -- Flatten older redirects. Historical provenance keeps the target of each original merge.
        UPDATE app.global_product SET merged_into_id = canonical_id
          WHERE id = duplicate_id OR merged_into_id = duplicate_id;
        INSERT INTO app.global_product_provenance (product_id, operation, target_product_id, source, snapshot)
          VALUES (duplicate_id, 'MERGE', canonical_id, btrim(evidence_source), to_jsonb(duplicate) - ARRAY['id', 'merged_into_id']);
        RETURN true;
      END;
      $$;

      REVOKE ALL ON FUNCTION app.create_global_product(text, text, text, text),
        app.correct_global_product(uuid, text, text, text, text), app.merge_global_products(uuid, uuid, text) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.create_global_product(text, text, text, text),
        app.correct_global_product(uuid, text, text, text, text), app.merge_global_products(uuid, uuid, text)
        TO congelator_catalog_maintainer;
      GRANT SELECT ON app.global_product, app.global_product_provenance TO congelator_catalog_maintainer;
    `);
  }

  override down(): void {
    this.addSql(`
      DROP FUNCTION app.create_global_product(text, text, text, text),
        app.correct_global_product(uuid, text, text, text, text), app.merge_global_products(uuid, uuid, text),
        app.list_household_products(uuid, text), app.search_global_products(uuid, text),
        app.rename_household_product(uuid, uuid, text, text[]), app.link_global_product(uuid, uuid, uuid);
      ALTER TABLE app.household_product DROP COLUMN global_product_id, DROP COLUMN aliases;
      DROP FUNCTION app.valid_product_aliases(text[]), app.lock_global_catalog_edit();
      DROP TABLE app.global_product_provenance, app.global_product, app.global_catalog_lock;
    `);
  }
}
