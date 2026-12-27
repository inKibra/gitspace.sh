import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { StreamEvent } from '@gitspace/protocol-sync';
import { accountLiveKey, projectLiveKey, workspaceLiveKey } from '@gitspace/protocol/live-notice';
import { SynchronizationOwner, type SynchronizationSource, type SynchronizedValue } from './synchronization.js';
import { rpcClient } from './rpc-client.js';
import { flushIncidentOutbox } from './incident-outbox.js';
import { accountDirectorySource } from './account-directory-transport.js';
import { liveNotices, liveState, useLiveChanges } from './live-notices.js';
import { accountDirectorySnapshotSchema, type AccountDirectorySnapshot } from '@gitspace/protocol/account-directory';
import type { AiServices } from '@gitspace/protocol/inference';
import { settingsStateContract, teamInferenceContract } from '@gitspace/protocol/rpc-contract';
import type { AccountRole } from '@gitspace/protocol/teams';
import { ACCOUNT_GROUP, savedCopy, schemaForm, type SavedCopy } from './first-paint-cache.js';
import { usePaneActive } from './pane.js';

// Account-wide states every page reads once on load: the tab's first socket opening does not read them again.
const settingsSource = liveState('settings', [accountLiveKey('settings')], signal => rpcClient.settings.state({}, { signal }), liveNotices, false);
/** The shell's first paint: what this browser saved of the account's settings, inference profiles and directory. */
const savedSettings = savedCopy(ACCOUNT_GROUP, 'settings', settingsStateContract._def.output);
const savedInference = savedCopy(ACCOUNT_GROUP, 'inference', teamInferenceContract._def.output);
const savedDirectory = savedCopy(ACCOUNT_GROUP, 'directory', schemaForm(accountDirectorySnapshotSchema));

export const SynchronizationContext = createContext<SynchronizationOwner | null>(null);
export function useSynchronizationOwner(): SynchronizationOwner {
  const owner = useContext(SynchronizationContext);
  if (!owner) throw new Error('SynchronizationProvider is required');
  return owner;
}
const unwatched = () => () => {};
/** Watches the resource while the view is on screen; a hidden pane shows what the resource holds when it returns. */
export function useSynchronizedResource<T>(resource: string, source: SynchronizationSource<T>, saved?: SavedCopy<T>) {
  const owner = useSynchronizationOwner();
  const channel = useMemo(() => owner.channel(resource, source, saved), [owner, resource]);
  const value = useSyncExternalStore(usePaneActive() ? channel.subscribe : unwatched, channel.snapshot, channel.snapshot);
  return { ...value, refetch: channel.refresh };
}
export function useEnvironmentSynchronization(spaceId: string) {
  return useSynchronizedResource(`environment:${spaceId}`, liveState(`environment:${spaceId}`, [workspaceLiveKey(spaceId, 'environment')], signal => rpcClient.environment.state({ spaceId }, { signal })));
}
/** Event consumers see every accepted frame, including frames React batches into one render. */
export function useSynchronizedEvents<T>(resource: string, source: SynchronizationSource<T>, consume: (event: StreamEvent<T>) => void): void {
  const owner = useSynchronizationOwner();
  const callback = useRef(consume);
  callback.current = consume;
  useEffect(() => owner.channel(resource, source).events((event) => callback.current(event)), [owner, resource]);
}
/** Counts the project's change notices; a consumer refreshes its own reads when the count changes. */
export function useProjectChanges(projectId: string): number | null {
  return useLiveChanges(projectLiveKey(projectId, 'project'));
}
export function useAccountDirectorySnapshot(source: SynchronizationSource<AccountDirectorySnapshot> = accountDirectorySource) {
  return useSynchronizedResource('account-directory', source, source === accountDirectorySource ? savedDirectory : undefined);
}
function readSnapshot<T, Value>(snapshot: SynchronizedValue<T> & { refetch(): Promise<void> }, select: (value: T) => Value) {
  const previous = snapshot.value === undefined ? undefined : select(snapshot.value);
  if (snapshot.transportError) return { state: 'failure' as const, error: snapshot.transportError, previous, refetch: snapshot.refetch };
  if (snapshot.value === undefined) return { state: 'pending' as const, refetch: snapshot.refetch };
  return { state: 'success' as const, value: select(snapshot.value), refetch: snapshot.refetch };
}
/** The settings of the principal this browser acts as: their own profile, Git author and defaults. */
export function useAccountSettings() {
  const snapshot = useSynchronizedResource('settings', settingsSource, savedSettings);
  return readSnapshot(snapshot, (value) => value.user);
}
/** Whether this person is still on the pages after joining (`joining/JoiningPage.tsx`). */
export function useIsJoining(): boolean {
  return useSynchronizedResource('settings', settingsSource, savedSettings).value?.joining === true;
}
/** The person looking: `principalId`, the principal this browser acts as, their `accountRole` (owner from a worker that
 * predates roles), the account `owner`'s principal with the name their profile gives (null when it gives none), and
 * what the `team` is called (null while nobody named it). Null until settings arrive from a worker that names
 * principals. */
export interface Viewer { principalId: string; accountRole: AccountRole; owner: { principalId: string; name: string | null }; team: string | null }
export function useViewer(): Viewer | null {
  const { value } = useSynchronizedResource('settings', settingsSource, savedSettings);
  if (!value?.principalId || !value.accountId) return null;
  // A worker that sends no `owner` sends the Owner's settings as `user`.
  const owner = value.owner ?? value.user.profile;
  return { principalId: value.principalId, accountRole: value.accountRole ?? 'owner', owner: { principalId: value.accountId, name: owner.displayName.trim() || owner.handle }, team: value.teamName ?? null };
}
/** The account's handle, from its Owner's profile: null until settings arrive or while none is reserved. */
export function useAccountHandle(): string | null {
  const { value } = useSynchronizedResource('settings', settingsSource, savedSettings);
  return value ? (value.owner ?? value.user.profile).handle : null;
}
/** What the install's AI binding offers GitSpace's Cloudflare services; null, every option, until the worker says. */
export function useAiServices(): AiServices | null {
  const { value } = useSynchronizedResource('settings', settingsSource, savedSettings);
  return value?.ai ?? null;
}
export function useAccountGitIdentity() {
  const snapshot = useSynchronizedResource('settings', settingsSource, savedSettings);
  return readSnapshot(snapshot, (value) => value.git);
}
export function useAccountRuntimeConfiguration() {
  const snapshot = useSynchronizedResource('settings', settingsSource, savedSettings);
  return readSnapshot(snapshot, (value) => value.runtime);
}
export function useAccountInference() {
  const snapshot = useSynchronizedResource('inference', liveState('inference', [accountLiveKey('inference')], signal => rpcClient.inference.team({}, { signal }), liveNotices, false), savedInference);
  return readSnapshot(snapshot, (value) => value);
}
export function useAccountMachines() {
  const snapshot = useAccountDirectorySnapshot();
  return readSnapshot(snapshot, (value) => value.machines);
}
export function useAccountCloudImages() {
  const snapshot = useSynchronizedResource('cloud-images', liveState('cloud-images', [accountLiveKey('cloud-images')], signal => rpcClient.machine.image.list({}, { signal }), liveNotices, false));
  return readSnapshot(snapshot, (value) => value);
}
export function useAccountProjects() {
  const snapshot = useAccountDirectorySnapshot();
  const projects = useMemo(() => snapshot.value?.projects.map((project) => ({
    ...project, archivedAt: project.archivedAt === null ? null : new Date(project.archivedAt), updatedAt: new Date(project.updatedAt),
  })), [snapshot.value?.projects]);
  return readSnapshot(snapshot, () => projects!);
}
/** Coalesce event-triggered authoritative reads: at most one read plus one dirty bit. A hidden pane reads nothing, and
 * once when it shows again if `cursor` moved meanwhile. */
export function useEventRefresh(cursor: number | null, refresh: () => Promise<unknown> | void, enabled = true): void {
  const current = useRef(refresh);
  current.current = refresh;
  const work = useRef({ busy: false, dirty: false, active: true });
  useEffect(() => { work.current.active = true; return () => { work.current.active = false; }; }, []);
  const active = usePaneActive();
  const answered = useRef<number | null>(null);
  useEffect(() => {
    if (!enabled) { answered.current = null; return; }
    if (!active || cursor === null || answered.current === cursor) return;
    answered.current = cursor;
    work.current.dirty = true;
    if (work.current.busy) return;
    work.current.busy = true;
    void (async () => {
      try {
        while (work.current.dirty && work.current.active) {
          work.current.dirty = false;
          try { await current.current(); } catch { /* The retained query owns its readable error. */ }
        }
      } finally { work.current.busy = false; }
    })();
  }, [cursor, enabled, active]);
}

function AccountSynchronization() {
  const settings = useSynchronizedResource('settings', settingsSource, savedSettings);
  // The account directory stays connected for the app's lifetime; pages read its retained snapshot.
  useAccountDirectorySnapshot();
  useEffect(() => {
    const flush = () => { void flushIncidentOutbox(); };
    window.addEventListener('online', flush);
    if (settings.connection === 'open') flush();
    return () => window.removeEventListener('online', flush);
  }, [settings.connection]);
  return null;
}
export function SynchronizationProvider({ children }: { children: ReactNode }) {
  const [owner] = useState(() => new SynchronizationOwner());
  useEffect(() => () => owner.dispose(), [owner]);
  return <SynchronizationContext.Provider value={owner}><AccountSynchronization />{children}</SynchronizationContext.Provider>;
}
