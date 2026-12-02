import { arraySchema, objectSchema, schemaRef, textField } from '../../http/public-contract.js';
import { equivalenceScopes } from '../application/inventory.js';
import { fractionBases, units, withdrawalOperations } from '../domain/stock.js';
const unknownQuantity = objectSchema({ kind: { type: 'string', enum: ['UNKNOWN'] } });
const knownQuantity = objectSchema({
  kind: { type: 'string', enum: ['EXACT', 'ESTIMATED'] },
  value: textField,
  unit: { type: 'string', enum: [...units] },
});
const stock = objectSchema({
  lotId: textField, positionId: textField, productId: textField, freezerId: textField, locationId: textField,
  locationPath: arraySchema(schemaRef('LocationPathSegment')), quantity: schemaRef('StockQuantity'), individualContainer: { type: 'boolean' },
}, ['lotId', 'positionId', 'productId', 'freezerId', 'locationId', 'quantity', 'individualContainer']);
const commandFields = { commandId: textField, positionId: textField, sourceFreezerId: textField, sourceLocationId: textField };
export const inventorySchemas = {
  StockMoveInput: objectSchema({
    ...commandFields, operation: { type: 'string', enum: ['MOVE'] }, freezerId: textField, locationId: textField,
  }),
  SplitStockInput: objectSchema({ ...commandFields, quantities: arraySchema(textField) }),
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
