import { Migration } from '@mikro-orm/migrations';

export class Migration20261201001700 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE FUNCTION app.valid_preference_value(preference_value text) RETURNS boolean
        LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
        RETURN pg_catalog.char_length(preference_value) BETWEEN 1 AND 200
          AND preference_value = pg_catalog.btrim(preference_value)
          AND preference_value ~ '[^[:space:]]';

      CREATE TABLE app.preference (
        household_id uuid NOT NULL REFERENCES app.household(id) ON DELETE CASCADE,
        id uuid NOT NULL,
        owner_id text,
        scope text NOT NULL CHECK (scope IN ('PERSONAL', 'HOUSEHOLD')),
        kind text NOT NULL CHECK (kind = 'HABIT'),
        value text NOT NULL CHECK (app.valid_preference_value(value)),
        provenance text NOT NULL CHECK (provenance IN ('DECLARED', 'INFERRED')),
        PRIMARY KEY (household_id, id),
        FOREIGN KEY (household_id, owner_id) REFERENCES app.membership(household_id, user_id) ON DELETE CASCADE,
        CHECK ((scope = 'PERSONAL') = (owner_id IS NOT NULL))
      );
      CREATE INDEX preference_by_owner ON app.preference (household_id, owner_id) WHERE owner_id IS NOT NULL;

      CREATE TABLE app.preference_proposal (
        household_id uuid NOT NULL,
        user_id text NOT NULL,
        id uuid NOT NULL,
        conversation_id uuid NOT NULL REFERENCES app.assistant_conversation(id) ON DELETE CASCADE,
        session_id text NOT NULL CHECK (session_id <> ''),
        scope text NOT NULL CHECK (scope IN ('PERSONAL', 'HOUSEHOLD')),
        kind text CHECK (kind = 'HABIT'),
        value text CHECK (app.valid_preference_value(value)),
        provenance text CHECK (provenance IN ('DECLARED', 'INFERRED')),
        created_at timestamptz NOT NULL,
        expires_at timestamptz NOT NULL CHECK (expires_at = created_at + interval '5 minutes'),
        state text NOT NULL CHECK (state IN ('PENDING', 'CONFIRMED', 'REJECTED', 'EXPIRED')),
        PRIMARY KEY (household_id, user_id, id),
        FOREIGN KEY (household_id, user_id) REFERENCES app.membership(household_id, user_id) ON DELETE CASCADE,
        CHECK (
          (state = 'PENDING' AND kind IS NOT NULL AND value IS NOT NULL AND provenance IS NOT NULL)
          OR (state <> 'PENDING' AND kind IS NULL AND value IS NULL AND provenance IS NULL)
        )
      );
      CREATE INDEX preference_proposal_by_conversation ON app.preference_proposal (conversation_id, user_id);

      ALTER TABLE app.preference ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.preference FORCE ROW LEVEL SECURITY;
      ALTER TABLE app.preference_proposal ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.preference_proposal FORCE ROW LEVEL SECURITY;
      REVOKE ALL ON app.preference, app.preference_proposal FROM PUBLIC, congelator_runtime;

      CREATE FUNCTION app.preference_membership_role(target_household uuid) RETURNS text
        LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
        SELECT m.role FROM app.membership m
        WHERE m.household_id = target_household AND m.user_id = nullif(pg_catalog.current_setting('app.user_id', true), '');
      $$;

      CREATE POLICY preference_read_member ON app.preference FOR SELECT TO congelator_migrator
        USING (
          app.preference_membership_role(household_id) IS NOT NULL AND
          (scope = 'HOUSEHOLD' OR owner_id = nullif(pg_catalog.current_setting('app.user_id', true), ''))
        );
      CREATE POLICY preference_manage ON app.preference TO congelator_migrator
        USING (
          CASE scope WHEN 'HOUSEHOLD' THEN app.preference_membership_role(household_id) = 'OWNER'
            ELSE app.preference_membership_role(household_id) IS NOT NULL
              AND owner_id = nullif(pg_catalog.current_setting('app.user_id', true), '') END
        )
        WITH CHECK (
          CASE scope WHEN 'HOUSEHOLD' THEN app.preference_membership_role(household_id) = 'OWNER'
            ELSE app.preference_membership_role(household_id) IS NOT NULL
              AND owner_id = nullif(pg_catalog.current_setting('app.user_id', true), '') END
        );
      CREATE POLICY preference_proposal_actor ON app.preference_proposal TO congelator_migrator
        USING (
          app.preference_membership_role(household_id) IS NOT NULL
          AND user_id = nullif(pg_catalog.current_setting('app.user_id', true), '')
        )
        WITH CHECK (
          app.preference_membership_role(household_id) IS NOT NULL
          AND user_id = nullif(pg_catalog.current_setting('app.user_id', true), '')
        );

      CREATE FUNCTION app.begin_preference_operation(target_household uuid) RETURNS text
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      BEGIN
        IF target_household IS NULL OR nullif(pg_catalog.current_setting('app.user_id', true), '') IS NULL THEN
          RETURN NULL;
        END IF;
        PERFORM app.lock_household_lifecycle(target_household);
        RETURN app.preference_membership_role(target_household);
      END $$;

      CREATE FUNCTION app.preference_json(entry app.preference) RETURNS jsonb
        LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
        RETURN pg_catalog.jsonb_build_object('id', entry.id, 'scope', entry.scope, 'kind', entry.kind,
          'value', entry.value, 'provenance', entry.provenance);

      CREATE FUNCTION app.list_preferences(target_household uuid) RETURNS jsonb
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      BEGIN
        IF app.begin_preference_operation(target_household) IS NULL THEN RETURN NULL; END IF;
        RETURN (SELECT coalesce(pg_catalog.jsonb_agg(app.preference_json(p) ORDER BY p.id), '[]'::jsonb)
          FROM app.preference p WHERE p.household_id = target_household);
      END $$;

      CREATE FUNCTION app.stage_preference(
        target_household uuid, target_conversation uuid, target_session text, proposal_id uuid,
        proposed_scope text, proposed_kind text, proposed_value text, proposed_provenance text
      ) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
        actor_role text := app.begin_preference_operation(target_household);
        staged_at timestamptz := pg_catalog.clock_timestamp();
      BEGIN
        IF actor_role IS NULL OR target_session IS NULL OR target_session = '' OR proposal_id IS NULL
          OR proposed_scope IS NULL OR proposed_scope NOT IN ('PERSONAL', 'HOUSEHOLD')
          OR (proposed_scope = 'HOUSEHOLD' AND actor_role <> 'OWNER')
          OR proposed_kind IS DISTINCT FROM 'HABIT'
          OR app.valid_preference_value(proposed_value) IS DISTINCT FROM true
          OR proposed_provenance IS NULL OR proposed_provenance NOT IN ('DECLARED', 'INFERRED')
          OR NOT EXISTS (SELECT 1 FROM app.assistant_conversation c
            WHERE (c.household_id, c.user_id, c.id) = (target_household, actor_id, target_conversation)) THEN
          RETURN false;
        END IF;

        UPDATE app.preference_proposal p SET state = 'EXPIRED', kind = NULL, value = NULL, provenance = NULL
          WHERE (p.household_id, p.user_id) = (target_household, actor_id)
            AND p.state = 'PENDING' AND p.expires_at <= staged_at;
        INSERT INTO app.preference_proposal (
          household_id, user_id, id, conversation_id, session_id, scope, kind, value, provenance, created_at, expires_at, state
        ) VALUES (
          target_household, actor_id, proposal_id, target_conversation, target_session, proposed_scope,
          proposed_kind, proposed_value, proposed_provenance, staged_at, staged_at + interval '5 minutes', 'PENDING'
        ) ON CONFLICT (household_id, user_id, id) DO NOTHING;
        IF FOUND THEN RETURN true; END IF;
        RETURN EXISTS (
          SELECT 1 FROM app.preference_proposal p
          WHERE (p.household_id, p.user_id, p.id, p.conversation_id, p.session_id, p.scope, p.kind, p.value, p.provenance, p.state)
            = (target_household, actor_id, proposal_id, target_conversation, target_session,
              proposed_scope, proposed_kind, proposed_value, proposed_provenance, 'PENDING')
        );
      END $$;

      CREATE FUNCTION app.decide_preference(
        target_household uuid, target_conversation uuid, target_session text, proposal_id uuid, accepted boolean
      ) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
        actor_role text := app.begin_preference_operation(target_household);
        proposal app.preference_proposal%ROWTYPE;
        decision text;
      BEGIN
        IF actor_role IS NULL OR accepted IS NULL THEN RETURN 'UNAVAILABLE'; END IF;
        SELECT * INTO proposal FROM app.preference_proposal p
          WHERE (p.household_id, p.user_id, p.id, p.conversation_id, p.session_id)
            = (target_household, actor_id, proposal_id, target_conversation, target_session);
        IF NOT FOUND THEN RETURN 'UNAVAILABLE'; END IF;

        decision := CASE WHEN accepted THEN 'CONFIRMED' ELSE 'REJECTED' END;
        IF proposal.state = decision OR proposal.state = 'EXPIRED' THEN RETURN proposal.state; END IF;
        IF proposal.state <> 'PENDING' THEN RETURN 'UNAVAILABLE'; END IF;
        IF proposal.expires_at <= pg_catalog.clock_timestamp() THEN
          decision := 'EXPIRED';
        ELSIF accepted THEN
          IF proposal.scope = 'HOUSEHOLD' AND actor_role <> 'OWNER' THEN RETURN 'UNAVAILABLE'; END IF;
          INSERT INTO app.preference (household_id, id, owner_id, scope, kind, value, provenance)
            VALUES (target_household, proposal.id, CASE WHEN proposal.scope = 'PERSONAL' THEN actor_id END,
              proposal.scope, proposal.kind, proposal.value, proposal.provenance)
            ON CONFLICT (household_id, id) DO NOTHING;
          IF NOT FOUND THEN RETURN 'UNAVAILABLE'; END IF;
        END IF;

        UPDATE app.preference_proposal p SET state = decision, kind = NULL, value = NULL, provenance = NULL
          WHERE (p.household_id, p.user_id, p.id) = (target_household, actor_id, proposal_id);
        RETURN decision;
      END $$;

      CREATE FUNCTION app.update_preference(target_household uuid, preference_id uuid, revised_value text) RETURNS jsonb
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        changed jsonb;
      BEGIN
        IF app.begin_preference_operation(target_household) IS NULL
          OR app.valid_preference_value(revised_value) IS DISTINCT FROM true THEN RETURN NULL; END IF;
        UPDATE app.preference p SET value = revised_value
          WHERE (p.household_id, p.id) = (target_household, preference_id)
          RETURNING app.preference_json(p) INTO changed;
        RETURN changed;
      END $$;

      CREATE FUNCTION app.delete_preference(target_household uuid, preference_id uuid) RETURNS boolean
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      BEGIN
        IF app.begin_preference_operation(target_household) IS NULL THEN RETURN false; END IF;
        DELETE FROM app.preference p WHERE (p.household_id, p.id) = (target_household, preference_id);
        RETURN FOUND;
      END $$;

      REVOKE ALL ON FUNCTION app.valid_preference_value(text), app.preference_membership_role(uuid),
        app.begin_preference_operation(uuid), app.preference_json(app.preference), app.list_preferences(uuid),
        app.stage_preference(uuid, uuid, text, uuid, text, text, text, text),
        app.decide_preference(uuid, uuid, text, uuid, boolean), app.update_preference(uuid, uuid, text),
        app.delete_preference(uuid, uuid) FROM PUBLIC, congelator_runtime;
      GRANT EXECUTE ON FUNCTION app.list_preferences(uuid), app.stage_preference(uuid, uuid, text, uuid, text, text, text, text),
        app.decide_preference(uuid, uuid, text, uuid, boolean), app.update_preference(uuid, uuid, text),
        app.delete_preference(uuid, uuid) TO congelator_runtime;
    `);
  }

  override down(): void {
    this.addSql(`
      DROP FUNCTION app.delete_preference(uuid, uuid), app.update_preference(uuid, uuid, text),
        app.decide_preference(uuid, uuid, text, uuid, boolean), app.stage_preference(uuid, uuid, text, uuid, text, text, text, text),
        app.list_preferences(uuid), app.preference_json(app.preference), app.begin_preference_operation(uuid);
      DROP TABLE app.preference_proposal, app.preference;
      DROP FUNCTION app.preference_membership_role(uuid), app.valid_preference_value(text);
    `);
  }
}
