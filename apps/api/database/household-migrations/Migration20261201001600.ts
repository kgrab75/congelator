import { Migration } from '@mikro-orm/migrations';

export class Migration20261201001600 extends Migration {
  override up(): void {
    this.addSql(`
      ALTER TABLE app.assistant_request_journal
        ADD COLUMN stream_session_id text,
        ADD COLUMN stream_events jsonb,
        ADD COLUMN stream_expires_at timestamptz,
        ADD COLUMN stream_terminal jsonb,
        ADD COLUMN stream_discarded boolean NOT NULL DEFAULT false,
        ADD CONSTRAINT assistant_request_stream_fields CHECK (
          (stream_session_id IS NULL) = (stream_events IS NULL)
          AND (stream_session_id IS NULL) = (stream_expires_at IS NULL)
          AND (NOT stream_discarded OR stream_session_id IS NOT NULL)
          AND (stream_terminal IS NULL OR (
            stream_session_id IS NOT NULL AND pg_catalog.jsonb_typeof(stream_terminal) = 'object'
            AND stream_terminal->>'type' IN ('completed', 'error')
          ))
          AND (stream_events IS NULL OR (
            pg_catalog.jsonb_typeof(stream_events) = 'array'
            AND pg_catalog.jsonb_array_length(stream_events) <= 128
            AND pg_catalog.octet_length(stream_events::text) <= 65536
          ))
        );

      CREATE OR REPLACE FUNCTION app.assistant_recovery_for_attempt(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid
      ) RETURNS SETOF app.assistant_request_journal
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
      BEGIN
        IF actor_id IS NULL THEN RETURN; END IF;
        RETURN QUERY SELECT j.* FROM app.assistant_request_journal j JOIN app.assistant_conversation c ON c.id = j.conversation_id
          WHERE (c.household_id, c.user_id, c.id, c.run_id) = (target_household, actor_id, target_conversation, target_attempt)
            AND (j.user_id, j.request_id, j.attempt_id) = (actor_id, target_request, target_attempt)
            AND c.lease_expires_at > pg_catalog.clock_timestamp() AND j.final_answer IS NULL AND NOT j.stream_discarded;
      END $$;

      ALTER TABLE app.assistant_conversation_turn
        ADD COLUMN request_id uuid,
        ADD CONSTRAINT assistant_conversation_turn_request UNIQUE (conversation_id, request_id);

      -- Recovery inserts the turn and then updates the journal while holding
      -- the same household lifecycle lock. Bind the new turn in that transaction.
      CREATE FUNCTION app.link_assistant_stream_turn() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      BEGIN
        UPDATE app.assistant_conversation_turn t SET request_id = NEW.request_id
          WHERE t.conversation_id = NEW.conversation_id AND t.request_id IS NULL
            AND t.sequence = (SELECT max(last_turn.sequence) FROM app.assistant_conversation_turn last_turn
              WHERE last_turn.conversation_id = NEW.conversation_id);
        IF NOT FOUND THEN RAISE EXCEPTION 'Missing assistant stream turn'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER assistant_stream_turn_identity AFTER UPDATE OF final_answer ON app.assistant_request_journal
        FOR EACH ROW WHEN (OLD.final_answer IS NULL AND NEW.final_answer IS NOT NULL AND NEW.stream_session_id IS NOT NULL)
        EXECUTE FUNCTION app.link_assistant_stream_turn();

      CREATE FUNCTION app.start_assistant_stream(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid, target_session text, request_text text
      ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
        entry app.assistant_request_journal%ROWTYPE;
        claim jsonb;
      BEGIN
        IF actor_id IS NULL OR target_session IS NULL OR request_text IS NULL THEN
          RETURN '{"status":"unavailable"}'::jsonb;
        END IF;
        SELECT j.* INTO entry FROM app.assistant_request_journal j JOIN app.assistant_conversation c ON c.id = j.conversation_id
          WHERE (c.household_id, c.id, j.user_id, j.request_id) = (target_household, target_conversation, actor_id, target_request);
        IF FOUND THEN
          IF entry.stream_discarded OR (entry.stream_session_id IS NOT NULL AND entry.stream_session_id <> target_session) THEN
            RETURN '{"status":"unavailable"}'::jsonb;
          END IF;
          IF entry.stream_session_id IS NULL OR entry.request_hash <> pg_catalog.sha256(pg_catalog.convert_to(request_text, 'UTF8')) THEN
            RETURN '{"status":"conflict"}'::jsonb;
          END IF;
          RETURN '{"status":"existing"}'::jsonb;
        END IF;
        claim := app.claim_assistant_recovery(target_household, target_conversation, target_request, target_attempt, request_text);
        IF claim->>'status' = 'acquired' THEN
          UPDATE app.assistant_request_journal j
            SET stream_session_id = target_session, stream_events = '[]'::jsonb,
              stream_expires_at = pg_catalog.clock_timestamp() + interval '120 seconds'
            WHERE (j.user_id, j.request_id, j.conversation_id, j.attempt_id) = (actor_id, target_request, target_conversation, target_attempt);
        END IF;
        RETURN claim;
      END $$;

      -- Callers hold the journal row lock. Once a terminal event is visible, it
      -- stays at that ordinal even when an explicit resume supplies a result.
      CREATE FUNCTION app.settle_assistant_stream(entry app.assistant_request_journal, failure_code text)
        RETURNS app.assistant_request_journal LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        terminal_type text := entry.stream_terminal->>'type';
        stop_code text := CASE WHEN entry.stream_expires_at <= pg_catalog.clock_timestamp() THEN 'interrupted' ELSE failure_code END;
        answer text := COALESCE(entry.final_answer, CASE WHEN stop_code IS NOT NULL OR terminal_type = 'error' THEN entry.receipt END);
        terminal jsonb;
      BEGIN
        IF entry.stream_session_id IS NULL OR terminal_type = 'completed' THEN RETURN entry; END IF;
        IF answer IS NOT NULL THEN
          terminal := pg_catalog.jsonb_build_object('type', 'completed', 'payload', pg_catalog.jsonb_build_object('message', answer));
        ELSIF stop_code IS NOT NULL AND entry.stream_terminal IS NULL THEN
          terminal := pg_catalog.jsonb_build_object('type', 'error', 'payload', pg_catalog.jsonb_build_object('code', stop_code));
        ELSE
          RETURN entry;
        END IF;
        UPDATE app.assistant_request_journal j SET stream_terminal = terminal,
          stream_events = CASE WHEN entry.stream_terminal IS NULL THEN entry.stream_events
            ELSE entry.stream_events || pg_catalog.jsonb_build_array(entry.stream_terminal) END
          WHERE (j.user_id, j.request_id) = (entry.user_id, entry.request_id) RETURNING j.* INTO entry;
        RETURN entry;
      END $$;

      CREATE FUNCTION app.claim_assistant_request(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid, target_session text, request_text text
      ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
        entry app.assistant_request_journal%ROWTYPE;
        claim jsonb;
      BEGIN
        IF actor_id IS NULL OR target_session IS NULL THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;
        SELECT j.* INTO entry FROM app.assistant_request_journal j JOIN app.assistant_conversation c ON c.id = j.conversation_id
          WHERE (c.household_id, c.id, j.user_id, j.request_id) = (target_household, target_conversation, actor_id, target_request)
          FOR UPDATE OF j;
        IF entry.stream_session_id IS NULL THEN
          RETURN app.claim_assistant_recovery(target_household, target_conversation, target_request, target_attempt, request_text);
        END IF;
        IF entry.stream_discarded OR entry.stream_session_id <> target_session THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;
        IF request_text IS NOT NULL THEN
          IF entry.final_answer IS NULL THEN RETURN '{"status":"conflict"}'::jsonb; END IF;
          RETURN app.claim_assistant_recovery(target_household, target_conversation, target_request, target_attempt, request_text);
        END IF;

        entry := app.settle_assistant_stream(entry, NULL);
        IF entry.stream_terminal->>'type' = 'error' AND pg_catalog.jsonb_array_length(entry.stream_events) >= 127 THEN
          RETURN '{"status":"conflict"}'::jsonb;
        END IF;
        claim := app.claim_assistant_recovery(target_household, target_conversation, target_request, target_attempt, NULL);
        IF claim->>'status' = 'acquired' AND entry.stream_terminal->>'type' IS DISTINCT FROM 'completed' THEN
          UPDATE app.assistant_request_journal j SET stream_terminal = NULL,
            stream_events = CASE WHEN entry.stream_terminal IS NULL THEN entry.stream_events
              ELSE entry.stream_events || pg_catalog.jsonb_build_array(entry.stream_terminal) END,
            stream_expires_at = pg_catalog.clock_timestamp() + interval '120 seconds'
            WHERE (j.user_id, j.request_id) = (actor_id, target_request);
          RETURN claim || '{"streaming":true}'::jsonb;
        END IF;
        RETURN claim;
      END $$;

      CREATE FUNCTION app.assistant_request_status(
        target_household uuid, target_conversation uuid, target_request uuid, target_session text
      ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
      BEGIN
        IF actor_id IS NULL OR target_session IS NULL THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;
        IF EXISTS (SELECT 1 FROM app.assistant_request_journal j JOIN app.assistant_conversation c ON c.id = j.conversation_id
          WHERE (c.household_id, c.id, j.user_id, j.request_id) = (target_household, target_conversation, actor_id, target_request)
            AND (j.stream_discarded OR j.stream_session_id <> target_session)) THEN
          RETURN '{"status":"session_replaced"}'::jsonb;
        END IF;
        RETURN app.assistant_recovery_status(target_household, target_conversation, target_request);
      END $$;

      CREATE FUNCTION app.discard_assistant_recovery(
        target_household uuid, target_conversation uuid, target_request uuid, target_session text
      ) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
        entry app.assistant_request_journal%ROWTYPE;
      BEGIN
        IF actor_id IS NULL OR target_session IS NULL THEN RETURN false; END IF;
        SELECT j.* INTO entry FROM app.assistant_request_journal j JOIN app.assistant_conversation c ON c.id = j.conversation_id
          WHERE (c.household_id, c.id, j.user_id, j.request_id) = (target_household, target_conversation, actor_id, target_request)
          FOR UPDATE OF j;
        IF NOT FOUND OR entry.stream_session_id IS NULL THEN RETURN false; END IF;
        IF entry.stream_discarded THEN RETURN true; END IF;
        IF entry.stream_session_id = target_session THEN RETURN false; END IF;
        IF entry.final_answer IS NULL THEN
          IF entry.receipt IS NULL THEN
            -- The household lock orders this fence against stock execution.
            PERFORM app.release_assistant_run(target_household, target_conversation, entry.attempt_id);
          ELSE
            -- Finish a committed turn using its receipt. The business effect has already run.
            UPDATE app.assistant_conversation c SET run_id = entry.attempt_id,
              lease_expires_at = pg_catalog.clock_timestamp() + interval '120 seconds'
              WHERE (c.household_id, c.user_id, c.id) = (target_household, actor_id, target_conversation)
                AND (c.run_id IS NULL OR c.run_id = entry.attempt_id OR c.lease_expires_at <= pg_catalog.clock_timestamp());
            IF NOT FOUND THEN RETURN false; END IF;
            IF NOT app.complete_assistant_recovery(target_household, target_conversation, entry.request_id, entry.attempt_id,
              entry.request_message, entry.receipt, pg_catalog.jsonb_build_array(
                pg_catalog.jsonb_build_object('type', 'message', 'role', 'user', 'status', 'completed', 'content',
                  pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('type', 'input_text', 'text', entry.request_message))),
                pg_catalog.jsonb_build_object('type', 'message', 'role', 'assistant', 'status', 'completed', 'content',
                  pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('type', 'output_text', 'text', entry.receipt)))
              )) THEN
              RAISE EXCEPTION 'A committed assistant turn could not be finalized';
            END IF;
          END IF;
        END IF;
        UPDATE app.assistant_request_journal j SET stream_discarded = true
          WHERE (j.user_id, j.request_id) = (actor_id, target_request);
        RETURN true;
      END $$;

      CREATE FUNCTION app.append_assistant_stream(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid, target_session text, events jsonb
      ) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      BEGIN
        IF pg_catalog.jsonb_typeof(events) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
        UPDATE app.assistant_request_journal j SET stream_events = j.stream_events || events
          FROM app.assistant_recovery_for_attempt(target_household, target_conversation, target_request, target_attempt) entry
          WHERE (j.user_id, j.request_id) = (entry.user_id, entry.request_id)
            AND j.stream_session_id = target_session AND j.stream_terminal IS NULL AND NOT j.stream_discarded
            AND j.stream_expires_at > pg_catalog.clock_timestamp()
            AND pg_catalog.jsonb_array_length(j.stream_events || events) <= 127
            AND pg_catalog.octet_length((j.stream_events || events)::text) <= 64512;
        RETURN FOUND;
      END $$;

      CREATE FUNCTION app.fail_assistant_stream(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid, target_session text, error_code text
      ) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
        entry app.assistant_request_journal%ROWTYPE;
      BEGIN
        IF actor_id IS NULL OR error_code NOT IN ('unavailable', 'busy') THEN RETURN; END IF;
        SELECT j.* INTO entry FROM app.assistant_request_journal j JOIN app.assistant_conversation c ON c.id = j.conversation_id
          WHERE (c.household_id, c.id, j.user_id, j.request_id, j.attempt_id, j.stream_session_id)
            = (target_household, target_conversation, actor_id, target_request, target_attempt, target_session)
            AND NOT j.stream_discarded
          FOR UPDATE OF j;
        IF FOUND THEN PERFORM app.settle_assistant_stream(entry, error_code); END IF;
      END $$;

      CREATE FUNCTION app.read_assistant_stream(
        target_household uuid, target_conversation uuid, target_request uuid, target_session text
      ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
        entry app.assistant_request_journal%ROWTYPE;
      BEGIN
        SELECT j.* INTO entry FROM app.assistant_request_journal j JOIN app.assistant_conversation c ON c.id = j.conversation_id
          WHERE (c.household_id, c.id, j.user_id, j.request_id, j.stream_session_id)
            = (target_household, target_conversation, actor_id, target_request, target_session)
            AND NOT j.stream_discarded
          FOR UPDATE OF j;
        IF NOT FOUND THEN RETURN NULL; END IF;
        entry := app.settle_assistant_stream(entry, NULL);
        RETURN pg_catalog.jsonb_build_object(
          'events', CASE WHEN entry.stream_terminal IS NULL THEN entry.stream_events
            ELSE entry.stream_events || pg_catalog.jsonb_build_array(entry.stream_terminal) END,
          'status', COALESCE(entry.stream_terminal->>'type', 'running')
        );
      END $$;

      REVOKE ALL ON FUNCTION app.start_assistant_stream(uuid, uuid, uuid, uuid, text, text),
        app.link_assistant_stream_turn(),
        app.settle_assistant_stream(app.assistant_request_journal, text),
        app.claim_assistant_request(uuid, uuid, uuid, uuid, text, text),
        app.assistant_request_status(uuid, uuid, uuid, text), app.discard_assistant_recovery(uuid, uuid, uuid, text),
        app.append_assistant_stream(uuid, uuid, uuid, uuid, text, jsonb),
        app.fail_assistant_stream(uuid, uuid, uuid, uuid, text, text),
        app.read_assistant_stream(uuid, uuid, uuid, text) FROM PUBLIC, congelator_runtime;
      GRANT EXECUTE ON FUNCTION app.start_assistant_stream(uuid, uuid, uuid, uuid, text, text),
        app.claim_assistant_request(uuid, uuid, uuid, uuid, text, text),
        app.assistant_request_status(uuid, uuid, uuid, text), app.discard_assistant_recovery(uuid, uuid, uuid, text),
        app.append_assistant_stream(uuid, uuid, uuid, uuid, text, jsonb),
        app.fail_assistant_stream(uuid, uuid, uuid, uuid, text, text),
        app.read_assistant_stream(uuid, uuid, uuid, text) TO congelator_runtime;
      REVOKE EXECUTE ON FUNCTION app.claim_assistant_recovery(uuid, uuid, uuid, uuid, text),
        app.assistant_recovery_status(uuid, uuid, uuid) FROM congelator_runtime;
    `);
  }

  override down(): void {
    this.addSql(`
      CREATE OR REPLACE FUNCTION app.assistant_recovery_for_attempt(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid
      ) RETURNS SETOF app.assistant_request_journal
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
      BEGIN
        IF actor_id IS NULL THEN RETURN; END IF;
        RETURN QUERY SELECT j.* FROM app.assistant_request_journal j JOIN app.assistant_conversation c ON c.id = j.conversation_id
          WHERE (c.household_id, c.user_id, c.id, c.run_id) = (target_household, actor_id, target_conversation, target_attempt)
            AND (j.user_id, j.request_id, j.attempt_id) = (actor_id, target_request, target_attempt)
            AND c.lease_expires_at > pg_catalog.clock_timestamp() AND j.final_answer IS NULL;
      END $$;

      GRANT EXECUTE ON FUNCTION app.claim_assistant_recovery(uuid, uuid, uuid, uuid, text),
        app.assistant_recovery_status(uuid, uuid, uuid) TO congelator_runtime;
      DROP TRIGGER assistant_stream_turn_identity ON app.assistant_request_journal;
      -- Keep the original key and hash so AST-005 can neither resume nor recreate the mutation.
      -- The table owner needs to update all actors' rows inside this transactional migration.
      ALTER TABLE app.assistant_request_journal NO FORCE ROW LEVEL SECURITY;
      UPDATE app.assistant_request_journal
        SET final_answer = 'Cette demande a été abandonnée avant son exécution.',
          request_message = NULL, plan = NULL, plan_expires_at = NULL
        WHERE stream_discarded AND receipt IS NULL AND final_answer IS NULL;
      ALTER TABLE app.assistant_request_journal FORCE ROW LEVEL SECURITY;
      DROP FUNCTION app.start_assistant_stream(uuid, uuid, uuid, uuid, text, text),
        app.link_assistant_stream_turn(),
        app.settle_assistant_stream(app.assistant_request_journal, text),
        app.claim_assistant_request(uuid, uuid, uuid, uuid, text, text),
        app.assistant_request_status(uuid, uuid, uuid, text), app.discard_assistant_recovery(uuid, uuid, uuid, text),
        app.append_assistant_stream(uuid, uuid, uuid, uuid, text, jsonb),
        app.fail_assistant_stream(uuid, uuid, uuid, uuid, text, text),
        app.read_assistant_stream(uuid, uuid, uuid, text);
      ALTER TABLE app.assistant_request_journal DROP CONSTRAINT assistant_request_stream_fields,
        DROP COLUMN stream_session_id, DROP COLUMN stream_events, DROP COLUMN stream_expires_at, DROP COLUMN stream_terminal,
        DROP COLUMN stream_discarded;
      ALTER TABLE app.assistant_conversation_turn DROP CONSTRAINT assistant_conversation_turn_request, DROP COLUMN request_id;
    `);
  }
}
