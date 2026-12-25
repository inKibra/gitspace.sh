import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { rpcClient } from './rpc-client.js';

const STORAGE_KEY = 'gitspace.personal-stars.v1';

function readCachedStars(): string[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
  } catch {
    return [];
  }
}

function writeCachedStars(ids: readonly string[]): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(ids));
  } catch {
    /* private mode or quota full */
  }
}

export interface PersonalStarsValue {
  readonly active: boolean;
  readonly starredOrder: readonly string[];
  readonly starredIds: ReadonlySet<string>;
  isStarred(workspaceId: string): boolean;
  toggleStar(workspaceId: string): void;
}

const EMPTY_SET: ReadonlySet<string> = new Set();
const FALLBACK: PersonalStarsValue = {
  active: false,
  starredOrder: [],
  starredIds: EMPTY_SET,
  isStarred: () => false,
  toggleStar: () => {},
};

const PersonalStarsContext = createContext<PersonalStarsValue>(FALLBACK);

/** Personal workspace stars synced per-principal via `people.stars` / `people.setStar`, with localStorage mirror for instant first paint. */
export function PersonalStarsProvider({ children }: { children: ReactNode }) {
  const [order, setOrder] = useState<string[]>(() => readCachedStars());
  const orderRef = useRef(order);
  orderRef.current = order;

  /** Counts changes of the list, so a read asked for before the last one does not undo it. */
  const changes = useRef(0);
  const keep = useCallback((ids: readonly string[]) => {
    changes.current += 1;
    setOrder([...ids]);
    writeCachedStars(ids);
  }, []);

  // Another window of this browser changes the stored copy; one of another browser is read when this window is used again.
  useEffect(() => {
    let active = true;
    let reading = false;
    const read = () => {
      const listRpc = rpcClient.people?.stars;
      if (!listRpc || reading || document.visibilityState === 'hidden') return;
      reading = true;
      const asked = changes.current;
      void listRpc({}).then((result) => {
        if (active && result.status === 'ok' && changes.current === asked) keep(result.value.workspaceIds);
      }).catch(() => { /* keep cached stars on transient network failure */ }).finally(() => { reading = false; });
    };
    const stored = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY) return;
      changes.current += 1;
      setOrder(readCachedStars());
    };
    read();
    window.addEventListener('storage', stored);
    window.addEventListener('focus', read);
    document.addEventListener('visibilitychange', read);
    return () => {
      active = false;
      window.removeEventListener('storage', stored);
      window.removeEventListener('focus', read);
      document.removeEventListener('visibilitychange', read);
    };
  }, [keep]);

  const toggleStar = useCallback((workspaceId: string) => {
    if (!workspaceId) return;
    const previous = orderRef.current;
    const currentlyStarred = previous.includes(workspaceId);
    const optimistic = currentlyStarred
      ? previous.filter((id) => id !== workspaceId)
      : [workspaceId, ...previous.filter((id) => id !== workspaceId)];
    keep(optimistic);
    const setRpc = rpcClient.people?.setStar;
    if (!setRpc) return;
    void setRpc({ workspaceId, starred: !currentlyStarred }).then((result) => keep(result.status === 'ok' ? result.value.workspaceIds : previous), () => keep(previous));
  }, [keep]);

  const value = useMemo<PersonalStarsValue>(() => {
    const starredIds = new Set(order);
    return {
      active: true,
      starredOrder: order,
      starredIds,
      isStarred: (workspaceId: string) => starredIds.has(workspaceId),
      toggleStar,
    };
  }, [order, toggleStar]);

  return <PersonalStarsContext.Provider value={value}>{children}</PersonalStarsContext.Provider>;
}

export function usePersonalStars(): PersonalStarsValue {
  return useContext(PersonalStarsContext);
}
