import { nameEvidence, parseCompletedAdditions, readReference } from './completed-additions.js';
import { parseCompletedConsumption } from './completed-consumption.js';
import { parseAmount, parseExplicitInventoryRequest, possiblySameProduct } from './explicit-intent.js';
import type { ExplicitInventoryIntent, InventoryReference } from './explicit-intent.js';

type MoveIntent = Extract<ExplicitInventoryIntent, { operation: 'MOVE' }>;
type MoveQuestion = { kind: 'CLARIFICATION'; field: 'details' | 'request' };
type MoveRequest = MoveQuestion | {
  kind: 'COMMANDS';
  intents: ExplicitInventoryIntent[];
  ignoredStatements?: true;
  negatedProducts?: InventoryReference[];
};

const completed = /^(?:j'ai (?:d[ée]plac[ée]|transf[ée]r[ée])|je viens de (?:d[ée]placer|transf[ée]rer)) /u;
const imperative = /^(?:d[ée]placez?|transf[èe]rez?|merci de (?:d[ée]placer|transf[ée]rer)) /u;
const addressedRequest = /^(?:peux-tu|pouvez-vous|pourrais-tu|pourriez-vous|est-ce que (?:tu peux|vous pouvez)) (?:d[ée]placer|transf[ée]rer) /u;
const possibility = /^(?:peut-on|pourrait-on|puis-je|pourrais-je|est-ce qu'on peut|est-ce que je peux|(?:est-ce|est-il|serait-il) possible de) (?:d[ée]placer|transf[ée]rer) /u;
const pastTime = /^(?:hier(?: matin| soir)?|ce matin|aujourd'hui|à l'instant),? +/u;
const whole = /^(?:tout (?:le |l')|toute (?:la |l')|tous les |toutes les |la totalité (?:du |de la |de l'|des |de |d'))/u;
const article = /^(?:le |la |l'|les )/u;
const dictatedNumbers = new Map([
  ['deux', '2'], ['trois', '3'], ['quatre', '4'], ['cinq', '5'], ['six', '6'],
  ['sept', '7'], ['huit', '8'], ['neuf', '9'], ['dix', '10'],
]);
const measuredAmount = /^(?<estimate>environ |à peu près )?(?<value>\p{L}+|[0-9]+(?:[.,][0-9]+)?)(?: *(?<unit>\p{L}+))?$/u;
const measuredProduct = /^(.+?) (?:de |d')(.+)$/u;
const partialProduct = /^(la moitié|le quart|un tiers|une partie) (?:du |de la |de l'|des |de |d')(.+)$/u;
const literalToken = /\uE000[0-9]+\uE001/gu;
const separator = /; *(?:(?:et )?puis )?|,? (?:et )?puis |(?<=[.!?]) (?![0-9])/u;
const clarify: MoveQuestion = { kind: 'CLARIFICATION', field: 'details' };

function readMoveAmount(text: string) {
  if (text.length > 200) return null;
  const groups = measuredAmount.exec(text)?.groups;
  if (!groups) return null;
  const amount = parseAmount({ value: dictatedNumbers.get(groups.value) ?? groups.value, unit: groups.unit }, true);
  return amount && { text, amount, estimated: groups.estimate !== undefined };
}

export function exactMoveAmount(text: string) {
  const parsed = readMoveAmount(text);
  return parsed?.amount.kind === 'EXACT' && !parsed.estimated ? parsed.amount : null;
}

function readMoveProduct(text: string, literals: Map<string, string>, hasWholeExtent: boolean) {
  const partial = partialProduct.exec(text);
  const bare = hasWholeExtent ? text : text.replace(article, '');
  const measured = measuredProduct.exec(bare);
  const unverifiedAmount = partial?.[1] ?? (measured ? readMoveAmount(measured[1])?.text : undefined);
  const name = partial?.[2] ?? (measured && unverifiedAmount ? measured[2] : bare);
  const product = readReference(name, literals, 'product');
  return product && nameEvidence(name, literals) !== 'UNVERIFIED' ? { product, unverifiedAmount } : null;
}

function readMove(clause: string, literals: Map<string, string>): MoveIntent | MoveQuestion | null {
  const question = clause.endsWith('?');
  const text = clause.replace(/[.!?]$/u, '').trimEnd();
  const past = text.replace(pastTime, '');
  if (possibility.test(text)) return { kind: 'CLARIFICATION', field: 'request' };
  const pastPrefix = completed.exec(past);
  const politePrefix = addressedRequest.exec(text);
  const prefix = pastPrefix ?? politePrefix ?? imperative.exec(text);
  if (!prefix) return null;
  if (question && !politePrefix) return clarify;
  const detail = (pastPrefix ? past : text).slice(prefix[0].length).replace(/,? s'il (?:te|vous) plaît$/u, '');
  const [left, right, ...extra] = detail.split(/ (?:vers|dans) /u);
  if (!left || !right || extra.length) return clarify;
  const [location, quantity, ...extraAmounts] = right.split(/,? soit /u);
  const destination = readReference(location.replace(article, ''), literals, 'location');
  const trailingAmount = quantity === undefined ? undefined : readMoveAmount(quantity)?.text;
  if (!destination || extraAmounts.length || (quantity !== undefined && !trailingAmount)) return clarify;

  const extent = whole.exec(left);
  const origin = extent ? left.slice(extent[0].length) : left;
  // A product such as « soupe de carottes » contains a possible separator.
  // Only a split with two independently valid references can identify a path.
  const paths = [...origin.matchAll(/ (?:du |de la |de l'|de )/gu)].flatMap((match) => {
    const name = origin.slice(0, match.index);
    const from = origin.slice(match.index + match[0].length);
    const source = readReference(from, literals, 'location');
    const item = readMoveProduct(name, literals, extent !== null);
    return item && source ? [{ ...item, source }] : [];
  });
  if (paths.length !== 1) return clarify;
  const [{ product, source, unverifiedAmount }] = paths;
  if (unverifiedAmount && trailingAmount) return clarify;
  const amount = unverifiedAmount ?? trailingAmount;
  return { operation: 'MOVE', product, source, destination,
    ...(amount ? { unverifiedAmount: amount, ...(extent && { wholeAmount: true }) } : !extent && { requiresWholePosition: true }) };
}

/** Recognize bounded moves and preserve the other verified clauses in a group. */
export function parseCompletedMove(message: string): MoveRequest | null {
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(message)) return null;
  const literals = new Map<string, string>();
  const text = message.normalize('NFC').toLocaleLowerCase('fr').replaceAll('’', "'")
    .replace(/«([^«»]+)»/gu, (_, name: string) => {
      const token = `\uE000${literals.size}\uE001`;
      literals.set(token, name.trim());
      return token;
    }).replace(/\p{Zs}+/gu, ' ').trim();
  const clauses = text.split(separator).map((clause) => clause.trim());
  const moves = clauses.map((clause) => readMove(clause, literals));
  if (moves.every((move) => move === null)) return null;

  const intents: ExplicitInventoryIntent[] = [];
  const negatedProducts: InventoryReference[] = [];
  let ignoredStatements = false;
  for (let index = 0; index < clauses.length;) {
    const move = moves[index];
    if (move) {
      if ('kind' in move) return clauses.length === 1 ? move : clarify;
      intents.push(move);
      index += 1;
      continue;
    }
    // Keep consecutive non-move clauses together for the existing parsers,
    // for example a purchase followed by a shared storage destination.
    const start = index;
    while (index < clauses.length && !moves[index]) index += 1;
    const other = clauses.slice(start, index).join(' puis ')
      .replace(literalToken, (token) => '«' + literals.get(token) + '»');
    const explicit = parseExplicitInventoryRequest(other);
    const parsed = parseCompletedAdditions(other) ?? (explicit?.kind === 'COMMANDS' ? explicit : parseCompletedConsumption(other));
    if (parsed?.kind !== 'COMMANDS' || parsed.intents.some(({ operation }) => operation === 'MOVE')) return clarify;
    intents.push(...parsed.intents);
    if ('ignoredStatements' in parsed && parsed.ignoredStatements) {
      ignoredStatements = true;
      if ('negatedProducts' in parsed && Array.isArray(parsed.negatedProducts)) negatedProducts.push(...parsed.negatedProducts);
    }
  }
  if (intents.length > 50 || intents.some((intent) => 'product' in intent
    && negatedProducts.some((product) => possiblySameProduct(product, intent.product)))) return clarify;
  return { kind: 'COMMANDS', intents, ...(ignoredStatements && { ignoredStatements: true }), ...(negatedProducts.length && { negatedProducts }) };
}
