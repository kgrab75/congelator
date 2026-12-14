import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

const { PostgresPendingActions } = await import(new URL('../dist/assistant/infrastructure/postgres-pending-actions.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/postgres-pending-actions.js');
const { PostgresAssistantInventory } = await import(new URL('../dist/assistant/infrastructure/postgres-assistant-inventory.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/postgres-assistant-inventory.js');

function mockMoveSnapshot(product: string, lot: string, position: string, source: string, destination: string) {
  return vi.spyOn(PostgresAssistantInventory.prototype, 'snapshot').mockResolvedValue({
    products: [{ id: product, name: 'soupe', aliases: [] }],
    freezers: [
      { id: source, name: 'Source', locations: [{ id: source, name: 'haut' }] },
      { id: destination, name: 'Destination', locations: [{ id: destination, name: 'bas' }] },
    ],
    stock: [{ productId: product, lotId: lot, positionId: position, version: 3, freezerId: source, locationId: source,
      individualContainer: false, quantity: { kind: 'EXACT', value: '1', unit: 'portion' } }], history: [],
  } as never);
}

function moveSelector(productId: string, source: string, destination: string) {
  return { product: { kind: 'ID', value: productId }, productId,
    source: { kind: 'ID', value: source }, destination: { kind: 'ID', value: destination } };
}

describe('confirming pending assistant mutations', () => {
  it('prepares an immutable server plan with current lot and equivalence revisions', async () => {
    const lot = '00000000-0000-4000-8000-000000000001';
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM app.stock_lot')) return { rows: [{ id: lot, version: 3, equivalence_version: '4' }], rowCount: 1 };
      if (sql.includes('prepare_assistant_pending_action')) return { rows: [{ result: { status: 'prepared', expiresAt: '2026-01-01' } }] };
      if (sql.includes('auth.session')) return { rowCount: 1, rows: [{}] };
      return { rows: [] };
    });
    const pool = { connect: async () => ({ query, release: vi.fn() }) } as unknown as Pool;
    const plan = { actions: [{ type: 'UNDO' as const, movementId: lot }], ready: [{ revision: { lotId: lot, version: 3 } }],
      lots: [lot], versions: { [lot]: 3 } };
    const result = await new PostgresPendingActions(pool).prepare('actor', 'household', 'session', plan, ['annuler le mouvement']);
    expect(result).toMatchObject({ status: 'prepared', actionId: expect.any(String), expiresAt: '2026-01-01' });
    expect(query.mock.calls.some(([sql]) => sql === 'COMMIT')).toBe(true);
  });

  it('commits independent successes alongside business refusals and replays the saved results', async () => {
    const first = '00000000-0000-4000-8000-000000000001';
    const second = '00000000-0000-4000-8000-000000000002';
    const input = { productId: first, freezerId: first, locationId: first, quantity: { kind: 'UNKNOWN' } };
    const descriptions = ['ajouter le premier produit', 'ajouter le deuxième produit'];
    let adds = 0;
    let completed: unknown;
    const query = vi.fn(async (sql: string, args?: unknown[]) => {
      if (sql.includes('claim_assistant_pending_action')) return { rows: [{ result: completed
        ? { status: 'completed', result: completed }
        : { status: 'claimed', commandIds: [first, second], expectedVersions: {}, payload: {
          actions: [{ type: 'ADD', input }, { type: 'ADD', input }], lotIds: [null, null], descriptions,
        } },
      }] };
      if (sql.includes('auth.session')) return { rowCount: 1, rows: [{}] };
      if (sql.includes('app.add_stock')) return { rows: [{ result: ++adds === 1
        ? { status: 'created', stock: { lotId: first } } : { status: 'conflict' } }] };
      if (sql.includes('finish_assistant_pending_action')) {
        completed = JSON.parse(String(args?.[3]));
        return { rows: [{ finished: true }] };
      }
      return { rows: [] };
    });
    const pool = { connect: async () => ({ query, release: vi.fn() }) } as unknown as Pool;
    const pending = new PostgresPendingActions(pool);
    const result = await pending.confirm('actor', 'household', 'session', 'pending');
    expect(result).toEqual({ status: 'completed', commands: [first, second], descriptions, results: [
      { status: 'created', stock: { lotId: first } }, { status: 'rejected', reason: 'conflict' },
    ] });
    expect(await pending.confirm('actor', 'household', 'session', 'pending')).toEqual(result);
    expect(adds).toBe(2);
    expect(query.mock.calls.filter(([sql]) => sql.startsWith('ROLLBACK TO SAVEPOINT'))).toHaveLength(1);
    expect(query.mock.calls.some(([sql]) => sql === 'ROLLBACK')).toBe(false);
    expect(query.mock.calls.filter(([sql]) => sql === 'COMMIT')).toHaveLength(2);
  });

  it('rolls back every prior success if infrastructure fails before completion', async () => {
    const first = '00000000-0000-4000-8000-000000000001';
    const second = '00000000-0000-4000-8000-000000000002';
    const input = { productId: first, freezerId: first, locationId: first, quantity: { kind: 'UNKNOWN' } };
    const error = new Error('test infrastructure failure');
    let adds = 0;
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('claim_assistant_pending_action')) return { rows: [{ result: {
        status: 'claimed', commandIds: [first, second], expectedVersions: {}, payload: {
          actions: [{ type: 'ADD', input }, { type: 'ADD', input }], lotIds: [null, null], descriptions: ['premier', 'deuxième'],
        },
      } }] };
      if (sql.includes('auth.session')) return { rowCount: 1, rows: [{}] };
      if (sql.includes('app.add_stock')) {
        if (++adds === 2) throw error;
        return { rows: [{ result: { status: 'created', stock: { lotId: first } } }] };
      }
      return { rows: [] };
    });
    const pool = { connect: async () => ({ query, release: vi.fn() }) } as unknown as Pool;
    await expect(new PostgresPendingActions(pool).confirm('actor', 'household', 'session', 'pending')).rejects.toBe(error);
    expect(adds).toBe(2);
    expect(query.mock.calls.map(([sql]) => sql)).toContain('ROLLBACK');
    expect(query.mock.calls.map(([sql]) => sql)).not.toContain('COMMIT');
    expect(query.mock.calls.some(([sql]) => sql.includes('finish_assistant_pending_action'))).toBe(false);
  });

  it('rolls back a dependent lot together and retains an interleaved independent action', async () => {
    const lot = '00000000-0000-4000-8000-000000000001';
    const first = '00000000-0000-4000-8000-000000000002';
    const second = '00000000-0000-4000-8000-000000000003';
    const source = '00000000-0000-4000-8000-000000000004';
    const destination = '00000000-0000-4000-8000-000000000005';
    const added = '00000000-0000-4000-8000-000000000006';
    const commandIds = [
      '00000000-0000-4000-8000-000000000007',
      '00000000-0000-4000-8000-000000000008',
      '00000000-0000-4000-8000-000000000009',
    ];
    const descriptions = ['déplacer le lot', 'ajouter le produit', 'corriger le lot'];
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('claim_assistant_pending_action')) return { rows: [{ result: {
        status: 'claimed', commandIds, expectedVersions: { [lot]: { version: 3, equivalenceVersion: '0' } },
        payload: { lotIds: [lot, null, lot], descriptions, moveSelections: [moveSelector(first, source, destination), null, null], actions: [
          { type: 'CHANGE', input: { operation: 'MOVE', positionId: first, sourceFreezerId: source, sourceLocationId: source,
            freezerId: destination, locationId: destination } },
          { type: 'ADD', input: { productId: first, freezerId: source, locationId: source, quantity: { kind: 'UNKNOWN' } } },
          { type: 'CORRECT', input: { positionId: second, expectedVersion: 3, quantity: { kind: 'UNKNOWN' } } },
        ] },
      } }] };
      if (sql.includes('auth.session')) return { rowCount: 1, rows: [{}] };
      if (sql.includes('app.change_stock')) return { rows: [{ result: { status: 'applied' } }] };
      if (sql.includes('FROM app.stock_position')) return { rows: [{ id: lot, version: 4 }] };
      if (sql.includes('app.correct_stock')) return { rows: [{ result: { status: 'conflict' } }] };
      if (sql.includes('app.add_stock')) return { rows: [{ result: { status: 'created', stock: { lotId: added } } }] };
      if (sql.includes('finish_assistant_pending_action')) return { rows: [{ finished: true }] };
      return { rows: [] };
    });
    const snapshot = mockMoveSnapshot(first, lot, first, source, destination);
    const pool = { connect: async () => ({ query, release: vi.fn() }) } as unknown as Pool;
    expect(await new PostgresPendingActions(pool).confirm('actor', 'household', 'session', 'pending')).toEqual({
      status: 'completed', descriptions, commands: commandIds, results: [
        { status: 'rejected', reason: 'dependent', blockedBy: 2 },
        { status: 'created', stock: { lotId: added } },
        { status: 'rejected', reason: 'conflict' },
      ],
    });
    const calls = query.mock.calls.map(([sql]) => sql);
    const move = calls.findIndex((sql) => sql.includes('app.change_stock'));
    const correct = calls.findIndex((sql) => sql.includes('app.correct_stock'));
    const rollback = calls.findIndex((sql) => sql.startsWith('ROLLBACK TO SAVEPOINT'));
    const add = calls.findIndex((sql) => sql.includes('app.add_stock'));
    expect(move).toBeGreaterThanOrEqual(0);
    expect(correct).toBeGreaterThan(move);
    expect(rollback).toBeGreaterThan(correct);
    expect(add).toBeGreaterThan(rollback);
    expect(calls.at(-1)).toBe('COMMIT');
    snapshot.mockRestore();
  });

  it('refuses a revoked session before touching stock and rolls the claim back', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('claim_assistant_pending_action')) return { rows: [{ result: {
        status: 'claimed', commandIds: [], payload: { actions: [] }, expectedVersions: {},
      } }] };
      if (sql.includes('auth.session')) return { rowCount: 0, rows: [] };
      return { rows: [] };
    });
    const release = vi.fn();
    const pool = { connect: async () => ({ query, release }) } as unknown as Pool;
    const result = await new PostgresPendingActions(pool).confirm('actor', 'household', 'session', 'pending');
    expect(result).toEqual({ status: 'unavailable' });
    expect(query.mock.calls.some(([sql]) => sql.includes('app.add_stock'))).toBe(false);
    expect(query.mock.calls.some(([sql]) => sql === 'ROLLBACK')).toBe(true);
  });

  it('accepts a lot version advanced by the group itself while preserving the original confirmation revision', async () => {
    const lot = '00000000-0000-4000-8000-000000000001';
    const first = '00000000-0000-4000-8000-000000000002';
    const second = '00000000-0000-4000-8000-000000000003';
    const source = '00000000-0000-4000-8000-000000000004';
    const destination = '00000000-0000-4000-8000-000000000005';
    const commandIds = ['00000000-0000-4000-8000-000000000006', '00000000-0000-4000-8000-000000000007'];
    const corrected: unknown[] = [];
    let version = 3;
    const query = vi.fn(async (sql: string, args?: unknown[]) => {
      if (sql.includes('claim_assistant_pending_action')) return { rows: [{ result: {
        status: 'claimed', commandIds, expectedVersions: { [lot]: { version: 3, equivalenceVersion: '0' } },
        payload: { lotIds: [lot, lot], descriptions: ['déplacer le lot', 'corriger le lot'],
          moveSelections: [moveSelector(first, source, destination), null], actions: [
          { type: 'CHANGE', input: { operation: 'MOVE', positionId: first, sourceFreezerId: source, sourceLocationId: source,
            freezerId: destination, locationId: destination } },
          { type: 'CORRECT', input: { positionId: second, expectedVersion: 3, quantity: { kind: 'UNKNOWN' } } },
        ] },
      } }] };
      if (sql.includes('auth.session')) return { rowCount: 1, rows: [{}] };
      if (sql.includes('app.change_stock')) {
        version += 1;
        return { rows: [{ result: { status: 'applied' } }] };
      }
      if (sql.includes('FROM app.stock_position')) return { rows: [{ id: lot, version }] };
      if (sql.includes('app.correct_stock')) {
        corrected.push(JSON.parse(String(args?.[2])));
        return { rows: [{ result: { status: 'applied' } }] };
      }
      if (sql.includes('finish_assistant_pending_action')) return { rows: [{ finished: true }] };
      return { rows: [] };
    });
    const snapshot = mockMoveSnapshot(first, lot, first, source, destination);
    const pool = { connect: async () => ({ query, release: vi.fn() }) } as unknown as Pool;
    expect(await new PostgresPendingActions(pool).confirm('actor', 'household', 'session', 'pending')).toMatchObject({ status: 'completed' });
    expect(corrected).toEqual([{ positionId: second, expectedVersion: 4, quantity: { kind: 'UNKNOWN' } }]);
    snapshot.mockRestore();
  });
});
