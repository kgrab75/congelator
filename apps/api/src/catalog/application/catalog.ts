import { catalogSearch, productAliases, productName } from '../domain/product.js';

export interface Product { id: string; name: string; aliases: string[]; globalProductId?: string }
export interface GlobalProduct { id: string; name: string; brand?: string; barcode?: string }
export type GlobalLinkResult =
  | { status: 'linked'; product: Product }
  | { status: 'unavailable' | 'conflict' };

export interface CatalogStore {
  list(actor: string, householdId: string, search: string): Promise<Product[] | null>;
  create(actor: string, householdId: string, name: string): Promise<Product | null>;
  rename(actor: string, householdId: string, productId: string, name: string, aliases?: string[]): Promise<boolean>;
  searchGlobal(actor: string, householdId: string, search: string): Promise<GlobalProduct[] | null>;
  linkGlobal(actor: string, householdId: string, globalProductId: string, productId?: string): Promise<GlobalLinkResult>;
}

export class Catalog {
  constructor(private readonly store: CatalogStore) {}

  async list(actor: string, householdId: string, search: unknown) {
    return this.store.list(actor, householdId, catalogSearch(search));
  }

  async create(actor: string, householdId: string, name: unknown) {
    return this.store.create(actor, householdId, productName(name));
  }

  async rename(actor: string, householdId: string, productId: string, name: unknown, aliases?: unknown) {
    return this.store.rename(actor, householdId, productId, productName(name), productAliases(aliases));
  }

  async searchGlobal(actor: string, householdId: string, search: unknown) {
    return this.store.searchGlobal(actor, householdId, catalogSearch(search));
  }

  linkGlobal(actor: string, householdId: string, globalProductId: string, productId?: string) {
    return this.store.linkGlobal(actor, householdId, globalProductId, productId);
  }
}
