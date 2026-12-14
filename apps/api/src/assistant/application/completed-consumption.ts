import { nameEvidence, readItem, readReference, splitLocation } from './completed-additions.js';
import type { ExplicitInventoryIntent, RelativeAmount, UnclearFraction } from './explicit-intent.js';

/** Recognize only complete, bounded user statements; model output is never authority. */
export function parseCompletedConsumption(message: string): { kind: 'COMMANDS'; intents: ExplicitInventoryIntent[] } | { kind: 'CLARIFICATION'; field: 'details' } | null {
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(message)) return null;
  const literals = new Map<string, string>();
  const text = message.normalize('NFC').toLocaleLowerCase('fr').replaceAll('’', "'")
    .replace(/«([^«»]+)»/gu, (_, name: string) => {
      const token = `\uE000${literals.size}\uE001`;
      literals.set(token, name.trim());
      return token;
    }).replace(/\p{Zs}+/gu, ' ').trim().replace(/[.!]$/u, '')
    .replace(/^(?:hier(?: matin| soir)?|ce matin|aujourd'hui|à l'instant),? +(?=j'ai )/u, '');
  const prefix = /^(?:je viens (?:d'utiliser|de (?:consommer|manger))|j'ai (?:utilisé|consommé|mangé)|(?:consomme|mange|utilise)) +/u.exec(text);
  if (!prefix) return null;
  const clarify = { kind: 'CLARIFICATION' as const, field: 'details' as const };
  const detail = text.slice(prefix[0].length);
  if (!/(?:la moitié|le quart|la totalité|tout le|toute la|tous les|toutes les)/u.test(detail)
    && /[;!]|\.(?![0-9])/u.test(detail)) return null;
  const folded = detail.normalize('NFD').replace(/\p{M}/gu, '');
  if (/[?«»]/u.test(detail) || /\b(?:pas|jamais|sans|ni|non|aucun|aucune|demain|bientot|vendredi|lundi|mardi|mercredi|jeudi|samedi|dimanche|prochain|prochaine|prochaines|prochains|si|quand|lorsque|avant|apres|pour|exemple|imagine|probablement|apparemment|possible|pourrais|pourrait|devrais|devrait|eventuellement|peut-etre|peut etre|plus tard|ce soir|ce matin|au cas ou|a condition)\b/u.test(folded)) return clarify;
  const parts = detail.split(/(?:(?<![0-9]),\s*(?:et\s+)?| et )(?=(?:(?:la moitié|le quart|la totalité|tout le|toute la|tous les|toutes les)\s|(?:[0-9]+(?:[.,][0-9]+)?|un|une|deux|trois|quatre|cinq|six|sept|huit|neuf|dix)\s*))/u);
  const locations = parts.map((part) => splitLocation(part, literals, true).location);
  if (parts.length > 1 && locations.some((location, index) => location !== undefined
    && locations.slice(0, index).some((previous) => previous === undefined))) return clarify;
  const intents: ExplicitInventoryIntent[] = [];
  for (const part of parts) {
    const { item, location } = splitLocation(part, literals, true);
    if (location === null) return clarify;
    // A final « du bac ... » can also be part of a catalog product name.
    // Only an explicit « dans » distinguishes a location from that name.
    if (location !== undefined && !part.includes(' dans ')) return clarify;
    let amount: RelativeAmount | UnclearFraction;
    let name: string | undefined;
    let requiresIndividualContainer = false;
    const fraction = /^(?:la moitié|le quart) (?:de la |de l'|de |du )(restant|reste|initial|stock|stock restant|stock initial|paquet initial|sachet initial|quantité initiale|quantité de départ) (?:de la |de l'|des |du |de |d')(.+)$/u.exec(item);
    if (fraction) {
      requiresIndividualContainer = /^(?:paquet|sachet) initial$/u.test(fraction[1]);
      amount = { kind: 'FRACTION', basis: /initial|départ/u.test(fraction[1]) ? 'INITIAL' : 'REMAINING', numerator: 1,
        denominator: item.startsWith('la moitié') ? 2 : 4 };
      name = fraction[2];
    } else {
      const unspecified = /^(?:la moitié|le quart) (?:de la |de l'|des |du |de |d')(.+)$/u.exec(item);
      if (unspecified) {
        amount = { kind: 'MISSING_BASIS', numerator: 1, denominator: item.startsWith('la moitié') ? 2 : 4 };
        name = unspecified[1];
      } else {
      const all = /^(?:la totalité (?:du |des |de la |de l'|de |d')|tout le |toute la |tous les |toutes les )(?:(?:stock(?: restant)?|restant|reste) (?:de la |de l'|des |du |de |d'))?(.+)$/u.exec(item);
      if (!all) {
        const measured = readItem(part, literals, true);
        if (!measured || measured.clarification || measured.amount.kind === 'UNKNOWN' || measured.amount.kind === 'ESTIMATED'
          || measured.evidence === 'UNVERIFIED') return clarify;
        intents.push({ operation: 'CONSUME', product: measured.product, amount: measured.amount,
          ...(measured.location ? { source: measured.location } : {}) });
        continue;
      }
      amount = { kind: 'ALL' };
      name = all[1];
      }
    }
    const product = readReference(name, literals, 'product');
    if (!product || nameEvidence(name, literals) === 'UNVERIFIED') return clarify;
    intents.push({ operation: 'CONSUME', product, amount, ...(location ? { source: location } : {}),
      ...(requiresIndividualContainer ? { requiresIndividualContainer: true } : {}) });
  }
  return intents.length && intents.length <= 50 ? { kind: 'COMMANDS', intents } : clarify;
}
