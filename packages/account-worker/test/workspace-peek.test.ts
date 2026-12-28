// `workspace.peek`: what the panel beside a workspace's card shows, read through the RPC from a workspace whose runtime is
// closed: a reply that asks, a goal, a pull request and the computer it is attached to.
import { env, runInDurableObject } from 'cloudflare:test';
import { createAssistantMessageEventStream, createModels, type AssistantMessage } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { questionState, RuntimeAttachmentSchema, RuntimeGitCheckpointSchema, RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import type { WorkspacePeek } from '@gitspace/protocol/rpc-contract';
import { QuestionsDoc } from '@gitspace/runtime-core';
import { createWorkspaceRuntime } from '@gitspace/runtime-workspace-do';
import { http, HttpResponse } from 'msw';
import { afterEach, expect, it, vi } from 'vitest';
import { automationValue } from '../src/project-automations.js';
import { spaceContext } from '../src/space-context-move.js';
import { project } from './assistant-fixtures.js';
import { bakery, member } from './bakery.js';
import { workspaces } from './board-fixtures.js';
import { computer } from './machines.js';
import { network } from './network.js';

afterEach(() => vi.restoreAllMocks());

const API = 'https://api.github.com/repos/riverbend/ovens/pulls/7';
const placement = (workspaceId: string) => env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);
const unsupported = async (): Promise<never> => { throw new Error('Unexpected external operation'); };

/** The workspace's main agent answers "Go" with `reply`; its runtime closes once the reply's question is posted. */
async function replied(projectId: string, workspaceId: string, reply: string): Promise<void> {
  const identity = RuntimeIdentitySchema.parse({ projectId, workspaceId });
  await runInDurableObject(placement(workspaceId), async (_instance, ctx) => {
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const stream = () => {
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: reply }], api: 'fixture', provider: 'fixture', model: 'fixture', stopReason: 'stop', timestamp: Date.now(), usage };
      const events = createAssistantMessageEventStream();
      events.push({ type: 'done', reason: 'stop', message });
      events.end(message);
      return events;
    };
    const models = createModels();
    models.setProvider({ id: 'fixture', name: 'Fixture', auth: { apiKey: { name: 'Fixture', resolve: async () => ({ auth: { apiKey: 'fixture' } }) } }, getModels: () => [{ id: 'fixture', name: 'Fixture', provider: 'fixture', api: 'fixture', baseUrl: 'https://fixture.invalid', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: false, contextWindow: 200000, maxTokens: 1024 }], stream, streamSimple: stream });
    const checkpoint = RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/checkpoints', headCommit: 'a'.repeat(40), branch: 'main', indexCommit: 'b'.repeat(40), trackedWorktreeCommit: 'c'.repeat(40), worktreeCommit: 'c'.repeat(40), indexTree: 'd'.repeat(40), worktreeTree: 'e'.repeat(40) });
    const waits: Promise<unknown>[] = [];
    const runtime = await createWorkspaceRuntime({
      storage: ctx.storage, identity, models, model: { provider: 'fixture', modelId: 'fixture' },
      tools: { images: { store: async image => image, load: async image => image }, invoke: unsupported, prepareBrowser: unsupported, takeoverTab: unsupported, lifecycleApproval: async () => null, instructions: async () => '', preflight: async () => {} },
      operations: { execute: unsupported, reconcile: async () => null, cancel: unsupported, jobScope: () => identity, controlJob: unsupported, observeProcess: unsupported, stopProcess: unsupported, wakeAt: async () => {} },
      code: { readFile: async () => null, listSnapshotPaths: async () => [], changedSnapshotPaths: unsupported, mergeSnapshot: unsupported, writeSnapshot: unsupported, reader: () => ({ readTree: async () => [], readBlob: async () => null, close: async () => {} }) },
      initialCheckpoint: async () => checkpoint, lfs: { has: unsupported, get: unsupported, put: unsupported }, retainLfs: async () => {}, retainedRules: { loadRules: async () => [] }, editTool: () => 'edit',
      admitInference: async () => ({ provider: 'fixture', modelId: 'fixture' }), bindInferenceConversation: async () => undefined, refuseRequest: () => {},
      session: { catalog: async () => ({ models: [], roles: [] }), reload: unsupported },
      attachments: { seal: async value => value, open: async value => value, dispatch: unsupported },
      onReport: () => {}, waitUntil: promise => { waits.push(promise); }, schedule: async () => {},
    });
    const posted = Promise.withResolvers<void>();
    const look = async () => { if ((await runtime.harness.snapshot(QuestionsDoc, BACKGROUND_CONTEXT))?.items.some(item => questionState(item) === 'open')) posted.resolve(); };
    const observation = runtime.harness.observeCommits({ end() {}, advance() { void look().catch(posted.reject); } });
    await runtime.submit({ ...identity, requestId: 'go', text: 'Go' }, 'device-maya');
    await posted.promise;
    observation.detach();
    await (await runtime.harness.root(BACKGROUND_CONTEXT)).waitForIdle(BACKGROUND_CONTEXT);
    await Promise.all(waits);
    await runtime.harness.close(BACKGROUND_CONTEXT);
    await ctx.storage.put('runtime.identity', identity);
    const attachment = RuntimeAttachmentSchema.parse({ ...identity, attachmentId: 'attached', machineId: `darktop-${workspaceId}`, generation: 1, state: 'ready', checkout: { kind: 'shared', branch: 'timers' }, capabilities: [], updatedAt: new Date().toISOString(), online: true });
    for (const item of [{ ...attachment, attachmentId: 'left', machineId: 'laptop', online: false }, attachment]) ctx.storage.sql.exec('INSERT INTO runtime_attachments(id,record,secret) VALUES(?,?,?)', item.attachmentId, JSON.stringify(item), 'fixture');
  });
}

it('answers the whole last reply, what it asks with every answer, the goal, the pull request’s files and the computer, and opens no runtime', async () => {
  const { projectId } = await project(env.ACCOUNT_ID, undefined, 'https://github.com/riverbend/ovens.git'), workspaceId = (await workspaces(projectId, ['timers']))('timers');
  const maya = await member(projectId, 'viewer', 'maya');
  const card = { question: 'Which timer rings?', prompt: 'Both run at **night**.', options: [{ value: 'a', label: 'Loud', description: 'Wakes the baker' }, { value: 'b', label: 'Quiet', description: 'Only the lamp' }] };
  const prose = `Both timers work. ${'The oven keeps its heat. '.repeat(400)}Done.`;
  await replied(projectId, workspaceId, `${prose}\n\n\`\`\`gitspace-ui AskCard id=timer ask=required\n${JSON.stringify(card)}\n\`\`\`\n\nI wait for you.`);
  await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).putMachine({ ...computer(`darktop-${workspaceId}`), label: 'Darktop' });

  const requirement = { description: '', required: true, workflowNodeId: null, criterionId: null, evidence: [] };
  await spaceContext(env, env.ACCOUNT_ID, projectId, workspaceId).putGoal({ projectId, spaceId: workspaceId, expectedRevision: 0, goal: { id: 'timers', title: 'Oven timers', summary: '', phase: 'code', updatedBy: 'agent', requirements: [
    { ...requirement, id: 'ring', title: 'A timer rings', status: 'accepted' }, { ...requirement, id: 'stop', title: 'It stops', status: 'review' }, { ...requirement, id: 'lamp', title: 'The lamp blinks', status: 'missing' },
  ] } });

  // The App covers the repository; its installation and tokens are `github-repositories.test.ts`'s.
  await runInDurableObject(env.GITHUB_APP.getByName(env.ACCOUNT_ID), (instance) => {
    Object.defineProperty(instance, 'ownNumber', { configurable: true, value: async () => null });
    Object.defineProperty(instance, 'installationToken', { configurable: true, value: async () => ({ token: 'fixture', expiresAt: '2099-01-01T00:00:00.000Z' }) });
  });
  const changed = [[1, 0], [30, 5], [2, 90], [4, 4], [0, 12], [7, 0], [3, 3]].map(([additions, deletions], index) => ({ filename: `src/${index}.ts`, additions, deletions }));
  network.use(http.get(API, () => HttpResponse.json({ message: 'Not Found' }, { status: 404 })), http.get(`${API}/files`, () => HttpResponse.json(changed)));
  automationValue(await env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${projectId}`).link({ projectId, subject: { kind: 'pullRequest', number: 7 }, workspaceId, source: 'agent', detail: 'timers' }));

  const opened = vi.fn(unsupported);
  await runInDurableObject(placement(workspaceId), (instance) => { Object.defineProperty(instance, 'getRuntime', { configurable: true, value: opened }); });
  const expected: WorkspacePeek = {
    message: { text: `${prose}\n\nI wait for you.`, at: expect.stringMatching(/^\d{4}-.*Z$/u) },
    question: { id: expect.stringMatching(/^block-ask:/u), before: 'Both run at **night**.', choices: [{ label: 'Loud', about: 'Wakes the baker' }, { label: 'Quiet', about: 'Only the lamp' }] },
    requirements: [{ title: 'A timer rings', state: 'accepted' }, { title: 'It stops', state: 'review' }, { title: 'The lamp blinks', state: 'open' }],
    files: [{ path: 'src/2.ts', added: 2, removed: 90 }, { path: 'src/1.ts', added: 30, removed: 5 }, { path: 'src/4.ts', added: 0, removed: 12 }, { path: 'src/3.ts', added: 4, removed: 4 }, { path: 'src/5.ts', added: 7, removed: 0 }],
    computer: 'Darktop',
  };
  expect(await maya('workspace.peek', { projectId, workspaceId })).toEqual({ v: 1, status: 'ok', value: expected });

  // GitHub is down: the rest is still answered, and one line says why.
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
  network.use(http.get(`${API}/files`, () => HttpResponse.json({ message: 'Unavailable' }, { status: 503 })));
  expect(await maya('workspace.peek', { projectId, workspaceId, files: false })).toEqual({ v: 1, status: 'ok', value: { ...expected, files: [] } });
  expect(warned).not.toHaveBeenCalled();
  expect(await maya('workspace.peek', { projectId, workspaceId })).toEqual({ v: 1, status: 'ok', value: { ...expected, files: [] } });
  expect(warned.mock.calls.map(([line]) => String(line)).filter(line => line.includes('workspace_peek_part_failed'))).toEqual([expect.stringContaining('"part":"files"')]);
  expect(opened).not.toHaveBeenCalled();

  // Theo is in another project, and is told nothing by naming either.
  const theirs = await bakery(), theo = await member(theirs.projectId, 'lead', 'theo');
  expect(await theo('workspace.peek', { projectId, workspaceId })).toMatchObject({ status: 'error', http: 403, error: { code: 'NOT_IN_PROJECT' } });
  expect(JSON.stringify(await theo('workspace.peek', { projectId: theirs.projectId, workspaceId }))).toMatch(/NOT_IN_PROJECT|workspace-not-found/u);
  // A workspace nothing happened in yet has nothing to show.
  expect(await theo('workspace.peek', { projectId: theirs.projectId, workspaceId: theirs.spaceId })).toEqual({ v: 1, status: 'ok', value: { message: null, question: null, requirements: [], files: [], computer: null } });
}, 60_000);
