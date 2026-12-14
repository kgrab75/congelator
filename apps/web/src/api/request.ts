import { i18n } from '../i18n';

export class RequestError extends Error {
  constructor(readonly status: number, readonly assistantCause?: 'quota_configuration' | 'provider_outcome_unknown' | 'provider_result_unavailable') {
    super(`HTTP ${status}`);
  }
}

class NetworkError extends Error {}

export function requestOptions(signal?: AbortSignal, expectedActor?: string): RequestInit {
  const headers = new Headers({ Accept: 'application/json' });
  if (expectedActor) headers.set('X-Congelator-Expected-Actor', expectedActor);
  return { credentials: 'same-origin', cache: 'no-store', signal, headers };
}

export async function result<T>(response: Promise<{ data: T; status: number }>): Promise<T> {
  const { status, data } = await response.catch((error: unknown) => {
    if (error instanceof TypeError) throw new NetworkError('Fetch failed', { cause: error });
    throw error;
  });
  if (status < 200 || status >= 300) {
    const message = status === 503 && data && typeof data === 'object' && 'message' in data ? data.message : undefined;
    const suffix = ' Reprends la demande existante si elle est disponible. Consulte le stock et l’historique avant de répéter une action.';
    const cause = message === `La configuration des quotas de l’assistant est indisponible.${suffix}` ? 'quota_configuration'
      : message === `L’appel au fournisseur de l’assistant n’a pas pu être confirmé. Le résultat de la demande reste incertain.${suffix}` ? 'provider_outcome_unknown'
        : message === `La réponse du fournisseur de l’assistant n’a pas pu être utilisée.${suffix}` ? 'provider_result_unavailable' : undefined;
    throw new RequestError(status, cause);
  }
  return data;
}

export function requestError(error: unknown) {
  if (error instanceof RequestError) {
    switch (error.status) {
      case 400: return i18n.t('invalid');
      case 401: return i18n.t('authDenied');
      case 403: return i18n.t('denied');
      case 404: return i18n.t('unavailable');
      case 409: return i18n.t('conflict');
      case 429: return i18n.t('limited');
    }
  }
  return i18n.t(error instanceof NetworkError || (typeof navigator !== 'undefined' && !navigator.onLine) ? 'offline' : 'failed');
}
