export interface AuthSettings {
  origin: string;
  secret: string;
  approvedEmails: readonly string[];
  databaseUrl: string;
  smtpUrl: string;
  mailFrom: string;
  google?: { clientId: string; clientSecret: string };
  trustLoopbackProxy: boolean;
}

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
const emailAddress = /^[^@\s,<>]+@[^@\s,<>]+\.[^@\s,<>]+$/;

function parseUrl(name: string, value: string) {
  try {
    return new URL(value);
  } catch {
    throw new Error(`${name} must be a URL`);
  }
}

export function readAuthSettings(env: NodeJS.ProcessEnv): AuthSettings | undefined {
  if (!Object.keys(env).some((name) => name.startsWith('CONGELATOR_AUTH_'))) return;
  const read = (suffix: string) => {
    const name = `CONGELATOR_AUTH_${suffix}`;
    const value = env[name];
    if (!value?.trim()) throw new Error(`Set ${name} to configure authentication`);
    return value;
  };
  const origin = parseUrl('CONGELATOR_AUTH_ORIGIN', read('ORIGIN'));
  if ((origin.protocol !== 'https:' &&
      !(origin.protocol === 'http:' && loopbackHosts.has(origin.hostname) && env.NODE_ENV !== 'production')) ||
      origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('CONGELATOR_AUTH_ORIGIN must be an HTTPS origin or a development HTTP loopback origin');
  }
  const secret = read('SECRET');
  if (secret.length < 32) throw new Error('CONGELATOR_AUTH_SECRET must be at least 32 characters');
  const databaseUrl = parseUrl('CONGELATOR_AUTH_DATABASE_URL', read('DATABASE_URL'));
  if (!['postgres:', 'postgresql:'].includes(databaseUrl.protocol) ||
      databaseUrl.username !== 'congelator_runtime' || !databaseUrl.password ||
      !databaseUrl.hostname || databaseUrl.pathname !== '/congelator' ||
      [...databaseUrl.searchParams].some(([name, value]) => name !== 'sslmode' || value !== 'verify-full')) {
    throw new Error('CONGELATOR_AUTH_DATABASE_URL must connect to congelator as congelator_runtime');
  }
  const smtpUrl = parseUrl('CONGELATOR_AUTH_SMTP_URL', read('SMTP_URL'));
  if (smtpUrl.protocol !== 'smtps:' &&
      !(smtpUrl.protocol === 'smtp:' && loopbackHosts.has(smtpUrl.hostname) && env.NODE_ENV !== 'production')) {
    throw new Error('CONGELATOR_AUTH_SMTP_URL must use TLS or a development loopback Mailpit listener');
  }
  // Nodemailer treats URL query values as transport options, including TLS settings.
  if (!smtpUrl.hostname || smtpUrl.search || smtpUrl.hash || !['', '/'].includes(smtpUrl.pathname)) {
    throw new Error('CONGELATOR_AUTH_SMTP_URL must only contain the SMTP host, port and optional credentials');
  }
  const mailFrom = read('MAIL_FROM');
  const approvedEmails = (env.CONGELATOR_AUTH_APPROVED_EMAILS ?? '').split(',').map((email) => email.trim()).filter(Boolean);
  if (![mailFrom, ...approvedEmails].every((email) => emailAddress.test(email))) {
    throw new Error('Authentication mail sender and approved addresses must be email addresses');
  }
  const google = env.CONGELATOR_AUTH_GOOGLE_CLIENT_ID || env.CONGELATOR_AUTH_GOOGLE_CLIENT_SECRET
    ? { clientId: read('GOOGLE_CLIENT_ID'), clientSecret: read('GOOGLE_CLIENT_SECRET') }
    : undefined;
  const trustProxy = env.CONGELATOR_AUTH_TRUST_LOOPBACK_PROXY;
  if (trustProxy !== undefined && trustProxy !== 'true' && trustProxy !== 'false') {
    throw new Error('CONGELATOR_AUTH_TRUST_LOOPBACK_PROXY must be true or false');
  }
  return {
    origin: origin.origin, secret, approvedEmails, databaseUrl: databaseUrl.href,
    smtpUrl: smtpUrl.href, mailFrom, google, trustLoopbackProxy: trustProxy === 'true',
  };
}
