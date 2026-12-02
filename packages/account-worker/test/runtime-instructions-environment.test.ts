import { env, runInDurableObject } from 'cloudflare:test';
import { expect, test } from 'vitest';
import { createModels, createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { Result } from 'better-result';
import { RuntimeGitCheckpointSchema, RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import type { ProjectRepository } from '@gitspace/protocol';
import type { WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import { EMPTY_ENVIRONMENT_SNAPSHOT, type EnvironmentVariants } from '@gitspace/protocol/environment-revisions';
import { createWorkspaceRuntime, type WorkspaceRuntime, type WorkspaceRuntimeOptions } from '@gitspace/runtime-workspace-do';
import { WorkspaceDoc } from '@gitspace/runtime-core';
import { createRuntimeServices, revisionAddendum } from '../src/runtime-services.js';
import type { WorkspaceEnvironment } from '../src/space-environment.js';

const unsupported = async (): Promise<never> => { throw new Error('Unexpected external operation'); };
const REPOSITORY_TEXT = '# Riverbend repository\nRun the tests with bun.';
const FIRST = '# How to work on Crumb & Co\nBake the menu with `bun run build`.';
const SECOND = '# How to work on Crumb & Co\nBake the menu with `bun run bake`.';

/** A project, a workspace in it, and the project's Environment revisions as the project object holds them. */
async function project(options: { repositories?: ProjectRepository[]; workspaceRepositories?: WorkspaceRepository[] } = {}) {
  const projectId = `env-${crypto.randomUUID()}`, workspaceId = `env-space-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  await authority.bootstrap({ id: projectId, name: 'Crumb & Co', repositoryReference: options.repositories?.[0]?.url ?? null, baseBranch: 'main', createdBy: 'user', ...(options.repositories ? { repositories: options.repositories } : {}) });
  await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Menu', branch: 'menu', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0, ...(options.workspaceRepositories ? { repositories: options.workspaceRepositories } : {}) });
  let current: number | null = null;
  // A stub per call: a save runs from inside a workspace object's turn too.
  const save = async (instructions: string, variants?: EnvironmentVariants) => {
    const change = await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).saveEnvironmentRevision({ expected: current, snapshot: { ...EMPTY_ENVIRONMENT_SNAPSHOT, instructions, ...(variants ? { variants } : {}) }, summary: 'Instructions', by: 'lead', via: null });
    if (!('revision' in change)) throw new Error(change.refused);
    current = change.revision.n;
  };
  return { projectId, workspaceId, save };
}

/** A workspace runtime on these services, whose model answers with the queued tool calls and records every request. */
async function fixture(environment: WorkspaceEnvironment, ctx: DurableObjectState, identity: { projectId: string; workspaceId: string }, loadInstructions: () => Promise<string> = async () => REPOSITORY_TEXT) {
  const files = new Map([['hello.txt', 'hello\n']]);
  const blob = new Blob(['hello\n']);
  const checkpoint = RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/checkpoints', headCommit: 'a'.repeat(40), branch: 'main', indexCommit: 'b'.repeat(40), trackedWorktreeCommit: 'c'.repeat(40), worktreeCommit: 'c'.repeat(40), indexTree: 'd'.repeat(40), worktreeTree: 'e'.repeat(40) });
  const code: WorkspaceRuntimeOptions['code'] = {
    async readFile(_repository, _commit, path) { const value = files.get(path); return value === undefined ? null : new Blob([value]); },
    async listSnapshotPaths() { return [...files.keys()]; },
    // The fixture's only tree is its checkpoint's: nothing changes between it and itself.
    async changedSnapshotPaths(_repository, before, after) { return before === after ? [] : unsupported(); },
    reader: () => ({ readTree: async oid => oid === 'e'.repeat(40) ? [{ name: 'hello.txt', type: 'blob', mode: '100644', hash: 'f'.repeat(40) }] : null, readBlob: async oid => oid === 'f'.repeat(40) ? blob : null, close: async () => {} }),
    mergeSnapshot: unsupported,
    async writeSnapshot() { return Result.ok(checkpoint); },
  };
  let runtime: WorkspaceRuntime | undefined;
  const runtimeIdentity = RuntimeIdentitySchema.parse(identity);
  const services = createRuntimeServices({ ctx, env, identity: runtimeIdentity, environment, images: { store: async image => image, load: async image => image }, runtime: () => { if (!runtime) throw new Error('Runtime not initialized'); return runtime; }, schedule: async () => {}, model: unsupported, generateImage: unsupported, webSearch: unsupported, decide: unsupported, judge: unsupported, profileId: async () => 'conversation-profile', instructionLoader: { read: unsupported, loadInstructions, rootFileChanges: async () => [], directory: unsupported }, requestAttachment: unsupported, documentMarkdown: async () => null });
  const calls: ToolCall[] = [];
  /** Each model request's system prompt and messages, as sent. */
  const requests: string[] = [];
  /** Runs before the answer to the request with this index. */
  const before = new Map<number, () => Promise<void>>();
  const reports: unknown[] = [];
  const models = createModels();
  const stream = (_model: unknown, input: { systemPrompt?: string; messages: unknown }) => {
    const index = requests.push(JSON.stringify({ system: input.systemPrompt, messages: input.messages })) - 1;
    const call = calls.shift();
    const message: AssistantMessage = { role: 'assistant', content: call ? [call] : [{ type: 'text', text: 'Complete.' }], api: 'fixture', provider: 'fixture', model: 'fixture', stopReason: call ? 'toolUse' : 'stop', timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const events = createAssistantMessageEventStream();
    void (before.get(index)?.() ?? Promise.resolve()).then(() => { events.push({ type: 'done', reason: call ? 'toolUse' : 'stop', message }); events.end(message); });
    return events;
  };
  models.setProvider({ id: 'fixture', name: 'Fixture', auth: { apiKey: { name: 'Fixture', resolve: async () => ({ auth: { apiKey: 'fixture' } }) } }, getModels: () => [{ id: 'fixture', name: 'Fixture', provider: 'fixture', api: 'fixture', baseUrl: 'https://fixture.invalid', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: false, contextWindow: 200000, maxTokens: 1024 }], stream, streamSimple: stream });
  runtime = await createWorkspaceRuntime({ ...services, onReport: error => { reports.push(error); }, storage: ctx.storage, identity: runtimeIdentity, code, initialCheckpoint: async () => checkpoint, models, model: { provider: 'fixture', modelId: 'fixture' }, lfs: { has: unsupported, get: unsupported, put: unsupported }, retainLfs: async () => {}, retainedRules: { loadRules: async () => [] }, editTool: () => 'edit', admitInference: unsupported, bindInferenceConversation: async () => undefined, refuseRequest: () => {}, session: { catalog: async () => ({ models: [], roles: [] }), reload: unsupported }, attachments: { seal: async value => value, open: async value => value, dispatch: unsupported }, waitUntil: value => ctx.waitUntil(value), schedule: async () => {} });
  await runtime.harness.commit(async tx => { (await tx.doc(WorkspaceDoc)).phase = 'code'; }, BACKGROUND_CONTEXT);
  const root = await runtime.harness.root(BACKGROUND_CONTEXT);
  const child = String(await runtime.harness.commit(async tx => (await tx.createConversation({ ownership: { kind: 'ownerless' } })).id, BACKGROUND_CONTEXT));
  /** A conversation's pinned instructions as a new one builds them: the project's, then the repository's. */
  const instructions = async (conversationId: string) => [await services.tools.instructions(conversationId, BACKGROUND_CONTEXT), await services.tools.repositoryInstructions?.(conversationId, BACKGROUND_CONTEXT)].filter(Boolean).join('\n\n');
  const turn = async (requestId: string) => {
    await root.submit({ type: 'input', requestId, content: 'Bake the menu.' }, BACKGROUND_CONTEXT);
    await root.waitForIdle(withAbortSignal(AbortSignal.timeout(10000), BACKGROUND_CONTEXT));
    if (reports.length) throw new AggregateError(reports, 'Runtime fixture reported errors');
  };
  return { runtime, root, child, instructions, calls, requests, before, turn, reports };
}

test('the project agent, a workspace agent and their subagents read the current revision\'s Instructions first, then the repository\'s', async () => {
  const { projectId, workspaceId, save } = await project();
  await save(FIRST);
  for (const id of [workspaceId, projectId]) {
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`env-order:${crypto.randomUUID()}`), async (instance, ctx) => {
      const { runtime, root, child, instructions } = await fixture(instance, ctx, { projectId, workspaceId: id });
      try {
        for (const conversation of [String(root.id), child]) {
          const carried = await instructions(conversation);
          const revision = carried.indexOf(`Project instructions (Environment revision 1):\n${FIRST}`);
          const repository = carried.indexOf(`Repository instructions (AGENTS.md, .agents/ and .omp/ at each repository's root), after the project's:\n${REPOSITORY_TEXT}`);
          expect(revision).toBeGreaterThanOrEqual(0);
          expect(repository).toBeGreaterThan(revision);
          expect(carried).not.toContain('Workspace layout');
        }
      } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
    });
  }
});

test('a project with no saved revision gives its agents only the repository\'s instructions, as before', async () => {
  const { projectId, workspaceId } = await project();
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`env-none:${crypto.randomUUID()}`), async (instance, ctx) => {
    const { runtime, root, child, instructions } = await fixture(instance, ctx, { projectId, workspaceId });
    try {
      // A subagent's pinned instructions are the repository's text alone, unlabelled.
      expect(await instructions(child)).toBe(REPOSITORY_TEXT);
      const carried = await instructions(String(root.id));
      expect(carried.endsWith(`\n\n${REPOSITORY_TEXT}`)).toBe(true);
      expect(carried).not.toContain('Environment revision');
      expect(carried).not.toContain('Repository instructions');
    } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('a revision saved mid-conversation arrives once as its diff on the next request; the system instructions stay as they were, and a new conversation gets the new text', async () => {
  const { projectId, workspaceId, save } = await project();
  await save(FIRST);
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`env-turn:${crypto.randomUUID()}`), async (instance, ctx) => {
    const { runtime, child, instructions, calls, requests, before, turn } = await fixture(instance, ctx, { projectId, workspaceId });
    /** The system instructions a request carried: the system prompt and every system message. */
    const system = (request: string) => { const sent: { system?: string; messages: Array<{ role: string }> } = JSON.parse(request); return JSON.stringify([sent.system, sent.messages.filter(message => message.role === 'system')]); };
    const NOTICE = 'Instructions changed: Environment revision 2 was saved after this conversation\'s instructions were set from revision 1.';
    const told = (request: string) => request.split(NOTICE).length - 1;
    try {
      // The Lead saves revision 2 while the turn's first request is answered; the turn then asks the model again.
      calls.push({ type: 'toolCall', id: 'read-hello', name: 'read', arguments: { path: 'hello.txt' } });
      before.set(0, () => save(SECOND));
      await turn('first-turn');
      expect(requests).toHaveLength(2);
      expect(system(requests[0]!)).toContain('Environment revision 1');
      expect(told(requests[0]!)).toBe(0);
      expect(system(requests[1]!)).toBe(system(requests[0]!));
      expect(told(requests[1]!)).toBe(1);
      expect(requests[1]).toContain('  # How to work on Crumb & Co\\n+ Bake the menu with `bun run bake`.\\n- Bake the menu with `bun run build`.');
      await turn('second-turn');
      expect(requests).toHaveLength(3);
      expect(system(requests[2]!)).toBe(system(requests[0]!));
      expect(system(requests[2]!)).not.toContain('Environment revision 2');
      // Carried where it was added, not added again.
      expect(told(requests[2]!)).toBe(1);
      expect(await instructions(child)).toContain(`Project instructions (Environment revision 2):\n${SECOND}`);
    } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
  });
}, 30_000);

test('an unreadable repository leaves the project instructions and revision in place with a notice; once readable its section is added once and the project section keeps its bytes', async () => {
  const { projectId, workspaceId, save } = await project();
  await save(FIRST);
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`env-unread:${crypto.randomUUID()}`), async (instance, ctx) => {
    const repository = { readable: false };
    const load = async () => { if (!repository.readable) throw new Error('Repository not found: crumb-menu'); return REPOSITORY_TEXT; };
    const { runtime, requests, turn, reports } = await fixture(instance, ctx, { projectId, workspaceId }, load);
    /** The system sections a request showed, after replaying its system messages. */
    const sections = (request: string) => {
      const sent: { messages: Array<{ role: string; sections?: Record<string, string | null> }> } = JSON.parse(request);
      const shown: Record<string, string | null> = {};
      for (const message of sent.messages) if (message.role === 'system' && message.sections) Object.assign(shown, message.sections);
      return shown;
    };
    const NOTICE = 'could not be read: Repository not found: crumb-menu; they will be added when readable.';
    /** A turn whose repository read fails: the failed section is reported, and nothing else is. */
    const unreadTurn = async (requestId: string) => {
      await expect(turn(requestId)).rejects.toThrow('Runtime fixture reported errors');
      expect(reports.every(report => String(report).includes('Repository not found: crumb-menu'))).toBe(true);
      reports.length = 0;
    };
    try {
      await unreadTurn('unread-1');
      const first = sections(requests[0]!);
      expect(first['project-instructions']).toContain('You work for the user.');
      expect(first['project-instructions']).toContain(`Project instructions (Environment revision 1):\n${FIRST}`);
      expect(first['repository-instructions']).toBeUndefined();
      expect(requests[0]!.split(NOTICE)).toHaveLength(2);
      await unreadTurn('unread-2');
      // Told once per reason.
      expect(requests[1]!.split(NOTICE)).toHaveLength(2);

      repository.readable = true;
      await turn('readable-1');
      const readable = sections(requests[2]!);
      expect(readable['repository-instructions']).toContain(REPOSITORY_TEXT);
      expect(readable['project-instructions']).toBe(first['project-instructions']);
      await turn('readable-2');
      expect(sections(requests[3]!)).toEqual(readable);
      expect(requests[3]!.split('"repository-instructions"')).toHaveLength(2);
    } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
  });
}, 30_000);

test('a revision diff past 8 KiB points to the Environment page instead', () => {
  const diff = Array.from({ length: 200 }, (_, index) => `+ Step ${index}: ${'knead '.repeat(10)}`);
  const text = revisionAddendum(3, 4, diff);
  expect(text).toContain('read revision 4 on the project\'s Environment page');
  expect(text).not.toContain('Step 0');
  expect(revisionAddendum(3, 4, diff.slice(0, 10))).toContain('+ Step 9:');
});

test('a workspace of subfolder repositories is told its folders, then each repository\'s instructions', async () => {
  const repositories: ProjectRepository[] = [
    { id: 'origin', url: 'https://github.com/crumb-co/menu.git', path: 'menu', baseBranch: 'main' },
    { id: 'ledger', url: null, path: 'ledger', baseBranch: 'main' },
  ];
  const { projectId, workspaceId, save } = await project({ repositories, workspaceRepositories: [{ repoId: 'origin', path: 'menu' }, { repoId: 'ledger', path: 'ledger' }] });
  await save(FIRST);
  for (const id of [workspaceId, projectId]) {
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`env-layout:${crypto.randomUUID()}`), async (instance, ctx) => {
      const { runtime, root, child, instructions } = await fixture(instance, ctx, { projectId, workspaceId: id });
      try {
        for (const conversation of [String(root.id), child]) {
          const carried = await instructions(conversation);
          expect(carried).toContain(`Project instructions (Environment revision 1):\n${FIRST}`);
          expect(carried).toContain('Workspace layout: the workspace folder holds no repository itself; each repository is checked out in its own folder:\n- menu/: https://github.com/crumb-co/menu.git\n- ledger/: no origin\n\nRepository instructions');
          expect(carried).toContain(REPOSITORY_TEXT);
          expect(carried).not.toContain('is loaded');
          expect(carried).not.toContain('could not be read');
        }
      } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
    });
  }
});

const VARIANTS: EnvironmentVariants = { project: 'Project agent: keep the board tidy.', workspace: 'Workspace agents: run the tests before committing.', phases: { ship: 'Ship: check the release notes.', review: 'Review: read the whole diff.' } };
const PHASE_LINE = 'This workspace is in this phase now';

test('Base is followed by the section for the agent\'s kind: workspace agents and their subagents get the workspace one, the project agent and its subagents the project one', async () => {
  const { projectId, workspaceId, save } = await project();
  await save(FIRST, VARIANTS);
  for (const [id, own, other] of [[workspaceId, VARIANTS.workspace, VARIANTS.project], [projectId, VARIANTS.project, VARIANTS.workspace]] as const) {
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`env-kind:${crypto.randomUUID()}`), async (instance, ctx) => {
      const { runtime, root, child, instructions } = await fixture(instance, ctx, { projectId, workspaceId: id });
      try {
        for (const conversation of [String(root.id), child]) {
          const carried = await instructions(conversation);
          expect(carried).toContain(`Project instructions (Environment revision 1):\n${FIRST}\n\n${own}`);
          expect(carried).not.toContain(other);
        }
      } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
    });
  }
});

test('with no variants a subagent\'s instructions are exactly the revision\'s heading and Base, then the repository\'s', async () => {
  const { projectId, workspaceId, save } = await project();
  await save(FIRST);
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`env-plain:${crypto.randomUUID()}`), async (instance, ctx) => {
    const { runtime, child, instructions } = await fixture(instance, ctx, { projectId, workspaceId });
    try {
      // The project's section, up to the repository's: unchanged from before variants.
      expect((await instructions(child)).split('\n\nRepository instructions')[0]).toBe(`Project instructions (Environment revision 1):\n${FIRST}`);
    } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});

test('a workspace agent is told its phase with that phase\'s section on its first request, and again on the next request after each move', async () => {
  const { projectId, workspaceId, save } = await project();
  await save(FIRST, VARIANTS);
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`env-phase:${crypto.randomUUID()}`), async (instance, ctx) => {
    const { runtime, root, calls, requests, before, turn } = await fixture(instance, ctx, { projectId, workspaceId });
    const told = (request: string, phase: string) => request.split(`Phase: ${phase}. ${PHASE_LINE}`).length - 1;
    const move = (phase: 'plan' | 'review') => runtime.session(String(root.id), { type: 'setWorkspacePhase', phase });
    try {
      await runtime.harness.commit(async tx => { (await tx.doc(WorkspaceDoc)).phase = 'ship'; }, BACKGROUND_CONTEXT);
      // The workspace moves to Review while the turn's first request is answered; the turn's next tool round is told.
      calls.push({ type: 'toolCall', id: 'read-hello', name: 'read', arguments: { path: 'hello.txt' } });
      before.set(0, async () => { await move('review'); });
      await turn('phase-1');
      expect(told(requests[0]!, 'Ship')).toBe(1);
      expect(requests[0]).toContain(VARIANTS.phases?.ship);
      expect(told(requests[1]!, 'Review')).toBe(1);
      expect(requests[1]).toContain(VARIANTS.phases?.review);
      // A person moves it to Plan, which has no section: the short line and the plan-mode note still arrive.
      await move('plan');
      await turn('phase-2');
      expect(told(requests[2]!, 'Plan')).toBe(1);
      expect(requests[2]).toContain('This workspace is in plan mode');
      // Moving back to Review tells it again.
      await move('review');
      await turn('phase-3');
      expect(told(requests[3]!, 'Review')).toBe(2);
    } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
  });
}, 30_000);

test('the project agent is told no phase', async () => {
  const { projectId, save } = await project();
  await save(FIRST, VARIANTS);
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`env-phase-project:${crypto.randomUUID()}`), async (instance, ctx) => {
    const { runtime, requests, turn } = await fixture(instance, ctx, { projectId, workspaceId: projectId });
    try {
      await runtime.harness.commit(async tx => { (await tx.doc(WorkspaceDoc)).phase = 'ship'; }, BACKGROUND_CONTEXT);
      await turn('project-1');
      expect(requests[0]).not.toContain(PHASE_LINE);
      expect(requests[0]).not.toContain(VARIANTS.phases?.ship);
    } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
  });
});
