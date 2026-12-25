import { emptyWorkspaceStatus } from '@gitspace/protocol-workspace';
import { RuntimeSnapshotSchema } from '@gitspace/protocol-runtime';
import { expect, it } from 'vitest';
import { explainOutOfStep } from './OutOfStep.js';
import { workspaceMachines, workspaceMachinesSummary } from './workspace-status.js';

it.each([
  // The messages machines record, on this release and the one before.
  ['git apply: error: local/menu.txt: already exists in working directory', 'Files there are not as the last sync left them'],
  ['The cloud\'s changes could not be applied on this machine after 8 attempts: git apply: error: patch failed: prices.txt:1. Retry sync to try again.', 'Files there are not as the last sync left them'],
  ['git apply: menu: a folder with unsent files here, a file in the cloud\'s version', 'Files there are not as the last sync left them'],
  ['Git LFS write-tree: menu.txt: unmerged', 'A merge there is not finished'],
  ['branch: HEAD must name a branch', 'instead of a branch'],
  ['preflight: Repository is incompatible with Artifacts: 1 oversized blob path(s), maximum 32000000 bytes (32 MB).', 'over 32 MB'],
  ['Sending the checkout\'s changes took longer than 30 minutes', 'could not be reached'],
  ['The cloud did not commit the snapshot within 5 minutes', 'could not be reached'],
  ['-c: error: Could not read 0eea409464b51a72ea93b36d03f21b01765ecba3', 'only part of the project’s history'],
  ['read-tree: fatal: something new', 'It reported an error GitSpace cannot explain further'],
])('explains %s', (message, why) => {
  const explained = explainOutOfStep('Studio desk', { direction: 'sending', message });
  expect(explained.why).toContain(why);
  expect(explained.action).not.toBe('');
});

it('names the way that fails, and neither way for a machine whose release does not say', () => {
  expect(explainOutOfStep('Studio desk', { direction: 'receiving', message: '' }).what).toContain('does not have the workspace’s latest changes');
  expect(explainOutOfStep('Studio desk', { direction: 'sending', message: '' }).what).toContain('do not reach the workspace');
  expect(explainOutOfStep('Studio desk', { direction: null, message: '' }).what).toContain('its copy of the workspace fails to sync');
});

it('a ready machine out of step is the workspace header\'s worst machine, before a ready one', () => {
  const at = '2026-12-25T10:00:00.000Z';
  const ids = ['spare', 'studio'];
  const snapshot = RuntimeSnapshotSchema.parse({
    version: 1, projectId: 'bakery', workspaceId: 'storefront', cursor: 1, conversations: [], tasks: [], questions: [],
    attachments: ids.map(id => ({ projectId: 'bakery', workspaceId: 'storefront', attachmentId: id, machineId: id, generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: at })),
    documents: { 'gitspace.status': { summary: emptyWorkspaceStatus, cloud: { version: null, conflicts: [] }, machines: ids.map(id => ({
      machineId: id, attachmentId: id, generation: 1, online: true, ready: true, setup: [],
      sync: { lastSyncAt: at, unsent: 0, unapplied: false, problem: null, conflicts: [], ...(id === 'studio' ? { outOfStep: { since: at, direction: 'receiving', message: 'refused' } } : {}) },
    })) } },
  });
  const machines = workspaceMachines(snapshot);
  expect(machines.map(machine => [machine.label, machine.color, machine.ready])).toEqual([['Ready', 'green', true], ['Out of step', 'orange', true]]);
  expect(workspaceMachinesSummary(machines)).toEqual({ count: 2, ready: 2, label: 'Out of step', color: 'orange' });
});
