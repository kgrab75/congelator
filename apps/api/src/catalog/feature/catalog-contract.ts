import { arraySchema, objectSchema, textField } from '../../http/public-contract.js';

const aliases = { ...arraySchema(textField), maxItems: 20 };
export const catalogSchemas = {
  Product: objectSchema({ id: textField, name: textField, aliases, globalProductId: textField }, ['id', 'name', 'aliases']),
  GlobalProduct: objectSchema({ id: textField, name: textField, brand: textField, barcode: textField }, ['id', 'name']),
};
export const productInput = objectSchema({ name: textField });
export const productUpdate = objectSchema({ name: textField, aliases }, ['name']);
export const globalLinkInput = { type: 'object', properties: { productId: textField }, additionalProperties: false } as const;
