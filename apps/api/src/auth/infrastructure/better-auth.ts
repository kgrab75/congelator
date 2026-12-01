import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware, getAuthoritativeSessionFromCtx, isAPIError } from 'better-auth/api';
import { verifyPassword } from 'better-auth/crypto';
import { PostgresDialect } from 'kysely';
import type { Pool } from 'pg';
import { createEnrollmentPolicy } from '../application/enrollment.js';
import type { AuthEmail, EmailDelivery } from '../application/email-delivery.js';
import type { AuthSettings } from '../auth-settings.js';
import { authRateLimitStorage } from './rate-limit-storage.js';

const publicPaths = new Set([
  '/sign-up/email', '/sign-in/email', '/get-session', '/sign-out', '/revoke-sessions',
  '/send-verification-email', '/verify-email', '/request-password-reset',
  '/reset-password', '/reset-password/:token', '/sign-in/social', '/link-social',
  '/callback/:id',
]);

export const authClientIpHeader = 'x-congelator-client-ip';

async function withoutOAuthTokens() {
  // This app only uses Google to identify the account.
  return { data: { accessToken: null, refreshToken: null, idToken: null } };
}

function oauthErrorUrl(origin: string, pathname = '/') {
  return new URL(`${pathname}?oauth=error&error=authentication_failed`, origin);
}

function authPath(url: URL) {
  return decodeURI(url.pathname).replace(/\/+$/, '');
}

function sanitizeAuthRedirect(response: Response, requestPath: string, origin: string) {
  const location = response.headers.get('location');
  if (!location || response.status < 300 || response.status >= 400) return response;
  const target = new URL(location, origin);
  const targetPath = authPath(target);
  const callbackError = requestPath.startsWith('/api/auth/callback/') && target.searchParams.has('error');
  if (!callbackError && !target.searchParams.has('error_description') && targetPath !== '/api/auth/error') return response;

  // The account and sign-in screens are the supported error destinations.
  const path = target.origin === origin && targetPath === '/compte' ? '/compte' : '/';
  const headers = new Headers(response.headers);
  headers.set('location', oauthErrorUrl(origin, path).href);
  headers.delete('content-length');
  return new Response(null, { status: response.status, headers });
}

export function createAuth(
  database: Pool,
  settings: Pick<AuthSettings, 'origin' | 'secret' | 'approvedEmails' | 'google'>,
  mail: EmailDelivery,
  logger: { warn(message: string): void; error(message: string): void } = new Logger('Auth'),
) {
  const allowed = createEnrollmentPolicy(settings.approvedEmails);
  const credentials = new AsyncLocalStorage<{ proof?: string }>();
  const send = async (message: AuthEmail) => {
    try {
      await mail.send(message);
    } catch {
      logger.warn('Authentication email delivery failed');
    }
  };

  const auth = betterAuth({
    baseURL: settings.origin,
    secret: settings.secret,
    database: {
      dialect: new PostgresDialect({ pool: database }),
      type: 'postgres',
      schemaName: 'auth',
      transaction: true,
    },
    trustedOrigins: [settings.origin],
    logger: { disabled: true },
    onAPIError: { throw: true },
    telemetry: { enabled: false },
    advanced: {
      useSecureCookies: settings.origin.startsWith('https:'),
      disableOriginCheck: false,
      ipAddress: { ipAddressHeaders: [authClientIpHeader] },
      backgroundTasks: { handler: (task) => { void task; } },
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      autoSignIn: false,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: ({ user, url }) => send({ kind: 'reset-password', to: user.email, url }),
      password: {
        async verify(input) {
          const valid = await verifyPassword(input);
          const credential = credentials.getStore();
          if (!valid || !credential) return false;
          credential.proof = createHash('sha256').update(input.hash).digest('hex');
          return true;
        },
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: false,
      sendVerificationEmail: ({ user, url }) => send({ kind: 'verify-email', to: user.email, url }),
    },
    socialProviders: settings.google && {
      google: { ...settings.google, disableSignUp: true, disableIdTokenSignIn: true },
    },
    account: {
      accountLinking: {
        enabled: true,
        disableImplicitLinking: true,
        requireLocalEmailVerified: true,
        allowDifferentEmails: false,
      },
    },
    databaseHooks: {
      account: {
        create: { before: withoutOAuthTokens },
        update: { before: withoutOAuthTokens },
      },
      session: {
        create: {
          before: async (session) => {
            const proof = credentials.getStore()?.proof;
            if (proof) return { data: { ...session, passwordProof: proof } };
          },
        },
      },
    },
    session: {
      additionalFields: {
        passwordProof: { type: 'string', required: false, input: false, returned: false },
      },
    },
    rateLimit: {
      enabled: true,
      storage: 'database',
      customStorage: authRateLimitStorage(database, publicPaths),
      customRules: {
        '/sign-in/email': { window: 60, max: 10 },
        '/sign-up/email': { window: 60, max: 5 },
        '/request-password-reset': { window: 60, max: 5 },
        '/send-verification-email': { window: 60, max: 5 },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (!publicPaths.has(ctx.path)) throw new APIError('NOT_FOUND');
        if (ctx.path === '/sign-up/email') {
          if (typeof ctx.body?.email !== 'string' || !allowed(ctx.body.email)) {
            throw new APIError('FORBIDDEN', { message: 'Registration unavailable' });
          }
          // Mailbox control must precede choosing a usable password.
          return { context: { body: { ...ctx.body, password: randomBytes(32).toString('base64url') } } };
        }
        if (ctx.path === '/sign-in/social' || ctx.path === '/link-social') {
          if (ctx.body?.provider !== 'google' || ctx.body.idToken || ctx.body.scopes?.length ||
              ctx.body.additionalParams) throw new APIError('BAD_REQUEST');
        }
        const expected = ctx.request?.headers.get('x-congelator-expected-actor');
        if (ctx.path === '/link-social' || (ctx.path === '/sign-out' && expected != null)) {
          const session = await getAuthoritativeSessionFromCtx(ctx);
          if (ctx.path === '/link-social' && !session?.user.emailVerified) throw new APIError('FORBIDDEN');
          if (expected != null && expected !== session?.user.id) throw new APIError('UNAUTHORIZED');
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (!ctx.request) return;
        const body: unknown = ctx.context.returned;
        if (!body || typeof body !== 'object' || isAPIError(body) || body instanceof Response) return;
        if (ctx.path === '/sign-in/email') {
          const { token, ...result } = body as Record<string, unknown>;
          void token;
          return ctx.json(result);
        }
        if (ctx.path === '/get-session') {
          const { session, user } = body as { session?: { expiresAt: unknown }; user?: unknown };
          if (session) return ctx.json({ session: { expiresAt: session.expiresAt }, user });
        }
      }),
    },
  });
  return {
    ...auth,
    handler: (request: Request) => credentials.run({}, async () => {
      try {
        const url = new URL(request.url);
        const requestPath = authPath(url);
        if (request.method === 'GET' && requestPath === '/api/auth/error') {
          return Response.redirect(oauthErrorUrl(settings.origin));
        }
        const observing = request.method === 'GET' && url.pathname === '/api/auth/session-state';
        const guardedSignOut = request.method === 'POST' && url.pathname === '/api/auth/sign-out'
          && request.headers.has('x-congelator-expected-actor');
        if (observing) {
          url.pathname = '/api/auth/get-session';
          url.search = 'disableCookieCache=true&disableRefresh=true';
          request = new Request(url, { headers: request.headers, signal: request.signal });
        }
        let response = await auth.handler(request);
        const location = response.headers.get('location');
        if (request.method === 'POST' && requestPath.startsWith('/api/auth/callback/')
          && location && response.status >= 300 && response.status < 400) {
          // Better Auth converts POST callbacks to a GET at the same endpoint.
          // Continue internally so unverified provider data never becomes a browser URL.
          const next = new URL(location, settings.origin);
          if (next.origin !== settings.origin || authPath(next) !== requestPath) {
            return Response.redirect(oauthErrorUrl(settings.origin));
          }
          next.pathname = requestPath;
          const headers = new Headers(request.headers);
          headers.delete('content-length');
          headers.delete('content-type');
          response = await auth.handler(new Request(next, { headers, signal: request.signal }));
        }
        if (guardedSignOut && response.ok) {
          // Better Auth can report success when its session delete threw an error.
          const remaining = await auth.api.getSession({
            headers: request.headers, query: { disableCookieCache: true, disableRefresh: true },
          });
          if (remaining) throw new Error('Session revocation did not complete');
        }
        if (response.status < 500 && (observing || guardedSignOut) && response.headers.has('set-cookie')) {
          // A late response cannot overwrite a cookie set by a newer login.
          // Guarded sign-out revokes its session in Better Auth before returning.
          const headers = new Headers(response.headers);
          headers.delete('set-cookie');
          return new Response(response.body, { headers, status: response.status, statusText: response.statusText });
        }
        if (response.status < 500) return sanitizeAuthRedirect(response, requestPath, settings.origin);
      } catch {
        // The adapter and router can throw errors containing SQL details.
      }
      logger.error('Authentication request failed');
      return Response.json({ message: 'Authentication unavailable' }, { status: 500 });
    }),
  };
}
