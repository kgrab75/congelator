// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { clearPendingRequest, loadPendingRequest, retainPendingRequestsForActor, savePendingRequest } from '../src/features/assistant-recovery';

const scope = { actor: 'actor-a', household: 'household-a' };
const pending = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };

describe('assistant recovery identity', () => {
  beforeEach(() => sessionStorage.clear());

  it('survives a reload without persisting message text and is isolated by actor and household', () => {
    savePendingRequest(sessionStorage, scope, pending);
    expect(loadPendingRequest(sessionStorage, scope)).toEqual(pending);
    expect(loadPendingRequest(sessionStorage, { ...scope, actor: 'actor-b' })).toBeNull();
    expect(loadPendingRequest(sessionStorage, { ...scope, household: 'household-b' })).toBeNull();
    expect(Object.values(sessionStorage).join(' ')).not.toContain('soupe');
  });

  it('rejects invalid stored data and clears only the scoped pending request', () => {
    savePendingRequest(sessionStorage, scope, pending);
    savePendingRequest(sessionStorage, { ...scope, household: 'household-b' }, pending);
    clearPendingRequest(sessionStorage, scope);
    expect(loadPendingRequest(sessionStorage, scope)).toBeNull();
    expect(loadPendingRequest(sessionStorage, { ...scope, household: 'household-b' })).toEqual(pending);
    expect(() => savePendingRequest(sessionStorage, scope, { ...pending, requestId: 'bad' })).toThrow();
  });
  it('clears private recovery identities on logout or identity change', () => {
    savePendingRequest(sessionStorage, scope, pending);
    savePendingRequest(sessionStorage, { ...scope, actor: 'actor-b' }, pending);
    retainPendingRequestsForActor(sessionStorage, 'actor-b');
    expect(loadPendingRequest(sessionStorage, scope)).toBeNull();
    expect(loadPendingRequest(sessionStorage, { ...scope, actor: 'actor-b' })).toEqual(pending);
    retainPendingRequestsForActor(sessionStorage);
    expect(sessionStorage.length).toBe(0);
  });

});

it('stores only an opaque completed run identity scoped to actor and household', async () => {
  const { loadLatestAssistantRun, saveLatestAssistantRun, clearLatestAssistantRun } = await import('../src/features/assistant-recovery');
  const scope = { actor: 'actor-latest', household: 'household-latest' };
  const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  saveLatestAssistantRun(sessionStorage, scope, identity);
  expect(loadLatestAssistantRun(sessionStorage, scope)).toEqual(identity);
  expect(loadLatestAssistantRun(sessionStorage, { ...scope, household: 'other' })).toBeNull();
  clearLatestAssistantRun(sessionStorage, scope);
  expect(loadLatestAssistantRun(sessionStorage, scope)).toBeNull();
});
