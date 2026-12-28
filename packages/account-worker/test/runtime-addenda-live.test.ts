import { env, runInDurableObject } from 'cloudflare:test';
import { expect, test } from 'vitest';
import { createModels, createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { Result } from 'better-result';
import { RuntimeGitCheckpointSchema, RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { createWorkspaceRuntime, type WorkspaceRuntime, type WorkspaceRuntimeOptions } from '@gitspace/runtime-workspace-do';
import { addendaAfterCompaction, WorkspaceDoc } from '@gitspace/runtime-core';
import { createRuntimeServices } from '../src/runtime-services.js';
import { spaceContextName } from '../src/account-objects.js';
import { inferenceKey } from '../src/acting-person.js';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import type { WorkspaceEnvironment } from '../src/space-environment.js';

const unsupported = async (): Promise<never> => { throw new Error('Unexpected external operation'); };
const PREFERENCES = "'s preferences, which apply to the requests they send";

/** A project with one workspace. */
async function project() {
  const projectId = `live-${crypto.randomUUID().slice(0, 8)}`, workspaceId = `menu${crypto.randomUUID().slice(0, 8)}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  await authority.bootstrap({ id: projectId, name: 'Crumb & Co', repositoryReference: null, baseBranch: 'main', createdBy: 'user' });
  await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Menu', branch: 'menu', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  return { projectId, workspaceId };
}

/** A workspace runtime on these services, whose model answers at once and records every request. `as` is who the
 * conversation's running turn acts as (`actingFor`): a principal, or the system for an automation's turn. */
async function fixture(environment: WorkspaceEnvironment, ctx: DurableObjectState, identity: { projectId: string; workspaceId: string }) {
  const checkpoint = RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/checkpoints', headCommit: 'a'.repeat(40), branch: 'main', indexCommit: 'b'.repeat(40), trackedWorktreeCommit: 'c'.repeat(40), worktreeCommit: 'c'.repeat(40), indexTree: 'd'.repeat(40), worktreeTree: 'e'.repeat(40) });
  const code: WorkspaceRuntimeOptions['code'] = {
    readFile: async () => null, listSnapshotPaths: async () => [], changedSnapshotPaths: async () => [],
    reader: () => ({ readTree: async () => null, readBlob: async () => null, close: async () => {} }),
    mergeSnapshot: unsupported, async writeSnapshot() { return Result.ok(checkpoint); },
  };
  let runtime: WorkspaceRuntime | undefined;
  const runtimeIdentity = RuntimeIdentitySchema.parse(identity);
  const services = createRuntimeServices({ ctx, env, identity: runtimeIdentity, environment, images: { store: async image => image, load: async image => image }, runtime: () => { if (!runtime) throw new Error('Runtime not initialized'); return runtime; }, schedule: async () => {}, model: unsupported, generateImage: unsupported, webSearch: unsupported, decide: unsupported, judge: unsupported, profileId: async () => 'conversation-profile', instructionLoader: { read: unsupported, loadInstructions: async () => '', rootFileChanges: async () => [], directory: unsupported }, requestAttachment: unsupported, documentMarkdown: async () => null });
  const requests: string[] = [];
  const reports: unknown[] = [];
  const models = createModels();
  const stream = (_model: unknown, input: { systemPrompt?: string; messages: unknown }) => {
    requests.push(JSON.stringify({ system: input.systemPrompt, messages: input.messages }));
    const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'Complete.' }], api: 'fixture', provider: 'fixture', model: 'fixture', stopReason: 'stop', timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const events = createAssistantMessageEventStream();
    events.push({ type: 'done', reason: 'stop', message });
    events.end(message);
    return events;
  };
  models.setProvider({ id: 'fixture', name: 'Fixture', auth: { apiKey: { name: 'Fixture', resolve: async () => ({ auth: { apiKey: 'fixture' } }) } }, getModels: () => [{ id: 'fixture', name: 'Fixture', provider: 'fixture', api: 'fixture', baseUrl: 'https://fixture.invalid', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: false, contextWindow: 200000, maxTokens: 1024 }], stream, streamSimple: stream });
  runtime = await createWorkspaceRuntime({ ...services, onReport: error => { reports.push(error); }, storage: ctx.storage, identity: runtimeIdentity, code, initialCheckpoint: async () => checkpoint, models, model: { provider: 'fixture', modelId: 'fixture' }, lfs: { has: unsupported, get: unsupported, put: unsupported }, retainLfs: async () => {}, retainedRules: { loadRules: async () => [] }, editTool: () => 'edit', admitInference: unsupported, bindInferenceConversation: async () => undefined, refuseRequest: () => {}, session: { catalog: async () => ({ models: [], roles: [] }), reload: unsupported }, attachments: { seal: async value => value, open: async value => value, dispatch: unsupported }, waitUntil: value => ctx.waitUntil(value), schedule: async () => {} });
  await runtime.harness.commit(async tx => { (await tx.doc(WorkspaceDoc)).phase = 'code'; }, BACKGROUND_CONTEXT);
  const root = await runtime.harness.root(BACKGROUND_CONTEXT);
  let turns = 0;
  const turn = async (as: string) => {
    await ctx.storage.put(inferenceKey('active', String(root.id)), { actor: { principalId: as, via: null, deviceId: null, turnId: `turn-${turns}` } });
    await root.submit({ type: 'input', requestId: `turn-${++turns}`, content: 'Bake the menu.' }, BACKGROUND_CONTEXT);
    await root.waitForIdle(withAbortSignal(AbortSignal.timeout(10000), BACKGROUND_CONTEXT));
    if (reports.length) throw new AggregateError(reports, 'Runtime fixture reported errors');
    return requests.at(-1)!;
  };
  return { runtime, root, services, requests, turn };
}

/** The system instructions a request carried: the system prompt and every system message. */
const system = (request: string) => { const sent: { system?: string; messages: Array<{ role: string }> } = JSON.parse(request); return JSON.stringify([sent.system, sent.messages.filter(message => message.role === 'system')]); };
/** How many times `text` is in a request (JSON-escaped, as sent). */
const count = (request: string, text: string) => request.split(JSON.stringify(text).slice(1, -1)).length - 1;
const prefer = async (principalId: string, text: string) => {
  const settings = env.USER_SETTINGS.getByName(principalId);
  const written = await settings.setAgentPreferences('device', { expectedRevision: (await settings.getAgentPreferences()).revision, text });
  if (written.status !== 'ok') throw new Error(written.status);
};

test('the sender\'s preferences arrive as a message on their first turn, never in the system text; an edit, a different sender and the first sender again each add them; an automation turn adds none', async () => {
  const { projectId, workspaceId } = await project();
  const ada = `ada-${crypto.randomUUID()}`, ben = `ben-${crypto.randomUUID()}`;
  await prefer(ada, 'Answer in British English.');
  await prefer(ben, 'Use metric units.');
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`live-prefs:${crypto.randomUUID()}`), async (instance, ctx) => {
    const { runtime, turn } = await fixture(instance, ctx, { projectId, workspaceId });
    try {
      const first = await turn(ada);
      expect(count(first, 'Answer in British English.')).toBe(1);
      expect(system(first)).not.toContain('British English');
      expect(count(await turn(ada), 'Answer in British English.')).toBe(1);
      await prefer(ada, 'Answer in Australian English.');
      expect(count(await turn(ada), 'Answer in Australian English.')).toBe(1);
      // A→B→A: the slot holds one sender's, so A's come again after B's.
      expect(count(await turn(ben), 'Use metric units.')).toBe(1);
      const again = await turn(ada);
      expect(count(again, 'Answer in Australian English.')).toBe(2);
      expect(count(again, PREFERENCES)).toBe(4);
      expect(count(await turn(SYSTEM_ACTOR), PREFERENCES)).toBe(4);
      expect(system(await turn(ada))).toBe(system(first));
    } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
  });
}, 30_000);

test('what a request adds is the system\'s in the snapshot, not a message somebody wrote', async () => {
  const { projectId, workspaceId } = await project();
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`live-words:${crypto.randomUUID()}`), async (instance, ctx) => {
    const { runtime, turn } = await fixture(instance, ctx, { projectId, workspaceId });
    try {
      expect(await turn(`ada-${crypto.randomUUID()}`)).toContain('This workspace is in this phase now');
      const messages = (await runtime.snapshot()).conversations.find(({ parentId }) => parentId === null)?.messages ?? [];
      const by = (wanted: string) => messages.filter(({ role }) => role === wanted).map(({ content }) => content.flatMap(part => part.type === 'text' ? [part.text] : []).join(''));
      expect(by('user')).toEqual(['Bake the menu.']);
      expect(by('system').join('\n')).toContain('Workspace Menu; project Crumb & Co');
    } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
  });
}, 30_000);

test('a bot\'s turn uses the bot\'s own preferences, none while it has none, never its sponsor\'s', async () => {
  const { projectId, workspaceId } = await project();
  const sponsor = `sponsor-${crypto.randomUUID()}`, bot = `bot-${crypto.randomUUID()}`;
  await prefer(sponsor, 'Sign every reply with a pastry.');
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`live-bot:${crypto.randomUUID()}`), async (instance, ctx) => {
    const { runtime, turn } = await fixture(instance, ctx, { projectId, workspaceId });
    try {
      const unset = await turn(bot);
      expect(count(unset, PREFERENCES)).toBe(0);
      expect(unset).not.toContain('pastry');
      await prefer(bot, 'Report in one line.');
      const set = await turn(bot);
      expect(count(set, 'Report in one line.')).toBe(1);
      expect(set).not.toContain('pastry');
    } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
  });
}, 30_000);

test('after a compaction the summary ends with the current sender\'s preferences', async () => {
  const { projectId, workspaceId } = await project();
  const ada = `ada-${crypto.randomUUID()}`, ben = `ben-${crypto.randomUUID()}`;
  await prefer(ada, 'Answer in British English.');
  await prefer(ben, 'Use metric units.');
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`live-compact:${crypto.randomUUID()}`), async (instance, ctx) => {
    const { runtime, root, services, turn } = await fixture(instance, ctx, { projectId, workspaceId });
    try {
      await turn(ada);
      await ctx.storage.put(inferenceKey('active', String(root.id)), { actor: { principalId: ben, via: null, deviceId: null, turnId: 'ben' } });
      // Every entry is summarized: nothing told before is kept.
      const summary = await addendaAfterCompaction(runtime.harness, root.id, 'Summary.', services.tools.addenda ?? [], { conversationId: String(root.id), child: false, shown: {} }, Number.MAX_SAFE_INTEGER, 1_000_000, BACKGROUND_CONTEXT);
      expect(summary).toContain('Use metric units.');
      expect(summary).not.toContain('British English');
      expect(count(await turn(ben), 'Use metric units.')).toBe(0);
    } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
  });
}, 30_000);

test('the workspace line, a service URL and the Goal arrive as messages, once each and again when they change, leaving the system instructions as they were', async () => {
  const { projectId, workspaceId } = await project();
  // A stub per call: the workspace object's turn makes calls of its own in between.
  const goals = () => env.SPACE_CONTEXT.getByName(spaceContextName(env, env.ACCOUNT_ID, projectId, workspaceId));
  const requirement = { description: '', required: true, workflowNodeId: null, criterionId: null, evidence: [] };
  const goal = (expectedRevision: number, title: string) => goals().putGoal({ projectId, spaceId: workspaceId, expectedRevision, goal: { id: 'menu', title, summary: '', phase: 'code', updatedBy: 'agent', requirements: [{ ...requirement, id: 'bake', title: 'Bake it', status: 'missing' }] } });
  const leaseExpiresAt = new Date(Date.now() + 600_000).toISOString();
  const service = (port: number) => {
    const hostname = `web--${workspaceId}--${env.TENANT_ID}-srv.gssh.dev`;
    return env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).leaseHostedRoute({ hostname, workspaceId, serviceName: 'web', source: 'declared', machineId: 'machine-1', ingress: `http://127.0.0.1:${port}`, portName: 'http', port, generation: port, leaseExpiresAt, health: 'healthy' }, { hostname, workspaceId, machineId: 'machine-1', machineLabel: 'Desktop', serviceName: 'web', source: 'declared', portName: 'http', setAt: new Date().toISOString(), setBy: 'start' });
  };
  await goal(0, 'Spring menu');
  await service(5173);
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`live-parts:${crypto.randomUUID()}`), async (instance, ctx) => {
    const { runtime, turn } = await fixture(instance, ctx, { projectId, workspaceId });
    try {
      const first = await turn(SYSTEM_ACTOR);
      for (const part of ['Workspace Menu; project Crumb & Co; branch menu.', 'Services of this workspace', '(port 5173 on Desktop)', 'Spring menu']) {
        expect(count(first, part)).toBe(1);
        expect(system(first)).not.toContain(part);
      }
      const second = await turn(SYSTEM_ACTOR);
      expect([count(second, 'Services of this workspace'), count(second, 'Spring menu'), count(second, 'Workspace Menu;')]).toEqual([1, 1, 1]);
      await service(5174);
      await goal(1, 'Summer menu');
      const third = await turn(SYSTEM_ACTOR);
      expect([count(third, '(port 5174 on Desktop)'), count(third, 'Summer menu'), count(third, 'Services of this workspace'), count(third, 'Workspace Menu;')]).toEqual([1, 1, 2, 1]);
      expect(system(third)).toBe(system(first));
      expect(count(await turn(SYSTEM_ACTOR), 'Summer menu')).toBe(1);
    } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
  });
}, 30_000);
