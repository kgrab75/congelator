import { addStock, changePosition, splitPosition, stockEquivalence, summarizeStock, withdrawalAmount } from '../domain/stock.js';
import type { Equivalence, MovePosition, PositionCommand, PositionQuantityContext, Quantity, StockAdded, StockPosition, StockPositionChanged, WithdrawPosition } from '../domain/stock.js';
export interface AddStock { productId: string; freezerId: string; locationId: string; quantity: Quantity }
export interface LocationPathSegment { name: string; ordinal: number | null }
export interface StockEntry extends AddStock { lotId: string; positionId: string; individualContainer: boolean; locationPath?: LocationPathSegment[] }
export interface SplitStock { positionId: string; sourceFreezerId: string; sourceLocationId: string; quantities: string[] }
export type AddResult = { status: 'created'; stock: StockEntry } | { status: 'unavailable' } | { status: 'conflict' };
export type ChangeResult = { status: 'applied' | 'unavailable' | 'conflict' };
type PositionDecision = (before: StockPosition, context?: PositionQuantityContext) => StockPositionChanged | null;
export const equivalenceScopes = ['PRODUCT', 'POSITION'] as const;
export type EquivalenceScope = typeof equivalenceScopes[number];
export interface ScopedEquivalence { scope: EquivalenceScope; targetId: string; rule: Equivalence }
export interface StockProjection { entry: StockEntry; equivalence?: Equivalence }
export interface InventoryStore {
  split(actor: string, householdId: string, commandId: string, input: SplitStock, decide: (source: Quantity) => string[] | null): Promise<ChangeResult>;
  change(actor: string, householdId: string, commandId: string, command: PositionCommand, decide: PositionDecision): Promise<ChangeResult>;
  add(actor: string, householdId: string, commandId: string, event: StockAdded): Promise<AddResult>;
  list(actor: string, householdId: string): Promise<StockProjection[] | null>;
  listEquivalences(actor: string, householdId: string): Promise<ScopedEquivalence[] | null>;
  setEquivalence(actor: string, householdId: string, scope: EquivalenceScope, targetId: string, rule: Equivalence | null): Promise<boolean>;
}
export class Inventory {
  constructor(private readonly store: InventoryStore) {}
  split(actor: string, householdId: string, commandId: string, input: SplitStock) {
    return this.store.split(actor, householdId, commandId, input,
      (source) => splitPosition(source, input.quantities)?.map((part) => part.value) ?? null);
  }
  async add(actor: string, householdId: string, commandId: string, input: Omit<AddStock, 'quantity'> & { quantity: unknown }): Promise<AddResult> {
    const event = addStock(input.productId, input.freezerId, input.locationId, input.quantity);
    return this.store.add(actor, householdId, commandId, event);
  }
  async change(actor: string, householdId: string, commandId: string,
    input: MovePosition | (Omit<WithdrawPosition, 'amount'> & { amount: unknown }),
  ): Promise<ChangeResult> {
    const command: PositionCommand = input.operation === 'MOVE'
      ? input : { ...input, amount: withdrawalAmount(input.amount) };
    return this.store.change(actor, householdId, commandId, command, (before, context) => changePosition(before, command, context));
  }
  async list(actor: string, householdId: string) {
    const stock = await this.store.list(actor, householdId);
    return stock?.map(({ entry }) => entry) ?? null;
  }
  async totals(actor: string, householdId: string) {
    const stock = await this.store.list(actor, householdId);
    return stock === null ? null : summarizeStock(stock.map(({ entry, equivalence }) => ({ ...entry, equivalence })));
  }
  listEquivalences(actor: string, householdId: string) {
    return this.store.listEquivalences(actor, householdId);
  }
  setEquivalence(actor: string, householdId: string, scope: EquivalenceScope, targetId: string, input: unknown) {
    return this.store.setEquivalence(actor, householdId, scope, targetId, stockEquivalence(input));
  }
  clearEquivalence(actor: string, householdId: string, scope: EquivalenceScope, targetId: string) {
    return this.store.setEquivalence(actor, householdId, scope, targetId, null);
  }
}
