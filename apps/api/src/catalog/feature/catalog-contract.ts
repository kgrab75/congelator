import { objectSchema, textField } from '../../http/public-contract.js';
export const catalogSchemas = { Product: objectSchema({ id: textField, name: textField }) };
export const productInput = objectSchema({ name: textField });
