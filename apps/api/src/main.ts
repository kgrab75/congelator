import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import { Pool } from 'pg';
import { createApp } from './app.js';
import { readAuthSettings } from './auth/auth-settings.js';
import { readAssistantSettings } from './assistant/assistant-settings.js';
import { createInventoryAssistant, promptVersion } from './assistant/infrastructure/openai-assistant.js';
import { PostgresAssistantQuota } from './assistant/infrastructure/postgres-assistant-quota.js';
import { readQuotaSettings } from './assistant/quota-settings.js';
import { createAuth } from './auth/infrastructure/better-auth.js';
import { createSmtpEmailDelivery } from './auth/infrastructure/smtp-email-delivery.js';
import { operationalLogger } from './observability/http.js';
import { assertRuntimeDatabase } from './observability/probes.js';
import { requestTracing } from './observability/tracing.js';
import { parseApiPort } from './port.js';

const logger = operationalLogger();
let database: Pool | undefined;
let tracing: ReturnType<typeof requestTracing>;
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let stage = 'configuration';

try {
  const port = parseApiPort(process.env.CONGELATOR_API_PORT);
  const settings = readAuthSettings(process.env);
  const assistantSettings = readAssistantSettings(process.env);
  tracing = requestTracing(process.env.CONGELATOR_OTLP_TRACES_URL);
  const observations = { logger, ...tracing };
  stage = 'initialization';
  if (settings) {
    const pool = new Pool({ connectionString: settings.databaseUrl, connectionTimeoutMillis: 5_000 });
    database = pool;
    pool.on('error', () => logger.warn({ event: 'database.idle_connection_error' }));
    await assertRuntimeDatabase(pool);
    const quota = new PostgresAssistantQuota(pool, (threshold) => logger.warn({ event: 'assistant.global_budget_threshold', threshold }));
    const quotaSettings = assistantSettings && readQuotaSettings(process.env, assistantSettings.model, promptVersion);
    const auth = createAuth(pool, settings, createSmtpEmailDelivery(settings.smtpUrl, settings.mailFrom), logger.child({ component: 'auth' }));
    app = await createApp({ abortOnError: false }, {
      handler: toNodeHandler(auth),
      trustLoopbackProxy: settings.trustLoopbackProxy,
      googleEnabled: Boolean(settings.google),
      checkReadiness: () => assertRuntimeDatabase(pool),
      close: () => pool.end(),
      households: {
        pool,
        origin: settings.origin,
        async resolveActor(headers) {
          const session = await auth.api.getSession({
            headers: fromNodeHeaders(headers), query: { disableCookieCache: true, disableRefresh: true },
          });
          return session?.user.emailVerified ? session.user.id : null;
        },
      },
      async resolveAssistantSession(headers) {
        const session = await auth.api.getSession({
          headers: fromNodeHeaders(headers), query: { disableCookieCache: true, disableRefresh: true },
        });
        return session?.user.emailVerified ? { actor: session.user.id, sessionId: session.session.id } : null;
      },
      assistantQuota: quota,
      assistantQuotaSettings: quotaSettings,
      assistant: assistantSettings
        ? createInventoryAssistant(assistantSettings.model, assistantSettings.apiKey, {
          quota,
          settings: quotaSettings,
        })
        : undefined,
    }, observations);
  } else {
    app = await createApp({ abortOnError: false }, undefined, observations);
  }
  stage = 'listen';
  app.enableShutdownHooks();
  await app.listen(port, '127.0.0.1');
  logger.info({ event: 'api.listening', port: Number(new URL(await app.getUrl()).port) });
} catch {
  logger.error({ event: 'api.startup_failed', stage });
  const cleanup = app ? [app.close()] : [database?.end(), tracing?.shutdown()];
  if ((await Promise.allSettled(cleanup)).some((result) => result.status === 'rejected')) {
    logger.error({ event: 'api.cleanup_failed' });
  }
  process.exitCode = 1;
}
