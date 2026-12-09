import 'reflect-metadata';
import type { NestApplicationOptions } from '@nestjs/common';
import { HttpAdapterHost, NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import express from 'express';
import type { Request, RequestHandler } from 'express';
import { AppModule } from './app.module.js';
import { authClientIpHeader } from './auth/infrastructure/better-auth.js';
import { InventoryModule } from './inventory/feature/inventory.module.js';
import { AssistantModule } from './assistant/feature/assistant.module.js';
import type { PostgresAssistantQuota } from './assistant/infrastructure/postgres-assistant-quota.js';
import type { MeteredModelSettings } from './assistant/infrastructure/metered-model.js';
import type { AssistantPort } from './assistant/application/assistant.js';
import { CatalogModule } from './catalog/feature/catalog.module.js';
import { PreferencesModule } from './preferences/feature/preferences.module.js';
import { FreezersModule } from './freezers/feature/freezers.module.js';
import { HouseholdsModule } from './households/feature/households.module.js';
import type { HouseholdFeatureOptions } from './households/feature/households.module.js';
import { FrameworkErrorFilter } from './observability/framework-errors.js';
import { observeRequests } from './observability/http.js';
import type { HttpObservability } from './observability/http.js';
import { registerProbes } from './observability/probes.js';

interface AuthRuntime {
  handler: RequestHandler;
  trustLoopbackProxy: boolean;
  googleEnabled?: boolean;
  close?: () => Promise<void>;
  checkReadiness?: () => Promise<void>;
  households?: HouseholdFeatureOptions;
  assistant?: AssistantPort;
  assistantQuota?: PostgresAssistantQuota;
  assistantQuotaSettings?: MeteredModelSettings;
  resolveAssistantSession?: (headers: Request['headers']) => Promise<{ actor: string; sessionId: string } | null>;
}

export async function createApp(options?: NestApplicationOptions, auth?: AuthRuntime, observability: HttpObservability = {}) {
  const server = express();
  server.use(observeRequests(observability));
  registerProbes(server, Boolean(auth), auth?.checkReadiness);

  if (auth) {
    if (auth.trustLoopbackProxy) server.set('trust proxy', 'loopback');
    server.get('/api/auth-capabilities', (_request, response) => {
      response.set('Cache-Control', 'no-store').json({ google: auth.googleEnabled === true });
    });
    server.all('/api/auth/{*path}', async (request, response, next) => {
      response.set('Cache-Control', 'no-store');
      // Replace any caller-supplied value before Better Auth determines the rate-limit key.
      request.headers[authClientIpHeader] = request.ip ?? request.socket.remoteAddress;
      try {
        await auth.handler(request, response, next);
      } catch {
        if (response.headersSent) response.end();
        else response.status(500).json({ message: 'Authentication unavailable' });
      }
    });
  }
  const households = auth?.households;
  const access = households && {
    ...households,
    async resolveActor(headers: Parameters<HouseholdFeatureOptions['resolveActor']>[0]) {
      const actor = await households.resolveActor(headers);
      const expected = headers['x-congelator-expected-actor'];
      // The session remains authoritative. Reject a browser request made from a
      // workspace whose cached identity no longer matches the current cookie.
      if (expected !== undefined && expected !== actor) return null;
      return actor;
    },
  };
  const module = {
    module: AppModule,
    imports: access ? [
      HouseholdsModule.register(access), FreezersModule.register(access), CatalogModule.register(access), InventoryModule.register(access),
      AssistantModule.register({ ...access, agent: auth?.assistant, quota: auth?.assistantQuota, quotaSettings: auth?.assistantQuotaSettings,
        resolveSession: auth?.resolveAssistantSession,
        observeFailure: (event) => observability.logger?.warn({ event: 'assistant.run_failure', ...event }) }),
      PreferencesModule.register({ ...access, resolveSession: auth?.resolveAssistantSession }),
    ] : [],
    providers: [{
      provide: 'API_SHUTDOWN',
      useValue: {
        async onApplicationShutdown() {
          const results = await Promise.allSettled([auth?.close?.(), observability.shutdown?.()]);
          if (results.some(({ status }) => status === 'rejected')) {
            observability.logger?.error({ event: 'api.cleanup_failed' });
          }
        },
      },
    }],
  };
  const app = await NestFactory.create(module, new ExpressAdapter(server), { logger: false, ...options });
  app.useGlobalFilters(new FrameworkErrorFilter(app.get(HttpAdapterHost).httpAdapter));
  return app;
}
