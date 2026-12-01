import { equipmentName, freezerTemplate, isFixedLocation } from '../domain/freezer.js';
import type { FreezerTemplate } from '../domain/freezer.js';
import { checkHierarchyChange } from '../domain/location-hierarchy.js';

export interface FreezerSummary {
  id: string;
  name: string;
  template: FreezerTemplate;
  rootLocationId: string;
}

export interface StorageLocation {
  id: string;
  parentId: string | null;
  name: string;
  position: number;
}

export interface FreezerDetail extends FreezerSummary {
  locations: StorageLocation[];
}

export type StructureChange =
  | { kind: 'renameFreezer'; name: string }
  | { kind: 'addLocation'; name: string; parentId: string }
  | { kind: 'renameLocation'; locationId: string; name: string }
  | { kind: 'moveLocation'; locationId: string; parentId: string }
  | { kind: 'removeLocation'; locationId: string };

export type ChangeResult = { status: 'done'; createdId?: string } | { status: 'unavailable' | 'conflict' };

export interface FreezerStore {
  list(actor: string, householdId: string): Promise<FreezerSummary[] | null>;
  find(actor: string, householdId: string, freezerId: string): Promise<FreezerDetail | null>;
  create(actor: string, householdId: string, name: string, template: FreezerTemplate): Promise<FreezerDetail | null>;
  change(actor: string, householdId: string, freezerId: string, command: StructureChange): Promise<ChangeResult>;
}

export class Freezers {
  constructor(private readonly store: FreezerStore) {}

  list(actor: string, householdId: string) {
    return this.store.list(actor, householdId);
  }

  find(actor: string, householdId: string, freezerId: string) {
    return this.store.find(actor, householdId, freezerId);
  }

  async create(actor: string, householdId: string, name: unknown, template: unknown) {
    return this.store.create(actor, householdId, equipmentName(name), freezerTemplate(template));
  }

  async rename(actor: string, householdId: string, freezerId: string, name: unknown) {
    return this.store.change(actor, householdId, freezerId, { kind: 'renameFreezer', name: equipmentName(name) });
  }

  async add(actor: string, householdId: string, freezerId: string, parentId: string, name: unknown) {
    return this.store.change(actor, householdId, freezerId, { kind: 'addLocation', parentId, name: equipmentName(name) });
  }

  async renameLocation(actor: string, householdId: string, freezerId: string, locationId: string, name: unknown) {
    return this.changeLocation(actor, householdId, freezerId, { kind: 'renameLocation', locationId, name: equipmentName(name) });
  }

  move(actor: string, householdId: string, freezerId: string, locationId: string, parentId: string) {
    return this.changeLocation(actor, householdId, freezerId, { kind: 'moveLocation', locationId, parentId });
  }

  remove(actor: string, householdId: string, freezerId: string, locationId: string) {
    return this.changeLocation(actor, householdId, freezerId, { kind: 'removeLocation', locationId });
  }

  private async changeLocation(
    actor: string, householdId: string, freezerId: string, command: Extract<StructureChange, { locationId: string }>,
  ): Promise<ChangeResult> {
    const isRoot = isFixedLocation(freezerId, command.locationId);
    if (isRoot || command.kind !== 'renameLocation') {
      const current = await this.store.find(actor, householdId, freezerId);
      if (!current) return { status: 'unavailable' };
      if (isRoot) return { status: 'conflict' };
      if (command.kind !== 'renameLocation') {
        const status = checkHierarchyChange(current.locations, command.locationId, command);
        if (status !== 'allowed') return { status };
      }
    }
    // The store rechecks the structure and membership under the mutation's database lock.
    return this.store.change(actor, householdId, freezerId, command);
  }
}
