export type FreezerTemplate = 'upright' | 'chest' | 'fridge-compartment' | 'custom';

export class InvalidFreezerInput extends Error {}

export function freezerTemplate(value: unknown): FreezerTemplate {
  if (value === undefined) return 'custom';
  if (value === 'custom' || value === 'upright' || value === 'chest' || value === 'fridge-compartment') return value;
  throw new InvalidFreezerInput('Unknown freezer template');
}

export function equipmentName(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0') || !value.isWellFormed() || !value.trim()) {
    throw new InvalidFreezerInput('Provide a nonempty name');
  }
  return value.trim();
}

export function isFixedLocation(freezerId: string, locationId: string): boolean {
  return freezerId.toLowerCase() === locationId.toLowerCase();
}
