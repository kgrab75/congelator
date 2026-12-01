import { describe, expect, it, vi } from 'vitest';
const { Catalog } = await import(new URL('../dist/catalog/application/catalog.js', import.meta.url).href) as typeof import('../src/catalog/application/catalog.js');
const { InvalidProductInput } = await import(new URL('../dist/catalog/domain/product.js', import.meta.url).href) as typeof import('../src/catalog/domain/product.js');

describe('private catalog', () => {
  it('validates and trims names before creating or editing', async () => {
    const store = { list: vi.fn(), create: vi.fn(), rename: vi.fn() };
    const catalog = new Catalog(store);
    await catalog.create('actor', 'household', '  Soupe maison  ');
    expect(store.create).toHaveBeenCalledWith('actor', 'household', 'Soupe maison');
    await expect(catalog.create('actor', 'household', '  ')).rejects.toBeInstanceOf(InvalidProductInput);
    await expect(catalog.rename('actor', 'household', 'product', '\0')).rejects.toBeInstanceOf(InvalidProductInput);
  });

  it('forwards search without deduplicating product names', async () => {
    const products = [{ id: '1', name: 'Soupe' }, { id: '2', name: 'Soupe' }];
    const store = { list: vi.fn().mockResolvedValue(products), create: vi.fn(), rename: vi.fn() };
    expect(await new Catalog(store).list('actor', 'household', 'soup')).toEqual(products);
    expect(store.list).toHaveBeenCalledWith('actor', 'household', 'soup');
  });
});
