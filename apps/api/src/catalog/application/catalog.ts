import { productName } from '../domain/product.js';

export interface Product { id: string; name: string }
export interface CatalogStore {
  list(actor: string, householdId: string, search: string): Promise<Product[] | null>;
  create(actor: string, householdId: string, name: string): Promise<Product | null>;
  rename(actor: string, householdId: string, productId: string, name: string): Promise<boolean>;
}

export class Catalog {
  constructor(private readonly store: CatalogStore) {}
  list(actor: string, householdId: string, search: string) { return this.store.list(actor, householdId, search); }
  async create(actor: string, householdId: string, name: unknown) {
    return this.store.create(actor, householdId, productName(name));
  }
  async rename(actor: string, householdId: string, productId: string, name: unknown) {
    return this.store.rename(actor, householdId, productId, productName(name));
  }
}
