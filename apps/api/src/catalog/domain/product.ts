export class InvalidProductInput extends Error {}

export function productName(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0') || !value.isWellFormed() || !value.trim() || value.trim().length > 200) {
    throw new InvalidProductInput('Provide a product name of at most 200 characters');
  }
  return value.trim();
}
