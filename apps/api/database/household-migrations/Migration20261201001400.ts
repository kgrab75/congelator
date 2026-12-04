import { Migration } from '@mikro-orm/migrations';

export class Migration20261201001400 extends Migration {
  override up(): void {
    this.addSql(`
      ALTER TABLE app.stock_movement DROP CONSTRAINT stock_movement_source_check;
      ALTER TABLE app.stock_movement ADD CONSTRAINT stock_movement_source_check CHECK (source IN ('MANUAL', 'ASSISTANT'));
      CREATE FUNCTION app.mark_assistant_stock_movement() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
      BEGIN
        IF pg_catalog.current_setting('app.stock_source', true) = 'ASSISTANT' THEN NEW.source := 'ASSISTANT'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER assistant_stock_movement_source BEFORE INSERT ON app.stock_movement
        FOR EACH ROW EXECUTE FUNCTION app.mark_assistant_stock_movement();
      REVOKE ALL ON FUNCTION app.mark_assistant_stock_movement() FROM PUBLIC, congelator_runtime;

      CREATE TABLE app.assistant_pending_action (
        household_id uuid NOT NULL,
        user_id text NOT NULL,
        id uuid NOT NULL,
        command_ids uuid[] NOT NULL CHECK (pg_catalog.cardinality(command_ids) > 0),
        payload jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(payload) IN ('object', 'array')),
        expected_versions jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(expected_versions) = 'object'),
        created_at timestamptz NOT NULL,
        expires_at timestamptz NOT NULL CHECK (expires_at = created_at + interval '5 minutes'),
        state text NOT NULL CHECK (state IN ('PENDING', 'EXECUTING', 'COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED')),
        result jsonb CHECK (pg_catalog.jsonb_typeof(result) = 'object'),
        PRIMARY KEY (household_id, user_id, id),
        FOREIGN KEY (household_id, user_id) REFERENCES app.membership(household_id, user_id) ON DELETE CASCADE,
        CHECK ((state IN ('COMPLETED', 'FAILED')) = (result IS NOT NULL))
      );

      ALTER TABLE app.assistant_pending_action ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.assistant_pending_action FORCE ROW LEVEL SECURITY;
      REVOKE ALL ON app.assistant_pending_action FROM PUBLIC, congelator_runtime;
      CREATE POLICY assistant_pending_action_actor ON app.assistant_pending_action TO congelator_migrator
        USING (
          user_id = nullif(pg_catalog.current_setting('app.user_id', true), '')
          AND EXISTS (SELECT 1 FROM app.membership m
            WHERE (m.household_id, m.user_id) = (assistant_pending_action.household_id, assistant_pending_action.user_id))
        );

      CREATE TABLE app.assistant_clarification (
        household_id uuid NOT NULL,
        user_id text NOT NULL,
        id uuid NOT NULL,
        state text NOT NULL CHECK (state IN ('OPEN', 'CLOSED')),
        revision integer NOT NULL CHECK (revision > 0),
        progress jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(progress) = 'object'),
        PRIMARY KEY (household_id, user_id, id),
        FOREIGN KEY (household_id, user_id) REFERENCES app.membership(household_id, user_id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX assistant_clarification_open ON app.assistant_clarification (household_id, user_id) WHERE state = 'OPEN';
      ALTER TABLE app.assistant_clarification ENABLE ROW LEVEL SECURITY;
      ALTER TABLE app.assistant_clarification FORCE ROW LEVEL SECURITY;
      REVOKE ALL ON app.assistant_clarification FROM PUBLIC, congelator_runtime;
      CREATE POLICY assistant_clarification_actor ON app.assistant_clarification TO congelator_migrator
        USING (
          user_id = nullif(pg_catalog.current_setting('app.user_id', true), '')
          AND EXISTS (SELECT 1 FROM app.membership m
            WHERE (m.household_id, m.user_id) = (assistant_clarification.household_id, assistant_clarification.user_id))
        );

      CREATE FUNCTION app.delete_conversation_pending_actions() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      BEGIN
        DELETE FROM app.assistant_pending_action p WHERE (p.household_id, p.user_id) = (OLD.household_id, OLD.user_id);
        DELETE FROM app.assistant_clarification c WHERE (c.household_id, c.user_id) = (OLD.household_id, OLD.user_id);
        RETURN OLD;
      END $$;

      CREATE TRIGGER delete_conversation_pending_actions AFTER DELETE ON app.assistant_conversation
        FOR EACH ROW EXECUTE FUNCTION app.delete_conversation_pending_actions();
      REVOKE ALL ON FUNCTION app.delete_conversation_pending_actions() FROM PUBLIC, congelator_runtime;

      CREATE FUNCTION app.begin_assistant_pending_action(target_household uuid) RETURNS text
        LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := nullif(pg_catalog.current_setting('app.user_id', true), '');
      BEGIN
        IF actor_id IS NULL OR target_household IS NULL THEN RETURN NULL; END IF;
        PERFORM app.lock_household_lifecycle(target_household);
        RETURN (SELECT m.user_id FROM app.membership m WHERE (m.household_id, m.user_id) = (target_household, actor_id));
      END $$;

      CREATE FUNCTION app.lock_assistant_action_scope(target_household uuid)
        RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$ SELECT app.begin_assistant_pending_action(target_household) IS NOT NULL $$;

      CREATE FUNCTION app.read_assistant_clarification(target_household uuid, clarification_id uuid)
        RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_pending_action(target_household);
      BEGIN
        IF actor_id IS NULL THEN RETURN NULL; END IF;
        RETURN (SELECT pg_catalog.jsonb_build_object('id', c.id, 'revision', c.revision, 'state', c.state, 'progress', c.progress)
          FROM app.assistant_clarification c
          WHERE (c.household_id, c.user_id) = (target_household, actor_id)
            AND CASE WHEN clarification_id IS NULL THEN c.state = 'OPEN' ELSE c.id = clarification_id END);
      END $$;

      CREATE FUNCTION app.save_assistant_clarification(
        target_household uuid, clarification_id uuid, expected_revision integer, next_state text, next_progress jsonb
      ) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_pending_action(target_household);
      BEGIN
        IF actor_id IS NULL OR clarification_id IS NULL OR next_state IS NULL OR next_state NOT IN ('OPEN', 'CLOSED')
          OR pg_catalog.jsonb_typeof(next_progress) IS DISTINCT FROM 'object'
          OR pg_catalog.jsonb_typeof(next_progress->'remaining') IS DISTINCT FROM 'array'
          OR pg_catalog.jsonb_typeof(next_progress->'applied') IS DISTINCT FROM 'array'
          OR (next_state = 'CLOSED' AND next_progress->'remaining' <> '[]'::jsonb) THEN RETURN false; END IF;
        IF expected_revision = 0 AND next_state = 'OPEN' THEN
          INSERT INTO app.assistant_clarification (household_id, user_id, id, revision, state, progress)
            VALUES (target_household, actor_id, clarification_id, 1, next_state, next_progress)
            ON CONFLICT DO NOTHING;
        ELSE
          UPDATE app.assistant_clarification c
            SET revision = c.revision + 1, state = next_state, progress = next_progress
            WHERE (c.household_id, c.user_id, c.id, c.revision) =
              (target_household, actor_id, clarification_id, expected_revision) AND c.state = 'OPEN'
              AND (next_progress->'applied') @> (c.progress->'applied');
        END IF;
        RETURN FOUND;
      END $$;
      CREATE FUNCTION app.prepare_assistant_pending_action(
        target_household uuid, target_action uuid, action_commands uuid[], action_payload jsonb, action_versions jsonb
      ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_pending_action(target_household);
        previous app.assistant_pending_action%ROWTYPE;
        prepared_at timestamptz;
      BEGIN
        IF actor_id IS NULL OR target_action IS NULL THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;
        IF action_commands IS NULL OR pg_catalog.array_ndims(action_commands) IS DISTINCT FROM 1
          OR pg_catalog.cardinality(action_commands) <> (SELECT count(DISTINCT id) FROM pg_catalog.unnest(action_commands) AS command(id))
          OR action_payload IS NULL OR pg_catalog.jsonb_typeof(action_payload) NOT IN ('object', 'array')
          OR pg_catalog.jsonb_typeof(action_versions) IS DISTINCT FROM 'object' THEN
          RETURN '{"status":"conflict"}'::jsonb;
        END IF;
        IF EXISTS (
          SELECT 1 FROM pg_catalog.jsonb_each(action_versions) AS expected(lot_id, version)
          WHERE expected.lot_id COLLATE "C" !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            OR pg_catalog.jsonb_typeof(expected.version) <> 'object'
            OR CASE WHEN pg_catalog.jsonb_typeof(expected.version) = 'object'
              THEN (SELECT count(*) FROM pg_catalog.jsonb_object_keys(expected.version)) ELSE 0 END <> 2
            OR pg_catalog.jsonb_typeof(expected.version->'version') IS DISTINCT FROM 'number'
            OR (expected.version->>'version') COLLATE "C" !~ '^[1-9][0-9]{0,9}$'
            OR NOT pg_catalog.pg_input_is_valid(expected.version->>'version', 'integer')
            OR pg_catalog.jsonb_typeof(expected.version->'equivalenceVersion') IS DISTINCT FROM 'string'
            OR (expected.version->>'equivalenceVersion') COLLATE "C" !~ '^(0|[1-9][0-9]{0,18})$'
            OR NOT pg_catalog.pg_input_is_valid(expected.version->>'equivalenceVersion', 'bigint')
        ) THEN RETURN '{"status":"conflict"}'::jsonb; END IF;

        SELECT p.* INTO previous FROM app.assistant_pending_action p
          WHERE (p.household_id, p.user_id, p.id) = (target_household, actor_id, target_action);
        IF FOUND THEN
          IF previous.state = 'PENDING' AND previous.expires_at > pg_catalog.clock_timestamp()
            AND (previous.command_ids, previous.payload, previous.expected_versions) = (action_commands, action_payload, action_versions) THEN
            RETURN pg_catalog.jsonb_build_object('status', 'prepared', 'expiresAt', previous.expires_at);
          END IF;
          RETURN '{"status":"conflict"}'::jsonb;
        END IF;
        IF EXISTS (
          SELECT 1 FROM app.assistant_pending_action p
          WHERE (p.household_id, p.user_id) = (target_household, actor_id) AND p.command_ids && action_commands
        ) THEN RETURN '{"status":"conflict"}'::jsonb; END IF;

        prepared_at := pg_catalog.clock_timestamp();
        INSERT INTO app.assistant_pending_action (
          household_id, user_id, id, command_ids, payload, expected_versions, created_at, expires_at, state
        ) VALUES (
          target_household, actor_id, target_action, action_commands, action_payload, action_versions,
          prepared_at, prepared_at + interval '5 minutes', 'PENDING'
        );
        RETURN pg_catalog.jsonb_build_object('status', 'prepared', 'expiresAt', prepared_at + interval '5 minutes');
      END $$;

      CREATE FUNCTION app.claim_assistant_pending_action(target_household uuid, target_action uuid)
        RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_pending_action(target_household);
        pending app.assistant_pending_action%ROWTYPE;
      BEGIN
        IF actor_id IS NULL OR target_action IS NULL THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;
        SELECT p.* INTO pending FROM app.assistant_pending_action p
          WHERE (p.household_id, p.user_id, p.id) = (target_household, actor_id, target_action) FOR UPDATE;
        IF NOT FOUND THEN RETURN '{"status":"unavailable"}'::jsonb; END IF;
        CASE pending.state
          WHEN 'COMPLETED' THEN RETURN pg_catalog.jsonb_build_object('status', 'completed', 'result', pending.result);
          WHEN 'EXPIRED' THEN RETURN '{"status":"expired"}'::jsonb;
          WHEN 'FAILED' THEN RETURN '{"status":"conflict"}'::jsonb;
          WHEN 'PENDING' THEN NULL;
          ELSE RETURN '{"status":"unavailable"}'::jsonb;
        END CASE;

        IF pending.expires_at <= pg_catalog.clock_timestamp() THEN
          UPDATE app.assistant_pending_action p SET state = 'EXPIRED'
            WHERE (p.household_id, p.user_id, p.id) = (target_household, actor_id, target_action);
          RETURN '{"status":"expired"}'::jsonb;
        END IF;
        IF EXISTS (
          SELECT 1 FROM pg_catalog.jsonb_each(pending.expected_versions) AS expected(lot_id, version)
          WHERE NOT EXISTS (
            SELECT 1 FROM app.stock_lot lot
            WHERE (lot.household_id, lot.id, lot.version, lot.undo_equivalence_version) =
              (target_household, expected.lot_id::uuid, (expected.version->>'version')::integer,
                (expected.version->>'equivalenceVersion')::bigint)
            FOR UPDATE
          )
        ) THEN
          UPDATE app.assistant_pending_action p SET state = 'FAILED', result = '{"status":"conflict"}'::jsonb
            WHERE (p.household_id, p.user_id, p.id) = (target_household, actor_id, target_action);
          RETURN '{"status":"conflict"}'::jsonb;
        END IF;

        -- Recheck the deadline after taking every lock, then hand the snapshot to this transaction only.
        UPDATE app.assistant_pending_action p SET state = CASE
          WHEN p.expires_at <= pg_catalog.clock_timestamp() THEN 'EXPIRED' ELSE 'EXECUTING' END
          WHERE (p.household_id, p.user_id, p.id) = (target_household, actor_id, target_action) RETURNING p.state INTO pending.state;
        IF pending.state = 'EXPIRED' THEN RETURN '{"status":"expired"}'::jsonb; END IF;
        RETURN pg_catalog.jsonb_build_object('status', 'claimed', 'commandIds', pending.command_ids,
          'payload', pending.payload, 'expectedVersions', pending.expected_versions);
      END $$;

      CREATE FUNCTION app.finish_assistant_pending_action(
        target_household uuid, target_action uuid, outcome text, action_result jsonb
      ) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_pending_action(target_household);
      BEGIN
        IF actor_id IS NULL OR outcome IS NULL OR outcome NOT IN ('COMPLETED', 'FAILED')
          OR pg_catalog.jsonb_typeof(action_result) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
        IF outcome = 'COMPLETED' AND EXISTS (
          SELECT 1 FROM app.assistant_pending_action p
          WHERE (p.household_id, p.user_id, p.id) = (target_household, actor_id, target_action) AND p.state = 'EXECUTING'
        ) THEN
          -- Resolve deferred stock FK checks before testing the deadline. They can wait for
          -- row locks and would otherwise run after the pending action's commit guard.
          SET CONSTRAINTS app.stock_lot_household_id_product_id_fkey, app.stock_position_location,
            app.stock_movement_undo_original IMMEDIATE;
        END IF;
        UPDATE app.assistant_pending_action p SET state = outcome, result = action_result
          WHERE (p.household_id, p.user_id, p.id) = (target_household, actor_id, target_action) AND p.state = 'EXECUTING'
            AND (outcome = 'FAILED' OR p.expires_at > pg_catalog.clock_timestamp());
        RETURN FOUND;
      END $$;

      CREATE FUNCTION app.cancel_assistant_pending_action(target_household uuid, target_action uuid)
        RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      DECLARE
        actor_id text := app.begin_assistant_pending_action(target_household);
        final_state text;
      BEGIN
        IF actor_id IS NULL THEN RETURN false; END IF;
        UPDATE app.assistant_pending_action p SET state = CASE
          WHEN p.expires_at <= pg_catalog.clock_timestamp() THEN 'EXPIRED' ELSE 'CANCELLED' END
          WHERE (p.household_id, p.user_id, p.id) = (target_household, actor_id, target_action) AND p.state = 'PENDING'
          RETURNING p.state INTO final_state;
        RETURN coalesce(final_state = 'CANCELLED', false);
      END $$;

      CREATE FUNCTION app.guard_assistant_pending_action_completion() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET row_security = on
      AS $$
      BEGIN
        -- EXECUTING is visible only to the transaction that claimed the action.
        IF NOT EXISTS (
          SELECT 1 FROM app.assistant_pending_action p
          WHERE (p.household_id, p.user_id, p.id) = (NEW.household_id, NEW.user_id, NEW.id)
            AND (p.state = 'FAILED' OR (p.state = 'COMPLETED' AND p.expires_at > pg_catalog.clock_timestamp()))
        ) THEN
          RAISE EXCEPTION 'Assistant pending action must complete before commit' USING ERRCODE = '23514';
        END IF;
        RETURN NULL;
      END $$;
      CREATE CONSTRAINT TRIGGER assistant_pending_action_completion
        AFTER UPDATE ON app.assistant_pending_action DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (NEW.state = 'EXECUTING') EXECUTE FUNCTION app.guard_assistant_pending_action_completion();

      REVOKE ALL ON FUNCTION app.begin_assistant_pending_action(uuid),
        app.lock_assistant_action_scope(uuid), app.read_assistant_clarification(uuid, uuid),
        app.save_assistant_clarification(uuid, uuid, integer, text, jsonb),
        app.prepare_assistant_pending_action(uuid, uuid, uuid[], jsonb, jsonb),
        app.claim_assistant_pending_action(uuid, uuid), app.finish_assistant_pending_action(uuid, uuid, text, jsonb),
        app.cancel_assistant_pending_action(uuid, uuid), app.guard_assistant_pending_action_completion()
        FROM PUBLIC, congelator_runtime;
      GRANT EXECUTE ON FUNCTION app.prepare_assistant_pending_action(uuid, uuid, uuid[], jsonb, jsonb),
        app.lock_assistant_action_scope(uuid), app.read_assistant_clarification(uuid, uuid),
        app.save_assistant_clarification(uuid, uuid, integer, text, jsonb),
        app.claim_assistant_pending_action(uuid, uuid), app.finish_assistant_pending_action(uuid, uuid, text, jsonb),
        app.cancel_assistant_pending_action(uuid, uuid) TO congelator_runtime;
    `);
  }

  override down(): void {
    this.addSql(`
      DROP TRIGGER delete_conversation_pending_actions ON app.assistant_conversation;
      DROP FUNCTION app.delete_conversation_pending_actions();
      DROP TABLE app.assistant_clarification;
      DROP TABLE app.assistant_pending_action;
      DROP TRIGGER assistant_stock_movement_source ON app.stock_movement;
      DROP FUNCTION app.mark_assistant_stock_movement();
      ALTER TABLE app.stock_movement DROP CONSTRAINT stock_movement_source_check;
      ALTER TABLE app.stock_movement ADD CONSTRAINT stock_movement_source_check CHECK (source = 'MANUAL');
      DROP FUNCTION app.lock_assistant_action_scope(uuid), app.read_assistant_clarification(uuid, uuid),
        app.save_assistant_clarification(uuid, uuid, integer, text, jsonb),
        app.prepare_assistant_pending_action(uuid, uuid, uuid[], jsonb, jsonb),
        app.claim_assistant_pending_action(uuid, uuid), app.finish_assistant_pending_action(uuid, uuid, text, jsonb),
        app.cancel_assistant_pending_action(uuid, uuid), app.begin_assistant_pending_action(uuid),
        app.guard_assistant_pending_action_completion();
    `);
  }
}
