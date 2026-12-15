import { describe, expect, it } from 'vitest';
import type { LocationInventory } from '../src/assistant/application/location-inventory.js';
import type { StockSnapshot } from '../src/assistant/application/plan-stock-action.js';

const { parseLocationInventory } = await import(new URL('../dist/assistant/application/location-inventory.js', import.meta.url).href) as typeof import('../src/assistant/application/location-inventory.js');
const { planLocationInventory } = await import(new URL('../dist/assistant/application/plan-location-inventory.js', import.meta.url).href) as typeof import('../src/assistant/application/plan-location-inventory.js');

const exact = (value: string, unit: 'piece' | 'packet' | 'g' | 'kg' = 'piece') => ({ kind: 'EXACT' as const, unit, value });

describe('location inventory wording', () => {
  it.each([
    ["J'ai vérifié le bac du haut : deux glaces et un paquet de frites.", 'PARTIAL'],
    ['Inventaire complet du bac du haut : deux glaces et un paquet de frites.', 'COMPLETE'],
    ['Voici l’inventaire partiel du bac du haut : deux glaces et un paquet de frites.', 'PARTIAL'],
    ['Je viens de vérifier le bac du haut : deux glaces et un paquet de frites, rien d’autre.', 'COMPLETE'],
    ['J’ai vérifié le bac du haut : il ne reste que deux glaces et un paquet de frites.', 'PARTIAL'],
  ])('recognizes scope from the wording in %s', (message, scope) => {
    expect(parseLocationInventory(message)).toEqual({ kind: 'INVENTORY', inventory: {
      location: 'bac du haut', scope, items: [
        { product: 'glaces', quantity: exact('2') }, { product: 'frites', quantity: exact('1', 'packet') },
      ],
    } });
  });

  it('distinguishes a confirmed empty location from an absent product in a partial recount', () => {
    expect(parseLocationInventory("J'ai vérifié le bac du haut : il ne reste rien.")).toEqual({
      kind: 'INVENTORY', inventory: { location: 'bac du haut', scope: 'COMPLETE', items: [] },
    });
    expect(parseLocationInventory("J'ai vérifié le bac du haut : aucune glace.")).toEqual({
      kind: 'INVENTORY', inventory: { location: 'bac du haut', scope: 'PARTIAL', items: [{ product: 'glace', quantity: null }] },
    });
  });

  it('does not turn an explicitly partial empty observation into a complete inventory', () => {
    expect(parseLocationInventory('Inventaire partiel du bac du haut : il y a aucun produit.')).toMatchObject({ kind: 'CLARIFICATION' });
  });

  it('reads decimal comma quantities and quoted names with list punctuation', () => {
    expect(parseLocationInventory('J’ai fait l’inventaire complet du « grand bac » : 0,5 kg de « riz, carottes et petits pois », 2 glaces.'))
      .toEqual({ kind: 'INVENTORY', inventory: { location: 'grand bac', scope: 'COMPLETE', items: [
        { product: 'riz, carottes et petits pois', quantity: exact('0.5', 'kg') }, { product: 'glaces', quantity: exact('2') },
      ] } });
  });

  it.each([
    "Je n’ai pas vérifié le bac du haut : deux glaces.",
    "Demain, je vérifierai le bac du haut : deux glaces.",
    "Si j’ai vérifié le bac du haut : deux glaces.",
    'Exemple : inventaire complet du bac du haut : deux glaces.',
    'Inventaire partiel du bac du haut : deux glaces, rien d’autre.',
    'Inventaire complet du bac du haut : deux glaces puis ajoute 2 portions de soupe.',
    'Inventaire complet du bac du haut : du poisson.',
  ])('asks for clarification without creating a plan for %s', (message) => {
    expect(parseLocationInventory(message)?.kind).toBe('CLARIFICATION');
  });

  it('leaves inventory and history questions available for the read path', () => {
    expect(parseLocationInventory('Peux-tu afficher mon inventaire ?')).toBeNull();
  });
});

describe('location inventory comparisons', () => {
  const top = { id: 'top', name: 'Bac du haut', parentId: 'root', position: 1 };
  const freezer = { id: 'freezer', name: 'Cuisine', template: 'upright' as const, rootLocationId: 'root', locations: [top] };
  const stock = [
    { freezerId: freezer.id, locationId: top.id, productId: 'ice-cream', positionId: 'first', lotId: 'lot-first',
      version: 3, individualContainer: false, quantity: exact('2') },
    { freezerId: freezer.id, locationId: top.id, productId: 'ice-cream', positionId: 'second', lotId: 'lot-second',
      version: 1, individualContainer: false, quantity: exact('3') },
    { freezerId: freezer.id, locationId: top.id, productId: 'soup', positionId: 'third', lotId: 'lot-third',
      version: 1, individualContainer: false, quantity: exact('1000', 'g') },
    { freezerId: freezer.id, locationId: 'child', productId: 'soup', positionId: 'child-stock', lotId: 'lot-child',
      version: 1, individualContainer: false, quantity: { kind: 'UNKNOWN' as const } },
  ];
  const snapshot: StockSnapshot = { stock, history: [], freezers: [freezer], products: [
    { id: 'ice-cream', name: 'Glace', aliases: ['glaces'] }, { id: 'soup', name: 'Soupe', aliases: [] },
    { id: 'fries', name: 'Frites', aliases: [] },
  ] };
  const observation = (scope: LocationInventory['scope'], ...items: LocationInventory['items']): LocationInventory => (
    { location: 'bac du haut', scope, items }
  );

  it('compares sums without allocating lots and recognizes equivalent metric quantities', () => {
    expect(planLocationInventory(observation('COMPLETE', { product: 'glaces', quantity: exact('5') },
      { product: 'soupe', quantity: exact('1', 'kg') }), snapshot)).toMatchObject({ kind: 'PREVIEW', changes: [] });
  });

  it('distinguishes a catalog reference with no stock from an unknown product and detects a lot mismatch', () => {
    expect(planLocationInventory(observation('PARTIAL', { product: 'frites', quantity: exact('1', 'packet') }), snapshot)).toMatchObject({
      kind: 'PREVIEW', changes: [{ action: { type: 'ADD', input: { productId: 'fries' } } }], positions: [],
    });
    expect(planLocationInventory(observation('COMPLETE', { product: 'poisson', quantity: exact('1') }), snapshot)).toMatchObject({
      kind: 'CLARIFICATION', message: expect.stringContaining('« poisson »'),
    });
    expect(planLocationInventory(observation('PARTIAL', { product: 'glaces', quantity: exact('1') }), snapshot)).toMatchObject({
      kind: 'CLARIFICATION', message: expect.stringContaining('entre les positions'),
    });
  });

  it('asks before selecting an approximate product name', () => {
    expect(planLocationInventory(observation('PARTIAL', { product: 'pâté', quantity: exact('2') }), {
      ...snapshot, products: [{ id: 'paste', name: 'Pâte', aliases: [] }],
    })).toMatchObject({ kind: 'CLARIFICATION', message: expect.stringContaining('Pâte') });
  });

  it('uses the confirmed scope and affects exact positions only', () => {
    expect(planLocationInventory(observation('PARTIAL', { product: 'glaces', quantity: exact('5') }), snapshot)).toMatchObject({
      kind: 'PREVIEW', changes: [],
    });
    expect(planLocationInventory(observation('COMPLETE', { product: 'glaces', quantity: exact('5') }), snapshot)).toMatchObject({
      kind: 'PREVIEW', changes: [{ action: { type: 'CORRECT', input: { positionId: 'third', quantity: null } } }],
    });
  });

  it('asks which freezer contains a repeated location before considering stock', () => {
    const ambiguity = planLocationInventory(observation('COMPLETE'), {
      ...snapshot, freezers: [freezer, { ...freezer, id: 'garage', name: 'Garage', rootLocationId: 'garage',
        locations: [{ ...top, id: 'garage-top', parentId: 'garage' }] }],
    });
    expect(ambiguity).toMatchObject({ kind: 'CLARIFICATION', message: expect.stringContaining('Cuisine › Bac du haut') });
    expect(ambiguity.message).toContain('Garage › Bac du haut');
  });
});
