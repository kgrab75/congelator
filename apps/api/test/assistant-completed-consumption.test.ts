import { describe, expect, it } from 'vitest';

const { parseCompletedConsumption } = await import(new URL('../dist/assistant/application/completed-consumption.js', import.meta.url).href) as typeof import('../src/assistant/application/completed-consumption.js');

describe('completed natural consumption', () => {
  it('distinguishes remaining and initial quantities in a list', () => {
    expect(parseCompletedConsumption("Je viens d’utiliser la moitié du restant de crevettes décortiquées et le quart de la quantité initiale de rouleaux d’agneau.")).toEqual({
      kind: 'COMMANDS', intents: [
        { operation: 'CONSUME', product: 'crevettes décortiquées', amount: { kind: 'FRACTION', basis: 'REMAINING', numerator: 1, denominator: 2 } },
        { operation: 'CONSUME', product: "rouleaux d'agneau", amount: { kind: 'FRACTION', basis: 'INITIAL', numerator: 1, denominator: 4 } },
      ],
    });
  });

  it('recognizes all remaining stock', () => {
    expect(parseCompletedConsumption("J'ai consommé la totalité des rouleaux d'agneau.")).toEqual({
      kind: 'COMMANDS', intents: [{ operation: 'CONSUME', product: "rouleaux d'agneau", amount: { kind: 'ALL' } }],
    });
  });

  it('distinguishes all remaining stock from a fraction of a specific initial container', () => {
    expect(parseCompletedConsumption("J'ai mangé tout le reste de la soupe")).toMatchObject({
      kind: 'COMMANDS', intents: [{ product: 'soupe', amount: { kind: 'ALL' } }],
    });
    expect(parseCompletedConsumption("J'ai mangé la moitié du paquet initial de crevettes")).toMatchObject({
      kind: 'COMMANDS', intents: [{ product: 'crevettes', requiresIndividualContainer: true,
        amount: { kind: 'FRACTION', basis: 'INITIAL', numerator: 1, denominator: 2 } }],
    });
  });

  it('keeps a source on the first action without imposing it on the next', () => {
    expect(parseCompletedConsumption("J'ai consommé la moitié du restant de soupe dans le tiroir du haut et la totalité du riz"))
      .toMatchObject({ kind: 'COMMANDS', intents: [{ product: 'soupe', source: 'tiroir du haut' }, { product: 'riz' }] });
  });

  it('retains explicit absolute quantities alongside relative withdrawals', () => {
    expect(parseCompletedConsumption("J'ai utilisé 2 portions de soupe et la totalité du stock de crevettes.")).toEqual({
      kind: 'COMMANDS', intents: [
        { operation: 'CONSUME', product: 'soupe', amount: { kind: 'EXACT', value: '2', unit: 'portion' } },
        { operation: 'CONSUME', product: 'crevettes', amount: { kind: 'ALL' } },
      ],
    });
  });

  it.each(['4,5 kg', '4.5 kg', '4,5kg'])('parses a decimal in a mixed list: %s', (quantity) => {
    expect(parseCompletedConsumption(`J'ai mangé toute la soupe et ${quantity} de crevettes`)).toMatchObject({
      kind: 'COMMANDS', intents: [
        { product: 'soupe', amount: { kind: 'ALL' } },
        { product: 'crevettes', amount: { kind: 'EXACT', value: '4.5', unit: 'kg' } },
      ],
    });
  });

  it.each([
    "Je n'ai pas consommé la totalité des crevettes",
    'Je vais consommer la totalité des crevettes demain',
    "J'ai consommé la totalité des crevettes si possible",
    'Consomme tout le pain vendredi',
    'Retire tout le pain la semaine prochaine',
    "J'ai mangé tout le pain - enfin non",
    "J'ai mangé la totalité du pain probablement",
    'Hier, utilise tout le pain',
    'Ce matin, retire tout le pain',
    "J'ai consommé tout le pain et toute la soupe dans le bac du bas",
    "J'ai mangé tout le pain et toute la soupe dans le bac du bas et tout le riz",
    'Consomme tout le pain prochainement',
    'Consomme tout le pain ce week-end',
    'Consomme tout le pain la semaine suivante',
    "J'ai mangé toute la soupe quasiment",
    "J'ai mangé toute la soupe prétendument",
    "J'ai mangé toute la soupe - faux",
    "J'ai retiré tout le poisson",
    'Retire tout le poisson',
    "J'ai consommé toute la soupe du bac du haut",
  ])('does not execute an unsafe or ambiguous statement: %s', (message) => {
    expect(parseCompletedConsumption(message)?.kind).not.toBe('COMMANDS');
  });

  it('retains an unspecified fraction for a basis clarification', () => {
    expect(parseCompletedConsumption("J'ai consommé la moitié des crevettes")).toEqual({ kind: 'COMMANDS', intents: [
      { operation: 'CONSUME', product: 'crevettes', amount: { kind: 'MISSING_BASIS', numerator: 1, denominator: 2 } },
    ] });
  });
});
