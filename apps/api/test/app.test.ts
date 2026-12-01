import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Load the emitted ESM while checking its interface against the source.
const { createApp } = await import(new URL('../dist/app.js', import.meta.url).href) as typeof import('../src/app.js');
const { AppController } = await import(new URL('../dist/app.controller.js', import.meta.url).href) as typeof import('../src/app.controller.js');
const { AppService } = await import(new URL('../dist/app.service.js', import.meta.url).href) as typeof import('../src/app.service.js');

describe('compiled API', () => {
  let app: INestApplication | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    app = await createApp({ logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('emits AppService as the controller constructor parameter type', () => {
    expect(Reflect.getMetadata('design:paramtypes', AppController)).toEqual([AppService]);
  });

  it('identifies the service at GET /api', async () => {
    const response = await fetch(`${baseUrl}/api`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ service: 'congelator' });
  });

  it('reports liveness and standalone readiness without reflecting probe input', async () => {
    for (const [path, status] of [['health', 'ok'], ['ready', 'ready']] as const) {
      const response = await fetch(`${baseUrl}/api/${path}?token=synthetic-probe-secret`, {
        headers: { authorization: 'Bearer synthetic-probe-credential', 'x-request-id': 'synthetic-request-id' },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-request-id')).toMatch(/^[a-f0-9-]{36}$/);
      expect(await response.json()).toEqual({ status });
    }
  });

  it('returns 404 for an unknown route', async () => {
    const response = await fetch(`${baseUrl}/missing/synthetic-path-token?secret=synthetic-query-secret`);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ statusCode: 404, message: 'Not Found' });
  });

  it('omits submitted values from framework replies to malformed JSON', async () => {
    const response = await fetch(`${baseUrl}/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'synthetic-json-secret',
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ statusCode: 400, message: 'Bad Request' });
  });
});
