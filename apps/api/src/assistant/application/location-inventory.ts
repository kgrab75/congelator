import type { KnownQuantity } from '../../inventory/domain/stock.js';
import { readReference } from './completed-additions.js';
import { parseAmount, referenceId, referenceValue } from './explicit-intent.js';
import type { InventoryReference } from './explicit-intent.js';

type ObservedQuantity = (KnownQuantity & { kind: 'EXACT' }) | null;
export interface LocationInventory {
  location: InventoryReference;
  scope: 'PARTIAL' | 'COMPLETE';
  items: { product: InventoryReference; quantity: ObservedQuantity; positionId?: string }[];
}

type ParsedInventory = { kind: 'INVENTORY'; inventory: LocationInventory } | { kind: 'CLARIFICATION'; message: string };

const observation = /^(?:j'ai (?:vérifié|inspecté|contrôlé) |je viens de vérifier |j'ai compté dans |(?:voici l'|j'ai fait (?:l'|un ))?inventaire(?: (?<scope>complet|partiel))? d(?:e |u |es |'))(?<location>[^:]+): *(?<contents>.*)$/u;
const inventoryWording = /\b(?:vérifi(?:é|er|erai)|inspect(?:é|er)|contrôl(?:é|er)|compté dans|inventaire(?: complet| partiel) d(?:e |u |es |'))/u;
const unsafeWording = /\b(?:si|demain|prochainement|plus tard|peut-être|il se peut|je pense|au cas où|exemple|puis|ensuite|seulement pour)\b/u;
const observedContents = /^(?:il y a |il ne reste que |il n'y a que |j'ai (?:trouvé|compté|vu) )/u;
const exhaustive = /(?:[,.!] | )(?:(?:et )?c'est tout|(?:et )?rien d'autre|(?:et )?il n'y a rien d'autre)$/u;
const empty = /^(?:vide|rien|aucun produit|il n'y a rien|il ne reste rien)$/u;
const numbers = new Map([
  ['un', '1'], ['une', '1'], ['deux', '2'], ['trois', '3'], ['quatre', '4'], ['cinq', '5'],
  ['six', '6'], ['sept', '7'], ['huit', '8'], ['neuf', '9'], ['dix', '10'],
]);
const count = `(?:${[...numbers.keys()].join('|')}|(?:0|[1-9][0-9]{0,11})(?:[.,][0-9]{1,6})?)`;
const measured = new RegExp(`^(?<value>${count}) *(?<unit>\\p{L}+) (?:de |d')(?<product>.+)$`, 'u');
const counted = new RegExp(`^(?<value>${count}) (?<product>.+)$`, 'u');
const absent = /^(?:aucun |aucune |pas de |pas d')(?<product>.+)$/u;
const separators = / *, +|(?<!\d), *(?!\d)| *; *| et /u;

const clarify = (message: string): ParsedInventory => ({
  kind: 'CLARIFICATION',
  message: `${message} Reformule le constat avec cette précision ou ouvre l’onglet Inventaire.`,
});

function measuredQuantity(value: string, unit: string | undefined): ObservedQuantity | undefined {
  const decimal = numbers.get(value) ?? value.replace(',', '.');
  if (/^0(?:\.0+)?$/u.test(decimal)) return unit === undefined || parseAmount({ value: '1', unit }, true) ? null : undefined;
  const amount = parseAmount({ value: decimal, unit: unit ?? 'pièce' }, true);
  return amount?.kind === 'EXACT' ? amount : undefined;
}

function observedItem(raw: string, literals: Map<string, string>) {
  const position = / \(position ([0-9a-f-]+)\)$/u.exec(raw);
  if (position && !referenceId.test(position[1])) return null;
  const text = position ? raw.slice(0, position.index) : raw;
  const groups = (measured.exec(text) ?? counted.exec(text) ?? absent.exec(text))?.groups;
  if (!groups) {
    const name = text.replace(/^(?:de la |de l'|du |des )/u, '');
    const product = readReference(name, literals, 'product');
    return product ? { product, quantity: undefined } : null;
  }
  const product = readReference(groups.product, literals, 'product');
  if (!product) return null;
  return {
    product, positionId: position?.[1],
    quantity: groups.value === undefined ? null : measuredQuantity(groups.value, groups.unit),
  };
}

export function parseLocationInventory(message: string): ParsedInventory | null {
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(message)) return null;
  const literals = new Map<string, string>();
  const text = message.normalize('NFC').toLocaleLowerCase('fr').replaceAll('’', "'")
    .replace(/«([^«»]+)»/gu, (_, name: string) => {
      const token = `\uE000${literals.size}\uE001`;
      literals.set(token, name.trim());
      return token;
    }).replace(/\p{Zs}+/gu, ' ').trim().replace(/[.!]$/u, '');
  if (!inventoryWording.test(text)) return null;
  const groups = observation.exec(text)?.groups;
  if (!groups && !text.includes(':')) return null;
  if (!groups || /[?«»]/u.test(text) || unsafeWording.test(text)) {
    return clarify('Indique ce que tu as déjà observé dans un seul emplacement.');
  }
  const locationName = groups.location.trim().replace(/^(?:le |la |l'|les )/u, '');
  const location = readReference(locationName, literals, 'location');
  if (!location) return clarify('Quel emplacement as-tu vérifié ? Indique son nom exact entre guillemets français ou son identifiant.');
  const complete = groups.scope === 'complet' || exhaustive.test(groups.contents) || empty.test(groups.contents);
  if (complete && groups.scope === 'partiel') return clarify('Ton constat couvre-t-il tout le contenu ou uniquement les produits cités ?');
  const scope = complete ? 'COMPLETE' : 'PARTIAL';
  const contents = groups.contents.replace(observedContents, '').replace(exhaustive, '');
  if (empty.test(contents)) {
    if (groups.scope === 'partiel') return clarify('Ton constat couvre-t-il tout le contenu ou uniquement les produits cités ?');
    return { kind: 'INVENTORY', inventory: { location, scope: 'COMPLETE', items: [] } };
  }

  const items: LocationInventory['items'] = [];
  for (const raw of contents.split(separators)) {
    const item = observedItem(raw.trim(), literals);
    if (!item) return clarify('Quels produits as-tu observés ? Indique chaque nom et sa quantité, ou précise que l’emplacement est vide.');
    if (item.quantity === undefined) return clarify(`Quelle quantité exacte de « ${referenceValue(item.product)} » as-tu observée, et dans quelle unité ?`);
    items.push({ product: item.product, quantity: item.quantity, ...(item.positionId && { positionId: item.positionId }) });
  }
  if (items.length > 50) return clarify('Combien de produits as-tu relevés ? L’assistant peut comparer jusqu’à 50 entrées par constat.');
  return { kind: 'INVENTORY', inventory: { location, scope, items } };
}
