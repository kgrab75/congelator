import { arraySchema, objectSchema, schemaRef, textField } from '../../http/public-contract.js';
import { equivalenceScopes } from '../application/inventory.js';
import { containerTypes, fractionBases, units, withdrawalOperations } from '../domain/stock.js';
const unknownQuantity = objectSchema({ kind: { type: 'string', enum: ['UNKNOWN'] } });
const knownQuantity = objectSchema({
  kind: { type: 'string', enum: ['EXACT', 'ESTIMATED'] },
  value: textField,
  unit: { type: 'string', enum: [...units] },
});
const nullableQuantity = { oneOf: [schemaRef('StockUnknownQuantity'), schemaRef('StockKnownQuantity'),
  { type: 'object', nullable: true, enum: [null] }] };
const containerType = schemaRef('StockContainerType');
const historyState = { freezerId: textField, locationId: textField, quantity: schemaRef('StockQuantity'), containerType };
const historyRequired: (keyof typeof historyState)[] = ['freezerId', 'locationId', 'quantity'];
const nullableHistoryState = { ...objectSchema(historyState, historyRequired), nullable: true };
const stock = objectSchema({
  lotId: textField, positionId: textField, productId: textField, freezerId: textField, locationId: textField,
  locationPath: arraySchema(schemaRef('LocationPathSegment')), quantity: schemaRef('StockQuantity'), individualContainer: { type: 'boolean' },
  version: { type: 'integer', minimum: 1 }, containerType,
}, ['lotId', 'positionId', 'productId', 'freezerId', 'locationId', 'quantity', 'individualContainer', 'version']);
const commandFields = { commandId: textField, positionId: textField, sourceFreezerId: textField, sourceLocationId: textField };
export const inventorySchemas = {
  StockMoveInput: objectSchema({
    ...commandFields, operation: { type: 'string', enum: ['MOVE'] }, freezerId: textField, locationId: textField,
  }),
  SplitStockInput: objectSchema({ ...commandFields, quantities: arraySchema(textField) }),
  CorrectStockInput: objectSchema({ commandId: textField, positionId: textField,
    expectedVersion: { type: 'integer', minimum: 1, maximum: 2147483647 },
    quantity: nullableQuantity }),
  UndoStockInput: objectSchema({ commandId: textField, movementId: textField }),
  ReconcileMissingInput: objectSchema({ commandId: textField, movementId: textField,
    expectedVersion: { type: 'integer', minimum: 1, maximum: 2147483647 }, freezerId: textField, locationId: textField,
    quantity: schemaRef('StockQuantity'), individualContainer: { type: 'boolean' } }),
  StockHistoryState: objectSchema(historyState, historyRequired),
  StockHistoryChild: objectSchema({ positionId: textField, ...historyState }, ['positionId', ...historyRequired]),
  StockHistoryEntry: objectSchema({
    id: textField, lotId: textField, positionId: textField, productId: textField, actorId: textField,
    operation: { type: 'string', enum: ['ADD', 'CONSUME', 'DISCARD', 'THAW', 'MOVE', 'SPLIT', 'CORRECT', 'UNDO'] },
    source: { type: 'string', enum: ['MANUAL', 'ASSISTANT'] }, occurredAt: { type: 'string', format: 'date-time' },
    reverseOf: { type: 'string', nullable: true },
    reconciles: { type: 'string', nullable: true }, lotVersion: { type: 'integer', minimum: 1 }, positionPresent: { type: 'boolean' },
    before: nullableHistoryState,
    after: nullableHistoryState,
    children: arraySchema(schemaRef('StockHistoryChild')), removedChildren: arraySchema(schemaRef('StockHistoryChild')),
    amount: schemaRef('StockWithdrawalAmount'),
  }, ['id', 'lotId', 'positionId', 'productId', 'actorId', 'operation', 'source', 'occurredAt', 'before', 'after', 'children', 'removedChildren', 'reverseOf', 'reconciles', 'lotVersion', 'positionPresent']),
  StockWithdrawalInput: objectSchema({
    ...commandFields, operation: { type: 'string', enum: [...withdrawalOperations] }, amount: schemaRef('StockWithdrawalAmount'),
  }),
  StockWithdrawalAmount: { oneOf: [schemaRef('StockMeasuredWithdrawal'), schemaRef('StockOtherWithdrawal'), schemaRef('StockFractionWithdrawal')] },
  StockMeasuredWithdrawal: objectSchema({
    kind: { type: 'string', enum: ['MEASURED'] }, value: textField,
    unit: { type: 'string', enum: [...units] },
  }),
  StockOtherWithdrawal: objectSchema({ kind: { type: 'string', enum: ['ALL', 'UNMEASURED'] } }),
  StockFractionWithdrawal: objectSchema({
    kind: { type: 'string', enum: ['FRACTION'] },
    basis: { type: 'string', enum: [...fractionBases] },
    numerator: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    denominator: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  }),
  StockUnknownQuantity: unknownQuantity,
  StockKnownQuantity: knownQuantity,
  StockQuantity: { oneOf: [schemaRef('StockUnknownQuantity'), schemaRef('StockKnownQuantity')] },
  StockContainerType: { type: 'string', enum: [...containerTypes] },
  LocationPathSegment: objectSchema({ name: textField, ordinal: { type: 'integer', nullable: true } }),
  StockEntry: stock,
  StockTotal: objectSchema({
    productId: textField, hasUnknown: { type: 'boolean' }, quantities: arraySchema(schemaRef('StockKnownQuantity')),
  }),
  StockEquivalence: objectSchema({
    fromUnit: { type: 'string', enum: [...units] }, toUnit: { type: 'string', enum: [...units] }, value: textField,
  }),
  ScopedStockEquivalence: objectSchema({
    scope: { type: 'string', enum: [...equivalenceScopes] }, targetId: textField, rule: schemaRef('StockEquivalence'),
  }),
};
export const addStockInput = objectSchema({ commandId: textField, productId: textField, freezerId: textField, locationId: textField, quantity: schemaRef('StockQuantity') });
export const stockList = arraySchema(schemaRef('StockEntry'));
export const changeStockInput = { oneOf: [schemaRef('StockMoveInput'), schemaRef('StockWithdrawalInput')] };
export const stockTotals = arraySchema(schemaRef('StockTotal'));
export const stockEquivalences = arraySchema(schemaRef('ScopedStockEquivalence'));
export const stockHistory = arraySchema(schemaRef('StockHistoryEntry'));
