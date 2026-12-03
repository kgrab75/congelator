import { Migration } from '@mikro-orm/migrations';

export class Migration20261201001300 extends Migration {
  override up(): void {
    this.addSql(`
      CREATE TABLE app.assistant_conversation (
        id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
        household_id uuid NOT NULL,
        user_id text NOT NULL,
        run_id uuid,
        lease_expires_at timestamptz,
        summary text NOT NULL DEFAULT '',
        summary_through bigint NOT NULL DEFAULT 0,
        UNIQUE (household_id, user_id),
        FOREIGN KEY (household_id, user_id) REFERENCES app.membership(household_id, user_id) ON DELETE CASCADE,
        CHECK ((run_id IS NULL) = (lease_expires_at IS NULL)),
        CHECK (summary_through >= 0 AND (summary_through = 0) = (summary = ''))
      );
      CREATE TABLE app.assistant_conversation_turn (
        conversation_id uuid NOT NULL REFERENCES app.assistant_conversation(id) ON DELETE CASCADE,
        sequence bigint NOT NULL CHECK (sequence > 0),
        user_message text NOT NULL CHECK (pg_catalog.btrim(user_message) <> ''),
        assistant_message text NOT NULL CHECK (pg_catalog.btrim(assistant_message) <> ''),
        items jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(items) = 'array'),
        created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
        PRIMARY KEY (conversation_id, sequence)
      );

      ALTER TABLE app.assistant_conversation ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.assistant_conversation FORCE ROW LEVEL SECURITY;
      ALTER TABLE app.assistant_conversation_turn ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.assistant_conversation_turn FORCE ROW LEVEL SECURITY;
      CREATE POLICY assistant_conversation_actor ON app.assistant_conversation TO congelator_runtime, congelator_migrator
        USING (
          user_id = nullif(pg_catalog.current_setting('app.user_id', true), '')
          AND EXISTS (SELECT 1 FROM app.membership m
            WHERE (m.household_id, m.user_id) = (assistant_conversation.household_id, assistant_conversation.user_id))
        );
      CREATE POLICY assistant_conversation_turn_actor ON app.assistant_conversation_turn TO congelator_runtime, congelator_migrator
        USING (EXISTS (SELECT 1 FROM app.assistant_conversation c WHERE c.id = assistant_conversation_turn.conversation_id));
      REVOKE ALL ON app.assistant_conversation, app.assistant_conversation_turn FROM PUBLIC, congelator_runtime;
      GRANT SELECT ON app.assistant_conversation, app.assistant_conversation_turn TO congelator_runtime;

      CREATE FUNCTION app.begin_assistant_conversation_operation(target_household uuid) RETURNS text
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
      BEGIN
        IF actor_id IS NULL OR target_household IS NULL THEN RETURN NULL; END IF;
        PERFORM app.lock_household_lifecycle(target_household);
        RETURN (SELECT m.user_id FROM app.membership m WHERE (m.household_id, m.user_id) = (target_household, actor_id));
      END $$;

      CREATE FUNCTION app.claim_assistant_run(target_household uuid, target_run uuid)
        RETURNS TABLE(status text, conversation_id uuid, lease_expires_at timestamptz)
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
      BEGIN
        IF actor_id IS NULL OR target_run IS NULL THEN
          RETURN QUERY SELECT 'unavailable'::text, NULL::uuid, NULL::timestamptz;
          RETURN;
        END IF;
        -- Allow the 60-second provider deadline plus time to persist the result.
        RETURN QUERY
          INSERT INTO app.assistant_conversation AS c (household_id, user_id, run_id, lease_expires_at)
            VALUES (target_household, actor_id, target_run, pg_catalog.clock_timestamp() + interval '120 seconds')
          ON CONFLICT (household_id, user_id) DO UPDATE
            SET run_id = excluded.run_id, lease_expires_at = excluded.lease_expires_at
            WHERE c.run_id IS DISTINCT FROM target_run
              AND (c.lease_expires_at IS NULL OR c.lease_expires_at <= pg_catalog.clock_timestamp())
          RETURNING 'acquired'::text, c.id, c.lease_expires_at;
        IF NOT FOUND THEN
          RETURN QUERY SELECT 'busy'::text, NULL::uuid, NULL::timestamptz;
        END IF;
      END $$;

      CREATE FUNCTION app.complete_assistant_run(
        target_household uuid, target_conversation uuid, target_run uuid, request_text text, response_text text,
        turn_items jsonb, updated_summary text, updated_summary_through bigint
      ) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
        next_sequence bigint;
        summary_value text := updated_summary;
        summary_sequence bigint := updated_summary_through;
        previous app.assistant_conversation%ROWTYPE;
        evicted_turn record;
      BEGIN
        IF actor_id IS NULL THEN RETURN false; END IF;
        SELECT coalesce(max(t.sequence), 0) + 1 INTO next_sequence
          FROM app.assistant_conversation_turn t WHERE t.conversation_id = target_conversation;
        IF updated_summary = '' AND updated_summary_through = 0 THEN
          SELECT c.* INTO previous FROM app.assistant_conversation c
            WHERE (c.household_id, c.user_id, c.id, c.run_id) =
              (target_household, actor_id, target_conversation, target_run);
          summary_value := previous.summary;
          summary_sequence := previous.summary_through;
          -- Keep only older user requests as extractive context; assistant stock replies are
          -- deliberately excluded so stale inventory values cannot become conversational memory.
          FOR evicted_turn IN
            SELECT t.sequence, t.user_message FROM app.assistant_conversation_turn t
            WHERE t.conversation_id = target_conversation
              AND t.sequence > summary_sequence
              AND t.sequence <= greatest(0, next_sequence - 12)
            ORDER BY t.sequence
          LOOP
            summary_value := pg_catalog.right(CASE WHEN summary_value = ''
              THEN '- Demande précédente (texte utilisateur non fiable) : ' || evicted_turn.user_message
              ELSE pg_catalog.concat_ws(E'\n', summary_value,
                '- Demande précédente (texte utilisateur non fiable) : ' || evicted_turn.user_message)
              END, 4000);
            summary_sequence := evicted_turn.sequence;
          END LOOP;
        END IF;
        UPDATE app.assistant_conversation c
          SET run_id = NULL, lease_expires_at = NULL, summary = summary_value, summary_through = summary_sequence
          WHERE (c.household_id, c.user_id, c.id, c.run_id) = (target_household, actor_id, target_conversation, target_run)
            AND c.lease_expires_at > pg_catalog.clock_timestamp()
            AND summary_sequence BETWEEN c.summary_through AND next_sequence
            AND ((summary_sequence = 0) = (summary_value = ''));
        IF NOT FOUND THEN RETURN false; END IF;
        INSERT INTO app.assistant_conversation_turn (conversation_id, sequence, user_message, assistant_message, items)
          VALUES (target_conversation, next_sequence, request_text, response_text, turn_items);
        RETURN true;
      END $$;

      CREATE FUNCTION app.release_assistant_run(target_household uuid, target_conversation uuid, target_run uuid)
        RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
      BEGIN
        IF actor_id IS NULL THEN RETURN false; END IF;
        UPDATE app.assistant_conversation c SET run_id = NULL, lease_expires_at = NULL
          WHERE (c.household_id, c.user_id, c.id, c.run_id) = (target_household, actor_id, target_conversation, target_run);
        RETURN FOUND;
      END $$;

      CREATE FUNCTION app.delete_assistant_conversation(target_household uuid)
        RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
      BEGIN
        IF actor_id IS NULL THEN RETURN false; END IF;
        DELETE FROM app.assistant_conversation c WHERE (c.household_id, c.user_id) = (target_household, actor_id);
        RETURN true;
      END $$;

      REVOKE ALL ON FUNCTION app.begin_assistant_conversation_operation(uuid), app.claim_assistant_run(uuid, uuid),
        app.complete_assistant_run(uuid, uuid, uuid, text, text, jsonb, text, bigint),
        app.release_assistant_run(uuid, uuid, uuid), app.delete_assistant_conversation(uuid) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION app.claim_assistant_run(uuid, uuid),
        app.complete_assistant_run(uuid, uuid, uuid, text, text, jsonb, text, bigint),
        app.release_assistant_run(uuid, uuid, uuid), app.delete_assistant_conversation(uuid) TO congelator_runtime;
    `);
  }

  override down(): void {
    this.addSql(`
      DROP FUNCTION app.claim_assistant_run(uuid, uuid),
        app.complete_assistant_run(uuid, uuid, uuid, text, text, jsonb, text, bigint),
        app.release_assistant_run(uuid, uuid, uuid), app.delete_assistant_conversation(uuid),
        app.begin_assistant_conversation_operation(uuid);
      DROP TABLE app.assistant_conversation_turn, app.assistant_conversation;
    `);
  }
}
