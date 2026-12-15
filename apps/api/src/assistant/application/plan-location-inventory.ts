import type { Product } from '../../catalog/application/catalog.js';
import type { StockEntry } from '../../inventory/application/inventory.js';
import { equalExactStockQuantity, stockUnitsCompatible, summarizeStock } from '../../inventory/domain/stock.js';
import type { Quantity, Unit } from '../../inventory/domain/stock.js';
import { referenceValue } from './explicit-intent.js';
import type { InventoryReference } from './explicit-intent.js';
import type { LocationInventory } from './location-inventory.js';
import { matchingProducts, matchingStockLocations, plausibleProducts } from './plan-stock-action.js';
import type { PlannedStockAction, StockSnapshot } from './plan-stock-action.js';

type StockLocation = ReturnType<typeof matchingStockLocations>[number];
type ExactObservation = LocationInventory['items'][number];
type LocationChange = {
  action: Extract<PlannedStockAction, { type: 'ADD' | 'CORRECT' }>;
  description: string;
  revision?: { lotId: string; version: number };
};

function locationPath(location: StockLocation) {
  const { freezer } = location;
  const path = [];
  let segment = freezer.locations.find(({ id }) => id === location.id);
  while (segment && segment.id !== freezer.rootLocationId) {
    path.unshift({ id: segment.id, name: segment.name });
    const parentId = segment.parentId;
    segment = freezer.locations.find(({ id }) => id === parentId);
  }
  return [{ id: freezer.rootLocationId, name: freezer.name }, ...path];
}

function displayPath(path: ReturnType<typeof locationPath>) {
  return path.map(({ name }) => name).join(' › ');
}

const countUnitLabels: Partial<Record<Unit, [string, string]>> = {
  piece: ['pièce', 'pièces'], unit: ['unité', 'unités'], portion: ['portion', 'portions'], packet: ['paquet', 'paquets'],
  box: ['boîte', 'boîtes'], bag: ['sachet', 'sachets'], jar: ['bocal', 'bocaux'],
};

function showQuantity(amount: Quantity | null) {
  if (amount === null) return 'absent';
  if (amount.kind === 'UNKNOWN') return 'quantité inconnue';
  const [whole] = amount.value.split('.');
  const unit = countUnitLabels[amount.unit]?.[Number(whole) < 2 ? 0 : 1] ?? amount.unit;
  return `${amount.kind === 'ESTIMATED' ? 'environ ' : ''}${amount.value.replace('.', ',')} ${unit}`;
}

function needsDetails(message: string) {
  return { kind: 'CLARIFICATION' as const, message: `${message}\nReformule le constat avec ces précisions ou ouvre l’onglet Inventaire.` };
}

function selectCatalogProduct(products: Product[], reference: InventoryReference) {
  const exact = matchingProducts(products, reference);
  if (exact.length === 1) return { product: exact[0] };
  const similar = plausibleProducts(products, reference);
  const choices = [...new Set([...exact, ...similar])].slice(0, 3).map(({ id, name }) => `${name} (${id})`).join(', ');
  const name = `« ${referenceValue(reference)} »`;
  return { question: choices ? `Quel produit du catalogue désignes-tu par ${name} ? Choisis parmi ${choices}.`
    : `Quel produit du catalogue correspond à ${name} ? Donne son nom exact ou crée sa fiche dans le catalogue.` };
}

function correctPosition(changes: LocationChange[], position: StockEntry, observed: ExactObservation['quantity'], description: string) {
  if (observed && equalExactStockQuantity(position.quantity, observed)) return true;
  if (observed && position.quantity.kind !== 'UNKNOWN' && !stockUnitsCompatible(position.quantity.unit, observed.unit)) return false;
  changes.push({
    action: { type: 'CORRECT', input: { positionId: position.positionId, expectedVersion: position.version, quantity: observed } },
    revision: { lotId: position.lotId, version: position.version },
    description: `${description} · ${showQuantity(position.quantity)} → ${showQuantity(observed)}`,
  });
  return true;
}

function compareProduct(product: Product, observations: ExactObservation[], stock: StockEntry[], location: StockLocation, changes: LocationChange[]) {
  const [first] = observations;
  const unitQuestion = `Quelle quantité de « ${product.name} » as-tu observée dans l’unité du stock ? Les unités indiquées sont incompatibles.`;
  if (observations.length === 1 && !first.positionId) {
    if (first.quantity === null) {
      for (const position of stock) {
        const label = stock.length > 1 ? `${product.name} (position ${position.positionId})` : product.name;
        correctPosition(changes, position, null, label);
      }
      return;
    }
    if (stock.length === 0) {
      changes.push({
        action: { type: 'ADD', input: { freezerId: location.freezer.id, locationId: location.id, productId: product.id, quantity: first.quantity } },
        description: `${product.name} · absent → ${showQuantity(first.quantity)} (nouveau lot)`,
      });
      return;
    }
    if (stock.length === 1) {
      return correctPosition(changes, stock[0], first.quantity, product.name) ? undefined : unitQuestion;
    }
    const [total] = summarizeStock(stock);
    if (!total.hasUnknown && total.quantities.length === 1 && equalExactStockQuantity(total.quantities[0], first.quantity)) return;
  }

  const byPosition = new Map(observations.map((item) => [item.positionId, item.quantity]));
  if (stock.length && byPosition.size === observations.length && observations.length === stock.length
    && stock.every(({ positionId }) => byPosition.has(positionId))) {
    for (const position of stock) {
      if (!correctPosition(changes, position, byPosition.get(position.positionId)!, `${product.name} (position ${position.positionId})`)) {
        return unitQuestion;
      }
    }
    return;
  }
  const positions = stock.slice(0, 5).map(({ positionId, quantity }) => `${positionId} (${showQuantity(quantity)})`).join(', ');
  return positions ? `Comment se répartit « ${product.name} » entre les positions de stock ? ${positions}. Indique la quantité de chaque position avec « (position IDENTIFIANT) » après le produit.`
    : `Quelle est la quantité totale de « ${product.name} » dans cet emplacement ? Aucune position de ce produit n’y est enregistrée.`;
}

export function planLocationInventory(inventory: LocationInventory, snapshot: StockSnapshot) {
  const locations = matchingStockLocations(snapshot, inventory.location);
  if (locations.length !== 1) {
    const choices = locations.slice(0, 3).map((location) => `${displayPath(locationPath(location))} (${location.id})`).join(', ');
    return needsDetails(choices ? `Quel emplacement as-tu vérifié ? Choisis parmi ${choices}.`
      : 'Quel emplacement de ce foyer as-tu vérifié ? Indique son nom exact entre guillemets français ou son identifiant.');
  }
  const [location] = locations;
  const path = locationPath(location);
  const changes: LocationChange[] = [];
  const observations = new Map<string, { product: Product; items: ExactObservation[] }>();
  const questions = new Set<string>();
  for (const item of inventory.items) {
    const { product, question } = selectCatalogProduct(snapshot.products, item.product);
    if (question) questions.add(question);
    if (product) {
      const selected = observations.get(product.id) ?? { product, items: [] };
      selected.items.push(item);
      observations.set(product.id, selected);
    }
  }

  const positions = snapshot.stock.filter(({ locationId, freezerId, productId }) =>
    locationId === location.id && freezerId === location.freezer.id && (inventory.scope === 'COMPLETE' || observations.has(productId)))
    .sort((left, right) => left.positionId.localeCompare(right.positionId));
  const stockByProduct = new Map<string, StockEntry[]>();
  for (const position of positions) {
    const productStock = stockByProduct.get(position.productId) ?? [];
    productStock.push(position);
    stockByProduct.set(position.productId, productStock);
  }
  for (const [productId, { product, items }] of observations) {
    const question = compareProduct(product, items, stockByProduct.get(productId) ?? [], location, changes);
    if (question) questions.add(question);
  }
  // An unresolved observation may name one of the recorded products.
  if (inventory.scope === 'COMPLETE' && questions.size === 0) {
    const productNames = new Map(snapshot.products.map(({ id, name }) => [id, name]));
    for (const position of positions) {
      if (observations.has(position.productId)) continue;
      const name = productNames.get(position.productId) ?? position.productId;
      const label = stockByProduct.get(position.productId)!.length > 1 ? `${name} (position ${position.positionId})` : name;
      correctPosition(changes, position, null, label);
    }
  }

  const scopeLabel = inventory.scope === 'COMPLETE' ? 'complet' : 'partiel';
  const header = `Aperçu de l’inventaire ${scopeLabel} de ${displayPath(path)}.`;
  if (questions.size) return needsDetails([header, ...[...questions].slice(0, 5)].join('\n'));
  const description = changes.length ? changes.map((change) => `- ${change.description}`).join('\n') : 'Aucun écart pour ce constat.';
  if (changes.length > 50 || description.length > 8000) return needsDetails('Ce constat comprend trop d’écarts pour une seule confirmation. Vérifie le stock dans l’inventaire manuel.');
  const message = [header, description, inventory.scope === 'PARTIAL' ? 'Les produits non cités restent inchangés.' : ''].filter(Boolean).join('\n');
  return { kind: 'PREVIEW' as const, message, changes, positions, path, selectedProducts: [...observations.keys()] };
}
