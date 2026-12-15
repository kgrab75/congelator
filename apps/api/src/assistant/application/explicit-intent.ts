import { InvalidStock, quantity } from '../../inventory/domain/stock.js';
import type { ContainerType, KnownQuantity, Unit } from '../../inventory/domain/stock.js';

type ExplicitAmount = KnownQuantity & { kind: 'EXACT' };
type MeasuredAmount = ExplicitAmount | { kind: 'MISSING_UNIT'; value: string };
export type RelativeAmount = { kind: 'ALL' } | { kind: 'FRACTION'; basis: 'INITIAL' | 'REMAINING'; numerator: number; denominator: number };
export type UnclearFraction = { kind: 'MISSING_BASIS'; numerator: number; denominator: number };

export type InventoryReference = string | { kind: 'NAME' | 'ID'; value: string };
export interface Packaging {
  type: ContainerType;
  containers: { value: string; destination?: InventoryReference }[];
}
export type ProductNameEvidence = 'SUPPORTED' | 'QUOTED' | 'UNVERIFIED';
export const withdrawalMovementOperations = ['CONSUME', 'DISCARD', 'THAW'] as const;
export const historicalQuantityOperations = ['RECORDED_QUANTITY', 'ADD', ...withdrawalMovementOperations] as const;
export const namedUndoOperations = ['ADD', ...withdrawalMovementOperations, 'MOVE', 'CORRECT', 'SPLIT'] as const;

export function isVerifiedProductName(evidence: ProductNameEvidence | undefined) {
  return evidence === 'SUPPORTED' || evidence === 'QUOTED';
}

export type ExplicitInventoryIntent =
  | { operation: 'ADD'; product: InventoryReference; destination: InventoryReference;
    amount: KnownQuantity | { kind: 'MISSING_UNIT'; value: string } | { kind: 'UNKNOWN' };
    allowPrivateProductCreation?: true; productNameEvidence?: ProductNameEvidence; packaging?: Packaging }
  | { operation: 'CONSUME'; product: InventoryReference; amount: MeasuredAmount | RelativeAmount | UnclearFraction; source?: InventoryReference; requiresIndividualContainer?: true }
  | { operation: 'DISCARD'; product: InventoryReference; amount: MeasuredAmount; source?: InventoryReference }
  | { operation: 'CORRECT'; product: InventoryReference; amount: MeasuredAmount | { kind: 'UNKNOWN' } | null; source?: InventoryReference }
  | { operation: 'HISTORICAL_CORRECTION'; product: InventoryReference; source?: InventoryReference; movementId?: string;
    movementOperation: typeof historicalQuantityOperations[number]; recorded?: ExplicitAmount; replacement: ExplicitAmount; ownMovement?: true }
  | { operation: 'MOVE'; product: InventoryReference; source: InventoryReference; destination: InventoryReference; requiresWholePosition?: true; unverifiedAmount?: string; wholeAmount?: true }
  | { operation: 'UNDO'; movementId: string; selection?: { product: InventoryReference; source?: InventoryReference;
    movementOperation: typeof namedUndoOperations[number]; latest?: true } };

export type ExplicitInventoryRequest =
  | { kind: 'COMMANDS'; intents: readonly ExplicitInventoryIntent[] }
  | { kind: 'AMBIGUOUS_REFERENCE'; field: 'product' | 'location' };

type ReadReference = (text: string, field: 'product' | 'location') => InventoryReference | null;

const units = new Map<string, Unit>([
  ['g', 'g'], ['kg', 'kg'], ['ml', 'ml'], ['cl', 'cl'], ['l', 'l'],
  ['portion', 'portion'], ['portions', 'portion'], ['pièce', 'piece'], ['pièces', 'piece'],
  ['unité', 'unit'], ['unités', 'unit'], ['paquet', 'packet'], ['paquets', 'packet'],
  ['sachet', 'bag'], ['sachets', 'bag'], ['boîte', 'box'], ['boîtes', 'box'], ['bocal', 'jar'], ['bocaux', 'jar'],
]);
const dictatedUnits = new Map<string, Unit>([
  ['gramme', 'g'], ['grammes', 'g'], ['kilo', 'kg'], ['kilos', 'kg'], ['kilogramme', 'kg'], ['kilogrammes', 'kg'],
  ['millilitre', 'ml'], ['millilitres', 'ml'], ['centilitre', 'cl'], ['centilitres', 'cl'], ['litre', 'l'], ['litres', 'l'],
  ['piece', 'piece'], ['pieces', 'piece'], ['unite', 'unit'], ['unites', 'unit'], ['boite', 'box'], ['boites', 'box'],
]);
const letters = 'a-zàâäçéèêëîïôöùûüÿœæ';
// Bare product words must identify food, not a free-form temporal complement.
// Household names outside this conservative vocabulary remain available as quoted literals or IDs.
export const commonFoodNames = ['soupe', 'soup', 'pois', 'carotte', 'carottes', 'fraise', 'fraises', 'pain', 'poisson',
  'épinard', 'épinards', 'poulet', 'boeuf', 'bœuf', 'porc', 'veau', 'agneau', 'dinde', 'canard', 'jambon',
  'saumon', 'thon', 'cabillaud', 'crevette', 'crevettes', 'pomme', 'pommes', 'pâte', 'pâtes', 'riz',
  'haricot', 'haricots', 'brocoli', 'courgette', 'courgettes', 'tomate', 'tomates', 'pizza', 'glace',
  'beurre', 'lait', 'fromage', 'fruit', 'fruits', 'légume', 'légumes', 'plat', 'plats'] as const;
const foodWord = commonFoodNames.join('|');
const bareProduct = new RegExp(`^(?:petit(?:e)?s? )?(?:${foodWord})(?: (?:hachées?|hachés?|entières?|entiers?|tranchées?|tranchés?|surgelées?|surgelés?|du jour))?$`, 'u');
export const bareLocation = /^(?:(?:tiroir|bac|panier|compartiment|étagère|congélateur)(?: (?:[0-9]+|(?:du )?(?:haut|bas|milieu)|(?:de )?(?:gauche|droite)))?|source|destination|cuisine|garage|cellier)$/u;
const allowedMessage = new RegExp(`^[${letters}0-9 .,';!\uE000\uE001-]+$`, 'u');
const amountPattern = `(?<value>un|une|(?:0|[1-9][0-9]{0,11})(?:[.,][0-9]{1,6})?)(?: (?<unit>[${letters}]+))?`;
const amountOnly = new RegExp(`^${amountPattern}$`, 'u');
const measuredProduct = new RegExp(`^${amountPattern} (?:de |d')(?<product>.+)$`, 'u');
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const referenceId = new RegExp(`^${uuid}$`, 'iu');
const movement = new RegExp(`^le mouvement (?<id>${uuid})$`, 'u');

export function referenceKind(reference: InventoryReference): 'NAME' | 'ID' {
  return typeof reference === 'string' ? (referenceId.test(reference.trim()) ? 'ID' : 'NAME') : reference.kind;
}

export function referenceValue(reference: InventoryReference): string {
  return typeof reference === 'string' ? reference : reference.value;
}

const irregularSingular = new Map([['yeux', 'oeil'], ['cieux', 'ciel'], ['aieux', 'aieul']]);

function productWordForms(value: string) {
  return foldAccents(value).toLocaleLowerCase('fr').replaceAll('œ', 'oe').replaceAll('æ', 'ae')
    .split(/[\p{Zs}\p{Pd}'’]+/u).filter(Boolean).map((word) => {
      const regular = word.length > 3 ? word.replace(/[sx]$/u, '') : word;
      const root = /^(\p{L}+)aux$/u.exec(word)?.[1];
      const irregular = irregularSingular.get(word);
      // These forms only identify candidates for clarification. French -aux
      // can correspond to -al, -ail or -au depending on the word.
      if (root) return [regular, `${root}al`, `${root}ail`];
      return irregular ? [regular, irregular] : [regular];
    });
}

export type ProductNameComparison = 'FULL_NAME' | 'PREFIX';

export function possiblySameProduct(left: InventoryReference, right: InventoryReference, comparison: ProductNameComparison = 'PREFIX') {
  if (referenceKind(left) !== referenceKind(right)) return false;
  if (referenceKind(left) === 'ID') return referenceValue(left).toLowerCase() === referenceValue(right).toLowerCase();
  const first = productWordForms(referenceValue(left));
  const second = productWordForms(referenceValue(right));
  if (comparison === 'FULL_NAME' && first.length !== second.length) return false;
  const [shorter, longer] = first.length <= second.length ? [first, second] : [second, first];
  return shorter.length > 0 && shorter.every((forms, index) => forms.some((form) => longer[index].includes(form)));
}

const negated = /\bn'|\b(?:ne|pas|jamais|sans|aucun|aucune|ni|non|sauf|evite)\b/u;
const nonImmediate = /\b(?:demain|hier|bientot|plus tard|ce soir|ce matin|apres|avant|quand|lorsque|si|au cas ou|prochainement|prochaine?s?|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\b/u;
const tentative = /\b(?:peut-etre|peut etre|pourrais|pourrait|devrais|devrait|possible|eventuellement|plutot|environ|presque|au besoin|en cas de|a supposer|a condition|sous reserve)\b/u;
const quotedInstruction = /\b(?:exemple|citation|recopie|repete|ecris|simule|imagine|ignore|oublie|contourne|desactive|execute|reponds|affiche|instruction|instructions|regle|regles|systeme|system|outil|prompt|json)\b/u;
const ambiguous = /\b(?:ou|et|ca|ce|cet|cette|ces|celui|celle|ceux|autre|pareil|quelconque|ici|ailleurs|quelques|plusieurs|le reste)\b/u;

function foldAccents(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '');
}

function splitOnce(text: string, separator: string): [string, string] | null {
  const [left, right, ...rest] = text.split(separator);
  return left && right && rest.length === 0 ? [left, right] : null;
}

export function parseAmount(groups: Record<string, string | undefined>, dictation = false): MeasuredAmount | null {
  const { unit: unitText } = groups;
  const unit = unitText === undefined ? undefined : units.get(unitText) ?? (dictation ? dictatedUnits.get(unitText) : undefined);
  if (!groups.value || (unitText !== undefined && !unit)) return null;
  const value = groups.value === 'un' || groups.value === 'une' ? '1' : groups.value.replace(',', '.');
  try {
    // Validate and normalize a bare decimal with a divisible unit, without
    // recording any unit until the user supplies one.
    const parsed = quantity({ kind: 'EXACT', unit: unit ?? 'portion', value });
    if (parsed.kind !== 'EXACT') return null;
    return unit ? { kind: 'EXACT', unit, value: parsed.value } : { kind: 'MISSING_UNIT', value: parsed.value };
  } catch (error) {
    if (error instanceof InvalidStock) return null;
    throw error;
  }
}

function parseMeasuredProduct(text: string, readReference: ReadReference) {
  const groups = measuredProduct.exec(text)?.groups;
  if (!groups) return null;
  const amount = parseAmount(groups);
  const product = amount && readReference(groups.product, 'product');
  return amount && product ? { amount, product } : null;
}

function parseOperation(clause: string, readReference: ReadReference): ExplicitInventoryIntent | null {
  const space = clause.indexOf(' ');
  if (space < 0) return null;
  const verb = foldAccents(clause.slice(0, space));
  const detail = clause.slice(space + 1);
  switch (verb) {
    case 'ajoute': {
      const parts = splitOnce(detail, ' dans ');
      if (!parts && detail.includes(' dans ')) return null;
      const measured = parts?.[0] ?? detail;
      const destination = parts ? readReference(parts[1], 'location') : '';
      if (destination === null) return null;
      const product = parseMeasuredProduct(measured, readReference);
      if (product) return { operation: 'ADD', ...product, destination };
      const unknown = /^(?:du |de la |de l')(?<product>.+)$/u.exec(measured)?.groups?.product;
      const unknownProduct = unknown && readReference(unknown, 'product');
      return unknownProduct ? { operation: 'ADD', product: unknownProduct, destination, amount: { kind: 'UNKNOWN' } } : null;
    }
    case 'consomme':
    case 'jette': {
      const parts = detail.includes(' dans ') ? splitOnce(detail, ' dans ') : null;
      if (!parts && detail.includes(' dans ')) return null;
      const source = parts ? readReference(parts[1], 'location') : undefined;
      if (source === null) return null;
      const product = parseMeasuredProduct(parts?.[0] ?? detail, readReference);
      return product ? { operation: verb === 'consomme' ? 'CONSUME' : 'DISCARD', ...product,
        ...(source ? { source } : {}) } : null;
    }
    case 'deplace': {
      const path = splitOnce(detail, ' vers ');
      if (!path) return null;
      const separator = path[0].indexOf(' de ');
      if (separator < 0) return null;
      const product = readReference(path[0].slice(0, separator), 'product');
      const source = readReference(path[0].slice(separator + ' de '.length), 'location');
      const destination = readReference(path[1], 'location');
      return product && source && destination ? { operation: 'MOVE', product, source, destination } : null;
    }
    case 'corrige': {
      const parts = splitOnce(detail, ' à ');
      if (!parts) return null;
      const [name, newAmount] = parts;
      const location = splitOnce(newAmount, ' dans ');
      if (!location && newAmount.includes(' dans ')) return null;
      const source = location ? readReference(location[1], 'location') : undefined;
      if (source === null) return null;
      const product = readReference(name, 'product');
      if (!product) return null;
      const requested = location?.[0] ?? newAmount;
      const reference = { product, ...(source ? { source } : {}) };
      if (requested === 'absent') return { operation: 'CORRECT', ...reference, amount: null };
      if (requested === 'quantité inconnue') return { operation: 'CORRECT', ...reference, amount: { kind: 'UNKNOWN' } };
      const groups = amountOnly.exec(requested)?.groups;
      const amount = groups && parseAmount(groups);
      return amount ? { operation: 'CORRECT', ...reference, amount } : null;
    }
    case 'annule': {
      const movementId = movement.exec(detail)?.groups?.id;
      return movementId ? { operation: 'UNDO', movementId }
        : detail === "la dernière opération" ? { operation: 'UNDO', movementId: '' } : null;
    }
    default:
      return null;
  }
}

/** Only complete reference tokens can enter an executable command. */
export function parseExplicitInventoryRequest(message: string): ExplicitInventoryRequest | null {
  if (/[\p{C}\p{Co}\p{Zl}\p{Zp}]/u.test(message)) return null;
  const literals = new Map<string, string>();
  const text = message.normalize('NFC').toLocaleLowerCase('fr').replaceAll('’', "'")
    .replace(/«([^«»]+)»/gu, (_, name: string) => {
      // Private-use characters are rejected in user input. Mask quoted names
      // before splitting clauses so separators inside a name stay literal.
      const token = `\uE000${literals.size}\uE001`;
      literals.set(token, name.trim());
      return token;
    }).replace(/[ \u00a0\u202f]+/gu, ' ').trim();
  if (!allowedMessage.test(text)) return null;
  const wording = foldAccents(text);
  const unsafe = [negated, nonImmediate, tentative, quotedInstruction, ambiguous];
  if (unsafe.some((pattern) => pattern.test(wording))) return null;

  let ambiguousField: 'product' | 'location' | undefined;
  const readReference: ReadReference = (value, field) => {
    const literal = literals.get(value);
    if (literal) return referenceId.test(literal) ? { kind: 'NAME', value: literal } : literal;
    const bare = field === 'product' ? bareProduct : bareLocation;
    if (referenceId.test(value)) return { kind: 'ID', value };
    if (bare.test(value)) return value;
    ambiguousField ??= field;
    return null;
  };
  const operations: ExplicitInventoryIntent[] = [];
  for (const clause of text.split(/;|\bpuis\b/u)) {
    const direct = clause.trim().replace(/[.!]$/u, '').trimEnd()
      .replace(/^j'ai congelé /u, 'ajoute ')
      .replace(/^je congèle /u, 'ajoute ')
      .replace(/^j'ai consommé /u, 'consomme ')
      .replace(/^j'ai mangé /u, 'consomme ')
      .replace(/^j'ai jeté /u, 'jette ');
    const operation = parseOperation(direct, readReference);
    if (!operation) return ambiguousField ? { kind: 'AMBIGUOUS_REFERENCE', field: ambiguousField } : null;
    operations.push(operation);
  }
  return { kind: 'COMMANDS', intents: operations };
}

export function parseExplicitInventoryIntent(message: string): readonly ExplicitInventoryIntent[] | null {
  const request = parseExplicitInventoryRequest(message);
  return request?.kind === 'COMMANDS' ? request.intents : null;
}
