import { normalizeHouseholdName } from '../domain/household-name.js';
import { requireOwnershipRecipient } from '../domain/ownership-transfer.js';

export interface HouseholdMembership {
  id: string;
  name: string;
  createdAt: string;
  role: 'OWNER' | 'MEMBER';
}

export interface HouseholdMember {
  id: string;
  name: string;
  role: HouseholdMembership['role'];
}

export interface HouseholdStore {
  create(actorId: string, name: string): Promise<HouseholdMembership>;
  list(actorId: string): Promise<HouseholdMembership[]>;
  find(actorId: string, householdId: string): Promise<HouseholdMembership | null>;
  members(actorId: string, householdId: string): Promise<HouseholdMember[] | null>;
  transferOwnership(actorId: string, householdId: string, recipientId: string): Promise<boolean>;
}

export class Households {
  constructor(private readonly store: HouseholdStore) {}

  async create(actorId: string, name: unknown) {
    return this.store.create(actorId, normalizeHouseholdName(name));
  }

  list(actorId: string) {
    return this.store.list(actorId);
  }

  find(actorId: string, householdId: string) {
    return this.store.find(actorId, householdId);
  }

  members(actorId: string, householdId: string) {
    return this.store.members(actorId, householdId);
  }

  async transferOwnership(actorId: string, householdId: string, recipientId: unknown): Promise<boolean> {
    return this.store.transferOwnership(actorId, householdId, requireOwnershipRecipient(actorId, recipientId));
  }
}
