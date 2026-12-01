import { isInvitationCode } from '../domain/invitation.js';
import { requireOwnershipRecipient } from '../domain/ownership-transfer.js';
import type { InvitationCodes } from './invitations.js';

export type MembershipEnd = 'ended' | 'transfer_required' | 'unavailable';

export interface HouseholdLifecycleStore {
  endMembership(actorId: string, householdId: string, memberId: string | null): Promise<MembershipEnd>;
  prepareDeletion(actorId: string, householdId: string, digest: string): Promise<{
    name: string;
    expiresAt: string;
  } | null>;
  deleteHousehold(actorId: string, householdId: string, digest: string): Promise<boolean>;
}

export class HouseholdLifecycle {
  constructor(private readonly store: HouseholdLifecycleStore, private readonly codes: InvitationCodes) {}

  async removeMember(actorId: string, householdId: string, memberId: unknown): Promise<MembershipEnd> {
    return this.store.endMembership(actorId, householdId, requireOwnershipRecipient(actorId, memberId));
  }

  leave(actorId: string, householdId: string) {
    return this.store.endMembership(actorId, householdId, null);
  }

  async prepareDeletion(actorId: string, householdId: string): Promise<{
    name: string;
    expiresAt: string;
    code: string;
  } | null> {
    const code = this.codes.generate();
    const confirmation = await this.store.prepareDeletion(actorId, householdId, this.codes.hash(code));
    return confirmation && { ...confirmation, code };
  }

  async confirmDeletion(actorId: string, householdId: string, code: unknown): Promise<boolean> {
    if (!isInvitationCode(code)) return false;
    return this.store.deleteHousehold(actorId, householdId, this.codes.hash(code));
  }
}
