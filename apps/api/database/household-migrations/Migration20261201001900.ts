import { Migration } from '@mikro-orm/migrations';

const claim = '(uuid, uuid, uuid, uuid, text, text)';
const status = '(uuid, uuid, uuid, text)';
const discard = '(uuid, uuid, uuid, text)';
const failure = '(uuid, uuid, uuid, uuid, text, text)';
const expiry = '(uuid, uuid, uuid, uuid, text)';
const reserve = '(uuid, uuid, uuid, uuid, text, integer, text, text, text, text, text, bigint, integer, bigint, bigint, integer)';

export class Migration20261201001900 extends Migration {
  override up(): void {
    this.addSql(`
      ALTER TABLE app.assistant_request_journal ADD COLUMN request_session_fence bytea
        CHECK (pg_catalog.octet_length(request_session_fence) = 32);

      ALTER FUNCTION app.claim_assistant_request${claim} RENAME TO claim_assistant_request_before_session_fence;
      ALTER FUNCTION app.assistant_request_status${status} RENAME TO assistant_request_status_before_session_fence;
      ALTER FUNCTION app.discard_assistant_recovery${discard} RENAME TO discard_assistant_recovery_before_session_fence;
      ALTER FUNCTION app.assistant_quota_attempt_expiry${expiry} RENAME TO assistant_quota_attempt_expiry_before_session_fence;
      ALTER FUNCTION app.fail_assistant_stream${failure} RENAME TO fail_assistant_stream_before_provider_recovery;
      ALTER FUNCTION app.reserve_assistant_quota_call${reserve} RENAME TO admit_assistant_quota_call;
      REVOKE ALL ON FUNCTION app.claim_assistant_request_before_session_fence${claim},
        app.assistant_request_status_before_session_fence${status},
        app.discard_assistant_recovery_before_session_fence${discard},
        app.fail_assistant_stream_before_provider_recovery${failure},
        app.admit_assistant_quota_call${reserve} FROM PUBLIC, congelator_runtime;

      CREATE FUNCTION app.claim_assistant_request(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid, target_session text, request_text text
      ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
        session_fence bytea := pg_catalog.sha256(pg_catalog.convert_to(target_session, 'UTF8'));
        outcome jsonb;
      BEGIN
        IF actor_id IS NULL OR app.assistant_quota_session_actor(target_session) IS DISTINCT FROM actor_id THEN
          RETURN '{"status":"unavailable"}'::jsonb;
        END IF;
        IF EXISTS (SELECT 1 FROM app.assistant_request_journal j JOIN app.assistant_conversation c ON c.id = j.conversation_id
          WHERE (c.household_id, c.id, j.user_id, j.request_id) = (target_household, target_conversation, actor_id, target_request)
            AND j.stream_session_id IS NULL AND j.request_session_fence IS DISTINCT FROM session_fence) THEN
          RETURN '{"status":"unavailable"}'::jsonb;
        END IF;
        outcome := app.claim_assistant_request_before_session_fence(
          target_household, target_conversation, target_request, target_attempt, target_session, request_text);
        IF outcome->>'status' = 'acquired' THEN
          UPDATE app.assistant_request_journal j SET request_session_fence = session_fence
            WHERE (j.user_id, j.request_id, j.conversation_id, j.attempt_id) = (actor_id, target_request, target_conversation, target_attempt)
              AND j.stream_session_id IS NULL AND j.request_session_fence IS NULL;
        END IF;
        RETURN outcome;
      END $$;

      CREATE FUNCTION app.assistant_request_status(
        target_household uuid, target_conversation uuid, target_request uuid, target_session text
      ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
        session_fence bytea := pg_catalog.sha256(pg_catalog.convert_to(target_session, 'UTF8'));
      BEGIN
        IF actor_id IS NULL OR app.assistant_quota_session_actor(target_session) IS DISTINCT FROM actor_id THEN
          RETURN '{"status":"unavailable"}'::jsonb;
        END IF;
        IF EXISTS (SELECT 1 FROM app.assistant_request_journal j JOIN app.assistant_conversation c ON c.id = j.conversation_id
          WHERE (c.household_id, c.id, j.user_id, j.request_id) = (target_household, target_conversation, actor_id, target_request)
            AND j.stream_session_id IS NULL AND j.request_session_fence IS DISTINCT FROM session_fence) THEN
          RETURN '{"status":"session_replaced"}'::jsonb;
        END IF;
        RETURN app.assistant_request_status_before_session_fence(target_household, target_conversation, target_request, target_session);
      END $$;

      -- Called under the household lock for a replacement session or during rollback.
      CREATE FUNCTION app.close_synchronous_assistant_request(target_household uuid, entry app.assistant_request_journal)
        RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      BEGIN
        IF entry.final_answer IS NOT NULL THEN RETURN true; END IF;
        IF entry.receipt IS NULL THEN
          PERFORM app.release_assistant_run(target_household, entry.conversation_id, entry.attempt_id);
          UPDATE app.assistant_request_journal j
            SET final_answer = 'Cette demande a été abandonnée. Consulte le stock et l’historique avant de répéter une action.',
              request_message = NULL, plan = NULL, plan_expires_at = NULL
            WHERE (j.user_id, j.request_id, j.conversation_id, j.attempt_id)
              = (entry.user_id, entry.request_id, entry.conversation_id, entry.attempt_id) AND j.stream_session_id IS NULL;
          RETURN FOUND;
        END IF;

        UPDATE app.assistant_conversation c SET run_id = entry.attempt_id,
          lease_expires_at = pg_catalog.clock_timestamp() + interval '120 seconds'
          WHERE (c.household_id, c.user_id, c.id) = (target_household, entry.user_id, entry.conversation_id)
            AND (c.run_id IS NULL OR c.run_id = entry.attempt_id OR c.lease_expires_at <= pg_catalog.clock_timestamp());
        IF NOT FOUND THEN RETURN false; END IF;
        IF NOT app.complete_assistant_recovery(target_household, entry.conversation_id, entry.request_id, entry.attempt_id,
          entry.request_message, entry.receipt, pg_catalog.jsonb_build_array(
            pg_catalog.jsonb_build_object('type', 'message', 'role', 'user', 'status', 'completed', 'content',
              pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('type', 'input_text', 'text', entry.request_message))),
            pg_catalog.jsonb_build_object('type', 'message', 'role', 'assistant', 'status', 'completed', 'content',
              pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('type', 'output_text', 'text', entry.receipt)))
          )) THEN
          RAISE EXCEPTION 'A committed assistant turn could not be finalized';
        END IF;
        RETURN true;
      END $$;

      CREATE FUNCTION app.discard_assistant_recovery(
        target_household uuid, target_conversation uuid, target_request uuid, target_session text
      ) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
        entry app.assistant_request_journal%ROWTYPE;
      BEGIN
        IF actor_id IS NULL OR app.assistant_quota_session_actor(target_session) IS DISTINCT FROM actor_id THEN RETURN false; END IF;
        SELECT j.* INTO entry FROM app.assistant_request_journal j JOIN app.assistant_conversation c ON c.id = j.conversation_id
          WHERE (c.household_id, c.id, j.user_id, j.request_id) = (target_household, target_conversation, actor_id, target_request)
          FOR UPDATE OF j;
        IF NOT FOUND THEN RETURN false; END IF;
        IF entry.stream_session_id IS NOT NULL THEN
          RETURN app.discard_assistant_recovery_before_session_fence(target_household, target_conversation, target_request, target_session);
        END IF;
        IF entry.request_session_fence = pg_catalog.sha256(pg_catalog.convert_to(target_session, 'UTF8')) THEN RETURN false; END IF;
        RETURN app.close_synchronous_assistant_request(target_household, entry);
      END $$;

      CREATE FUNCTION app.assistant_quota_attempt_expiry(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid, target_session text
      ) RETURNS timestamptz LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        lease_expires timestamptz := app.assistant_quota_attempt_expiry_before_session_fence(
          target_household, target_conversation, target_request, target_attempt, target_session);
      BEGIN
        IF lease_expires IS NOT NULL AND EXISTS (SELECT 1 FROM app.assistant_request_journal j
          WHERE (j.user_id, j.request_id, j.conversation_id, j.attempt_id)
            = (pg_catalog.current_setting('app.user_id', true), target_request, target_conversation, target_attempt)
            AND j.stream_session_id IS NULL
            AND j.request_session_fence IS DISTINCT FROM pg_catalog.sha256(pg_catalog.convert_to(target_session, 'UTF8'))) THEN
          RETURN NULL;
        END IF;
        RETURN lease_expires;
      END $$;

      CREATE FUNCTION app.reserve_assistant_quota_call(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid, target_session text,
        ordinal integer, call_provider text, call_model text, call_prompt text, call_tariff text, call_currency text,
        maximum_cost bigint, daily_limit integer, user_limit bigint, global_limit bigint, wait_millis integer
      ) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
        deadline timestamptz := pg_catalog.statement_timestamp() + wait_millis * interval '1 millisecond';
        lease_expires timestamptz;
        entry app.assistant_quota_call;
        checked_at timestamptz;
      BEGIN
        IF pg_catalog.current_setting('transaction_isolation') <> 'read committed'
          OR wait_millis IS NULL OR wait_millis NOT BETWEEN 1 AND 120000 THEN RETURN 'unavailable'; END IF;
        lease_expires := app.assistant_quota_attempt_expiry(target_household, target_conversation, target_request, target_attempt, target_session);
        IF lease_expires IS NULL OR deadline <= pg_catalog.clock_timestamp() THEN RETURN 'unavailable'; END IF;
        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('app.assistant_quota_call', 0));
        checked_at := pg_catalog.clock_timestamp();
        IF deadline <= checked_at OR lease_expires <= checked_at
          OR app.assistant_quota_session_actor(target_session) IS DISTINCT FROM actor_id THEN RETURN 'unavailable'; END IF;

        SELECT q.* INTO entry FROM app.assistant_quota_call q
          WHERE (q.user_id, q.request_id, q.call_ordinal) = (actor_id, target_request, ordinal);
        IF FOUND THEN
          IF (entry.household_id, entry.conversation_id, entry.session_fence) IS DISTINCT FROM
            (target_household, target_conversation, pg_catalog.sha256(pg_catalog.convert_to(target_session, 'UTF8'))) THEN
            RETURN 'unavailable';
          END IF;
          IF entry.reconciled_at IS NOT NULL THEN RETURN 'already-reconciled'; END IF;
          IF entry.dispatched_at IS NOT NULL THEN RETURN 'already-dispatched'; END IF;
          IF entry.attempt_id <> target_attempt THEN
            -- The new lease fences the previous worker out of dispatch. Drop only
            -- its unsent hold so admission can recompute budgets without counting it twice.
            DELETE FROM app.assistant_quota_call q WHERE (q.user_id, q.request_id, q.call_ordinal)
              = (actor_id, target_request, ordinal) AND q.dispatched_at IS NULL;
          END IF;
        END IF;
        RETURN app.admit_assistant_quota_call(target_household, target_conversation, target_request, target_attempt,
          target_session, ordinal, call_provider, call_model, call_prompt, call_tariff, call_currency,
          maximum_cost, daily_limit, user_limit, global_limit, wait_millis);
      END $$;

      CREATE FUNCTION app.fail_assistant_stream(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid, target_session text, error_code text
      ) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_conversation_operation(target_household);
        entry app.assistant_request_journal%ROWTYPE;
      BEGIN
        IF actor_id IS NULL OR error_code IS NULL OR error_code NOT IN
          ('unavailable', 'busy', 'provider_outcome_unknown', 'provider_result_unavailable') THEN RETURN; END IF;
        IF app.assistant_quota_session_actor(target_session) IS DISTINCT FROM actor_id THEN RETURN; END IF;
        SELECT j.* INTO entry FROM app.assistant_request_journal j JOIN app.assistant_conversation c ON c.id = j.conversation_id
          WHERE (c.household_id, c.id, j.user_id, j.request_id, j.attempt_id, j.stream_session_id)
            = (target_household, target_conversation, actor_id, target_request, target_attempt, target_session)
            AND NOT j.stream_discarded
          FOR UPDATE OF j;
        IF FOUND THEN PERFORM app.settle_assistant_stream(entry, error_code); END IF;
      END $$;

      REVOKE ALL ON FUNCTION app.claim_assistant_request${claim}, app.assistant_request_status${status},
        app.discard_assistant_recovery${discard}, app.close_synchronous_assistant_request(uuid, app.assistant_request_journal),
        app.assistant_quota_attempt_expiry${expiry}, app.fail_assistant_stream${failure}, app.reserve_assistant_quota_call${reserve}
        FROM PUBLIC, congelator_runtime;
      GRANT EXECUTE ON FUNCTION app.claim_assistant_request${claim}, app.assistant_request_status${status},
        app.discard_assistant_recovery${discard}, app.fail_assistant_stream${failure},
        app.reserve_assistant_quota_call${reserve} TO congelator_runtime;
    `);
  }

  override down(): void {
    this.addSql(`
      -- The older server does not fence synchronous requests to a session.
      -- Close pending requests and finalize committed receipts before dropping the fence.
      ALTER TABLE app.assistant_request_journal NO FORCE ROW LEVEL SECURITY;
      DO $$
      DECLARE
        entry app.assistant_request_journal;
        household uuid;
        previous_actor text := pg_catalog.current_setting('app.user_id', true);
      BEGIN
        FOR entry IN SELECT j.* FROM app.assistant_request_journal j
          WHERE j.stream_session_id IS NULL AND j.final_answer IS NULL
        LOOP
          PERFORM pg_catalog.set_config('app.user_id', entry.user_id, true);
          SELECT c.household_id INTO STRICT household FROM app.assistant_conversation c WHERE c.id = entry.conversation_id;
          PERFORM app.begin_assistant_conversation_operation(household);
          IF NOT app.close_synchronous_assistant_request(household, entry) THEN
            RAISE EXCEPTION 'A synchronous assistant request could not be closed';
          END IF;
        END LOOP;
        PERFORM pg_catalog.set_config('app.user_id', coalesce(previous_actor, ''), true);
      END $$;

      -- Translate newer failure codes before an older server reads these events.
      UPDATE app.assistant_request_journal
        SET stream_terminal = pg_catalog.jsonb_set(stream_terminal, '{payload,code}', '"unavailable"'::jsonb)
        WHERE stream_terminal #>> '{payload,code}' IN ('provider_outcome_unknown', 'provider_result_unavailable');
      UPDATE app.assistant_request_journal j SET stream_events = (
        SELECT pg_catalog.jsonb_agg(CASE WHEN event #>> '{payload,code}' IN ('provider_outcome_unknown', 'provider_result_unavailable')
          THEN pg_catalog.jsonb_set(event, '{payload,code}', '"unavailable"'::jsonb) ELSE event END ORDER BY ordinal)
        FROM pg_catalog.jsonb_array_elements(j.stream_events) WITH ORDINALITY AS events(event, ordinal))
        WHERE j.stream_events @> '[{"type":"error","payload":{"code":"provider_outcome_unknown"}}]'::jsonb
           OR j.stream_events @> '[{"type":"error","payload":{"code":"provider_result_unavailable"}}]'::jsonb;
      ALTER TABLE app.assistant_request_journal FORCE ROW LEVEL SECURITY;

      DROP FUNCTION app.claim_assistant_request${claim}, app.assistant_request_status${status},
        app.discard_assistant_recovery${discard}, app.close_synchronous_assistant_request(uuid, app.assistant_request_journal),
        app.assistant_quota_attempt_expiry${expiry}, app.fail_assistant_stream${failure}, app.reserve_assistant_quota_call${reserve};
      ALTER FUNCTION app.claim_assistant_request_before_session_fence${claim} RENAME TO claim_assistant_request;
      ALTER FUNCTION app.assistant_request_status_before_session_fence${status} RENAME TO assistant_request_status;
      ALTER FUNCTION app.discard_assistant_recovery_before_session_fence${discard} RENAME TO discard_assistant_recovery;
      ALTER FUNCTION app.assistant_quota_attempt_expiry_before_session_fence${expiry} RENAME TO assistant_quota_attempt_expiry;
      ALTER FUNCTION app.fail_assistant_stream_before_provider_recovery${failure} RENAME TO fail_assistant_stream;
      ALTER FUNCTION app.admit_assistant_quota_call${reserve} RENAME TO reserve_assistant_quota_call;
      GRANT EXECUTE ON FUNCTION app.claim_assistant_request${claim}, app.assistant_request_status${status},
        app.discard_assistant_recovery${discard}, app.fail_assistant_stream${failure},
        app.reserve_assistant_quota_call${reserve} TO congelator_runtime;
      ALTER TABLE app.assistant_request_journal DROP COLUMN request_session_fence;
    `);
  }
}
