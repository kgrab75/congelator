import { expect, it, vi } from 'vitest';
import type { InvitationCodes, InvitationStore } from '../src/households/application/invitations.js';

const { Invitations } = await import(
  new URL('../dist/households/application/invitations.js', import.meta.url).href
) as typeof import('../src/households/application/invitations.js');

const code = 'A'.repeat(43);
const digest = 'a'.repeat(64);
const householdId = '01993c9c-15c7-74df-9b9d-22d7720828ad';
const expiresAt = '2026-12-02T00:00:00.000Z';

function fixture() {
  const store = {
    issue: vi.fn().mockResolvedValue(expiresAt),
    accept: vi.fn().mockResolvedValue(householdId),
  } satisfies InvitationStore;
  const codes = { generate: vi.fn().mockReturnValue(code), hash: vi.fn().mockReturnValue(digest) } satisfies InvitationCodes;
  return { store, codes, invitations: new Invitations(store, codes) };
}

it('normalizes the recipient and only persists the code digest', async () => {
  const { invitations, store, codes } = fixture();
  await expect(invitations.issue('opaque-owner', householdId, ' Recipient+tag@EXAMPLE.test ')).resolves
    .toEqual({ code, expiresAt });
  expect(codes.hash).toHaveBeenCalledWith(code);
  expect(store.issue).toHaveBeenCalledWith('opaque-owner', householdId, 'recipient+tag@example.test', digest);
  store.issue.mockResolvedValueOnce(null);
  await expect(invitations.issue('opaque-member', householdId, 'recipient@example.test')).resolves.toBeNull();
});

it('rejects invalid addresses before generating a code', async () => {
  const { invitations, store, codes } = fixture();
  for (const address of [undefined, 'recipient', 'a@@example.test', 'a\0@example.test', 'a b@example.test']) {
    await expect(invitations.issue('opaque-owner', householdId, address)).rejects.toThrow('Invalid invitation email');
  }
  expect(codes.generate).not.toHaveBeenCalled();
  expect(store.issue).not.toHaveBeenCalled();
});

it('rejects malformed codes and passes only the verified actor and digest for acceptance', async () => {
  const { invitations, store, codes } = fixture();
  for (const invalid of [undefined, 'short', code + ' ', code + '\n', code.slice(1) + '/']) {
    await expect(invitations.accept('opaque-recipient', invalid)).resolves.toBeNull();
  }
  expect(codes.hash).not.toHaveBeenCalled();
  expect(store.accept).not.toHaveBeenCalled();
  await expect(invitations.accept('opaque-recipient', code)).resolves.toEqual({ householdId });
  expect(store.accept).toHaveBeenCalledWith('opaque-recipient', digest);
  store.accept.mockResolvedValueOnce(null);
  await expect(invitations.accept('opaque-recipient', code)).resolves.toBeNull();
});
