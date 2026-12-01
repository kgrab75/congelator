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
  close?: () => Promise<void>;
  households?: HouseholdFeatureOptions;
}

export function createApp(options?: NestApplicationOptions, auth?: AuthRuntime) {
  if (!auth) return NestFactory.create(AppModule, options);

  const server = express();
  if (auth.trustLoopbackProxy) server.set('trust proxy', 'loopback');
  server.all('/api/auth/{*path}', async (request, response, next) => {
    // Replace any caller-supplied value before Better Auth determines the rate-limit key.
    request.headers[authClientIpHeader] = request.ip ?? request.socket.remoteAddress;
    try {
      await auth.handler(request, response, next);
    } catch {
      if (response.headersSent) response.end();
      else response.status(500).json({ message: 'Authentication unavailable' });
    }
  });
  const module = {
    module: AppModule,
    imports: auth.households ? [
      HouseholdsModule.register(auth.households), FreezersModule.register(auth.households),
    ] : [],
    providers: [{
      provide: 'AUTH_SHUTDOWN',
      useValue: { onApplicationShutdown: () => auth.close?.() },
    }],
  };
  return NestFactory.create(module, new ExpressAdapter(server), options);
}
