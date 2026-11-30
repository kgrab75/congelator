export class InvalidHouseholdName extends Error {
  constructor() {
    super('Household name must be a nonempty string');
  }
}

export function normalizeHouseholdName(value: unknown): string {
  if (typeof value !== 'string') throw new InvalidHouseholdName();
  const name = value.trim();
  if (!name || name.includes('\0') || !name.isWellFormed()) throw new InvalidHouseholdName();
  return name;
}
