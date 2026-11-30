import { expect, it } from 'vitest';
import { readAuthSettings } from '../src/auth/auth-settings.ts';

const local = {
  CONGELATOR_AUTH_ORIGIN: 'http://127.0.0.1:3000',
  CONGELATOR_AUTH_SECRET: 'synthetic-only-secret-for-config-tests',
  CONGELATOR_AUTH_DATABASE_URL: 'postgresql://congelator_runtime:synthetic@127.0.0.1/congelator',
  CONGELATOR_AUTH_SMTP_URL: 'smtp://127.0.0.1:1025',
  CONGELATOR_AUTH_MAIL_FROM: 'auth@example.test',
};

it('preserves the unconfigured API while rejecting partial auth configuration', () => {
  expect(readAuthSettings({})).toBeUndefined();
  expect(() => readAuthSettings({ CONGELATOR_AUTH_ORIGIN: local.CONGELATOR_AUTH_ORIGIN }))
    .toThrow('CONGELATOR_AUTH_SECRET');
  expect(readAuthSettings(local)).toMatchObject({ approvedEmails: [], trustLoopbackProxy: false });
});

it('rejects unsafe origin, credential and transport overrides without echoing values', () => {
  expect(() => readAuthSettings({ ...local, NODE_ENV: 'production' })).toThrow('CONGELATOR_AUTH_ORIGIN');
  expect(() => readAuthSettings({
    ...local, CONGELATOR_AUTH_DATABASE_URL: `${local.CONGELATOR_AUTH_DATABASE_URL}?user=administrator`,
  })).toThrow(/^CONGELATOR_AUTH_DATABASE_URL must connect/);
  expect(() => readAuthSettings({
    ...local, CONGELATOR_AUTH_SMTP_URL: 'smtps://synthetic@smtp.example.test?tls.rejectUnauthorized=false',
  })).toThrow(/^CONGELATOR_AUTH_SMTP_URL must only contain/);
});
