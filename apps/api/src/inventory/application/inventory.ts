import { addStock, changePosition, withdrawalAmount } from '../domain/stock.js';
import type { MovePosition, PositionCommand, Quantity, StockAdded, StockPosition, StockPositionChanged, WithdrawPosition } from '../domain/stock.js';
export interface AddStock { productId: string; freezerId: string; locationId: string; quantity: Quantity }
export interface LocationPathSegment { name: string; ordinal: number | null }
export interface StockEntry extends AddStock { lotId: string; positionId: string; locationPath?: LocationPathSegment[] }
export type AddResult = { status: 'created'; stock: StockEntry } | { status: 'unavailable' } | { status: 'conflict' };
export type ChangeResult = { status: 'applied' | 'unavailable' | 'conflict' };
type PositionDecision = (before: StockPosition) => StockPositionChanged | null;
export interface InventoryStore {
  change(actor: string, householdId: string, commandId: string, command: PositionCommand, decide: PositionDecision): Promise<ChangeResult>;
  add(actor: string, householdId: string, commandId: string, event: StockAdded): Promise<AddResult>;
  list(actor: string, householdId: string): Promise<StockEntry[] | null>;
}
export class Inventory {
  constructor(private readonly store: InventoryStore) {}
  async add(actor: string, householdId: string, commandId: string, input: Omit<AddStock, 'quantity'> & { quantity: unknown }): Promise<AddResult> {
    const event = addStock(input.productId, input.freezerId, input.locationId, input.quantity);
    return this.store.add(actor, householdId, commandId, event);
  }
  async change(actor: string, householdId: string, commandId: string,
    input: MovePosition | (Omit<WithdrawPosition, 'amount'> & { amount: unknown }),
  ): Promise<ChangeResult> {
    const command: PositionCommand = input.operation === 'MOVE'
      ? input : { ...input, amount: withdrawalAmount(input.amount) };
    return this.store.change(actor, householdId, commandId, command, (before) => changePosition(before, command));
  }
  list(actor: string, householdId: string) { return this.store.list(actor, householdId); }
}
