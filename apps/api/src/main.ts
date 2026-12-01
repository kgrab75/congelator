import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import { Pool } from 'pg';
import { createApp } from './app.js';
import { readAuthSettings } from './auth/auth-settings.js';
import { createAuth } from './auth/infrastructure/better-auth.js';
import { createSmtpEmailDelivery } from './auth/infrastructure/smtp-email-delivery.js';
import { parseApiPort } from './port.js';

const port = parseApiPort(process.env.CONGELATOR_API_PORT);
const settings = readAuthSettings(process.env);
const database = settings && new Pool({ connectionString: settings.databaseUrl, connectionTimeoutMillis: 5_000 });
let app;
try {
  if (settings && database) {
    const result = await database.query<{ role: string }>(
      'SELECT current_user AS role FROM (SELECT count(*) FROM auth."user" WHERE false) AS auth_schema',
    );
    if (result.rows[0]?.role !== 'congelator_runtime') throw new Error('Unexpected database role');
    const auth = createAuth(database, settings, createSmtpEmailDelivery(settings.smtpUrl, settings.mailFrom));
    app = await createApp({ abortOnError: false }, {
      handler: toNodeHandler(auth),
      trustLoopbackProxy: settings.trustLoopbackProxy,
      googleEnabled: Boolean(settings.google),
      close: () => database.end(),
      households: {
        pool: database,
        origin: settings.origin,
        async resolveActor(headers) {
          const session = await auth.api.getSession({
            headers: fromNodeHeaders(headers), query: { disableCookieCache: true, disableRefresh: true },
          });
          return session?.user.emailVerified ? session.user.id : null;
        },
      },
    });
  } else {
    app = await createApp();
  }
} catch {
  await database?.end();
  throw new Error('Could not initialize authentication. Check the runtime database and AUTH-001 migration.');
}
app.enableShutdownHooks();
await app.listen(port, '127.0.0.1');
console.log(`Congelator API listening at ${await app.getUrl()}`);
