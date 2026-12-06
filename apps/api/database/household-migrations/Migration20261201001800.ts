import { Migration } from '@mikro-orm/migrations';

export class Migration20261201001800 extends Migration {
  override up(): void {
    this.addSql(`
      -- A conversation's deletion does not erase the provider spend already admitted for it.
      CREATE TABLE app.assistant_quota_call (
        user_id text NOT NULL,
        request_id uuid NOT NULL,
        call_ordinal integer NOT NULL CHECK (call_ordinal BETWEEN 1 AND 100),
        household_id uuid NOT NULL,
        conversation_id uuid NOT NULL,
        attempt_id uuid NOT NULL,
        session_fence bytea NOT NULL CHECK (pg_catalog.octet_length(session_fence) = 32),
        provider text NOT NULL CHECK (provider ~ '^[-a-zA-Z0-9._:]{1,100}$'),
        model text NOT NULL CHECK (model ~ '^[-a-zA-Z0-9._:]{1,100}$'),
        prompt_version text NOT NULL CHECK (prompt_version ~ '^[-a-zA-Z0-9._:]{1,100}$'),
        tariff_version text NOT NULL CHECK (tariff_version ~ '^[-a-zA-Z0-9._:]{1,100}$'),
        currency text NOT NULL CHECK (currency = 'EUR'),
        maximum_cost_micros bigint NOT NULL CHECK (maximum_cost_micros BETWEEN 0 AND 9007199254740991),
        reserved_at timestamptz NOT NULL,
        expires_at timestamptz NOT NULL CHECK (expires_at > reserved_at),
        dispatched_at timestamptz CHECK (dispatched_at >= reserved_at AND dispatched_at < expires_at),
        provider_correlation_id uuid UNIQUE,
        provider_request_id text CHECK (provider_request_id ~ '^[-a-zA-Z0-9._:]+$' AND pg_catalog.length(provider_request_id) <= 512),
        provider_response_id text CHECK (provider_response_id ~ '^[-a-zA-Z0-9._:]+$' AND pg_catalog.length(provider_response_id) <= 512),
        input_tokens bigint CHECK (input_tokens BETWEEN 0 AND 9007199254740991),
        cached_input_tokens bigint CHECK (cached_input_tokens BETWEEN 0 AND input_tokens),
        cache_write_tokens bigint CHECK (cache_write_tokens BETWEEN 0 AND input_tokens - cached_input_tokens),
        output_tokens bigint CHECK (output_tokens BETWEEN 0 AND 9007199254740991),
        estimated_cost_micros bigint CHECK (estimated_cost_micros BETWEEN 0 AND 9007199254740991),
        reconciled_at timestamptz CHECK (reconciled_at >= dispatched_at),
        reconciliation_source text CHECK (reconciliation_source IN ('provider-response', 'operator-usage', 'operator-no-charge')),
        reconciliation_evidence text CHECK (reconciliation_evidence ~ '^[-a-zA-Z0-9._:]{1,160}$'),
        reconciled_by name,
        PRIMARY KEY (user_id, request_id, call_ordinal),
        CHECK ((dispatched_at IS NULL) = (provider_correlation_id IS NULL)
          AND (dispatched_at IS NOT NULL OR (provider_request_id IS NULL AND provider_response_id IS NULL))),
        CHECK ((reconciled_at IS NULL) = (reconciliation_source IS NULL)
          AND (reconciled_at IS NULL) = (estimated_cost_micros IS NULL)
          AND (reconciled_at IS NULL OR dispatched_at IS NOT NULL)),
        CHECK ((reconciliation_source IS NULL OR reconciliation_source = 'operator-no-charge') = (input_tokens IS NULL)
          AND (input_tokens IS NULL) = (cached_input_tokens IS NULL)
          AND (input_tokens IS NULL) = (output_tokens IS NULL)
          AND (input_tokens IS NOT NULL OR cache_write_tokens IS NULL)
          AND (reconciliation_source IS DISTINCT FROM 'operator-no-charge' OR estimated_cost_micros = 0)),
        CHECK ((reconciliation_source IS NULL OR reconciliation_source = 'provider-response') = (reconciliation_evidence IS NULL)
          AND (reconciliation_evidence IS NULL) = (reconciled_by IS NULL))
      );
      CREATE INDEX assistant_quota_call_period ON app.assistant_quota_call (reserved_at);
      CREATE INDEX assistant_quota_call_actor_period ON app.assistant_quota_call (user_id, reserved_at);
      ALTER TABLE app.assistant_quota_call ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.assistant_quota_call FORCE ROW LEVEL SECURITY;
      -- Global admission needs the total across actors. Only the private function
      -- owner can scan the ledger, and the runtime cannot read or modify rows.
      CREATE POLICY assistant_quota_call_functions ON app.assistant_quota_call TO congelator_migrator USING (true);
      REVOKE ALL ON app.assistant_quota_call FROM PUBLIC, congelator_runtime;

      CREATE FUNCTION app.assistant_quota_session_actor(target_session text) RETURNS text
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
      BEGIN
        RETURN (SELECT actor.id FROM auth.session s JOIN auth."user" actor ON actor.id = s."userId"
          WHERE (s.id, s."userId") = (target_session, actor_id)
            AND s."expiresAt" > pg_catalog.clock_timestamp() AND actor."emailVerified"
          FOR SHARE OF s, actor);
      END $$;

      CREATE FUNCTION app.assistant_quota_attempt_expiry(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid, target_session text
      ) RETURNS timestamptz LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        entry app.assistant_request_journal;
      BEGIN
        SELECT j.* INTO entry FROM app.assistant_recovery_for_attempt(
          target_household, target_conversation, target_request, target_attempt) j;
        IF NOT FOUND OR (entry.stream_session_id IS NOT NULL AND entry.stream_session_id IS DISTINCT FROM target_session)
          OR app.assistant_quota_session_actor(target_session) IS DISTINCT FROM entry.user_id THEN
          RETURN NULL;
        END IF;
        RETURN (SELECT c.lease_expires_at FROM app.assistant_conversation c WHERE c.id = target_conversation);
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
        day_start timestamptz;
        month_start timestamptz;
        day_count bigint;
        already_counted boolean;
        user_cost numeric;
        global_cost numeric;
      BEGIN
        IF pg_catalog.current_setting('transaction_isolation') <> 'read committed'
          OR wait_millis IS NULL OR wait_millis NOT BETWEEN 1 AND 120000
          OR ordinal IS NULL OR maximum_cost IS NULL OR daily_limit IS NULL
          OR user_limit IS NULL OR global_limit IS NULL
          OR ordinal NOT BETWEEN 1 AND 100 OR maximum_cost NOT BETWEEN 0 AND 9007199254740991
          OR daily_limit < 0 OR user_limit NOT BETWEEN 0 AND 9007199254740991
          OR global_limit NOT BETWEEN 0 AND 9007199254740991 THEN RETURN 'unavailable'; END IF;
        lease_expires := app.assistant_quota_attempt_expiry(
          target_household, target_conversation, target_request, target_attempt, target_session);
        IF lease_expires IS NULL OR deadline <= pg_catalog.clock_timestamp() THEN RETURN 'unavailable'; END IF;
        -- Every ledger transition takes this lock after any household and session
        -- locks. Concurrent actors therefore see the same global admission order.
        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('app.assistant_quota_call', 0));
        checked_at := pg_catalog.clock_timestamp();
        IF deadline <= checked_at OR lease_expires <= checked_at
          OR app.assistant_quota_session_actor(target_session) IS DISTINCT FROM actor_id THEN
          RETURN 'unavailable';
        END IF;
        day_start := pg_catalog.date_trunc('day', checked_at, 'UTC');
        month_start := pg_catalog.date_trunc('month', checked_at, 'UTC');
        SELECT q.* INTO entry FROM app.assistant_quota_call q
          WHERE (q.user_id, q.request_id, q.call_ordinal) = (actor_id, target_request, ordinal);
        IF FOUND AND (entry.dispatched_at IS NOT NULL OR entry.expires_at > checked_at
          OR (entry.household_id, entry.conversation_id) <> (target_household, target_conversation)) THEN
          RETURN 'duplicate';
        END IF;

        SELECT count(DISTINCT q.request_id) FILTER (WHERE q.user_id = actor_id AND q.reserved_at >= day_start),
          COALESCE(bool_or(q.request_id = target_request) FILTER (WHERE q.user_id = actor_id AND q.reserved_at >= day_start), false),
          COALESCE(sum(COALESCE(q.estimated_cost_micros, q.maximum_cost_micros)) FILTER (WHERE q.user_id = actor_id), 0),
          COALESCE(sum(COALESCE(q.estimated_cost_micros, q.maximum_cost_micros)), 0)
          INTO day_count, already_counted, user_cost, global_cost
          FROM app.assistant_quota_call q WHERE q.reserved_at >= month_start
            AND (q.dispatched_at IS NOT NULL OR q.expires_at > checked_at);
        IF NOT already_counted AND day_count >= daily_limit THEN RETURN 'daily-limit'; END IF;
        IF user_limit = 0 OR user_cost + maximum_cost > user_limit THEN RETURN 'user-budget'; END IF;
        IF global_limit = 0 OR global_cost + maximum_cost > global_limit THEN RETURN 'global-budget'; END IF;
        IF deadline <= pg_catalog.clock_timestamp() THEN RETURN 'unavailable'; END IF;

        INSERT INTO app.assistant_quota_call AS q (
          user_id, request_id, call_ordinal, household_id, conversation_id, attempt_id, session_fence,
          provider, model, prompt_version, tariff_version, currency, maximum_cost_micros, reserved_at, expires_at
        ) VALUES (actor_id, target_request, ordinal, target_household, target_conversation, target_attempt,
          pg_catalog.sha256(pg_catalog.convert_to(target_session, 'UTF8')), call_provider, call_model, call_prompt,
          call_tariff, call_currency, maximum_cost, checked_at, LEAST(lease_expires, day_start + interval '24 hours'))
        ON CONFLICT (user_id, request_id, call_ordinal) DO UPDATE SET
          attempt_id = EXCLUDED.attempt_id, session_fence = EXCLUDED.session_fence, provider = EXCLUDED.provider,
          model = EXCLUDED.model, prompt_version = EXCLUDED.prompt_version, tariff_version = EXCLUDED.tariff_version,
          currency = EXCLUDED.currency, maximum_cost_micros = EXCLUDED.maximum_cost_micros,
          reserved_at = EXCLUDED.reserved_at, expires_at = EXCLUDED.expires_at;
        RETURN CASE WHEN (global_cost + maximum_cost) * 100 >= global_limit * 100 THEN 'reserved-global-100'
          WHEN (global_cost + maximum_cost) * 100 >= global_limit * 80 THEN 'reserved-global-80'
          WHEN (global_cost + maximum_cost) * 100 >= global_limit * 50 THEN 'reserved-global-50'
          ELSE 'reserved' END;
      END $$;

      CREATE FUNCTION app.dispatch_assistant_quota_call(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid, target_session text, ordinal integer,
        target_correlation uuid, wait_millis integer
      ) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
        deadline timestamptz := pg_catalog.statement_timestamp() + wait_millis * interval '1 millisecond';
        lease_expires timestamptz;
        checked_at timestamptz;
      BEGIN
        IF target_correlation IS NULL OR wait_millis IS NULL OR wait_millis NOT BETWEEN 1 AND 120000 THEN RETURN false; END IF;
        lease_expires := app.assistant_quota_attempt_expiry(
          target_household, target_conversation, target_request, target_attempt, target_session);
        IF lease_expires IS NULL OR deadline <= pg_catalog.clock_timestamp() THEN RETURN false; END IF;
        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('app.assistant_quota_call', 0));
        checked_at := pg_catalog.clock_timestamp();
        IF deadline <= checked_at OR lease_expires <= checked_at
          OR app.assistant_quota_session_actor(target_session) IS DISTINCT FROM actor_id THEN
          RETURN false;
        END IF;
        UPDATE app.assistant_quota_call q SET dispatched_at = checked_at, provider_correlation_id = target_correlation
          WHERE (q.user_id, q.request_id, q.call_ordinal, q.household_id, q.conversation_id, q.attempt_id)
            = (actor_id, target_request, ordinal, target_household, target_conversation, target_attempt)
            AND q.session_fence = pg_catalog.sha256(pg_catalog.convert_to(target_session, 'UTF8'))
            AND q.expires_at > checked_at AND q.dispatched_at IS NULL AND deadline > pg_catalog.clock_timestamp();
        RETURN FOUND;
      END $$;

      CREATE FUNCTION app.reconcile_assistant_quota_call(
        target_household uuid, target_conversation uuid, target_request uuid, target_attempt uuid, target_session text,
        ordinal integer, target_correlation uuid, observed_request text, observed_response text,
        observed_input bigint, observed_cached bigint, observed_cache_write bigint, observed_output bigint, observed_cost bigint
      ) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
        entry app.assistant_quota_call;
        receipt_only boolean := observed_input IS NULL AND observed_cached IS NULL AND observed_cache_write IS NULL
          AND observed_output IS NULL AND observed_cost IS NULL;
      BEGIN
        IF actor_id IS NULL OR target_correlation IS NULL OR target_session IS NULL THEN RETURN false; END IF;
        IF receipt_only THEN
          IF observed_request IS NULL AND observed_response IS NULL THEN RETURN false; END IF;
        ELSIF observed_input IS NULL OR observed_cached IS NULL OR observed_output IS NULL OR observed_cost IS NULL THEN
          RETURN false;
        END IF;
        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('app.assistant_quota_call', 0));
        -- The runtime received the provider response for this exact dispatch.
        -- Its correlation and attempt are server-only. Logout or conversation
        -- deletion during transport does not invalidate a provider charge.
        SELECT q.* INTO entry FROM app.assistant_quota_call q
          WHERE (q.user_id, q.request_id, q.call_ordinal, q.household_id, q.conversation_id, q.attempt_id)
            = (actor_id, target_request, ordinal, target_household, target_conversation, target_attempt)
            AND q.session_fence = pg_catalog.sha256(pg_catalog.convert_to(target_session, 'UTF8'))
            AND q.provider_correlation_id = target_correlation;
        IF NOT FOUND THEN RETURN false; END IF;
        IF (entry.provider_request_id IS NOT NULL AND observed_request IS NOT NULL AND entry.provider_request_id <> observed_request)
          OR (entry.provider_response_id IS NOT NULL AND observed_response IS NOT NULL AND entry.provider_response_id <> observed_response)
          THEN RETURN false; END IF;
        IF entry.reconciled_at IS NOT NULL THEN
          RETURN receipt_only OR (entry.input_tokens, entry.cached_input_tokens, entry.cache_write_tokens, entry.output_tokens, entry.estimated_cost_micros)
            IS NOT DISTINCT FROM (observed_input, observed_cached, observed_cache_write, observed_output, observed_cost);
        END IF;
        IF receipt_only THEN
          UPDATE app.assistant_quota_call q SET provider_request_id = COALESCE(q.provider_request_id, observed_request),
            provider_response_id = COALESCE(q.provider_response_id, observed_response)
            WHERE q.provider_correlation_id = target_correlation;
          RETURN FOUND;
        END IF;
        UPDATE app.assistant_quota_call q SET input_tokens = observed_input, cached_input_tokens = observed_cached,
          cache_write_tokens = observed_cache_write, output_tokens = observed_output, estimated_cost_micros = observed_cost,
          provider_request_id = COALESCE(q.provider_request_id, observed_request),
          provider_response_id = COALESCE(q.provider_response_id, observed_response),
          reconciled_at = pg_catalog.clock_timestamp(), reconciliation_source = 'provider-response'
          WHERE q.provider_correlation_id = target_correlation;
        RETURN FOUND;
      END $$;

      CREATE FUNCTION app.list_uncertain_assistant_quota_calls(from_time timestamptz, until_time timestamptz)
        RETURNS TABLE (provider text, correlation_id uuid, provider_request_id text, provider_response_id text,
          model text, tariff_version text, currency text, dispatched_at timestamptz, maximum_cost_micros bigint)
        LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
        SELECT q.provider, q.provider_correlation_id, q.provider_request_id, q.provider_response_id,
          q.model, q.tariff_version, q.currency, q.dispatched_at, q.maximum_cost_micros
          FROM app.assistant_quota_call q WHERE q.dispatched_at >= from_time AND q.dispatched_at < until_time
            AND q.expires_at <= pg_catalog.clock_timestamp() AND q.reconciled_at IS NULL
          ORDER BY q.dispatched_at, q.provider_correlation_id LIMIT 100
      $$;

      CREATE FUNCTION app.settle_uncertain_assistant_quota_call(
        target_provider text, target_correlation uuid, evidence_reference text,
        observed_input bigint, observed_cached bigint, observed_cache_write bigint, observed_output bigint, observed_cost bigint
      ) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        entry app.assistant_quota_call;
        source text;
      BEGIN
        IF evidence_reference IS NULL OR evidence_reference !~ '^[-a-zA-Z0-9._:]{1,160}$'
          OR observed_cost IS NULL THEN RETURN false; END IF;
        IF observed_input IS NULL AND observed_cached IS NULL AND observed_cache_write IS NULL
          AND observed_output IS NULL AND observed_cost = 0 THEN
          source := 'operator-no-charge';
        ELSIF observed_input IS NOT NULL AND observed_cached IS NOT NULL AND observed_output IS NOT NULL THEN
          source := 'operator-usage';
        ELSE
          RETURN false;
        END IF;
        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('app.assistant_quota_call', 0));
        SELECT q.* INTO entry FROM app.assistant_quota_call q
          WHERE (q.provider, q.provider_correlation_id) = (target_provider, target_correlation)
            AND q.expires_at <= pg_catalog.clock_timestamp();
        IF NOT FOUND THEN RETURN false; END IF;
        IF entry.reconciled_at IS NOT NULL THEN
          RETURN (entry.reconciliation_source, entry.reconciliation_evidence, entry.input_tokens, entry.cached_input_tokens,
            entry.cache_write_tokens, entry.output_tokens, entry.estimated_cost_micros)
            IS NOT DISTINCT FROM (source, evidence_reference, observed_input, observed_cached,
              observed_cache_write, observed_output, observed_cost);
        END IF;
        UPDATE app.assistant_quota_call q SET input_tokens = observed_input, cached_input_tokens = observed_cached,
          cache_write_tokens = observed_cache_write, output_tokens = observed_output, estimated_cost_micros = observed_cost,
          reconciled_at = pg_catalog.clock_timestamp(), reconciliation_source = source,
          reconciliation_evidence = evidence_reference, reconciled_by = session_user
          WHERE q.provider_correlation_id = target_correlation;
        RETURN FOUND;
      END $$;

      CREATE FUNCTION app.read_assistant_quota_usage(target_session text) RETURNS jsonb
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.assistant_quota_session_actor(target_session);
        checked_at timestamptz := pg_catalog.clock_timestamp();
      BEGIN
        IF actor_id IS NULL THEN RETURN NULL; END IF;
        RETURN (SELECT pg_catalog.jsonb_build_object(
          'dailyInteractions', count(DISTINCT q.request_id) FILTER (
            WHERE q.reserved_at >= pg_catalog.date_trunc('day', checked_at, 'UTC')),
          'monthlyCostMicros', COALESCE(sum(COALESCE(q.estimated_cost_micros, q.maximum_cost_micros)), 0))
          FROM app.assistant_quota_call q WHERE q.user_id = actor_id
            AND q.reserved_at >= pg_catalog.date_trunc('month', checked_at, 'UTC')
            AND (q.dispatched_at IS NOT NULL OR q.expires_at > checked_at));
      END $$;

      REVOKE ALL ON FUNCTION app.assistant_quota_session_actor(text),
        app.assistant_quota_attempt_expiry(uuid, uuid, uuid, uuid, text),
        app.reserve_assistant_quota_call(uuid, uuid, uuid, uuid, text, integer, text, text, text, text, text, bigint, integer, bigint, bigint, integer),
        app.dispatch_assistant_quota_call(uuid, uuid, uuid, uuid, text, integer, uuid, integer),
        app.reconcile_assistant_quota_call(uuid, uuid, uuid, uuid, text, integer, uuid, text, text, bigint, bigint, bigint, bigint, bigint),
        app.list_uncertain_assistant_quota_calls(timestamptz, timestamptz),
        app.settle_uncertain_assistant_quota_call(text, uuid, text, bigint, bigint, bigint, bigint, bigint),
        app.read_assistant_quota_usage(text) FROM PUBLIC, congelator_runtime;
      GRANT EXECUTE ON FUNCTION
        app.reserve_assistant_quota_call(uuid, uuid, uuid, uuid, text, integer, text, text, text, text, text, bigint, integer, bigint, bigint, integer),
        app.dispatch_assistant_quota_call(uuid, uuid, uuid, uuid, text, integer, uuid, integer),
        app.reconcile_assistant_quota_call(uuid, uuid, uuid, uuid, text, integer, uuid, text, text, bigint, bigint, bigint, bigint, bigint),
        app.read_assistant_quota_usage(text) TO congelator_runtime;
    `);
  }

  override down(): void {
    this.addSql(`
      DROP FUNCTION app.read_assistant_quota_usage(text),
        app.list_uncertain_assistant_quota_calls(timestamptz, timestamptz),
        app.settle_uncertain_assistant_quota_call(text, uuid, text, bigint, bigint, bigint, bigint, bigint),
        app.reconcile_assistant_quota_call(uuid, uuid, uuid, uuid, text, integer, uuid, text, text, bigint, bigint, bigint, bigint, bigint),
        app.dispatch_assistant_quota_call(uuid, uuid, uuid, uuid, text, integer, uuid, integer),
        app.reserve_assistant_quota_call(uuid, uuid, uuid, uuid, text, integer, text, text, text, text, text, bigint, integer, bigint, bigint, integer),
        app.assistant_quota_attempt_expiry(uuid, uuid, uuid, uuid, text), app.assistant_quota_session_actor(text);
      DROP TABLE app.assistant_quota_call;
    `);
  }
}
