const emailAddress = /^[^@ ,<>]+@[^@ ,<>]+\.[^@ ,<>]+$/;
const printableEmail = /^[\x21-\x7e]+$/;
const invitationCode = /^[A-Za-z0-9_-]{43}$/;

export class InvalidInvitationEmail extends Error {
  constructor() {
    super('Invalid invitation email');
  }
}

export function normalizeInvitationEmail(input: unknown): string {
  if (typeof input !== 'string') throw new InvalidInvitationEmail();
  const email = input.trim();
  if (email.length > 254 || !printableEmail.test(email) || !emailAddress.test(email)) {
    throw new InvalidInvitationEmail();
  }
  return email.toLowerCase();
}

export function isInvitationCode(input: unknown): input is string {
  return typeof input === 'string' && input.length === 43 && invitationCode.test(input);
}
