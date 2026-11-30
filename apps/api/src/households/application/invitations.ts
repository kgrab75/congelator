import { isInvitationCode, normalizeInvitationEmail } from '../domain/invitation.js';

export interface InvitationStore {
  issue(actorId: string, householdId: string, email: string, codeHash: string): Promise<string | null>;
  accept(actorId: string, codeHash: string): Promise<string | null>;
}

export interface InvitationCodes {
  generate(): string;
  hash(code: string): string;
}

export class Invitations {
  constructor(private readonly store: InvitationStore, private readonly codes: InvitationCodes) {}

  async issue(actorId: string, householdId: string, email: unknown): Promise<{
    code: string;
    expiresAt: string;
  } | null> {
    const recipient = normalizeInvitationEmail(email);
    const code = this.codes.generate();
    const expiresAt = await this.store.issue(actorId, householdId, recipient, this.codes.hash(code));
    return expiresAt === null ? null : { code, expiresAt };
  }

  async accept(actorId: string, code: unknown): Promise<{ householdId: string } | null> {
    if (!isInvitationCode(code)) return null;
    const householdId = await this.store.accept(actorId, this.codes.hash(code));
    return householdId === null ? null : { householdId };
  }
}
