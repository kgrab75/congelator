export interface StorageHabitProposal {
  scope: 'PERSONAL' | 'HOUSEHOLD';
  kind: 'HABIT';
  value: string;
  provenance: 'DECLARED' | 'INFERRED';
}

const storage = /\b(?:range|rangeons|ranger|rangement|stocke|stockons|stocker|stockage|place|plaçons|placer|mets|mettons|mettre|emplacement)\b/iu;
const location = /(?:^|[\s'’])(?:tiroirs?|bacs?|paniers?|congélateurs?|étagères?|clayettes?)(?:$|[\s.,!?])/iu;
const excluded = /(?:allerg|intolér|régime|prescri|médic|santé|recette|repas|ingrédient|nutrition)/iu;

export function isStorageHabit(value: string) {
  return value.length <= 200 && value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value)
    && storage.test(value) && location.test(value) && !excluded.test(value);
}

const shortLocation = /^(?:(?:le|la)\s+)?(?:tiroirs?|bacs?|paniers?|congélateurs?|étagères?|clayettes?)(?:\s+(?:(?:du|de|en)\s+)?(?:haut|bas|supérieur|inférieur|gauche|droite|milieu|central|centrale))?[.!]?$/iu;

export function storageContextHint(value: string): string | null {
  if (shortLocation.test(value)) return value;
  if (!isStorageHabit(value)) return null;
  // Project only an allowlisted location phrase, never arbitrary stored text.
  return /(?:tiroirs?|bacs?|paniers?|congélateurs?|étagères?|clayettes?)(?:\s+(?:(?:du|de|en)\s+)?(?:haut|bas|supérieur|inférieur|gauche|droite|milieu|central|centrale))?/iu.exec(value)?.[0] ?? null;
}

export function asksAboutStorageHabits(message: string) {
  return storage.test(message) && !excluded.test(message) && /(?:habitude|habituel|généralement)/iu.test(message)
    && /\?|^(?:où|quelles?|quels?|affiche|liste|montre|rappelle)(?:\s|$)/iu.test(message);
}

export function declaredStorageHabit(message: string): StorageHabitProposal | null | undefined {
  const command = /^(?:mémorise|retiens)\s+(mon habitude|l['’]habitude du foyer)\s*:\s*(.*)$/iu.exec(message);
  if (!command) return undefined;
  const [, target, value] = command;
  if (!isStorageHabit(value) || !value.trim()) return null;
  return { scope: target.toLowerCase() === 'mon habitude' ? 'PERSONAL' : 'HOUSEHOLD',
    kind: 'HABIT', provenance: 'DECLARED', value: value.trim() };
}

export function inferredStorageHabit(message: string, evidence: unknown): StorageHabitProposal | null {
  if (typeof evidence !== 'string' || evidence !== message || !isStorageHabit(evidence)
    || !/^(?:je (?:range|stocke|place|mets)|nous (?:rangeons|stockons|plaçons|mettons))\s/iu.test(evidence)
    || !/(?:d['’]habitude|toujours|généralement|habituellement|le plus souvent)/iu.test(evidence)
    || /\b(?:jamais|pas|demain)\b|[?]/iu.test(evidence)) return null;
  return { scope: 'PERSONAL', kind: 'HABIT', provenance: 'INFERRED', value: evidence };
}
