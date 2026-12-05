export interface AssistantRecoveryScope { actor: string; household: string }
export interface PendingAssistantRequest { conversationId: string; requestId: string }

const prefix = 'congelator:assistant-request:';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function key(scope: AssistantRecoveryScope) {
  return `${prefix}${encodeURIComponent(scope.actor)}:${encodeURIComponent(scope.household)}`;
}

export function loadPendingRequest(storage: Storage, scope: AssistantRecoveryScope): PendingAssistantRequest | null {
  const value = storage.getItem(key(scope));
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
  storage.removeItem(key(scope));
  return null;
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
    if (item?.startsWith(prefix)) storage.removeItem(item);
  }
}

/** Drop pending request identities belonging to a signed-out or different actor. */
export function retainPendingRequestsForActor(storage: Storage, actor?: string) {
  const allowed = actor ? `${prefix}${encodeURIComponent(actor)}:` : null;
  for (let index = storage.length - 1; index >= 0; index -= 1) {
    const item = storage.key(index);
    if (item?.startsWith(prefix) && (!allowed || !item.startsWith(allowed))) storage.removeItem(item);
  }
}
