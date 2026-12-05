import { Migration } from '@mikro-orm/migrations';

export class Migration20261201001500 extends Migration {
  override up(): void {
    this.addSql(`
      ALTER TABLE app.assistant_conversation
        ADD CONSTRAINT assistant_conversation_id_actor UNIQUE (id, user_id);

      CREATE TABLE app.assistant_request_journal (
        user_id text NOT NULL,
        request_id uuid NOT NULL,
        conversation_id uuid NOT NULL,
        request_hash bytea NOT NULL CHECK (pg_catalog.octet_length(request_hash) = 32),
        request_message text CHECK (pg_catalog.btrim(request_message) <> ''),
        attempt_id uuid NOT NULL,
        plan jsonb CHECK (pg_catalog.jsonb_typeof(plan) = 'object'),
        plan_expires_at timestamptz,
        receipt text CHECK (pg_catalog.btrim(receipt) <> ''),
        final_answer text CHECK (pg_catalog.btrim(final_answer) <> ''),
        PRIMARY KEY (user_id, request_id),
        FOREIGN KEY (conversation_id, user_id) REFERENCES app.assistant_conversation(id, user_id) ON DELETE CASCADE,
        CHECK ((request_message IS NULL) = (final_answer IS NOT NULL)),
        CHECK (request_message IS NULL OR request_hash = pg_catalog.sha256(pg_catalog.convert_to(request_message, 'UTF8'))),
        CHECK ((plan IS NULL) = (plan_expires_at IS NULL)),
        CHECK (receipt IS NULL OR final_answer IS NULL OR receipt = final_answer)
      );
      CREATE INDEX assistant_request_journal_conversation ON app.assistant_request_journal (conversation_id);
      CREATE UNIQUE INDEX assistant_request_unfinished_receipt ON app.assistant_request_journal (conversation_id)
        WHERE receipt IS NOT NULL AND final_answer IS NULL;

      ALTER TABLE app.assistant_request_journal ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.assistant_request_journal FORCE ROW LEVEL SECURITY;
      CREATE POLICY assistant_request_journal_actor ON app.assistant_request_journal TO congelator_migrator
        USING (
          user_id = nullif(pg_catalog.current_setting('app.user_id', true), '')
          AND EXISTS (SELECT 1 FROM app.assistant_conversation c WHERE c.id = assistant_request_journal.conversation_id)
        );
      REVOKE ALL ON app.assistant_request_journal FROM PUBLIC, congelator_runtime;

      ALTER FUNCTION app.claim_assistant_run(uuid, uuid) RENAME TO claim_assistant_run_without_recovery;
      REVOKE EXECUTE ON FUNCTION app.claim_assistant_run_without_recovery(uuid, uuid) FROM congelator_runtime;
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
        IF EXISTS (SELECT 1 FROM app.assistant_request_journal j JOIN app.assistant_conversation c ON c.id = j.conversation_id
          WHERE (c.household_id, c.user_id) = (target_household, actor_id)
            AND j.receipt IS NOT NULL AND j.final_answer IS NULL) THEN
          RETURN QUERY SELECT 'busy'::text, NULL::uuid, NULL::timestamptz;
          RETURN;
        END IF;
        RETURN QUERY SELECT r.status, r.conversation_id, r.lease_expires_at
          FROM app.claim_assistant_run_without_recovery(target_household, target_run) r;
      END $$;

      CREATE FUNCTION app.delete_assistant_conversation_generation(target_household uuid, target_conversation uuid) RETURNS boolean
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
      BEGIN
        IF actor_id IS NULL THEN RETURN false; END IF;
        DELETE FROM app.assistant_conversation c
          WHERE (c.household_id, c.user_id, c.id) = (target_household, actor_id, target_conversation);
        RETURN FOUND;
      END $$;

      CREATE FUNCTION app.assistant_recovery_generation(target_household uuid) RETURNS uuid
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
      BEGIN
        IF actor_id IS NULL THEN RETURN NULL; END IF;
        INSERT INTO app.assistant_conversation (household_id, user_id)
          VALUES (target_household, actor_id) ON CONFLICT (household_id, user_id) DO NOTHING;
        RETURN (SELECT c.id FROM app.assistant_conversation c WHERE (c.household_id, c.user_id) = (target_household, actor_id));
      END $$;

      CREATE FUNCTION app.assistant_recovery_journal_value(entry app.assistant_request_journal) RETURNS jsonb
        LANGUAGE sql SET search_path = pg_catalog, pg_temp
      AS $$
        SELECT pg_catalog.jsonb_build_object('receipt', entry.receipt, 'plan', CASE WHEN entry.plan IS NOT NULL THEN
          pg_catalog.jsonb_build_object('value', entry.plan, 'expiresAt', entry.plan_expires_at) END)
      $$;

      CREATE FUNCTION app.claim_assistant_recovery(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid, request_text text
      ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
        identity_hash bytea := pg_catalog.sha256(pg_catalog.convert_to(request_text, 'UTF8'));
        conversation app.assistant_conversation%ROWTYPE;
        entry app.assistant_request_journal%ROWTYPE;
        prior app.assistant_request_journal%ROWTYPE;
      BEGIN
        IF actor_id IS NULL OR target_request IS NULL OR target_attempt IS NULL OR pg_catalog.btrim(request_text) = ''
          THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;
        SELECT c.* INTO conversation FROM app.assistant_conversation c
          WHERE (c.household_id, c.user_id, c.id) = (target_household, actor_id, target_conversation);
        IF NOT FOUND THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;

        SELECT j.* INTO entry FROM app.assistant_request_journal j
          WHERE (j.user_id, j.request_id, j.conversation_id) = (actor_id, target_request, target_conversation);
        IF FOUND THEN
          IF identity_hash IS NOT NULL AND entry.request_hash <> identity_hash THEN RETURN '{"status":"conflict"}'::jsonb; END IF;
          IF entry.final_answer IS NOT NULL THEN
            RETURN pg_catalog.jsonb_build_object('status', 'completed', 'answer', entry.final_answer);
          END IF;
          IF entry.attempt_id = target_attempt THEN RETURN '{"status":"busy"}'::jsonb; END IF;
        ELSIF request_text IS NULL THEN
          RETURN '{"status":"unavailable"}'::jsonb;
        END IF;
        IF conversation.lease_expires_at > pg_catalog.clock_timestamp() THEN
          RETURN '{"status":"busy"}'::jsonb;
        END IF;

        IF entry.request_id IS NULL THEN
          -- The actor-wide unique key is authoritative even when different household locks
          -- allow two simultaneous claims. Never return the row from a different conversation.
          INSERT INTO app.assistant_request_journal AS j (user_id, request_id, conversation_id, request_hash, request_message, attempt_id)
            VALUES (actor_id, target_request, target_conversation, identity_hash, request_text, target_attempt)
            ON CONFLICT DO NOTHING RETURNING j.* INTO entry;
          IF NOT FOUND THEN RETURN '{"status":"conflict"}'::jsonb; END IF;
        ELSE
          UPDATE app.assistant_request_journal j SET attempt_id = target_attempt
            WHERE (j.user_id, j.request_id) = (actor_id, target_request) RETURNING j.* INTO entry;
        END IF;

        -- Under the household lock, finish a committed turn before a different request gets a lease.
        -- The old attempt is visible only inside this transaction and the business effect is never called.
        SELECT j.* INTO prior FROM app.assistant_request_journal j
          WHERE j.conversation_id = target_conversation AND j.request_id <> target_request
            AND j.receipt IS NOT NULL AND j.final_answer IS NULL;
        IF FOUND THEN
          UPDATE app.assistant_conversation c SET run_id = prior.attempt_id,
            lease_expires_at = pg_catalog.clock_timestamp() + interval '120 seconds' WHERE c.id = target_conversation;
          IF NOT app.complete_assistant_recovery(target_household, target_conversation, prior.request_id, prior.attempt_id,
            prior.request_message, prior.receipt, pg_catalog.jsonb_build_array(
              pg_catalog.jsonb_build_object('type', 'message', 'role', 'user', 'status', 'completed', 'content',
                pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('type', 'input_text', 'text', prior.request_message))),
              pg_catalog.jsonb_build_object('type', 'message', 'role', 'assistant', 'status', 'completed', 'content',
                pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('type', 'output_text', 'text', prior.receipt)))
            )) THEN
            RAISE EXCEPTION 'A committed assistant turn could not be finalized';
          END IF;
        END IF;

        UPDATE app.assistant_conversation c SET run_id = target_attempt,
          lease_expires_at = pg_catalog.clock_timestamp() + interval '120 seconds' WHERE c.id = target_conversation;
        RETURN pg_catalog.jsonb_build_object('status', 'acquired', 'journal', app.assistant_recovery_journal_value(entry))
          || CASE WHEN request_text IS NULL THEN pg_catalog.jsonb_build_object('message', entry.request_message) ELSE '{}'::jsonb END;
      END $$;

      CREATE FUNCTION app.assistant_recovery_status(target_household uuid, target_conversation uuid, target_request uuid)
        RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
        entry app.assistant_request_journal%ROWTYPE;
      BEGIN
        IF actor_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM app.assistant_conversation c WHERE (c.household_id, c.user_id, c.id) = (target_household, actor_id, target_conversation)
        ) THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;
        SELECT j.* INTO entry FROM app.assistant_request_journal j
          WHERE (j.user_id, j.request_id, j.conversation_id) = (actor_id, target_request, target_conversation);
        IF NOT FOUND THEN RETURN '{"status":"unknown"}'::jsonb; END IF;
        IF entry.final_answer IS NOT NULL THEN
          RETURN pg_catalog.jsonb_build_object('status', 'completed', 'answer', entry.final_answer);
        END IF;
        IF entry.receipt IS NOT NULL THEN
          RETURN '{"status":"received"}'::jsonb;
        END IF;
        RETURN '{"status":"pending"}'::jsonb;
      END $$;

      CREATE FUNCTION app.assistant_recovery_for_attempt(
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

      CREATE FUNCTION app.read_assistant_recovery(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid
      ) RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
        SELECT app.assistant_recovery_journal_value(j)
        FROM app.assistant_recovery_for_attempt(target_household, target_conversation, target_request, target_attempt) j
        WHERE j.receipt IS NOT NULL OR j.plan_expires_at IS NULL OR j.plan_expires_at > pg_catalog.clock_timestamp()
      $$;

      CREATE FUNCTION app.prepare_assistant_recovery(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid, frozen_plan jsonb
      ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        entry app.assistant_request_journal%ROWTYPE;
      BEGIN
        SELECT j.* INTO entry FROM app.assistant_recovery_for_attempt(target_household, target_conversation, target_request, target_attempt) j;
        IF NOT FOUND OR pg_catalog.jsonb_typeof(frozen_plan) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
        IF entry.receipt IS NOT NULL THEN RETURN app.assistant_recovery_journal_value(entry); END IF;
        IF entry.plan_expires_at <= pg_catalog.clock_timestamp() THEN RETURN NULL; END IF;
        IF entry.plan IS NULL THEN
          UPDATE app.assistant_request_journal j SET plan = frozen_plan, plan_expires_at = pg_catalog.clock_timestamp() + interval '5 minutes'
            WHERE (j.user_id, j.request_id) = (entry.user_id, target_request) RETURNING j.* INTO entry;
        END IF;
        RETURN app.assistant_recovery_journal_value(entry);
      END $$;

      CREATE FUNCTION app.record_assistant_recovery_receipt(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid, effect_answer text
      ) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      BEGIN
        IF effect_answer IS NULL OR pg_catalog.btrim(effect_answer) = '' THEN RETURN false; END IF;
        UPDATE app.assistant_request_journal j SET receipt = effect_answer
          FROM app.assistant_recovery_for_attempt(target_household, target_conversation, target_request, target_attempt) entry
          WHERE (j.user_id, j.request_id) = (entry.user_id, entry.request_id) AND j.receipt IS NULL
            AND (j.plan_expires_at IS NULL OR j.plan_expires_at > pg_catalog.clock_timestamp());
        RETURN FOUND;
      END $$;

      CREATE FUNCTION app.guard_assistant_recovery_receipt() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
      AS $$
      BEGIN
        IF NEW.plan_expires_at <= pg_catalog.clock_timestamp() THEN
          RAISE EXCEPTION 'Assistant recovery plan expired during execution' USING ERRCODE = '23514';
        END IF;
        RETURN NULL;
      END $$;
      CREATE CONSTRAINT TRIGGER assistant_recovery_receipt_expiration
        AFTER UPDATE ON app.assistant_request_journal DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (OLD.receipt IS NULL AND NEW.receipt IS NOT NULL AND NEW.plan_expires_at IS NOT NULL)
        EXECUTE FUNCTION app.guard_assistant_recovery_receipt();

      CREATE FUNCTION app.complete_assistant_recovery(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid,
        request_text text, response_text text, turn_items jsonb
      ) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        entry app.assistant_request_journal%ROWTYPE;
      BEGIN
        SELECT j.* INTO entry FROM app.assistant_recovery_for_attempt(target_household, target_conversation, target_request, target_attempt) j;
        IF NOT FOUND OR entry.request_hash IS DISTINCT FROM pg_catalog.sha256(pg_catalog.convert_to(request_text, 'UTF8'))
          OR (entry.receipt IS NOT NULL AND entry.receipt IS DISTINCT FROM response_text)
          OR (entry.receipt IS NULL AND entry.plan_expires_at > pg_catalog.clock_timestamp()) THEN RETURN false; END IF;
        IF NOT app.complete_assistant_run(target_household, target_conversation, target_attempt, request_text, response_text, turn_items, '', 0)
          THEN RETURN false; END IF;
        UPDATE app.assistant_request_journal j SET final_answer = response_text, request_message = NULL
          WHERE (j.user_id, j.request_id) = (entry.user_id, entry.request_id);
        RETURN true;
      END $$;

      REVOKE ALL ON FUNCTION app.claim_assistant_run(uuid, uuid),
        app.delete_assistant_conversation_generation(uuid, uuid), app.assistant_recovery_generation(uuid),
        app.assistant_recovery_journal_value(app.assistant_request_journal),
        app.claim_assistant_recovery(uuid, uuid, uuid, uuid, text), app.assistant_recovery_status(uuid, uuid, uuid),
        app.assistant_recovery_for_attempt(uuid, uuid, uuid, uuid),
        app.read_assistant_recovery(uuid, uuid, uuid, uuid), app.prepare_assistant_recovery(uuid, uuid, uuid, uuid, jsonb),
        app.record_assistant_recovery_receipt(uuid, uuid, uuid, uuid, text), app.guard_assistant_recovery_receipt(),
        app.complete_assistant_recovery(uuid, uuid, uuid, uuid, text, text, jsonb) FROM PUBLIC, congelator_runtime;
      GRANT EXECUTE ON FUNCTION app.claim_assistant_run(uuid, uuid), app.delete_assistant_conversation_generation(uuid, uuid),
        app.assistant_recovery_generation(uuid), app.claim_assistant_recovery(uuid, uuid, uuid, uuid, text),
        app.assistant_recovery_status(uuid, uuid, uuid), app.read_assistant_recovery(uuid, uuid, uuid, uuid),
        app.prepare_assistant_recovery(uuid, uuid, uuid, uuid, jsonb),
        app.record_assistant_recovery_receipt(uuid, uuid, uuid, uuid, text),
        app.complete_assistant_recovery(uuid, uuid, uuid, uuid, text, text, jsonb) TO congelator_runtime;
    `);
  }

  override down(): void {
    this.addSql(`
      DROP TRIGGER assistant_recovery_receipt_expiration ON app.assistant_request_journal;
      DROP FUNCTION app.claim_assistant_run(uuid, uuid),
        app.delete_assistant_conversation_generation(uuid, uuid), app.assistant_recovery_generation(uuid),
        app.claim_assistant_recovery(uuid, uuid, uuid, uuid, text), app.assistant_recovery_status(uuid, uuid, uuid),
        app.read_assistant_recovery(uuid, uuid, uuid, uuid),
        app.prepare_assistant_recovery(uuid, uuid, uuid, uuid, jsonb), app.record_assistant_recovery_receipt(uuid, uuid, uuid, uuid, text),
        app.guard_assistant_recovery_receipt(), app.complete_assistant_recovery(uuid, uuid, uuid, uuid, text, text, jsonb),
        app.assistant_recovery_for_attempt(uuid, uuid, uuid, uuid), app.assistant_recovery_journal_value(app.assistant_request_journal);
      ALTER FUNCTION app.claim_assistant_run_without_recovery(uuid, uuid) RENAME TO claim_assistant_run;
      GRANT EXECUTE ON FUNCTION app.claim_assistant_run(uuid, uuid) TO congelator_runtime;
      DROP TABLE app.assistant_request_journal;
      ALTER TABLE app.assistant_conversation DROP CONSTRAINT assistant_conversation_id_actor;
    `);
  }
}
