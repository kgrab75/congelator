import { Migration } from '@mikro-orm/migrations';

export class Migration20261130000200 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE TABLE app.household (
        id uuid PRIMARY KEY,
        name text NOT NULL CHECK (pg_catalog.btrim(name) <> ''),
        created_at timestamptz NOT NULL DEFAULT current_timestamp
      );
      CREATE TABLE app.membership (
        household_id uuid NOT NULL REFERENCES app.household(id),
        user_id text NOT NULL REFERENCES auth."user"(id),
        role text NOT NULL CHECK (role IN ('OWNER', 'MEMBER')),
        joined_at timestamptz NOT NULL DEFAULT current_timestamp,
        PRIMARY KEY (household_id, user_id)
      );
      CREATE UNIQUE INDEX membership_one_owner ON app.membership (household_id) WHERE role = 'OWNER';
      CREATE INDEX membership_by_user ON app.membership (user_id);
      ALTER TABLE app.household ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.household FORCE ROW LEVEL SECURITY;
      ALTER TABLE app.membership ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.membership FORCE ROW LEVEL SECURITY;

      CREATE POLICY membership_read_self ON app.membership FOR SELECT TO congelator_runtime
        USING (user_id = nullif(pg_catalog.current_setting('app.user_id', true), ''));
      CREATE POLICY household_read_member ON app.household FOR SELECT TO congelator_runtime
        USING (EXISTS (
          SELECT 1 FROM app.membership AS membership
          WHERE membership.household_id = household.id
            AND membership.user_id = nullif(pg_catalog.current_setting('app.user_id', true), '')
        ));
      GRANT SELECT ON app.household, app.membership TO congelator_runtime;

      -- Only the fixed creation function executes these INSERTs on behalf of the runtime.
      CREATE POLICY household_create ON app.household FOR INSERT TO congelator_migrator
        WITH CHECK (nullif(pg_catalog.current_setting('app.user_id', true), '') IS NOT NULL);
      CREATE POLICY membership_create_owner ON app.membership FOR INSERT TO congelator_migrator
        WITH CHECK (role = 'OWNER' AND user_id = nullif(pg_catalog.current_setting('app.user_id', true), ''));
      CREATE FUNCTION app.create_household(household_name text) RETURNS uuid
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
        new_id uuid := pg_catalog.uuidv7();
      BEGIN
        IF actor_id IS NULL THEN
          RAISE EXCEPTION 'Household creation requires an actor' USING ERRCODE = '42501';
        END IF;
        INSERT INTO app.household (id, name) VALUES (new_id, pg_catalog.btrim(household_name));
        INSERT INTO app.membership (household_id, user_id, role) VALUES (new_id, actor_id, 'OWNER');
        RETURN new_id;
      END;
      $$;
      REVOKE ALL ON FUNCTION app.create_household(text) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.create_household(text) TO congelator_runtime;
    `);
  }

  override down(): void {
    this.addSql('DROP FUNCTION app.create_household(text);');
    this.addSql('DROP TABLE app.membership, app.household;');
  }
}
