import { arraySchema, objectSchema, schemaRef, textField } from '../../http/public-contract.js';
import type { FreezerDetail, FreezerSummary, StorageLocation } from '../application/freezers.js';
import type { FreezerTemplate } from '../domain/freezer.js';

const template = { type: 'string', enum: ['custom', 'upright', 'chest', 'fridge-compartment'] satisfies FreezerTemplate[] };
const freezer = { id: textField, name: textField, template, rootLocationId: textField } satisfies Record<keyof FreezerSummary, object>;
const location = {
  id: textField, name: textField, parentId: { ...textField, nullable: true }, position: { type: 'integer' },
} satisfies Record<keyof StorageLocation, object>;
const detail = { ...freezer, locations: arraySchema(schemaRef('Location')) } satisfies Record<keyof FreezerDetail, object>;

export const freezerSchemas = {
  Freezer: objectSchema(freezer),
  Location: objectSchema(location),
  FreezerDetail: objectSchema(detail),
};

export const freezerInputs = {
  create: objectSchema({ name: textField, template }, ['name']),
  rename: objectSchema({ name: textField }),
  newLocation: objectSchema({ name: textField, parentId: textField }),
  renameLocation: objectSchema({ name: textField }),
  moveLocation: objectSchema({ parentId: textField }),
};
