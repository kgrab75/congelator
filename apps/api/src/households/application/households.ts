import { normalizeHouseholdName } from '../domain/household-name.js';

export interface HouseholdMembership {
  id: string;
  name: string;
  createdAt: string;
  role: 'OWNER' | 'MEMBER';
}

export interface HouseholdStore {
  create(actorId: string, name: string): Promise<HouseholdMembership>;
  list(actorId: string): Promise<HouseholdMembership[]>;
  find(actorId: string, householdId: string): Promise<HouseholdMembership | null>;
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
}
