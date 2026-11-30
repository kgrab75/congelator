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

  it('returns 404 for an unknown route', async () => {
    const response = await fetch(`${baseUrl}/missing`);
    expect(response.status).toBe(404);
    await response.text();
  });
});
