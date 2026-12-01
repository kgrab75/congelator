import { addStock } from '../domain/stock.js';
import type { Quantity, StockAdded } from '../domain/stock.js';
export interface AddStock { productId: string; freezerId: string; locationId: string; quantity: Quantity }
export interface LocationPathSegment { name: string; ordinal: number | null }
export interface StockEntry extends AddStock { lotId: string; positionId: string; locationPath?: LocationPathSegment[] }
export type AddResult = { status: 'created'; stock: StockEntry } | { status: 'unavailable' } | { status: 'conflict' };
export interface InventoryStore {
  add(actor: string, householdId: string, commandId: string, event: StockAdded): Promise<AddResult>;
  list(actor: string, householdId: string): Promise<StockEntry[] | null>;
}
export class Inventory {
  constructor(private readonly store: InventoryStore) {}
  async add(actor: string, householdId: string, commandId: string, input: Omit<AddStock, 'quantity'> & { quantity: unknown }): Promise<AddResult> {
    const event = addStock(input.productId, input.freezerId, input.locationId, input.quantity);
    return this.store.add(actor, householdId, commandId, event);
  }
  list(actor: string, householdId: string) { return this.store.list(actor, householdId); }
}
