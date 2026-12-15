import { addStock, changePosition, containerTypes, correctPosition, quantity, reconcileMissingPosition, splitPosition, stockEquivalence, summarizeStock, undoSnapshots, withdrawalAmount } from '../domain/stock.js';
import type { ContainerType, Equivalence, MovePosition, PositionCommand, PositionQuantityContext, Quantity, StockAdded, StockPosition, StockPositionChanged, UndoSnapshot, WithdrawPosition, WithdrawalAmount } from '../domain/stock.js';
export interface AddStock { productId: string; freezerId: string; locationId: string; quantity: Quantity }
export interface LocationPathSegment { name: string; ordinal: number | null }
export interface StockEntry extends AddStock {
  lotId: string; positionId: string; version: number; individualContainer: boolean;
  containerType?: ContainerType; locationPath?: LocationPathSegment[];
}
export type StockLocation = Pick<StockPosition, 'freezerId' | 'locationId'>;
export interface SplitPackaging { type: ContainerType; destinations: StockLocation[] }
export interface SplitStock {
  positionId: string; sourceFreezerId: string; sourceLocationId: string; quantities: string[]; packaging?: SplitPackaging;
  additionCommandId?: string;
}
export interface CorrectStock { positionId: string; expectedVersion: number; quantity: Quantity | null }
export interface ReconcileMissing { movementId: string; expectedVersion: number; freezerId: string; locationId: string; quantity: Quantity; individualContainer: boolean }
export interface HistoryState extends StockLocation { quantity: Quantity; containerType?: ContainerType }
export interface HistoryChild extends HistoryState { positionId: string }
export interface RawHistoryEntry {
  id: string; lotId: string; positionId: string; productId: string; actorId: string; operation: string;
  source: string; occurredAt: string;
  reverseOf: string | null;
  reconciles: string | null; lotVersion: number; positionPresent: boolean;
  details: { before?: HistoryState | null; after?: HistoryState | null; quantity?: Quantity; freezerId?: string;
    locationId?: string; amount?: WithdrawalAmount; containers?: HistoryChild[]; removedContainers?: HistoryChild[] };
}
export interface HistoryEntry extends Omit<RawHistoryEntry, 'details'> {
  before: HistoryState | null; after: HistoryState | null; children: HistoryChild[]; removedChildren: HistoryChild[]; amount?: WithdrawalAmount;
}
export type AddResult = { status: 'created'; stock: StockEntry } | { status: 'unavailable' } | { status: 'conflict' };
export type ChangeResult = { status: 'applied' | 'unavailable' | 'conflict' };
type PositionDecision = (before: StockPosition, context?: PositionQuantityContext) => StockPositionChanged | null;
export const equivalenceScopes = ['PRODUCT', 'POSITION'] as const;
export type EquivalenceScope = typeof equivalenceScopes[number];
export interface ScopedEquivalence { scope: EquivalenceScope; targetId: string; rule: Equivalence }
export interface StockProjection { entry: StockEntry; equivalence?: Equivalence }
export interface InventoryStore {
  reconcileMissing(actor: string, householdId: string, commandId: string, input: ReconcileMissing): Promise<ChangeResult>;
  undo(actor: string, householdId: string, commandId: string, movementId: string,
    decide: (before: UndoSnapshot[], after: UndoSnapshot[], version: number, currentVersion: number) => UndoSnapshot[] | null): Promise<ChangeResult>;
  correct(actor: string, householdId: string, commandId: string, input: CorrectStock,
    decide: (source: StockPosition) => StockPosition | null): Promise<ChangeResult>;
  history(actor: string, householdId: string): Promise<RawHistoryEntry[] | null>;
  split(actor: string, householdId: string, commandId: string, input: SplitStock, decide: (source: Quantity) => string[] | null): Promise<ChangeResult>;
  change(actor: string, householdId: string, commandId: string, command: PositionCommand, decide: PositionDecision): Promise<ChangeResult>;
  add(actor: string, householdId: string, commandId: string, event: StockAdded): Promise<AddResult>;
  list(actor: string, householdId: string): Promise<StockProjection[] | null>;
  listEquivalences(actor: string, householdId: string): Promise<ScopedEquivalence[] | null>;
  setEquivalence(actor: string, householdId: string, scope: EquivalenceScope, targetId: string, rule: Equivalence | null): Promise<boolean>;
}
export class Inventory {
  constructor(private readonly store: InventoryStore) {}
  reconcileMissing(actor: string, householdId: string, commandId: string,
    input: Omit<ReconcileMissing, 'quantity'> & { quantity: unknown }) {
    const observed = reconcileMissingPosition(input.freezerId, input.locationId, input.quantity);
    return this.store.reconcileMissing(actor, householdId, commandId, { ...input, quantity: observed.quantity });
  }
  undo(actor: string, householdId: string, commandId: string, movementId: string) {
    return this.store.undo(actor, householdId, commandId, movementId, (before, after, version, currentVersion) => {
      const ids = [...new Set([...before, ...after].map((snapshot) => snapshot.positionId))].sort();
      if (new Set(before.map((snapshot) => snapshot.positionId)).size !== before.length
        || new Set(after.map((snapshot) => snapshot.positionId)).size !== after.length) return null;
      const changes = ids.map((positionId) => {
        const previous = before.find((snapshot) => snapshot.positionId === positionId) ?? null;
        const current = after.find((snapshot) => snapshot.positionId === positionId) ?? null;
        return { positionId, before: previous, after: current, current };
      });
      const result = undoSnapshots(changes, version, currentVersion);
      return result ? result.flatMap(({ after: snapshot }) => snapshot ? [snapshot] : []) : null;
    });
  }
  correct(actor: string, householdId: string, commandId: string, input: Omit<CorrectStock, 'quantity'> & { quantity: unknown }) {
    const observed = input.quantity === null ? null : quantity(input.quantity);
    const command: CorrectStock = { ...input, quantity: observed };
    return this.store.correct(actor, householdId, commandId, command, (before) => correctPosition(before, observed));
  }
  async history(actor: string, householdId: string): Promise<HistoryEntry[] | null> {
    const entries = await this.store.history(actor, householdId);
    if (entries === null) return null;
    return entries.map(({ details, ...entry }) => {
      const state = (value: HistoryState | null | undefined): HistoryState | null => value
        ? { freezerId: value.freezerId, locationId: value.locationId, quantity: value.quantity,
          ...(value.containerType !== undefined && { containerType: value.containerType }) } : null;
      const added = details.quantity && details.freezerId && details.locationId
        ? { freezerId: details.freezerId, locationId: details.locationId, quantity: details.quantity } : null;
      return { ...entry, before: state(details.before), after: state(details.after) ?? added,
        children: (details.containers ?? []).map((child) => ({ positionId: child.positionId, ...state(child)! })),
        removedChildren: (details.removedContainers ?? []).map((child) => ({ positionId: child.positionId, ...state(child)! })),
        ...(details.amount ? { amount: details.amount } : {}) };
    });
  }
  async split(actor: string, householdId: string, commandId: string, input: SplitStock): Promise<ChangeResult> {
    const { packaging, quantities } = input;
    if (packaging && (!containerTypes.includes(packaging.type) || packaging.destinations.length !== quantities.length)) {
      return { status: 'conflict' };
    }
    return this.store.split(actor, householdId, commandId, input,
      (source) => splitPosition(source, quantities, packaging ? 1 : 2)?.map((part) => part.value) ?? null);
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
