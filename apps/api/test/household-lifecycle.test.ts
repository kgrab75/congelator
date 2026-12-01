import { expect, it, vi } from 'vitest';
import type { HouseholdLifecycleStore } from '../src/households/application/household-lifecycle.js';

const { HouseholdLifecycle } = await import(
  new URL('../dist/households/application/household-lifecycle.js', import.meta.url).href
) as typeof import('../src/households/application/household-lifecycle.js');

const actor = 'opaque-owner';
const household = 'household-id';
const code = 'A'.repeat(43);
const digest = 'a'.repeat(64);

function fixture() {
  const prepared = { name: 'Home', expiresAt: '2026-12-01T10:05:00.000Z' };
  const store = {
    endMembership: vi.fn().mockResolvedValue('ended'),
    prepareDeletion: vi.fn().mockResolvedValue(prepared),
    deleteHousehold: vi.fn().mockResolvedValue(true),
  } satisfies HouseholdLifecycleStore;
  const codes = { generate: vi.fn().mockReturnValue(code), hash: vi.fn().mockReturnValue(digest) };
  return { lifecycle: new HouseholdLifecycle(store, codes), store, codes, prepared };
}

it('keeps targeted removal distinct from actor-only departure', async () => {
  const { lifecycle, store } = fixture();
  for (const invalid of [undefined, actor, '', ' \t ', 'a\0b', 42]) {
    await expect(lifecycle.removeMember(actor, household, invalid)).rejects.toThrow('Provide a different household member');
  }
  expect(store.endMembership).not.toHaveBeenCalled();
  await expect(lifecycle.removeMember(actor, household, 'opaque-Member')).resolves.toBe('ended');
  expect(store.endMembership).toHaveBeenLastCalledWith(actor, household, 'opaque-Member');
  store.endMembership.mockResolvedValueOnce('transfer_required');
  await expect(lifecycle.leave(actor, household)).resolves.toBe('transfer_required');
  expect(store.endMembership).toHaveBeenLastCalledWith(actor, household, null);
});

it('only stores a digest when preparing deletion', async () => {
  const { lifecycle, store, codes, prepared } = fixture();
  await expect(lifecycle.prepareDeletion(actor, household)).resolves.toEqual({ ...prepared, code });
  expect(codes.hash).toHaveBeenCalledWith(code);
  expect(store.prepareDeletion).toHaveBeenCalledWith(actor, household, digest);
  expect(store.deleteHousehold).not.toHaveBeenCalled();
  store.prepareDeletion.mockResolvedValueOnce(null);
  await expect(lifecycle.prepareDeletion(actor, household)).resolves.toBeNull();
});

it('requires a valid confirmation code plus the actual actor and household', async () => {
  const { lifecycle, store, codes } = fixture();
  for (const invalid of [undefined, 'short', code + '\n', code + ' ']) {
    await expect(lifecycle.confirmDeletion(actor, household, invalid)).resolves.toBe(false);
  }
  expect(codes.hash).not.toHaveBeenCalled();
  expect(store.deleteHousehold).not.toHaveBeenCalled();
  await expect(lifecycle.confirmDeletion(actor, household, code)).resolves.toBe(true);
  expect(store.deleteHousehold).toHaveBeenLastCalledWith(actor, household, digest);
});
