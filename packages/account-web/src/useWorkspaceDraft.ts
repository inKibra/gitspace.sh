import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { RuntimeSnapshot } from '@gitspace/protocol-runtime';
import { WorkspaceDraftSchema, emptyWorkspaceDraft, type WorkspaceDraftSave, type WorkspaceDraftSaveResult } from '@gitspace/protocol-runtime/draft';
import { currentDevice } from './device-session.js';
import { WorkspaceDraftController, type WorkspaceDraftBinding, type WorkspaceDraftState } from './workspace-draft.js';

const EMPTY_STATE: WorkspaceDraftState = { text: '', dirty: false, saving: false, error: null };
const GET_EMPTY_STATE = () => EMPTY_STATE;
const NOOP_SUBSCRIBE = () => () => {};

/**
 * Stable draft handle whose edits do NOT re-render the calling component (e.g. RuntimeWorkspace / GitSpaceShell /
 * VirtualTranscript). Composer subscribes directly via `binding.subscribe` + `binding.snapshot` so typing and pasting
 * only re-render the composer itself.
 */
export function useWorkspaceDraftHandle(snapshot: RuntimeSnapshot, connected: boolean, save: (input: WorkspaceDraftSave) => Promise<WorkspaceDraftSaveResult>): WorkspaceDraftBinding | undefined {
  const key = JSON.stringify([snapshot.projectId, snapshot.workspaceId]);
  const latest = useRef({ snapshot, connected, save });
  latest.current = { snapshot, connected, save };
  const owner = useRef<{ key: string; controller: WorkspaceDraftController } | null>(null);
  const [ready, setReady] = useState<{ key: string; controller: WorkspaceDraftController } | null>(null);
  useEffect(() => {
    let cancelled = false;
    let controller: WorkspaceDraftController | undefined;
    const hidden = () => { if (document.visibilityState === 'hidden') void controller?.flush(); };
    const online = () => controller?.setConnected(latest.current.connected);
    const pagehide = () => { void controller?.flush(); };
    void currentDevice().then((device) => {
      if (cancelled || !device) return;
      let storage: Storage | null = null;
      try { storage = window.localStorage; } catch { /* Cloud sync remains available when browser storage is denied. */ }
      controller = new WorkspaceDraftController({ deviceId: device.deviceId, key: `gitspace:draft:${JSON.stringify([device.userId, device.deviceId, snapshot.projectId, snapshot.workspaceId])}`, storage, save: input => latest.current.save(input) });
      owner.current = { key, controller };
      const active = controller;
      const draft = WorkspaceDraftSchema.safeParse(latest.current.snapshot.documents['gitspace.draft'] ?? emptyWorkspaceDraft());
      if (draft.success) active.receive(draft.data);
      else active.rejectRemote();
      active.setConnected(draft.success && latest.current.connected);
      setReady({ key, controller: active });
    }, () => { /* Storage this browser cannot read (private mode, blocked site data): no draft is kept, as with no device, and the sign-in screen reports the storage error. */ });
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('online', online);
    window.addEventListener('pagehide', pagehide);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', hidden); window.removeEventListener('online', online); window.removeEventListener('pagehide', pagehide);
      if (controller) { void controller.flush().finally(() => controller?.dispose()); }
      if (owner.current?.key === key) owner.current = null;
    };
  }, [key]);
  useEffect(() => {
    const current = owner.current;
    if (!current || current.key !== key) return;
    const draft = WorkspaceDraftSchema.safeParse(snapshot.documents['gitspace.draft'] ?? emptyWorkspaceDraft());
    if (draft.success) current.controller.receive(draft.data);
    else current.controller.rejectRemote();
    current.controller.setConnected(draft.success && connected);
  }, [key, snapshot, connected]);
  return useMemo<WorkspaceDraftBinding | undefined>(() => {
    if (ready?.key !== key) return undefined;
    const controller = ready.controller;
    return {
      get text() { return controller.snapshot().text; },
      get saving() { return controller.snapshot().saving; },
      get error() { return controller.snapshot().error; },
      onChange: text => controller.edit(text),
      onBlur: () => { void controller.flush(); },
      capture: () => controller.capture(),
      accepted: capture => controller.accepted(capture),
      subscribe: controller.subscribe,
      snapshot: controller.snapshot,
    };
  }, [ready, key]);
}

/** Drafts arrive only through the workspace runtime replica (`runtime.watch` reads after each `runtime` notice). */
export function useWorkspaceDraft(snapshot: RuntimeSnapshot, connected: boolean, save: (input: WorkspaceDraftSave) => Promise<WorkspaceDraftSaveResult>): WorkspaceDraftBinding | undefined {
  const handle = useWorkspaceDraftHandle(snapshot, connected, save);
  const state = useSyncExternalStore(
    handle?.subscribe ?? NOOP_SUBSCRIBE,
    handle?.snapshot ?? GET_EMPTY_STATE,
    handle?.snapshot ?? GET_EMPTY_STATE,
  );
  if (!handle) return undefined;
  return { ...handle, text: state.text, saving: state.saving, error: state.error };
}
