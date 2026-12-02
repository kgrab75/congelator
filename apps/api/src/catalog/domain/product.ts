export class InvalidProductInput extends Error {}

export function productName(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0') || !value.isWellFormed() || !value.trim() || value.trim().length > 200) {
    throw new InvalidProductInput('Provide a product name of at most 200 characters');
  }
  return value.trim();
}

export function productAliases(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 20) {
    throw new InvalidProductInput('Provide up to 20 product aliases');
  }
  return Array.from(value, productName);
}

export function catalogSearch(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.includes('\0') || !value.isWellFormed() || value.trim().length > 200) {
    throw new InvalidProductInput('Provide a search term of at most 200 characters');
  }
  return value.trim();
}
