import { Migration } from '@mikro-orm/migrations';

export class Migration20261201000000 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE TABLE app.invitation (
        household_id uuid NOT NULL REFERENCES app.household(id),
        email text COLLATE "C" NOT NULL,
        code_hash text COLLATE "C" NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
        expires_at timestamptz NOT NULL,
        accepted_at timestamptz,
        PRIMARY KEY (household_id, email)
      );
      REVOKE ALL ON app.invitation FROM PUBLIC, congelator_runtime;
      ALTER TABLE app.invitation ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.invitation FORCE ROW LEVEL SECURITY;

      CREATE POLICY membership_invitation_actor ON app.membership FOR SELECT TO congelator_migrator
        USING (user_id = nullif(pg_catalog.current_setting('app.user_id', true), ''));
      CREATE POLICY membership_accept_invitation ON app.membership FOR INSERT TO congelator_migrator
        WITH CHECK (role = 'MEMBER' AND user_id = nullif(pg_catalog.current_setting('app.user_id', true), ''));

      CREATE POLICY invitation_owner ON app.invitation TO congelator_migrator
        USING (EXISTS (
          SELECT 1 FROM app.membership AS owner
          WHERE owner.household_id = invitation.household_id
            AND owner.user_id = nullif(pg_catalog.current_setting('app.user_id', true), '')
            AND owner.role = 'OWNER'
        ));
      CREATE POLICY invitation_recipient_read ON app.invitation FOR SELECT TO congelator_migrator
        USING (email = (
          SELECT pg_catalog.lower(pg_catalog.btrim(account.email) COLLATE "C") FROM auth."user" AS account
          WHERE account.id = nullif(pg_catalog.current_setting('app.user_id', true), '') AND account."emailVerified"
        ));
      CREATE POLICY invitation_recipient_update ON app.invitation FOR UPDATE TO congelator_migrator
        USING (email = (
          SELECT pg_catalog.lower(pg_catalog.btrim(account.email) COLLATE "C") FROM auth."user" AS account
          WHERE account.id = nullif(pg_catalog.current_setting('app.user_id', true), '') AND account."emailVerified"
        ));

      CREATE FUNCTION app.issue_invitation(target_household uuid, recipient_email text, digest text)
        RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
        deadline timestamptz;
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM app.membership
          WHERE household_id = target_household AND user_id = actor_id AND role = 'OWNER'
        ) THEN
          RETURN NULL;
        END IF;
        INSERT INTO app.invitation (household_id, email, code_hash, expires_at)
        VALUES (
          target_household, pg_catalog.lower(pg_catalog.btrim(recipient_email) COLLATE "C"),
          digest, pg_catalog.clock_timestamp() + interval '48 hours'
        )
        ON CONFLICT (household_id, email) DO UPDATE
          SET code_hash = excluded.code_hash,
              expires_at = pg_catalog.clock_timestamp() + interval '48 hours', accepted_at = NULL
        RETURNING expires_at INTO deadline;
        RETURN deadline;
      END;
      $$;

      CREATE FUNCTION app.accept_invitation(digest text) RETURNS uuid
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
        verified_email text;
        offered app.invitation%ROWTYPE;
        accepted_time timestamptz;
      BEGIN
        SELECT pg_catalog.lower(pg_catalog.btrim(account.email) COLLATE "C") INTO verified_email
        FROM auth."user" AS account
        WHERE account.id = actor_id AND account."emailVerified"
        FOR SHARE;
        IF NOT FOUND THEN
          RETURN NULL;
        END IF;

        SELECT * INTO offered FROM app.invitation
        WHERE code_hash = digest AND email = verified_email AND accepted_at IS NULL
        FOR UPDATE;
        accepted_time := pg_catalog.clock_timestamp();
        IF NOT FOUND OR offered.expires_at <= accepted_time THEN
          RETURN NULL;
        END IF;

        INSERT INTO app.membership (household_id, user_id, role)
        VALUES (offered.household_id, actor_id, 'MEMBER')
        ON CONFLICT (household_id, user_id) DO NOTHING;
        IF NOT FOUND THEN
          RETURN NULL;
        END IF;

        UPDATE app.invitation SET accepted_at = accepted_time WHERE code_hash = digest;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Household invitation could not be consumed';
        END IF;
        RETURN offered.household_id;
      END;
      $$;

      REVOKE ALL ON FUNCTION app.issue_invitation(uuid, text, text), app.accept_invitation(text) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.issue_invitation(uuid, text, text), app.accept_invitation(text) TO congelator_runtime;
    `);
  }

  override down(): void {
    this.addSql(`
      DROP FUNCTION app.accept_invitation(text), app.issue_invitation(uuid, text, text);
      DROP TABLE app.invitation;
      DROP POLICY membership_accept_invitation ON app.membership;
      DROP POLICY membership_invitation_actor ON app.membership;
    `);
  }
}
