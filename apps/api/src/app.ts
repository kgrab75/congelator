import 'reflect-metadata';
import type { NestApplicationOptions } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import express from 'express';
import type { RequestHandler } from 'express';
import { AppModule } from './app.module.js';
import { authClientIpHeader } from './auth/infrastructure/better-auth.js';
import { FreezersModule } from './freezers/feature/freezers.module.js';
import { HouseholdsModule } from './households/feature/households.module.js';
import type { HouseholdFeatureOptions } from './households/feature/households.module.js';

interface AuthRuntime {
  handler: RequestHandler;
  trustLoopbackProxy: boolean;
  googleEnabled?: boolean;
  close?: () => Promise<void>;
  households?: HouseholdFeatureOptions;
}

export function createApp(options?: NestApplicationOptions, auth?: AuthRuntime) {
  if (!auth) return NestFactory.create(AppModule, options);

  const server = express();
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
  const households = auth.households;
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
      HouseholdsModule.register(access), FreezersModule.register(access),
    ] : [],
    providers: [{
      provide: 'AUTH_SHUTDOWN',
      useValue: { onApplicationShutdown: () => auth.close?.() },
    }],
  };
  return NestFactory.create(module, new ExpressAdapter(server), options);
}
