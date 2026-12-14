import { describe, expect, it } from 'vitest';
const { exactMoveAmount, parseCompletedMove } = await import(new URL('../dist/assistant/application/completed-move.js', import.meta.url).href) as typeof import('../src/assistant/application/completed-move.js');

describe('completed stock moves', () => {
  it('recognizes an explicitly complete move', () => {
    expect(parseCompletedMove("J'ai déplacé toutes les crevettes du bac du haut vers le bac du bas.")).toEqual({
      kind: 'COMMANDS', intents: [{ operation: 'MOVE', product: 'crevettes', source: 'bac du haut', destination: 'bac du bas' }],
    });
  });
  it.each([
    "J'ai déplacé toutes les crevettes du bac du haut vers le bac du bas demain",
    "J'ai déplacé toutes les crevettes du bac du haut vers le bac du bas ?",
    "J'ai déplacé toutes les crevettes du bac du haut vers le bac du bas et j'ai mangé le reste",
  ])('does not execute an unestablished or unsupported effect: %s', (message) => {
    expect(parseCompletedMove(message)?.kind).toBe('CLARIFICATION');
  });
  it.each([
    ["J'ai déplacé 2 portions de crevettes du bac du haut vers le bac du bas", '2 portions'],
    ["J'ai déplacé la moitié des crevettes du bac du haut vers le bac du bas", 'la moitié'],
    ["J'ai déplacé toutes les crevettes du bac du haut vers le bac du bas, soit 4 portions", '4 portions'],
  ])('retains a quantity without executing it: %s', (message, unverifiedAmount) => {
    expect(parseCompletedMove(message)).toMatchObject({ kind: 'COMMANDS', intents: [{ operation: 'MOVE', unverifiedAmount }] });
  });
  it('retains the references while asking whether the whole position moved', () => {
    expect(parseCompletedMove("J'ai déplacé les crevettes du bac du haut vers le bac du bas")).toMatchObject({
      kind: 'COMMANDS', intents: [{ operation: 'MOVE', product: 'crevettes', source: 'bac du haut',
        destination: 'bac du bas', requiresWholePosition: true }],
    });
  });
  it('recognizes addressed requests and compositional product names', () => {
    expect(parseCompletedMove('Peux-tu déplacer toute la soupe de carottes du tiroir du haut vers le tiroir du bas ?'))
      .toMatchObject({ kind: 'COMMANDS', intents: [{ operation: 'MOVE', product: 'soupe de carottes' }] });
  });
  it('does not treat a question of possibility as a command', () => {
    expect(parseCompletedMove('Peut-on déplacer toute la soupe du tiroir du haut vers le tiroir du bas ?'))
      .toEqual({ kind: 'CLARIFICATION', field: 'request' });
  });
  it.each([
    "Je n'ai pas déplacé toute la soupe du tiroir du haut vers le tiroir du bas",
    'Je vais déplacer toute la soupe du tiroir du haut vers le tiroir du bas demain',
    "Si j'ai déplacé toute la soupe du tiroir du haut vers le tiroir du bas, que faire ?",
  ])('does not execute negation, future or hypothesis: %s', (message) => {
    expect(parseCompletedMove(message)?.kind).not.toBe('COMMANDS');
  });
  it('keeps an independent immediate action alongside a move', () => {
    expect(parseCompletedMove("J'ai déplacé toute la soupe du tiroir du haut vers le tiroir du bas, puis consomme 1 portion de riz dans tiroir du haut"))
      .toMatchObject({ kind: 'COMMANDS', intents: [{ operation: 'MOVE' }, { operation: 'CONSUME' }] });
  });
  it.each(['deux portions', '2 portions'])('keeps an independent action after a move of les %s', (amount) => {
    expect(parseCompletedMove(`J'ai déplacé les ${amount} de soupe du tiroir du haut vers le tiroir du bas, puis consomme 1 portion de riz dans tiroir du haut`))
      .toEqual({ kind: 'COMMANDS', intents: [
        { operation: 'MOVE', product: 'soupe', source: 'tiroir du haut', destination: 'tiroir du bas', unverifiedAmount: amount },
        { operation: 'CONSUME', product: 'riz', source: 'tiroir du haut', amount: { kind: 'EXACT', unit: 'portion', value: '1' } },
      ] });
  });
  it.each([
    "J'ai déplacé les deux portions de soupe ou de carottes du tiroir du haut vers le tiroir du bas",
    "J'ai déplacé les deux portions de soupe du tiroir du haut vers le tiroir du bas si le tiroir est vide",
  ])('does not split an unverified quantified move into executable actions: %s', (message) => {
    expect(parseCompletedMove(message + ', puis consomme 1 portion de riz dans tiroir du haut')).toEqual({
      kind: 'CLARIFICATION', field: 'details',
    });
  });
  it('retains the explicit whole scope and the measured amount', () => {
    expect(parseCompletedMove("J'ai déplacé toute la soupe du tiroir du haut vers le tiroir du bas, soit quatre portions"))
      .toEqual({ kind: 'COMMANDS', intents: [{ operation: 'MOVE', product: 'soupe', source: 'tiroir du haut',
        destination: 'tiroir du bas', unverifiedAmount: 'quatre portions', wholeAmount: true }] });
  });
  it('normalizes an exact measured move amount', () => {
    expect(exactMoveAmount('1,50 kg')).toEqual({ kind: 'EXACT', unit: 'kg', value: '1.5' });
    expect(exactMoveAmount('quatre portions')).toEqual({ kind: 'EXACT', unit: 'portion', value: '4' });
  });
  it.each(['environ 4 portions', 'à peu près 4 portions', '4', 'la moitié'])('rejects a non-exact move amount: %s', (amount) => {
    expect(exactMoveAmount(amount)).toBeNull();
  });
});
