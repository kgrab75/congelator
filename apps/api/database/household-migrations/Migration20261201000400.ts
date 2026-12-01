import { Migration } from '@mikro-orm/migrations';

export class Migration20261201000400 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE POLICY membership_read_roster ON app.membership FOR SELECT TO congelator_migrator
        USING (household_id::text = pg_catalog.current_setting('app.roster_household', true));

      CREATE FUNCTION app.household_roster(target_household uuid)
        RETURNS TABLE(id text, name text, role text)
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
      BEGIN
        IF actor_id IS NULL OR target_household IS NULL THEN
          RETURN;
        END IF;
        PERFORM pg_catalog.pg_advisory_xact_lock_shared(app.household_management_lock_key(target_household));
        PERFORM 1 FROM app.membership AS membership
        WHERE membership.household_id = target_household AND membership.user_id = actor_id
          AND membership.role = 'OWNER'
        FOR SHARE;
        IF NOT FOUND THEN
          RETURN;
        END IF;

        PERFORM pg_catalog.set_config('app.roster_household', target_household::text, true);
        RETURN QUERY
          SELECT account.id, account.name, membership.role
          FROM app.membership AS membership
          JOIN auth."user" AS account ON account.id = membership.user_id
          WHERE membership.household_id = target_household
          ORDER BY account.name, account.id;
        PERFORM pg_catalog.set_config('app.roster_household', '', true);
      END;
      $$;
      REVOKE ALL ON FUNCTION app.household_roster(uuid) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.household_roster(uuid) TO congelator_runtime;
    `);
  }

  override down(): void {
    this.addSql(`
      DROP FUNCTION app.household_roster(uuid);
      DROP POLICY membership_read_roster ON app.membership;
    `);
  }
}
