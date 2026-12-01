import { expect, it, vi } from 'vitest';
import type { HouseholdStore } from '../src/households/application/households.js';

const { normalizeHouseholdName } = await import(
  new URL('../dist/households/domain/household-name.js', import.meta.url).href
) as typeof import('../src/households/domain/household-name.js');
const { Households } = await import(
  new URL('../dist/households/application/households.js', import.meta.url).href
) as typeof import('../src/households/application/households.js');

it('trims a household name and rejects blank or non-string values', () => {
  expect(normalizeHouseholdName('  Maison de Lyon  ')).toBe('Maison de Lyon');
  for (const value of ['', ' \t\n ', '\u00a0', 'a\0b', '\ud800', undefined, 7]) {
    expect(() => normalizeHouseholdName(value)).toThrow('Household name must be a nonempty string');
  }
});

it('uses the verified opaque actor for creation and checks the name before writing', async () => {
  const membership = {
    id: '01993c9c-15c7-74df-9b9d-22d7720828ad', name: 'Maison',
    role: 'OWNER' as const, createdAt: '2026-11-30T00:00:00.000Z',
  };
  const store = {
    create: vi.fn().mockResolvedValue(membership),
    list: vi.fn().mockResolvedValue([membership]),
    find: vi.fn().mockResolvedValue(null),
    members: vi.fn(),
    transferOwnership: vi.fn(),
  } satisfies HouseholdStore;
  const households = new Households(store);
  const actor = 'opaque-auth-user';

  await expect(households.create(actor, ' \t')).rejects.toThrow('Household name must be a nonempty string');
  expect(store.create).not.toHaveBeenCalled();
  await expect(households.create(actor, ' Maison ')).resolves.toEqual(membership);
  expect(store.create).toHaveBeenCalledWith(actor, 'Maison');
  await expect(households.list(actor)).resolves.toEqual([membership]);
  expect(store.list).toHaveBeenCalledWith(actor);
  await expect(households.find(actor, membership.id)).resolves.toBeNull();
  expect(store.find).toHaveBeenCalledWith(actor, membership.id);
});

it('rejects invalid and self-directed ownership transfers before writing', async () => {
  const store = {
    create: vi.fn(), list: vi.fn(), find: vi.fn(), members: vi.fn(), transferOwnership: vi.fn(),
  } satisfies HouseholdStore;
  const households = new Households(store);
  for (const recipient of [undefined, 7, '', ' \t ', 'a\0b', '\ud800', 'opaque-owner']) {
    await expect(households.transferOwnership('opaque-owner', 'household-id', recipient))
      .rejects.toThrow('Provide a different household member');
  }
  expect(store.transferOwnership).not.toHaveBeenCalled();
});

it('passes the verified owner and the exact opaque recipient ID to the atomic transfer', async () => {
  const store = {
    create: vi.fn(),
    list: vi.fn(),
    find: vi.fn(),
    members: vi.fn(),
    transferOwnership: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false),
  } satisfies HouseholdStore;
  const households = new Households(store);
  await expect(households.transferOwnership('opaque-owner', 'household-id', 'opaque-Member'))
    .resolves.toBe(true);
  expect(store.transferOwnership).toHaveBeenCalledWith('opaque-owner', 'household-id', 'opaque-Member');
  await expect(households.transferOwnership('opaque-previous-owner', 'household-id', 'opaque-Member'))
    .resolves.toBe(false);
});
