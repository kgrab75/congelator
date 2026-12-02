import type { Pool } from 'pg';
import { Catalog } from '../../catalog/application/catalog.js';
import { PostgresCatalogStore } from '../../catalog/infrastructure/postgres-catalog-store.js';
import { Households } from '../../households/application/households.js';
import { PostgresHouseholdStore } from '../../households/infrastructure/postgres-household-store.js';
import { Inventory } from '../../inventory/application/inventory.js';
import type { Quantity } from '../../inventory/domain/stock.js';
import { PostgresInventoryStore } from '../../inventory/infrastructure/postgres-inventory-store.js';
import type { AssistantInventory, InventoryFact } from '../application/assistant.js';

function quantityLabel(value: Quantity) {
  if (value.kind === 'UNKNOWN') return 'quantité inconnue';
  const amount = value.kind === 'ESTIMATED' ? `environ ${value.value}` : value.value;
  return `${amount} ${value.unit}`;
}

export class PostgresAssistantInventory implements AssistantInventory {
  private readonly inventory: Inventory;
  private readonly catalog: Catalog;
  private readonly households: Households;
  constructor(pool: Pool) {
    this.inventory = new Inventory(new PostgresInventoryStore(pool));
    this.catalog = new Catalog(new PostgresCatalogStore(pool));
    this.households = new Households(new PostgresHouseholdStore(pool));
  }
  async authorize(actor: string, householdId: string) {
    return (await this.households.find(actor, householdId)) !== null;
  }
  async list(actor: string, householdId: string): Promise<InventoryFact[] | null> {
    const [stock, products] = await Promise.all([
      this.inventory.list(actor, householdId), this.catalog.list(actor, householdId, ''),
    ]);
    if (stock === null || products === null) return null;
    const names = new Map(products.map(({ id, name }) => [id, name]));
    return stock.map((entry) => ({
      product: names.get(entry.productId) ?? 'Produit indisponible',
      location: entry.locationPath?.map(({ name }) => name).join(' › ') ?? 'emplacement indisponible',
      quantity: quantityLabel(entry.quantity),
    }));
  }
}
