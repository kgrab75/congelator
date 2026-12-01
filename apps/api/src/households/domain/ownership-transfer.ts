export class InvalidOwnershipRecipient extends Error {
  constructor() {
    super('Provide a different household member');
  }
}

export function requireOwnershipRecipient(ownerId: string, value: unknown): string {
  if (typeof value !== 'string' || value === ownerId || !value.trim() || value.includes('\0') || !value.isWellFormed()) {
    throw new InvalidOwnershipRecipient();
  }
  return value;
}
