import { expect, it, vi } from 'vitest';
import type { FreezerStore } from '../src/freezers/application/freezers.js';

const { Freezers } = await import(
  new URL('../dist/freezers/application/freezers.js', import.meta.url).href
) as typeof import('../src/freezers/application/freezers.js');
const { equipmentName, freezerTemplate, isFixedLocation } = await import(
  new URL('../dist/freezers/domain/freezer.js', import.meta.url).href
) as typeof import('../src/freezers/domain/freezer.js');

it('allows exactly the supported templates and defaults to custom', () => {
  expect(freezerTemplate(undefined)).toBe('custom');
  for (const template of ['upright', 'chest', 'fridge-compartment', 'custom']) {
    expect(freezerTemplate(template)).toBe(template);
  }
  for (const invalid of ['other', null, 2]) {
    expect(() => freezerTemplate(invalid)).toThrow('Unknown freezer template');
  }
});

it('trims names and rejects invalid stored text', () => {
  expect(equipmentName('  Bac du haut  ')).toBe('Bac du haut');
  for (const invalid of [undefined, '', ' \t ', 'a\0b', '\ud800']) {
    expect(() => equipmentName(invalid)).toThrow('Provide a nonempty name');
  }
});

it('recognizes the permanent root regardless of UUID letter case', () => {
  expect(isFixedLocation('aa9a', 'AA9A')).toBe(true);
  expect(isFixedLocation('aa9a', 'aa9b')).toBe(false);
});

it('passes only the validated equipment name and preset to atomic creation', async () => {
  const store = { list: vi.fn(), find: vi.fn(), create: vi.fn().mockResolvedValue(null), change: vi.fn() } satisfies FreezerStore;
  const freezers = new Freezers(store);
  await expect(freezers.create('verified-user', 'household-id', '  Cellier  ', undefined)).resolves.toBeNull();
  expect(store.create).toHaveBeenCalledWith('verified-user', 'household-id', 'Cellier', 'custom');
  await expect(freezers.create('verified-user', 'household-id', 'Cellier', 'foreign')).rejects.toThrow('Unknown freezer template');
  expect(store.create).toHaveBeenCalledTimes(1);
});

it('preserves the root while keeping inaccessible freezers hidden', async () => {
  const freezer = { id: 'aa9a', rootLocationId: 'aa9a', template: 'custom', name: 'Cellier', locations: [] };
  const store = {
    list: vi.fn(),
    find: vi.fn().mockResolvedValueOnce(freezer).mockResolvedValueOnce(null),
    create: vi.fn(),
    change: vi.fn(),
  } satisfies FreezerStore;
  const freezers = new Freezers(store);
  await expect(freezers.remove('member', 'household-id', freezer.id, 'AA9A')).resolves.toEqual({ status: 'conflict' });
  await expect(freezers.remove('outsider', 'household-id', freezer.id, 'AA9A')).resolves.toEqual({ status: 'unavailable' });
  expect(store.change).not.toHaveBeenCalled();
});

function hierarchyFixture() {
  const freezer = {
    id: 'root', name: 'Cellier', template: 'custom', rootLocationId: 'root',
    locations: [
      { id: 'root', parentId: null, name: 'Cellier', position: 0 },
      { id: 'drawer', parentId: 'root', name: 'Tiroir', position: 1 },
      { id: 'basket', parentId: 'drawer', name: 'Panier', position: 1 },
      { id: 'box', parentId: 'basket', name: 'Boîte', position: 1 },
    ],
  };
  const store = {
    list: vi.fn(),
    find: vi.fn().mockResolvedValue(freezer),
    create: vi.fn(),
    change: vi.fn().mockResolvedValue({ status: 'done' }),
  } satisfies FreezerStore;
  return { freezers: new Freezers(store), store };
}

it('rejects self-moves, cycles through descendants and destinations outside the aggregate', async () => {
  const { freezers, store } = hierarchyFixture();
  await expect(freezers.move('member', 'household-id', 'root', 'drawer', 'DRAWER')).resolves.toEqual({ status: 'conflict' });
  await expect(freezers.move('member', 'household-id', 'root', 'drawer', 'box')).resolves.toEqual({ status: 'conflict' });
  await expect(freezers.move('member', 'household-id', 'root', 'drawer', 'elsewhere')).resolves.toEqual({ status: 'unavailable' });
  expect(store.change).not.toHaveBeenCalled();
  await expect(freezers.move('member', 'household-id', 'root', 'box', 'root')).resolves.toEqual({ status: 'done' });
  expect(store.change).toHaveBeenCalledWith(
    'member', 'household-id', 'root', { kind: 'moveLocation', locationId: 'box', parentId: 'root' },
  );
});

it('allows removal only for an existing leaf', async () => {
  const { freezers, store } = hierarchyFixture();
  await expect(freezers.remove('member', 'household-id', 'root', 'basket')).resolves.toEqual({ status: 'conflict' });
  await expect(freezers.remove('member', 'household-id', 'root', 'elsewhere')).resolves.toEqual({ status: 'unavailable' });
  expect(store.change).not.toHaveBeenCalled();
  await expect(freezers.remove('member', 'household-id', 'root', 'box')).resolves.toEqual({ status: 'done' });
  expect(store.change).toHaveBeenCalledWith('member', 'household-id', 'root', { kind: 'removeLocation', locationId: 'box' });
});
