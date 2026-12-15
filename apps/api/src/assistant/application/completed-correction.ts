import { nameEvidence, readReference } from './completed-additions.js';
import { exactMoveAmount } from './completed-move.js';
import { parseAmount, referenceId } from './explicit-intent.js';
import type { ExplicitInventoryIntent } from './explicit-intent.js';

type HistoricalCorrection = Extract<ExplicitInventoryIntent, { operation: 'HISTORICAL_CORRECTION' }>;
type Undo = Extract<ExplicitInventoryIntent, { operation: 'UNDO' }>;
type NamedUndoOperation = NonNullable<Undo['selection']>['movementOperation'];
type CorrectionQuestion = { kind: 'CLARIFICATION'; field: 'current' | 'history' | 'undo' };

const historyVerbs = new Map<string, HistoricalCorrection['movementOperation']>([
  ['ajouté', 'ADD'], ['rangé', 'ADD'], ['congelé', 'ADD'], ['consommé', 'CONSUME'], ['mangé', 'CONSUME'],
  ['utilisé', 'CONSUME'], ['jeté', 'DISCARD'], ['décongelé', 'THAW'],
]);
const undoNouns = new Map<string, NamedUndoOperation>([
  ['ajout', 'ADD'], ['consommation', 'CONSUME'], ['retrait pour consommation', 'CONSUME'], ['mise au rebut', 'DISCARD'],
  ['décongélation', 'THAW'], ['déplacement', 'MOVE'], ['correction', 'CORRECT'], ['fractionnement', 'SPLIT'],
]);

const historicalPrefix = /^(?:(?:finalement|en fait|correction),? )?je n'(?:avais|ai) pas /u;
const historicalAlternative = /,? mais (?=[0-9]|(?:un|une|deux|trois|quatre|cinq|six|sept|huit|neuf|dix)\b)/u;
const restrictiveConsumption = /^(?:finalement|en fait|correction),? je n'(?:ai|avais) (?:mangé|consommé|utilisé) qu(?:'|e )/u;
const currentPrefix = /^(?:(?:peux-tu|pouvez-vous) (?:corriger|rectifier)|corrige|rectifie) (?:la quantité actuelle|le stock actuel) (?:de |d')/u;
const observationPrefix = /^(?:(?:finalement|en fait),? )?il reste (?:actuellement|maintenant) /u;
const undoPrefix = /^annule (?:(?<latest>le dernier |la dernière )|l'|la |le )(?<operation>ajout|consommation|retrait pour consommation|mise au rebut|décongélation|déplacement|correction|fractionnement) (?:de |d')/u;
const statementSeparator = /;| puis |[!?]|\.(?![0-9])/u;
const article = /^(?:le |la |l'|les )/u;

function command(intent: ExplicitInventoryIntent) {
  return { kind: 'COMMANDS' as const, intents: [intent] };
}

function clarification(field: CorrectionQuestion['field']): CorrectionQuestion {
  return { kind: 'CLARIFICATION', field };
}

function productReference(name: string, literals: Map<string, string>) {
  return nameEvidence(name, literals) === 'UNVERIFIED' ? null : readReference(name, literals, 'product');
}

function locationReference(name: string | undefined, literals: Map<string, string>) {
  return name === undefined ? undefined : readReference(name.replace(article, ''), literals, 'location');
}

function readConsumptionCorrection(text: string, literals: Map<string, string>) {
  const detail = /^(.+?)(?: dans (.+?))?(?: pour le mouvement ([0-9a-f-]{36}))?$/u.exec(text);
  if (!detail) return clarification('history');
  const [, described, location, movementId] = detail;
  const measured = /^(.+?) (?:de |d')(.+)$/u.exec(described);
  const counted = /^(\S+) (.+)$/u.exec(described);
  const product = (measured || counted) && productReference((measured ?? counted)![2], literals);
  const replacement = measured ? exactMoveAmount(measured[1]) : counted && exactMoveAmount(`${counted[1]} pièce`);
  const source = locationReference(location, literals);
  if (!product || !replacement || source === null || (movementId && !referenceId.test(movementId))) return clarification('history');
  return command({ operation: 'HISTORICAL_CORRECTION', movementOperation: 'CONSUME', ownMovement: true,
    product, replacement, ...(source && { source }), ...(movementId && { movementId }) });
}

function readHistorical(text: string, literals: Map<string, string>) {
  const operation = historyVerbs.get(text.split(' ', 1)[0]);
  const detail = operation ? text.slice(text.indexOf(' ') + 1) : text;
  const [before, after, ...extra] = detail.split(/,? mais /u);
  const old = before && /^(.+?) (?:de |d')(.+)$/u.exec(before);
  const newAmount = after && /^(.+?)(?: dans (.+?))?(?: pour le mouvement ([0-9a-f-]{36}))?$/u.exec(after);
  if (!old || !newAmount || extra.length) return clarification('history');
  const recorded = exactMoveAmount(old[1]);
  const replacement = exactMoveAmount(newAmount[1]);
  const product = productReference(old[2], literals);
  const source = locationReference(newAmount[2], literals);
  const movementId = newAmount[3];
  if (!product || !recorded || !replacement || source === null || (movementId && !referenceId.test(movementId))) {
    return clarification('history');
  }
  return command({ operation: 'HISTORICAL_CORRECTION', movementOperation: operation ?? 'RECORDED_QUANTITY',
    product, recorded, replacement, ...(source && { source }), ...(movementId && { movementId }) });
}

function readCurrent(text: string, literals: Map<string, string>, observation: boolean) {
  const [detail, location, ...extra] = text.split(' dans ');
  const match = observation ? /^(.+?) (?:de |d')(.+)$/u.exec(detail) : /^(.+?) à (.+)$/u.exec(detail);
  if (!match || extra.length) return clarification('current');
  const [, first, second] = match;
  const product = productReference(observation ? second : first, literals);
  const source = locationReference(location, literals);
  const measured = observation ? first : second;
  const amount = measured === 'absent' && !observation ? null
    : measured === 'quantité inconnue' && !observation ? { kind: 'UNKNOWN' as const }
      : exactMoveAmount(measured) ?? parseAmount({ value: measured }) ?? undefined;
  if (!product || source === null || amount === undefined) return clarification('current');
  return command({ operation: 'CORRECT', product, amount, ...(source && { source }) });
}

/** Read single correction and undo requests before other mutation interpretations. */
export function parseCompletedCorrection(message: string) {
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(message)) return null;
  const literals = new Map<string, string>();
  const normalized = message.normalize('NFC').toLocaleLowerCase('fr').replaceAll('’', "'")
    .replace(/«([^«»]+)»/gu, (_, name: string) => {
      const token = '\uE000' + literals.size + '\uE001';
      literals.set(token, name.trim());
      return token;
    }).replace(/\p{Zs}+/gu, ' ').trim();
  const question = normalized.endsWith('?');
  const text = normalized.replace(/[.!?]$/u, '').trimEnd();
  const restrictive = restrictiveConsumption.exec(text);
  if (restrictive) {
    return question || statementSeparator.test(text) ? clarification('history') : readConsumptionCorrection(text.slice(restrictive[0].length), literals);
  }
  const history = historicalPrefix.exec(text);
  if (history && historicalAlternative.test(text)) {
    return question || statementSeparator.test(text) ? clarification('history') : readHistorical(text.slice(history[0].length), literals);
  }
  const current = currentPrefix.exec(text);
  const observation = observationPrefix.exec(text);
  if (current || observation) {
    const prefix = current?.[0] ?? observation![0];
    return (question && !/^(?:peux-tu|pouvez-vous) /u.test(prefix)) || statementSeparator.test(text) ? clarification('current')
      : readCurrent(text.slice(prefix.length), literals, observation !== null);
  }
  const undo = undoPrefix.exec(text);
  const movementOperation = undo?.groups && undoNouns.get(undo.groups.operation);
  if (!undo || !movementOperation) return null;
  if (question || statementSeparator.test(text)) return clarification('undo');
  const [name, location, ...extra] = text.slice(undo[0].length).split(' dans ');
  const product = productReference(name, literals);
  const source = locationReference(location, literals);
  if (!product || source === null || extra.length) return clarification('undo');
  return command({ operation: 'UNDO', movementId: '', selection: { movementOperation, product,
    ...(source && { source }), ...(undo.groups?.latest && { latest: true }) } });
}
