import nodemailer from 'nodemailer';
import type { EmailDelivery } from '../application/email-delivery.js';

export function createSmtpEmailDelivery(url: string, from: string): EmailDelivery {
  const endpoint = new URL(url);
  const secure = endpoint.protocol === 'smtps:';
  const transport = nodemailer.createTransport({
    host: endpoint.hostname.replace(/^\[|\]$/g, ''),
    port: endpoint.port ? Number(endpoint.port) : secure ? 465 : 25,
    secure,
    auth: endpoint.username ? {
      user: decodeURIComponent(endpoint.username), pass: decodeURIComponent(endpoint.password),
    } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });
  return {
    async send({ kind, to, url }) {
      const subject = kind === 'verify-email'
        ? 'Vérifiez votre adresse Congelator'
        : 'Réinitialisez votre mot de passe Congelator';
      await transport.sendMail({ from, to, subject, text: `${subject}\n\n${url}\n` });
    },
  };
}
