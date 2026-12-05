import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { SessionUser } from '../api/generated';
import { RequestError, requestOptions, result } from '../api/request';

interface PrivateScope {
  user: SessionUser;
  signal: AbortSignal;
  pendingStockCommands: Map<string, Map<string, string>>;
  refreshSession(): Promise<void>;
}

const privateScope = createContext<PrivateScope | null>(null);

export function newQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

export function PrivateWorkspace({
  user, refreshSession, children,
}: Pick<PrivateScope, 'user' | 'refreshSession'> & { children: ReactNode }) {
  const [scope] = useState(() => ({
    client: newQueryClient(), abort: new AbortController(), pendingStockCommands: new Map<string, Map<string, string>>(),
  }));
  useEffect(() => () => {
    scope.abort.abort();
    void scope.client.cancelQueries();
    scope.client.clear();
    scope.pendingStockCommands.clear();
  }, [scope]);
  return <QueryClientProvider client={scope.client}>
    <privateScope.Provider value={{ user, refreshSession, signal: scope.abort.signal, pendingStockCommands: scope.pendingStockCommands }}>
      {children}
    </privateScope.Provider>
  </QueryClientProvider>;
}

export function usePrivateScope() {
  const scope = useContext(privateScope);
  if (!scope) throw new Error('Provide an authenticated workspace');
  return scope;
}

export function privateOptions(scope: Pick<PrivateScope, 'user' | 'signal'>, request?: AbortSignal) {
  return requestOptions(request ? AbortSignal.any([scope.signal, request]) : scope.signal, scope.user.id);
}

type Operation<T> = (options: RequestInit) => Promise<{ data: T; status: number }>;

export function useHouseholdActions(householdId: string) {
  const scope = usePrivateScope();
  const queryClient = useQueryClient();
  const [abort] = useState(() => new AbortController());
  useEffect(() => () => abort.abort(), [abort]);
  const signal = AbortSignal.any([scope.signal, abort.signal]);
  const queryKey = ['household', scope.user.id, householdId];

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey }),
      queryClient.invalidateQueries({ queryKey: ['households', scope.user.id] }),
    ]);
  }

  async function run<T>(operation: Operation<T>, revalidate = true, ignoreNotFound = false) {
    try {
      const data = await result(operation(privateOptions(scope, abort.signal)));
      signal.throwIfAborted();
      if (revalidate) await refresh();
      signal.throwIfAborted();
      return data;
    } catch (error) {
      if (!signal.aborted && error instanceof RequestError) {
        if (error.status === 401) await scope.refreshSession();
        if (error.status === 403 || (error.status === 404 && !ignoreNotFound)) await refresh();
      }
      throw error;
    }
  }

  return { ...scope, signal, queryKey, refresh, run };
}
