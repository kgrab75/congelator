export interface AssistantRecoveryScope { actor: string; household: string }
export interface PendingAssistantRequest { conversationId: string; requestId: string }

const prefix = 'congelator:assistant-request:';
const latestPrefix = 'congelator:assistant-latest-run:';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function key(scope: AssistantRecoveryScope, namespace = prefix) {
  return `${namespace}${encodeURIComponent(scope.actor)}:${encodeURIComponent(scope.household)}`;
}

function loadIdentity(storage: Storage, scope: AssistantRecoveryScope, namespace: string): PendingAssistantRequest | null {
  const value = storage.getItem(key(scope, namespace));
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && Object.keys(parsed).sort().join(',') === 'conversationId,requestId'
      && 'conversationId' in parsed && typeof parsed.conversationId === 'string' && uuid.test(parsed.conversationId)
      && 'requestId' in parsed && typeof parsed.requestId === 'string' && uuid.test(parsed.requestId)) {
      return { conversationId: parsed.conversationId, requestId: parsed.requestId };
    }
  } catch {
    // Invalid local state cannot serve as a recovery identity.
  }
  storage.removeItem(key(scope, namespace));
  return null;
}

export function loadPendingRequest(storage: Storage, scope: AssistantRecoveryScope): PendingAssistantRequest | null {
  return loadIdentity(storage, scope, prefix);
}

export function loadLatestAssistantRun(storage: Storage, scope: AssistantRecoveryScope) {
  return loadIdentity(storage, scope, latestPrefix);
}

export function saveLatestAssistantRun(storage: Storage, scope: AssistantRecoveryScope, identity: PendingAssistantRequest) {
  if (!uuid.test(identity.conversationId) || !uuid.test(identity.requestId)) throw new TypeError('Invalid recovery identity');
  storage.setItem(key(scope, latestPrefix), JSON.stringify({ conversationId: identity.conversationId, requestId: identity.requestId }));
}

export function clearLatestAssistantRun(storage: Storage, scope: AssistantRecoveryScope) {
  storage.removeItem(key(scope, latestPrefix));
}

export function savePendingRequest(storage: Storage, scope: AssistantRecoveryScope, pending: PendingAssistantRequest) {
  if (!uuid.test(pending.conversationId) || !uuid.test(pending.requestId)) throw new TypeError('Invalid recovery identity');
  const previous = loadPendingRequest(storage, scope);
  if (previous && (previous.requestId !== pending.requestId || previous.conversationId !== pending.conversationId)) {
    throw new Error('An assistant request is still awaiting recovery');
  }
  storage.setItem(key(scope), JSON.stringify({ conversationId: pending.conversationId, requestId: pending.requestId }));
}

export function clearPendingRequest(storage: Storage, scope: AssistantRecoveryScope) {
  storage.removeItem(key(scope));
}

export function clearAllPendingRequests(storage: Storage) {
  for (let index = storage.length - 1; index >= 0; index -= 1) {
    const item = storage.key(index);
    if (item?.startsWith(prefix) || item?.startsWith(latestPrefix)) storage.removeItem(item);
  }
}

/** Drop pending request identities belonging to a signed-out or different actor. */
export function retainPendingRequestsForActor(storage: Storage, actor?: string) {
  for (let index = storage.length - 1; index >= 0; index -= 1) {
    const item = storage.key(index);
    for (const namespace of [prefix, latestPrefix]) {
      const allowed = actor ? `${namespace}${encodeURIComponent(actor)}:` : null;
      if (item?.startsWith(namespace) && (!allowed || !item.startsWith(allowed))) storage.removeItem(item);
    }
  }
}
