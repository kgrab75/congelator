import { arraySchema, objectSchema, schemaRef, textField } from '../../http/public-contract.js';
import { units } from '../domain/stock.js';
const unknownQuantity = objectSchema({ kind: { type: 'string', enum: ['UNKNOWN'] } });
const knownQuantity = objectSchema({
  kind: { type: 'string', enum: ['EXACT', 'ESTIMATED'] },
  value: textField,
  unit: { type: 'string', enum: [...units] },
});
const stock = objectSchema({
  lotId: textField, positionId: textField, productId: textField, freezerId: textField, locationId: textField,
  locationPath: arraySchema(schemaRef('LocationPathSegment')), quantity: schemaRef('StockQuantity'),
}, ['lotId', 'positionId', 'productId', 'freezerId', 'locationId', 'quantity']);
export const inventorySchemas = {
  StockUnknownQuantity: unknownQuantity,
  StockKnownQuantity: knownQuantity,
  StockQuantity: { oneOf: [schemaRef('StockUnknownQuantity'), schemaRef('StockKnownQuantity')] },
  LocationPathSegment: objectSchema({ name: textField, ordinal: { type: 'integer', nullable: true } }),
  StockEntry: stock,
};
export const addStockInput = objectSchema({ commandId: textField, productId: textField, freezerId: textField, locationId: textField, quantity: schemaRef('StockQuantity') });
export const stockList = arraySchema(schemaRef('StockEntry'));
