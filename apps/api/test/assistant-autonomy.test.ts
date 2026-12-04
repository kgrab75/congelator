import { describe, expect, it } from 'vitest';

const { classifyStockMutationGroup } = await import(new URL('../dist/assistant/application/autonomy-policy.js', import.meta.url).href) as typeof import('../src/assistant/application/autonomy-policy.js');

describe('assistant stock mutation autonomy', () => {
  it('allows simple validated operations affecting fewer than three lots', () => {
    expect(classifyStockMutationGroup([
      { operation: 'ADD', lotIds: ['new-lot'] },
      { operation: 'CONSUME', lotIds: ['existing-lot'] },
      { operation: 'THAW', lotIds: ['existing-lot'] },
      { operation: 'MOVE', lotIds: ['existing-lot'] },
      { operation: 'SPLIT', lotIds: ['existing-lot'] },
    ])).toBe('DIRECT');
  });

  it('counts distinct lots rather than positions or operation entries', () => {
    expect(classifyStockMutationGroup([
      { operation: 'MOVE', lotIds: ['first', 'first', 'second'] },
      { operation: 'MOVE', lotIds: ['first', 'second'] },
    ])).toBe('DIRECT');
  });

  it('requires confirmation at three distinct lots in one operation', () => {
    expect(classifyStockMutationGroup([
      { operation: 'MOVE', lotIds: ['first', 'second', 'third'] },
    ])).toBe('CONFIRMATION_REQUIRED');
  });

  it('requires confirmation when the group reaches the threshold across separate operations', () => {
    expect(classifyStockMutationGroup([
      { operation: 'MOVE', lotIds: ['first'] },
      { operation: 'CONSUME', lotIds: ['second'] },
      { operation: 'MOVE', lotIds: ['third'] },
    ])).toBe('CONFIRMATION_REQUIRED');
  });

  it('requires confirmation for any discard in a group', () => {
    expect(classifyStockMutationGroup([
      { operation: 'MOVE', lotIds: ['first'] },
      { operation: 'DISCARD', lotIds: ['second'] },
    ])).toBe('CONFIRMATION_REQUIRED');
  });

  it.each(['CORRECT', 'UNDO'] as const)('allows %s proven to retain or increase stock', (operation) => {
    expect(classifyStockMutationGroup([
      { operation, lotIds: ['lot'], stockEffect: 'INCREASES_OR_UNCHANGED' },
    ])).toBe('DIRECT');
  });

  it.each([
    { operation: 'CORRECT', stockEffect: 'DECREASES' },
    { operation: 'CORRECT', stockEffect: 'UNKNOWN' },
    { operation: 'UNDO', stockEffect: 'DECREASES' },
    { operation: 'UNDO', stockEffect: 'UNKNOWN' },
  ] as const)(
    'requires confirmation for $operation with $stockEffect stock effect', (operation) => {
      expect(classifyStockMutationGroup([
        { ...operation, lotIds: ['lot'] },
      ])).toBe('CONFIRMATION_REQUIRED');
    },
  );
});
