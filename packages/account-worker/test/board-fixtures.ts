// Workspaces on the account's board, and what their objects report of themselves, for the tests of the board, of waits on
// it and of the automations it starts.
import { env } from 'cloudflare:test';
import { expect } from 'vitest';
import { emptyWorkspaceStatus, type WaitingItem, type WorkspaceStatusColor } from '@gitspace/protocol-workspace';

export const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);

/** Workspaces of `projectId` by name, in the account's directory; `archived` names the archived ones. */
export async function workspaces(projectId: string, names: readonly string[], archived: readonly string[] = []): Promise<(name: string) => string> {
  // The directory's one-time migration reads every workspace it knows: it has run before these exist.
  await index().directorySnapshot();
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const idOf = (name: string) => `${projectId}-${name.slice(0, 20)}`;
  for (const name of [...names, ...archived]) {
    await authority.putWorkspace({ id: idOf(name), projectId, kind: 'worktree', name, branch: name, phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: archived.includes(name) ? 'archived' : 'active', goalId: null, expectedRevision: 0 });
  }
  await expect.poll(async () => (await index().directorySnapshot()).workspaces.filter((workspace) => workspace.projectId === projectId && workspace.kind === 'worktree').length).toBe(names.length + archived.length);
  return idOf;
}

let cursor = 0;
/** What a workspace's object reports of itself. */
export async function report(projectId: string, workspaceId: string, color: WorkspaceStatusColor, items: WaitingItem[] = [], more: { preview?: string; conflicts?: number; step?: { index: number; count: number; title: string } } = {}): Promise<void> {
  cursor += 1;
  await index().setWorkspaceStatus({
    projectId, workspaceId, status: { ...emptyWorkspaceStatus, primaryColor: color, sync: { conflicts: more.conflicts ?? 0, problems: 0 } },
    waiting: { items, more: 0 }, preview: more.preview ?? null, planStep: more.step ?? null, lastReply: null, cursor,
  });
}

export const base = { since: '2026-12-01T10:00:00.000Z', characters: 24 };
export const main = { id: '1', agent: null };
export const ask = (title: string): WaitingItem => ({ kind: 'ask', key: 'q-ask', ...base, title, characters: title.length, conversation: main, choices: [] });
