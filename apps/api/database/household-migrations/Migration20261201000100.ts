import { Migration } from '@mikro-orm/migrations';

export class Migration20261201000100 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE POLICY membership_read_transfer_recipient ON app.membership FOR SELECT TO congelator_migrator
        USING (
          household_id::text = pg_catalog.current_setting('app.transfer_household', true)
          AND user_id = pg_catalog.current_setting('app.transfer_recipient', true)
        );
      -- SELECT FOR SHARE requires an UPDATE policy. This policy allows locking only.
      CREATE POLICY membership_lock_invitation_owner ON app.membership FOR UPDATE TO congelator_migrator
        USING (role = 'OWNER' AND user_id = nullif(pg_catalog.current_setting('app.user_id', true), ''))
        WITH CHECK (false);
      CREATE POLICY membership_transfer_roles ON app.membership FOR UPDATE TO congelator_migrator
        USING (
          household_id::text = pg_catalog.current_setting('app.transfer_household', true)
          AND (
            (role = 'OWNER' AND user_id = nullif(pg_catalog.current_setting('app.user_id', true), ''))
            OR (role = 'MEMBER' AND user_id = pg_catalog.current_setting('app.transfer_recipient', true))
          )
        )
        WITH CHECK (
          household_id::text = pg_catalog.current_setting('app.transfer_household', true)
          AND (
            (role = 'MEMBER' AND user_id = nullif(pg_catalog.current_setting('app.user_id', true), ''))
            OR (role = 'OWNER' AND user_id = pg_catalog.current_setting('app.transfer_recipient', true))
          )
        );

      CREATE FUNCTION app.household_management_lock_key(target_household uuid) RETURNS bigint
        LANGUAGE sql IMMUTABLE STRICT
        RETURN pg_catalog.hashtextextended('app.household.management:' || target_household::text, 0);
      REVOKE ALL ON FUNCTION app.household_management_lock_key(uuid) FROM PUBLIC;

      CREATE FUNCTION app.transfer_ownership(target_household uuid, recipient_id text) RETURNS boolean
        LANGUAGE plpgsql VOLATILE SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
        recipient_is_member boolean;
      BEGIN
        IF actor_id IS NULL OR target_household IS NULL OR recipient_id IS NULL OR actor_id = recipient_id THEN
          RETURN false;
        END IF;

        -- Transfer is exclusive. Invitation issuance holds a shared lock on the same household.
        PERFORM pg_catalog.pg_advisory_xact_lock(app.household_management_lock_key(target_household));
        IF NOT EXISTS (
          SELECT 1 FROM app.membership
          WHERE household_id = target_household AND user_id = actor_id AND role = 'OWNER'
        ) THEN
          RETURN false;
        END IF;

        -- Open a transaction-local RLS context for the intended recipient only.
        PERFORM pg_catalog.set_config('app.transfer_household', target_household::text, true);
        PERFORM pg_catalog.set_config('app.transfer_recipient', recipient_id, true);
        SELECT EXISTS (
          SELECT 1 FROM app.membership
          WHERE household_id = target_household AND user_id = recipient_id AND role = 'MEMBER'
        ) INTO recipient_is_member;

        IF recipient_is_member THEN
          -- Free the slot in the partial unique index before claiming it for the recipient.
          UPDATE app.membership SET role = 'MEMBER'
          WHERE household_id = target_household AND user_id = actor_id AND role = 'OWNER';
          IF NOT FOUND THEN
            RAISE EXCEPTION 'Ownership transfer could not demote the owner';
          END IF;
          UPDATE app.membership SET role = 'OWNER'
          WHERE household_id = target_household AND user_id = recipient_id AND role = 'MEMBER';
          IF NOT FOUND THEN
            RAISE EXCEPTION 'Ownership transfer could not promote the recipient';
          END IF;
        END IF;

        -- Successful statements clear the scope. Errors abort the statement and undo its local settings.
        PERFORM pg_catalog.set_config('app.transfer_household', '', true);
        PERFORM pg_catalog.set_config('app.transfer_recipient', '', true);
        RETURN recipient_is_member;
      END;
      $$;
      REVOKE ALL ON FUNCTION app.transfer_ownership(uuid, text) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.transfer_ownership(uuid, text) TO congelator_runtime;

      ALTER FUNCTION app.issue_invitation(uuid, text, text) RENAME TO issue_invitation_internal;
      REVOKE ALL ON FUNCTION app.issue_invitation_internal(uuid, text, text) FROM PUBLIC, congelator_runtime;
      CREATE FUNCTION app.issue_invitation(target_household uuid, recipient_email text, digest text)
        RETURNS timestamptz LANGUAGE plpgsql VOLATILE SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
      BEGIN
        PERFORM pg_catalog.pg_advisory_xact_lock_shared(app.household_management_lock_key(target_household));
        -- Lock the membership row so that a stale transaction snapshot cannot still authorize issuance.
        PERFORM 1 FROM app.membership
        WHERE household_id = target_household AND user_id = actor_id AND role = 'OWNER'
        FOR SHARE;
        IF NOT FOUND THEN
          RETURN NULL;
        END IF;
        RETURN app.issue_invitation_internal(target_household, recipient_email, digest);
      END;
      $$;
      REVOKE ALL ON FUNCTION app.issue_invitation(uuid, text, text) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.issue_invitation(uuid, text, text) TO congelator_runtime;
    `);
  }

  override down(): void {
    this.addSql(`
      DROP FUNCTION app.transfer_ownership(uuid, text), app.issue_invitation(uuid, text, text);
      DROP FUNCTION app.household_management_lock_key(uuid);
      ALTER FUNCTION app.issue_invitation_internal(uuid, text, text) RENAME TO issue_invitation;
      GRANT EXECUTE ON FUNCTION app.issue_invitation(uuid, text, text) TO congelator_runtime;
      DROP POLICY membership_transfer_roles ON app.membership;
      DROP POLICY membership_lock_invitation_owner ON app.membership;
      DROP POLICY membership_read_transfer_recipient ON app.membership;
    `);
  }
}
