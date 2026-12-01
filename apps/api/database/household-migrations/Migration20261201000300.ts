import { Migration } from '@mikro-orm/migrations';

export class Migration20261201000300 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE TABLE app.freezer (
        household_id uuid NOT NULL REFERENCES app.household(id) ON DELETE CASCADE,
        id uuid NOT NULL DEFAULT pg_catalog.uuidv7(),
        root_location_id uuid GENERATED ALWAYS AS (id) STORED NOT NULL,
        name text NOT NULL CHECK (pg_catalog.btrim(name) <> ''),
        template text NOT NULL CHECK (template IN ('custom', 'upright', 'chest', 'fridge-compartment')),
        PRIMARY KEY (household_id, id)
      );
      CREATE TABLE app.storage_location (
        household_id uuid NOT NULL,
        freezer_id uuid NOT NULL,
        id uuid NOT NULL DEFAULT pg_catalog.uuidv7(),
        parent_id uuid,
        name text,
        position integer NOT NULL CHECK (position >= 0),
        PRIMARY KEY (household_id, freezer_id, id),
        FOREIGN KEY (household_id, freezer_id) REFERENCES app.freezer(household_id, id) ON DELETE CASCADE,
        FOREIGN KEY (household_id, freezer_id, parent_id)
          REFERENCES app.storage_location(household_id, freezer_id, id),
        UNIQUE (household_id, freezer_id, parent_id, position),
        CHECK ((parent_id IS NULL) = (id = freezer_id)),
        CHECK (parent_id IS DISTINCT FROM id),
        CHECK ((parent_id IS NULL AND name IS NULL AND position = 0)
          OR (parent_id IS NOT NULL AND name IS NOT NULL AND pg_catalog.btrim(name) <> ''))
      );
      ALTER TABLE app.freezer ADD CONSTRAINT freezer_has_root
        FOREIGN KEY (household_id, id, root_location_id)
        REFERENCES app.storage_location(household_id, freezer_id, id)
        DEFERRABLE INITIALLY DEFERRED;

      ALTER TABLE app.freezer ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.freezer FORCE ROW LEVEL SECURITY;
      ALTER TABLE app.storage_location ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.storage_location FORCE ROW LEVEL SECURITY;
      CREATE POLICY freezer_member ON app.freezer TO congelator_runtime, congelator_migrator
        USING (EXISTS (
          SELECT 1 FROM app.membership AS membership
          WHERE membership.household_id = freezer.household_id
            AND membership.user_id = nullif(pg_catalog.current_setting('app.user_id', true), '')
        ));
      CREATE POLICY storage_location_member ON app.storage_location TO congelator_runtime, congelator_migrator
        USING (EXISTS (
          SELECT 1 FROM app.membership AS membership
          WHERE membership.household_id = storage_location.household_id
            AND membership.user_id = nullif(pg_catalog.current_setting('app.user_id', true), '')
        ));
      GRANT SELECT ON app.freezer, app.storage_location TO congelator_runtime;

      CREATE FUNCTION app.begin_freezer_edit(target_household uuid) RETURNS boolean
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
      BEGIN
        IF actor_id IS NULL OR target_household IS NULL THEN
          RETURN false;
        END IF;
        PERFORM app.lock_household_lifecycle(target_household);
        RETURN EXISTS (
          SELECT 1 FROM app.membership AS membership
          WHERE membership.household_id = target_household AND membership.user_id = actor_id
        );
      END;
      $$;
      REVOKE ALL ON FUNCTION app.begin_freezer_edit(uuid) FROM PUBLIC;

      CREATE FUNCTION app.create_freezer(target_household uuid, freezer_name text, template_key text)
        RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        SET row_security = on
      AS $$
      DECLARE
        freezer_id uuid;
        children text[];
      BEGIN
        IF NOT app.begin_freezer_edit(target_household) THEN
          RETURN NULL;
        END IF;

        children := CASE template_key
          WHEN 'upright' THEN ARRAY['Tiroir 1', 'Tiroir 2', 'Tiroir 3']
          WHEN 'chest' THEN ARRAY['Panier']
          ELSE ARRAY[]::text[]
        END;
        INSERT INTO app.freezer (household_id, name, template)
        VALUES (target_household, pg_catalog.btrim(freezer_name), template_key)
        RETURNING id INTO freezer_id;
        INSERT INTO app.storage_location (household_id, freezer_id, id, position)
        VALUES (target_household, freezer_id, freezer_id, 0);
        INSERT INTO app.storage_location (household_id, freezer_id, parent_id, name, position)
        SELECT target_household, freezer_id, freezer_id, child.name, child.position::integer
        FROM pg_catalog.unnest(children) WITH ORDINALITY AS child(name, position);
        RETURN freezer_id;
      END;
      $$;

      CREATE FUNCTION app.change_freezer_structure(
        target_household uuid, target_freezer uuid, change_kind text,
        target_location uuid, target_parent uuid, new_name text
      ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        SET row_security = on
      AS $$
      DECLARE
        previous_parent uuid;
        next_position integer;
        created_id uuid;
      BEGIN
        IF NOT app.begin_freezer_edit(target_household) THEN
          RETURN '{"status":"unavailable"}'::jsonb;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM app.freezer WHERE household_id = target_household AND id = target_freezer
        ) THEN
          RETURN '{"status":"unavailable"}'::jsonb;
        END IF;

        IF change_kind = 'renameFreezer' THEN
          UPDATE app.freezer SET name = pg_catalog.btrim(new_name)
          WHERE household_id = target_household AND id = target_freezer;
          RETURN '{"status":"done"}'::jsonb;
        END IF;

        IF change_kind IN ('addLocation', 'moveLocation') THEN
          SELECT coalesce(max(position), 0) + 1 INTO next_position FROM app.storage_location
          WHERE household_id = target_household AND freezer_id = target_freezer AND parent_id = target_parent;
          IF NOT EXISTS (
            SELECT 1 FROM app.storage_location
            WHERE household_id = target_household AND freezer_id = target_freezer AND id = target_parent
          ) THEN
            RETURN '{"status":"unavailable"}'::jsonb;
          END IF;
        END IF;

        IF change_kind = 'addLocation' THEN
          INSERT INTO app.storage_location (household_id, freezer_id, parent_id, name, position)
          VALUES (target_household, target_freezer, target_parent, pg_catalog.btrim(new_name), next_position)
          RETURNING id INTO created_id;
          RETURN pg_catalog.jsonb_build_object('status', 'done', 'createdId', created_id);
        END IF;

        SELECT parent_id INTO previous_parent FROM app.storage_location
        WHERE household_id = target_household AND freezer_id = target_freezer AND id = target_location;
        IF NOT FOUND THEN
          RETURN '{"status":"unavailable"}'::jsonb;
        END IF;
        IF previous_parent IS NULL THEN
          RETURN '{"status":"conflict"}'::jsonb;
        END IF;

        IF change_kind = 'renameLocation' THEN
          UPDATE app.storage_location SET name = pg_catalog.btrim(new_name)
          WHERE household_id = target_household AND freezer_id = target_freezer AND id = target_location;
        ELSIF change_kind = 'moveLocation' THEN
          IF previous_parent = target_parent THEN
            RETURN '{"status":"done"}'::jsonb;
          END IF;
          IF EXISTS (
            WITH RECURSIVE ancestors(id, parent_id) AS (
              SELECT id, parent_id FROM app.storage_location
              WHERE household_id = target_household AND freezer_id = target_freezer AND id = target_parent
              UNION
              SELECT location.id, location.parent_id FROM app.storage_location AS location
              JOIN ancestors ON location.id = ancestors.parent_id
              WHERE location.household_id = target_household AND location.freezer_id = target_freezer
            )
            SELECT 1 FROM ancestors WHERE id = target_location
          ) THEN
            RETURN '{"status":"conflict"}'::jsonb;
          END IF;
          UPDATE app.storage_location SET parent_id = target_parent, position = next_position
          WHERE household_id = target_household AND freezer_id = target_freezer AND id = target_location;
        ELSIF change_kind = 'removeLocation' THEN
          IF EXISTS (
            SELECT 1 FROM app.storage_location
            WHERE household_id = target_household AND freezer_id = target_freezer AND parent_id = target_location
          ) THEN
            RETURN '{"status":"conflict"}'::jsonb;
          END IF;
          DELETE FROM app.storage_location
          WHERE household_id = target_household AND freezer_id = target_freezer AND id = target_location;
        ELSE
          RETURN '{"status":"unavailable"}'::jsonb;
        END IF;
        RETURN '{"status":"done"}'::jsonb;
      END;
      $$;

      REVOKE ALL ON FUNCTION app.create_freezer(uuid, text, text),
        app.change_freezer_structure(uuid, uuid, text, uuid, uuid, text) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.create_freezer(uuid, text, text),
        app.change_freezer_structure(uuid, uuid, text, uuid, uuid, text) TO congelator_runtime;
    `);
  }

  override down(): void {
    this.addSql(`
      DROP FUNCTION app.create_freezer(uuid, text, text),
        app.change_freezer_structure(uuid, uuid, text, uuid, uuid, text), app.begin_freezer_edit(uuid);
      DROP TABLE app.storage_location, app.freezer;
    `);
  }
}
