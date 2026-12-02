import { describe, expect, it, vi } from 'vitest';
const { Catalog } = await import(new URL('../dist/catalog/application/catalog.js', import.meta.url).href) as typeof import('../src/catalog/application/catalog.js');
const { InvalidProductInput } = await import(new URL('../dist/catalog/domain/product.js', import.meta.url).href) as typeof import('../src/catalog/domain/product.js');

describe('private catalog', () => {
  const createStore = () => ({
    list: vi.fn(),
    create: vi.fn(),
    rename: vi.fn(),
    searchGlobal: vi.fn(),
    linkGlobal: vi.fn(),
  });

  it('validates and trims names before creating or editing', async () => {
    const store = createStore();
    const catalog = new Catalog(store);
    await catalog.create('actor', 'household', '  Soupe maison  ');
    expect(store.create).toHaveBeenCalledWith('actor', 'household', 'Soupe maison');
    await catalog.rename('actor', 'household', 'product', '  Soupe  ');
    expect(store.rename).toHaveBeenCalledWith('actor', 'household', 'product', 'Soupe', undefined);
    await expect(catalog.create('actor', 'household', '  ')).rejects.toBeInstanceOf(InvalidProductInput);
    await expect(catalog.rename('actor', 'household', 'product', '\0')).rejects.toBeInstanceOf(InvalidProductInput);
  });

  it('forwards search without deduplicating product names', async () => {
    const products = [{ id: '1', name: 'Soupe', aliases: [] }, { id: '2', name: 'Soupe', aliases: [] }];
    const store = createStore();
    store.list.mockResolvedValue(products);
    expect(await new Catalog(store).list('actor', 'household', 'soup')).toEqual(products);
    expect(store.list).toHaveBeenCalledWith('actor', 'household', 'soup');
  });

  it('validates and trims explicitly supplied aliases before updating a local product', async () => {
    const store = createStore();
    const catalog = new Catalog(store);
    await catalog.rename('actor', 'household', 'product', '  Soupe maison ', [' déjeuner ', ' dîner ']);
    expect(store.rename).toHaveBeenLastCalledWith('actor', 'household', 'product', 'Soupe maison', ['déjeuner', 'dîner']);
    await catalog.rename('actor', 'household', 'product', 'Soupe', []);
    expect(store.rename).toHaveBeenLastCalledWith('actor', 'household', 'product', 'Soupe', []);
    store.rename.mockClear();
    await expect(catalog.rename('actor', 'household', 'product', 'Soupe', ['\0'])).rejects.toBeInstanceOf(InvalidProductInput);
    await expect(catalog.rename('actor', 'household', 'product', 'Soupe', 'alias')).rejects.toBeInstanceOf(InvalidProductInput);
    await expect(catalog.rename('actor', 'household', 'product', 'Soupe', new Array(21).fill('alias'))).rejects.toBeInstanceOf(InvalidProductInput);
    expect(store.rename).not.toHaveBeenCalled();
  });

  it('limits global search input and sends only the actor, household and query to the store', async () => {
    const store = createStore();
    const catalog = new Catalog(store);
    const result = [{ id: 'reference', name: 'Lentilles', brand: 'Aubépine' }];
    store.searchGlobal.mockResolvedValue(result);
    await expect(catalog.searchGlobal('actor', 'household', '  Lentilles  ')).resolves.toEqual(result);
    expect(store.searchGlobal).toHaveBeenCalledExactlyOnceWith('actor', 'household', 'Lentilles');
    await expect(catalog.searchGlobal('actor', 'household', ['Lentilles'])).rejects.toBeInstanceOf(InvalidProductInput);
    await expect(catalog.searchGlobal('actor', 'household', 'x'.repeat(201))).rejects.toBeInstanceOf(InvalidProductInput);
  });

  it('links only the specified global reference and optional existing local reference', async () => {
    const store = createStore();
    const catalog = new Catalog(store);
    const result = { status: 'linked', product: { id: 'local', name: 'Lentilles', aliases: [], globalProductId: 'reference' } };
    store.linkGlobal.mockResolvedValue(result);
    await expect(catalog.linkGlobal('actor', 'household', 'reference', 'local')).resolves.toEqual(result);
    expect(store.linkGlobal).toHaveBeenCalledExactlyOnceWith('actor', 'household', 'reference', 'local');
  });
});
