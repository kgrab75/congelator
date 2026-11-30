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
  '/callback/:id', '/error',
]);

export const authClientIpHeader = 'x-congelator-client-ip';

async function withoutOAuthTokens() {
  // This app only uses Google to identify the account.
  return { data: { accessToken: null, refreshToken: null, idToken: null } };
}

export function createAuth(
  database: Pool,
  settings: Pick<AuthSettings, 'origin' | 'secret' | 'approvedEmails' | 'google'>,
  mail: EmailDelivery,
) {
  const allowed = createEnrollmentPolicy(settings.approvedEmails);
  const credentials = new AsyncLocalStorage<{ proof?: string }>();
  const logger = new Logger('Auth');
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
        if (ctx.path === '/link-social') {
          const session = await getAuthoritativeSessionFromCtx(ctx);
          if (!session?.user.emailVerified) throw new APIError('FORBIDDEN');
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
        const response = await auth.handler(request);
        if (response.status < 500) return response;
      } catch {
        // The adapter and router can throw errors containing SQL details.
      }
      logger.error('Authentication request failed');
      return Response.json({ message: 'Authentication unavailable' }, { status: 500 });
    }),
  };
}
