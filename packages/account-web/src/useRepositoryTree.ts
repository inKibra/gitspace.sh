import { useCallback, useEffect, useRef, useState } from 'react';
import type { RepositoryMode, RepositoryTreeEntry } from '@gitspace/protocol';
import { ClientHttpFailure, ClientNetworkFailure, ClientTimeout } from 'result-rpc';
import { rpcClient } from './rpc-client.js';

type RepositoryTreeState =
  | { state: 'pending' }
  | { state: 'success'; value: RepositoryTreeEntry[] }
  | { state: 'failure'; error: Error };
const pending: RepositoryTreeState = { state: 'pending' };

function entryKey(entry: RepositoryTreeEntry): string {
  return `${entry.kind}:${entry.path}`;
}

function mergeEntries(existing: readonly RepositoryTreeEntry[], incoming: readonly RepositoryTreeEntry[]): RepositoryTreeEntry[] {
  const merged = new Map<string, RepositoryTreeEntry>();
  for (const entry of existing) merged.set(entryKey(entry), entry);
  for (const entry of incoming) merged.set(entryKey(entry), entry);
  return [...merged.values()].sort((left, right) => left.path.split('/').length - right.path.split('/').length || left.path.localeCompare(right.path) || (left.kind === 'directory' ? -1 : 1));
}

/** A first read of a large repository can outlast the call, and the next one finds what it read: a call that got no
 * answer, unlike one the account refused with its reason, is made once more. */
async function collectTree(
  spaceId: string, expectedGeneration: number, mode: RepositoryMode, path: string | null, signal: AbortSignal, again = true,
): Promise<RepositoryTreeEntry[]> {
  const entries: RepositoryTreeEntry[] = [];
  try {
    for await (const chunk of rpcClient.inspector.repository.tree({ spaceId, expectedGeneration, mode, path, shallow: true }, { signal })) {
      if (signal.aborted) return entries;
      if (chunk.status === 'error') throw chunk.error;
      for (const entry of chunk.value) entries.push(entry);
    }
  } catch (error) {
    if (!again || signal.aborted || !(ClientTimeout.is(error) || ClientNetworkFailure.is(error) || (ClientHttpFailure.is(error) && error.data.status >= 500))) throw error;
    return collectTree(spaceId, expectedGeneration, mode, path, signal, false);
  }
  return entries;
}

/** Loads the repository tree shallowly (root + changed files immediately) and expands directories on demand. */
export function useRepositoryTree(spaceId: string, expectedGeneration: number, mode: RepositoryMode, scopeKey: string, enabled: boolean) {
  const key = JSON.stringify([spaceId, expectedGeneration, mode, scopeKey, enabled]);
  const currentKey = useRef(key);
  currentKey.current = key;
  const active = useRef<{ key: string; controller: AbortController; promise: Promise<void> } | null>(null);
  const loadedDirs = useRef<{ key: string; dirs: Set<string>; inflight: Map<string, Promise<void>> }>({ key, dirs: new Set(), inflight: new Map() });
  if (loadedDirs.current.key !== key) loadedDirs.current = { key, dirs: new Set(), inflight: new Map() };
  const [snapshot, setSnapshot] = useState<{ key: string; result: RepositoryTreeState }>({ key, result: pending });
  const refetch = useCallback((): Promise<void> => {
    if (!enabled) return Promise.resolve();
    if (active.current?.key === key && !active.current.controller.signal.aborted) return active.current.promise;
    active.current?.controller.abort();
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && currentKey.current === key;
    setSnapshot((prev) => (prev.key === key && prev.result.state === 'success' ? prev : { key, result: pending }));
    const dirsToRefresh = loadedDirs.current.key === key ? [...loadedDirs.current.dirs] : [];
    const promise = Promise.resolve().then(async () => {
      try {
        const rootEntries = await collectTree(spaceId, expectedGeneration, mode, null, controller.signal);
        if (!current()) return;
        let combined = rootEntries;
        if (dirsToRefresh.length > 0) {
          const extra = await Promise.all(dirsToRefresh.map((dir) => collectTree(spaceId, expectedGeneration, mode, dir, controller.signal).catch(() => [] as RepositoryTreeEntry[])));
          if (!current()) return;
          for (const batch of extra) combined = mergeEntries(combined, batch);
        }
        if (current()) setSnapshot({ key, result: { state: 'success', value: combined } });
      } catch (error) {
        if (current()) setSnapshot({ key, result: { state: 'failure', error: error instanceof Error ? error : new Error('Repository tree stream failed.') } });
      } finally {
        if (active.current?.controller === controller) active.current = null;
      }
    });
    active.current = { key, controller, promise };
    return promise;
  }, [key, enabled, spaceId, expectedGeneration, mode]);
  const loadDirectory = useCallback((rawPath: string): void => {
    if (!enabled) return;
    const dirPath = rawPath.replace(/\/+$/u, '');
    if (!dirPath) return;
    const state = loadedDirs.current;
    if (state.key !== key || state.dirs.has(dirPath) || state.inflight.has(dirPath)) return;
    const controller = new AbortController();
    const task = collectTree(spaceId, expectedGeneration, mode, dirPath, controller.signal).then((children) => {
      if (currentKey.current !== key) return;
      state.dirs.add(dirPath);
      setSnapshot((prev) => {
        if (prev.key !== key || prev.result.state !== 'success') return prev;
        return { key, result: { state: 'success', value: mergeEntries(prev.result.value, children) } };
      });
    }, () => undefined).finally(() => {
      state.inflight.delete(dirPath);
    });
    state.inflight.set(dirPath, task);
  }, [key, enabled, spaceId, expectedGeneration, mode]);
  useEffect(() => {
    void refetch();
    return () => { active.current?.controller.abort(); };
  }, [refetch]);
  return { ...(snapshot.key === key ? snapshot.result : pending), refetch, loadDirectory };
}
