import { Migration } from '@mikro-orm/migrations';

export class Migration20261201000200 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE TABLE app.household_deletion_confirmation (
        household_id uuid PRIMARY KEY REFERENCES app.household(id),
        owner_id text NOT NULL REFERENCES auth."user"(id),
        code_hash text NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
        expires_at timestamptz NOT NULL
      );
      ALTER TABLE app.household_deletion_confirmation ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.household_deletion_confirmation FORCE ROW LEVEL SECURITY;
      REVOKE ALL ON app.household_deletion_confirmation FROM PUBLIC, congelator_runtime;

      CREATE POLICY confirmation_lifecycle ON app.household_deletion_confirmation TO congelator_migrator
        USING (household_id::text = pg_catalog.current_setting('app.lifecycle_household', true));
      CREATE POLICY household_lifecycle_read ON app.household FOR SELECT TO congelator_migrator
        USING (id::text = pg_catalog.current_setting('app.lifecycle_household', true));
      CREATE POLICY household_lifecycle_delete ON app.household FOR DELETE TO congelator_migrator
        USING (
          id::text = pg_catalog.current_setting('app.lifecycle_household', true)
          AND pg_catalog.current_setting('app.lifecycle_deleting', true) = 'true'
        );
      CREATE POLICY membership_lifecycle_read ON app.membership FOR SELECT TO congelator_migrator
        USING (
          household_id::text = pg_catalog.current_setting('app.lifecycle_household', true)
          AND (
            pg_catalog.current_setting('app.lifecycle_deleting', true) = 'true'
            OR user_id = pg_catalog.current_setting('app.lifecycle_member', true)
          )
        );
      CREATE POLICY membership_lifecycle_delete ON app.membership FOR DELETE TO congelator_migrator
        USING (
          household_id::text = pg_catalog.current_setting('app.lifecycle_household', true)
          AND (
            pg_catalog.current_setting('app.lifecycle_deleting', true) = 'true'
            OR (role = 'MEMBER' AND user_id = pg_catalog.current_setting('app.lifecycle_member', true))
          )
        );
      CREATE POLICY invitation_lifecycle_read ON app.invitation FOR SELECT TO congelator_migrator
        USING (
          household_id::text = pg_catalog.current_setting('app.lifecycle_household', true)
          AND (
            pg_catalog.current_setting('app.lifecycle_deleting', true) = 'true'
            OR (accepted_at IS NULL AND email = pg_catalog.current_setting('app.lifecycle_email', true))
          )
        );
      CREATE POLICY invitation_lifecycle_delete ON app.invitation FOR DELETE TO congelator_migrator
        USING (
          household_id::text = pg_catalog.current_setting('app.lifecycle_household', true)
          AND (
            pg_catalog.current_setting('app.lifecycle_deleting', true) = 'true'
            OR (accepted_at IS NULL AND email = pg_catalog.current_setting('app.lifecycle_email', true))
          )
        );

      CREATE FUNCTION app.set_household_lifecycle_scope(
        target_household uuid, target_member text DEFAULT '', target_email text DEFAULT '', deleting boolean DEFAULT false
      ) RETURNS void LANGUAGE plpgsql
      SET search_path = pg_catalog, pg_temp
      AS $$
      BEGIN
        PERFORM pg_catalog.set_config('app.lifecycle_household', coalesce(target_household::text, ''), true);
        PERFORM pg_catalog.set_config('app.lifecycle_member', coalesce(target_member, ''), true);
        PERFORM pg_catalog.set_config('app.lifecycle_email', coalesce(target_email, ''), true);
        PERFORM pg_catalog.set_config('app.lifecycle_deleting', deleting::text, true);
      END;
      $$;
      CREATE FUNCTION app.lock_household_lifecycle(target_household uuid) RETURNS void
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
      AS $$
      BEGIN
        -- Revocation has to see rows created by operations that committed while this lock was held.
        IF pg_catalog.current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
          RAISE EXCEPTION 'Household lifecycle requires a fresh transaction snapshot' USING ERRCODE = '40001';
        END IF;
        PERFORM pg_catalog.pg_advisory_xact_lock(app.household_management_lock_key(target_household));
      END;
      $$;
      REVOKE ALL ON FUNCTION app.set_household_lifecycle_scope(uuid, text, text, boolean),
        app.lock_household_lifecycle(uuid) FROM PUBLIC;

      CREATE FUNCTION app.end_household_membership(target_household uuid, member_id text) RETURNS text
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
        target_member text := coalesce(member_id, actor_id);
        actor_role text;
        target_email text;
        ended boolean;
      BEGIN
        IF actor_id IS NULL OR target_household IS NULL OR member_id = actor_id THEN
          RETURN 'unavailable';
        END IF;
        PERFORM app.lock_household_lifecycle(target_household);
        SELECT role INTO actor_role FROM app.membership
        WHERE household_id = target_household AND user_id = actor_id;
        IF NOT FOUND OR (member_id IS NOT NULL AND actor_role <> 'OWNER') THEN
          RETURN 'unavailable';
        END IF;
        IF member_id IS NULL AND actor_role = 'OWNER' THEN
          RETURN 'transfer_required';
        END IF;

        PERFORM app.set_household_lifecycle_scope(target_household, target_member);
        DELETE FROM app.membership
        WHERE household_id = target_household AND user_id = target_member AND role = 'MEMBER';
        ended := FOUND;
        IF ended THEN
          SELECT pg_catalog.lower(pg_catalog.btrim(email) COLLATE "C") INTO target_email
          FROM auth."user" WHERE id = target_member FOR SHARE;
          PERFORM app.set_household_lifecycle_scope(target_household, target_member, target_email);
          DELETE FROM app.invitation
          WHERE household_id = target_household AND email = target_email AND accepted_at IS NULL;
        END IF;
        PERFORM app.set_household_lifecycle_scope(NULL);
        RETURN CASE WHEN ended THEN 'ended' ELSE 'unavailable' END;
      END;
      $$;

      CREATE FUNCTION app.prepare_household_deletion(target_household uuid, digest text)
        RETURNS TABLE(name text, expires_at timestamptz)
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
      BEGIN
        PERFORM app.lock_household_lifecycle(target_household);
        IF NOT EXISTS (
          SELECT 1 FROM app.membership WHERE household_id = target_household AND user_id = actor_id AND role = 'OWNER'
        ) THEN
          RETURN;
        END IF;

        PERFORM app.set_household_lifecycle_scope(target_household);
        SELECT household.name INTO name FROM app.household WHERE id = target_household;
        expires_at := pg_catalog.clock_timestamp() + interval '5 minutes';
        INSERT INTO app.household_deletion_confirmation (household_id, owner_id, code_hash, expires_at)
        VALUES (target_household, actor_id, digest, expires_at)
        ON CONFLICT (household_id) DO UPDATE
          SET owner_id = excluded.owner_id, code_hash = excluded.code_hash, expires_at = excluded.expires_at;
        PERFORM app.set_household_lifecycle_scope(NULL);
        RETURN NEXT;
      END;
      $$;

      CREATE FUNCTION app.delete_household(target_household uuid, digest text) RETURNS boolean
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
      BEGIN
        PERFORM app.lock_household_lifecycle(target_household);
        IF NOT EXISTS (
          SELECT 1 FROM app.membership WHERE household_id = target_household AND user_id = actor_id AND role = 'OWNER'
        ) THEN
          RETURN false;
        END IF;

        PERFORM app.set_household_lifecycle_scope(target_household, '', '', true);
        DELETE FROM app.household_deletion_confirmation
        WHERE household_id = target_household AND owner_id = actor_id AND code_hash = digest
          AND expires_at > pg_catalog.clock_timestamp();
        IF NOT FOUND THEN
          PERFORM app.set_household_lifecycle_scope(NULL);
          RETURN false;
        END IF;
        DELETE FROM app.invitation WHERE household_id = target_household;
        DELETE FROM app.membership WHERE household_id = target_household;
        DELETE FROM app.household WHERE id = target_household;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Confirmed household deletion could not be completed';
        END IF;
        PERFORM app.set_household_lifecycle_scope(NULL);
        RETURN true;
      END;
      $$;

      ALTER FUNCTION app.transfer_ownership(uuid, text) RENAME TO transfer_ownership_internal;
      REVOKE ALL ON FUNCTION app.transfer_ownership_internal(uuid, text) FROM PUBLIC, congelator_runtime;
      CREATE FUNCTION app.transfer_ownership(target_household uuid, recipient_id text) RETURNS boolean
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        SET row_security = on
      AS $$
      BEGIN
        PERFORM app.lock_household_lifecycle(target_household);
        IF NOT app.transfer_ownership_internal(target_household, recipient_id) THEN
          RETURN false;
        END IF;
        PERFORM app.set_household_lifecycle_scope(target_household);
        DELETE FROM app.household_deletion_confirmation WHERE household_id = target_household;
        PERFORM app.set_household_lifecycle_scope(NULL);
        RETURN true;
      END;
      $$;

      ALTER FUNCTION app.accept_invitation(text) RENAME TO accept_invitation_before_lifecycle;
      REVOKE ALL ON FUNCTION app.accept_invitation_before_lifecycle(text) FROM PUBLIC, congelator_runtime;
      CREATE FUNCTION app.accept_invitation(digest text) RETURNS uuid
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        SET row_security = on
      AS $$
      DECLARE
        target_household uuid;
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
        verified_email text;
        deadline timestamptz;
        accepted_time timestamptz;
      BEGIN
        -- Discover the scope without locking an invitation or account row.
        SELECT invitation.household_id INTO target_household FROM app.invitation AS invitation
        JOIN auth."user" AS account ON account.id = actor_id AND account."emailVerified"
          AND invitation.email = pg_catalog.lower(pg_catalog.btrim(account.email) COLLATE "C")
        WHERE invitation.code_hash = digest AND invitation.accepted_at IS NULL;
        IF NOT FOUND THEN
          RETURN NULL;
        END IF;
        PERFORM pg_catalog.pg_advisory_xact_lock_shared(app.household_management_lock_key(target_household));

        SELECT pg_catalog.lower(pg_catalog.btrim(account.email) COLLATE "C") INTO verified_email
        FROM auth."user" AS account
        WHERE account.id = actor_id AND account."emailVerified"
        FOR SHARE;
        IF NOT FOUND THEN
          RETURN NULL;
        END IF;

        -- The locked row must still belong to the household whose lifecycle lock we hold.
        SELECT expires_at INTO deadline FROM app.invitation
        WHERE household_id = target_household AND code_hash = digest AND email = verified_email AND accepted_at IS NULL
        FOR UPDATE;
        accepted_time := pg_catalog.clock_timestamp();
        IF NOT FOUND OR deadline <= accepted_time THEN
          RETURN NULL;
        END IF;

        INSERT INTO app.membership (household_id, user_id, role)
        VALUES (target_household, actor_id, 'MEMBER')
        ON CONFLICT (household_id, user_id) DO NOTHING;
        IF NOT FOUND THEN
          RETURN NULL;
        END IF;

        UPDATE app.invitation SET accepted_at = accepted_time
        WHERE household_id = target_household AND code_hash = digest;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Household invitation could not be consumed';
        END IF;
        RETURN target_household;
      END;
      $$;

      REVOKE ALL ON FUNCTION app.end_household_membership(uuid, text),
        app.prepare_household_deletion(uuid, text), app.delete_household(uuid, text),
        app.transfer_ownership(uuid, text), app.accept_invitation(text) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.end_household_membership(uuid, text),
        app.prepare_household_deletion(uuid, text), app.delete_household(uuid, text),
        app.transfer_ownership(uuid, text), app.accept_invitation(text) TO congelator_runtime;
    `);
  }

  override down(): void {
    this.addSql(`
      DROP FUNCTION app.end_household_membership(uuid, text), app.prepare_household_deletion(uuid, text),
        app.delete_household(uuid, text), app.transfer_ownership(uuid, text), app.accept_invitation(text);
      ALTER FUNCTION app.transfer_ownership_internal(uuid, text) RENAME TO transfer_ownership;
      ALTER FUNCTION app.accept_invitation_before_lifecycle(text) RENAME TO accept_invitation;
      GRANT EXECUTE ON FUNCTION app.transfer_ownership(uuid, text), app.accept_invitation(text) TO congelator_runtime;
      DROP FUNCTION app.set_household_lifecycle_scope(uuid, text, text, boolean), app.lock_household_lifecycle(uuid);
      DROP POLICY invitation_lifecycle_delete ON app.invitation;
      DROP POLICY invitation_lifecycle_read ON app.invitation;
      DROP POLICY membership_lifecycle_delete ON app.membership;
      DROP POLICY membership_lifecycle_read ON app.membership;
      DROP POLICY household_lifecycle_delete ON app.household;
      DROP POLICY household_lifecycle_read ON app.household;
      DROP TABLE app.household_deletion_confirmation;
    `);
  }
}
