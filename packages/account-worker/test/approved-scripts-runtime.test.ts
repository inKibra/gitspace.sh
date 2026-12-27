// Approvals map V2: an agent submits an approved script through the `script` tool as the person its turn acts as, the
// decision reaches its conversation once as a message, and the version's Needs-you row is for exactly those who could
// approve it now.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { createModels, createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { Result } from 'better-result';
import { credentialProtocolBase64, signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { questionState, RuntimeGitCheckpointSchema, RuntimeIdentitySchema, scriptQuestionId } from '@gitspace/protocol-runtime';
import type { SecretRule } from '@gitspace/protocol/secret-rules';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { createWorkspaceRuntime, type WorkspaceRuntime, type WorkspaceRuntimeOptions } from '@gitspace/runtime-workspace-do';
import { WorkspaceDoc } from '@gitspace/runtime-core';
import { parse, stringify } from 'devalue';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createRuntimeServices } from '../src/runtime-services.js';
import { inferenceKey } from '../src/acting-person.js';
import { syncScriptAttention } from '../src/account-scripts-rpc.js';
import type { WorkspaceEnvironment } from '../src/space-environment.js';
import { actAs } from './principals.js';
import { browser, recoveryProof, type TestBrowser } from './fixtures/passkeys.js';

const unsupported = async (): Promise<never> => { throw new Error('Unexpected external operation'); };
type Caller = TestBrowser & { principalId: string };
async function caller(accountRole: 'owner' | 'admin' | 'member' = 'member'): Promise<Caller> {
  const from = await browser();
  if (accountRole === 'owner') return { ...from, principalId: env.ACCOUNT_ID };
  const principalId = `p-${accountRole}-${crypto.randomUUID()}`;
  await actAs(from.deviceId, principalId, accountRole);
  return { ...from, principalId };
}
async function call(from: TestBrowser, path: string, input: unknown, stepUp: string | null = null): Promise<unknown> {
  const body = stringify({ v: 1, path, input });
  const headers = new Headers({
    'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID,
    'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body) }),
  });
  if (stepUp) headers.set(STEP_UP_HEADER, stepUp);
  const text = await (await SELF.fetch(new Request(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', body, headers }))).text();
  const answer = z.object({ status: z.string(), value: z.unknown().optional() }).parse(parse(text));
  if (answer.status !== 'ok') throw new Error(`${path}: ${text}`);
  return answer.value;
}

const secrets = () => env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID);
const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
/** A project named Crumb plus a short id, with a workspace named Menu; `members` join with the given project roles. */
async function project(members: readonly (readonly [Caller, string])[] = []): Promise<{ projectId: string; workspaceId: string; name: string }> {
  const projectId = `project-${crypto.randomUUID()}`;
  const name = `Crumb ${projectId.slice(8, 16)}`;
  const workspaceId = `${projectId}-ws`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await index().put(await authority.setProjectLifecycle(created.revision, 'active'));
  await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: 'Menu', branch: 'menu', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  await index().putWorkspaceLocation(workspaceId, projectId);
  for (const [member, roleId] of members) await index().putProjectMember({ projectId, principalId: member.principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  await secrets().bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(5)) });
  return { projectId, workspaceId, name };
}
/** A project secret `name` whose rule gives it to `roles` in the project and to `accountRoles`. */
async function secret(projectId: string, name: string, roles: readonly string[], accountRoles: SecretRule['accountRoles'] = []): Promise<void> {
  await secrets().put({ projectId, name, value: `value-of-${name.toLowerCase()}`, updatedBy: env.ACCOUNT_ID });
  const rule: SecretRule = { accountRoles, projectRoles: [{ projectId, roles: [...roles] }], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false };
  await secrets().setRule({ target: { scope: 'project', projectId, name }, rule, roleIds: ['lead', 'engineer', 'designer', 'contributor', 'viewer'], updatedBy: env.ACCOUNT_ID });
}

/** A workspace runtime on the real services whose model answers at once and keeps every request. `turn(as)` runs one
 * turn acting as `as`; `script(as, args)` calls the script tool in that conversation as `as`. */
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
  runtime = await createWorkspaceRuntime({ ...services, onReport: error => { reports.push(error); }, storage: ctx.storage, identity: runtimeIdentity, code, initialCheckpoint: async () => checkpoint, models, model: { provider: 'fixture', modelId: 'fixture' }, lfs: { has: unsupported, get: unsupported, put: unsupported }, retainLfs: async () => {}, retainedRules: { loadRules: async () => [] }, editTool: () => 'edit', admitInference: async () => ({ provider: 'fixture', modelId: 'fixture' }), bindInferenceConversation: async () => undefined, refuseRequest: () => {}, session: { catalog: async () => ({ models: [], roles: [] }), reload: unsupported }, attachments: { seal: async value => value, open: async value => value, dispatch: unsupported }, waitUntil: value => ctx.waitUntil(value), schedule: async () => {} });
  await runtime.harness.commit(async tx => { (await tx.doc(WorkspaceDoc)).phase = 'code'; }, BACKGROUND_CONTEXT);
  const root = await runtime.harness.root(BACKGROUND_CONTEXT);
  const conversationId = String(root.id);
  const actAsIn = (as: string) => ctx.storage.put(inferenceKey('active', conversationId), { actor: { principalId: as, via: null, deviceId: null, turnId: `turn-${as}` } });
  let turns = 0;
  const turn = async (as: string) => {
    await actAsIn(as);
    await root.submit({ type: 'input', requestId: `turn-${++turns}`, content: 'Seed the database.' }, BACKGROUND_CONTEXT);
    await root.waitForIdle(withAbortSignal(AbortSignal.timeout(10000), BACKGROUND_CONTEXT));
    if (reports.length) throw new AggregateError(reports, 'Runtime fixture reported errors');
    return requests.at(-1) ?? '';
  };
  /** The script tool's answer, or the sentence it was refused with. */
  const script = async (as: string, args: Record<string, unknown>): Promise<string> => {
    await actAsIn(as);
    const id = crypto.randomUUID();
    try {
      const result = await services.tools.invoke({ tool: 'script', args: z.record(z.string(), z.json()).parse(args), conversationId, taskId: id, requestId: id, attemptId: id, replay: 'unsafe' });
      return result.content.map(item => item.type === 'text' ? item.text : '').join('');
    } catch (error) { return error instanceof Error ? error.message : String(error); }
  };
  /** Resolves once the main conversation has no turn running. */
  const idle = () => root.waitForIdle(withAbortSignal(AbortSignal.timeout(10000), BACKGROUND_CONTEXT));
  return { runtime, conversationId, turn, script, requests, idle };
}
/** How many times `text` is in a request (JSON-escaped, as sent). */
const count = (request: string, text: string) => request.split(JSON.stringify(text).slice(1, -1)).length - 1;
const Submitted = z.object({ scriptId: z.string(), n: z.number(), state: z.string(), approvers: z.array(z.string()) });
const submission = { method: 'submit', name: 'seed-staging-db', description: 'Seeds the staging database', body: 'psql "$DATABASE_URL" -c "call seed_menu()"', secrets: ['DATABASE_URL'], scope: 'project' };

describe('the script tool', () => {
  it('submits as the person the turn acts as, answering at once with who can approve; a resubmit replaces the pending version', async () => {
    const engineer = await caller();
    const place = await project([[engineer, 'engineer']]);
    await secret(place.projectId, 'DATABASE_URL', ['engineer'], ['admin']);
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`scripts:${crypto.randomUUID()}`), async (instance, ctx) => {
      const { runtime, script, conversationId } = await fixture(instance, ctx, place);
      try {
        const first = Submitted.parse(JSON.parse(await script(engineer.principalId, submission)));
        expect(first).toMatchObject({ n: 1, state: 'pending' });
        // The Owner decides for the project and may use the secret; the Engineer submitting can't decide it.
        expect(first.approvers.length).toBeGreaterThan(0);
        expect(first.approvers).not.toContain(engineer.principalId);
        expect((await secrets().script(first.scriptId))?.versions[0]).toMatchObject({
          n: 1, state: 'pending', submittedBy: engineer.principalId, submittedVia: 'agent in Menu', projectId: place.projectId, workspaceId: place.workspaceId, conversationId,
        });
        const again = Submitted.parse(JSON.parse(await script(engineer.principalId, { ...submission, body: 'psql "$DATABASE_URL" -c "call seed_menu_twice()"' })));
        expect(again).toMatchObject({ scriptId: first.scriptId, n: 1, state: 'pending' });
        expect((await secrets().script(first.scriptId))?.versions.map(version => version.body)).toEqual(['psql "$DATABASE_URL" -c "call seed_menu_twice()"']);
      } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
    });
  }, 30_000);

  it('waits under a question of the submitting conversation and links its approval page; deciding it closes the question and starts a turn that hears it, once', async () => {
    const engineer = await caller();
    const place = await project([[engineer, 'engineer']]);
    await secret(place.projectId, 'DATABASE_URL', ['engineer'], ['admin']);
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`scripts:${crypto.randomUUID()}`), async (instance, ctx) => {
      const { runtime, script, conversationId, requests, idle } = await fixture(instance, ctx, place);
      try {
        const submitted = z.object({ scriptId: z.string(), n: z.number(), approvalUrl: z.string() }).parse(JSON.parse(await script(engineer.principalId, submission)));
        expect(submitted.approvalUrl).toBe(new URL(`/approve/${submitted.scriptId}/1`, env.ACCOUNT_URL).href);
        const questionId = scriptQuestionId(submitted.scriptId, 1);
        const open = async () => (await runtime.snapshot()).questions.filter(question => questionState(question) === 'open').map(question => [question.id, question.kind, question.conversationId, question.script]);
        const waiting = [[questionId, 'script-approval', conversationId, { scriptId: submitted.scriptId, n: 1, name: 'seed-staging-db' }]];
        expect(await open()).toEqual(waiting);
        // The project agent reads it as a person's to decide.
        expect(await runtime.projectQuestions()).toMatchObject([{ id: questionId, kind: 'script-approval', answerable: false, why: expect.stringContaining('A person approves this') }]);
        // The pending version is replaced in place: it still waits under the one question.
        await script(engineer.principalId, { ...submission, body: 'psql "$DATABASE_URL" -c "call seed_menu_twice()"' });
        expect(await open()).toEqual(waiting);
        // An answer through the questions is refused: the version is decided on its card.
        await expect(runtime.answer({ ...RuntimeIdentitySchema.parse(place), questionId, answer: { approved: true, note: '' } }, { deviceId: 'device', canApprove: true, starter: null }))
          .rejects.toThrow('A script is approved, declined or sent back on its approval card');
        expect(await open()).toEqual(waiting);

        const before = requests.length;
        await runtime.scriptDecided({ scriptId: submitted.scriptId, n: 1, outcome: 'approved', text: 'seed-staging-db v1 was approved.', starter: null });
        await idle();
        expect(await open()).toEqual([]);
        expect(requests.length).toBe(before + 1);
        expect(count(requests.at(-1) ?? '', 'seed-staging-db v1 was approved.')).toBe(1);
        // A decision told again finds no open question: no second turn.
        await runtime.scriptDecided({ scriptId: submitted.scriptId, n: 1, outcome: 'approved', text: 'seed-staging-db v1 was approved.', starter: null });
        await idle();
        expect(requests.length).toBe(before + 1);
      } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
    });
  }, 30_000);

  it('an approval reaches the workspace whose conversation submitted the version: its question closes and a turn hears it, with who approved', async () => {
    const [engineer, owner] = await Promise.all([caller(), caller('owner')]);
    const place = await project([[engineer, 'engineer']]);
    await secret(place.projectId, 'DATABASE_URL', ['engineer'], ['admin']);
    // The workspace's own object, with the fixture's runtime as the one it has open.
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${place.workspaceId}`), async (instance, ctx) => {
      const { runtime, script, requests, idle } = await fixture(instance, ctx, place);
      await ctx.storage.put('runtime.identity', RuntimeIdentitySchema.parse(place));
      Reflect.set(instance, 'runtime', Promise.resolve(runtime));
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await script(engineer.principalId, submission)));
        const open = async () => (await runtime.snapshot()).questions.filter(question => questionState(question) === 'open').map(question => question.id);
        expect(await open()).toEqual([scriptQuestionId(scriptId, 1)]);
        const before = requests.length, decided = vi.spyOn(runtime, 'scriptDecided');
        const versionHash = (await secrets().script(scriptId))?.versions[0]?.versionHash ?? '';
        const approve = { scriptId, n: 1, versionHash, scope: 'project', revokeOld: true, projectId: place.projectId };
        const stepUp = procedureStepUp('scripts.approve', approve);
        if (!stepUp) throw new Error('scripts.approve takes a step-up');
        await call(owner, 'scripts.approve', approve, await recoveryProof(owner, stepUp.action));
        // The approval answers before the workspace is told.
        await vi.waitFor(async () => { expect(await open()).toEqual([]); }, { timeout: 10_000 });
        await vi.waitFor(() => { expect(requests.length).toBe(before + 1); }, { timeout: 10_000 });
        await idle();
        const heard = requests.at(-1) ?? '';
        expect(count(heard, 'seed-staging-db v1 was approved.')).toBe(1);
        expect(count(heard, `seed-staging-db v1 was approved for ${place.name} by `)).toBe(1);
        // The turn is the approver's, not the Engineer's whose turn submitted it.
        expect(decided.mock.calls.map(([input]) => input.starter)).toEqual([{ principalId: owner.principalId, via: null, deviceId: null }]);
        decided.mockRestore();
      } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
    });
  }, 60_000);

  it('refuses an invalid declaration with the script model’s sentence and saves nothing', async () => {
    const engineer = await caller();
    const place = await project([[engineer, 'engineer']]);
    await secret(place.projectId, 'DATABASE_URL', ['engineer']);
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`scripts:${crypto.randomUUID()}`), async (instance, ctx) => {
      const { runtime, script } = await fixture(instance, ctx, place);
      try {
        expect(await script(engineer.principalId, { ...submission, body: 'psql "$DATABASE_URL" -c "$TABLE_NAME"' }))
          .toContain('The script reads TABLE_NAME, which it declares as no secret, input or prompt');
        expect(await script(engineer.principalId, { ...submission, inputs: [{ name: 'TABLE_NAME', kind: 'pattern', pattern: '.*', example: 'menu' }] }))
          .toContain('The script is invalid at inputs[0]: TABLE_NAME’s pattern accepts free text');
        // A name that isn't UPPER_SNAKE_CASE is refused at its field, with the rule.
        expect(await script(engineer.principalId, { ...submission, inputs: [{ name: 'table_name', kind: 'enum', values: ['menu'] }] }))
          .toContain('The script is invalid at inputs[0].name: must be UPPER_SNAKE_CASE');
        expect(await script(engineer.principalId, { ...submission, prompts: [{ name: 'confirm_code', label: 'Confirm code', kind: 'code', answeredBy: 'holder' }] }))
          .toContain('The script is invalid at prompts[0].name: must be UPPER_SNAKE_CASE');
        expect((await secrets().scriptList({ projects: [place.projectId], principals: [] })).filter(entry => entry.scope === 'project' && entry.scopeId === place.projectId)).toEqual([]);
      } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
    });
  }, 30_000);

  it('tells the submitting conversation each decision once: an approval, then its revoke', async () => {
    const [engineer, owner] = await Promise.all([caller(), caller('owner')]);
    const place = await project([[engineer, 'engineer']]);
    await secret(place.projectId, 'DATABASE_URL', ['engineer'], ['admin']);
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`scripts:${crypto.randomUUID()}`), async (instance, ctx) => {
      const { runtime, script, turn } = await fixture(instance, ctx, place);
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await script(engineer.principalId, submission)));
        expect(count(await turn(engineer.principalId), 'seed-staging-db v1 was')).toBe(0);
        const versionHash = (await secrets().script(scriptId))?.versions[0]?.versionHash ?? '';
        const approve = { scriptId, n: 1, versionHash, scope: 'project', revokeOld: true, projectId: place.projectId };
        const stepUp = procedureStepUp('scripts.approve', approve);
        if (!stepUp) throw new Error('scripts.approve takes a step-up');
        await call(owner, 'scripts.approve', approve, await recoveryProof(owner, stepUp.action));
        const told = await turn(engineer.principalId);
        expect(count(told, `seed-staging-db v1 was approved for ${place.name} by `)).toBe(1);
        expect(count(await turn(engineer.principalId), `seed-staging-db v1 was approved for ${place.name} by `)).toBe(1);
        const revoke = { scriptId, scope: 'project', projectId: place.projectId, reason: 'Rotating the database' };
        const revokeUp = procedureStepUp('scripts.revoke', revoke);
        if (!revokeUp) throw new Error('scripts.revoke takes a step-up');
        await call(owner, 'scripts.revoke', revoke, await recoveryProof(owner, revokeUp.action));
        const revoked = await turn(engineer.principalId);
        expect(count(revoked, 'seed-staging-db v1 was revoked by ')).toBe(1);
        expect(count(revoked, ': Rotating the database.')).toBe(1);
        expect(count(await turn(engineer.principalId), 'seed-staging-db v1 was revoked by ')).toBe(1);
      } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
    });
  }, 60_000);

  it('tells the submitting conversation a request for changes, with its note', async () => {
    const [engineer, owner] = await Promise.all([caller(), caller('owner')]);
    const place = await project([[engineer, 'engineer']]);
    await secret(place.projectId, 'DATABASE_URL', ['engineer'], ['admin']);
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`scripts:${crypto.randomUUID()}`), async (instance, ctx) => {
      const { runtime, script, turn } = await fixture(instance, ctx, place);
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await script(engineer.principalId, submission)));
        await call(owner, 'scripts.requestChanges', { scriptId, n: 1, scope: 'project', projectId: place.projectId, note: 'Seed only the menu table' });
        expect(count(await turn(engineer.principalId), 'asked for changes to seed-staging-db v1: Seed only the menu table.')).toBe(1);
      } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
    });
  }, 30_000);

  it('tells a decision only to the workspace whose conversation submitted it, though every workspace’s main conversation has the same id', async () => {
    const [engineer, owner] = await Promise.all([caller(), caller('owner')]);
    const place = await project([[engineer, 'engineer']]);
    await secret(place.projectId, 'DATABASE_URL', ['engineer'], ['admin']);
    const other = { projectId: place.projectId, workspaceId: `${place.projectId}-ws2` };
    await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${place.projectId}`).putWorkspace({ id: other.workspaceId, projectId: place.projectId, kind: 'worktree', name: 'Oven', branch: 'oven', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await index().putWorkspaceLocation(other.workspaceId, place.projectId);
    // One workspace object at a time: an object's storage is unreachable from inside another's.
    const submitted = await runInDurableObject(env.SPACE_AUTHORITY.getByName(`scripts:${crypto.randomUUID()}`), async (instance, ctx) => {
      const submitter = await fixture(instance, ctx, place);
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await submitter.script(engineer.principalId, submission)));
        const versionHash = (await secrets().script(scriptId))?.versions[0]?.versionHash ?? '';
        const approve = { scriptId, n: 1, versionHash, scope: 'project', revokeOld: true, projectId: place.projectId };
        const stepUp = procedureStepUp('scripts.approve', approve);
        if (!stepUp) throw new Error('scripts.approve takes a step-up');
        await call(owner, 'scripts.approve', approve, await recoveryProof(owner, stepUp.action));
        expect(count(await submitter.turn(engineer.principalId), 'seed-staging-db v1 was approved')).toBe(1);
        return { scriptId, conversationId: submitter.conversationId };
      } finally { await submitter.runtime.harness.close(BACKGROUND_CONTEXT); }
    });
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`scripts:${crypto.randomUUID()}`), async (instance, ctx) => {
      const bystander = await fixture(instance, ctx, other);
      try {
        expect(bystander.conversationId).toBe(submitted.conversationId);
        // The other workspace's agent submits the next version of the same script, from its own conversation `1`.
        expect(Submitted.parse(JSON.parse(await bystander.script(engineer.principalId, { ...submission, body: 'psql "$DATABASE_URL" -c "call seed_ovens()"' })))).toMatchObject({ scriptId: submitted.scriptId, n: 2 });
        expect(count(await bystander.turn(engineer.principalId), 'seed-staging-db v1 was approved')).toBe(0);
      } finally { await bystander.runtime.harness.close(BACKGROUND_CONTEXT); }
    });
  }, 60_000);

  it('names a bot’s sponsor as the approver of its script using only the bot’s own secret, and raises the row for them alone', async () => {
    const [owner, sponsor] = await Promise.all([caller('owner'), caller('admin')]);
    const place = await project();
    const input = { name: 'Oven bot', handle: `o${crypto.randomUUID().slice(0, 8)}-bot`, description: 'Calibrates ovens', sponsorId: sponsor.principalId, projects: [] };
    const stepUp = procedureStepUp('bots.create', input);
    if (!stepUp) throw new Error('bots.create takes a step-up');
    const bot = z.object({ principalId: z.string() }).parse(await call(owner, 'bots.create', input, await recoveryProof(owner, stepUp.action))).principalId;
    await index().putProjectMember({ projectId: place.projectId, principalId: bot, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    await secrets().putBotSecret({ bot, name: 'OVEN_API_TOKEN', description: 'The oven’s API', value: 'bot-own-value', updatedBy: sponsor.principalId });
    await secrets().setBotSecretRule({ bot, name: 'OVEN_API_TOKEN', rule: { accountRoles: [], projectRoles: [], whileHolding: false, delivery: { kind: 'sponsor' }, shellForbidden: false }, updatedBy: sponsor.principalId });
    const sponsorName = (await env.CREDENTIALS.getByName(env.ACCOUNT_ID).teamPeople()).find(person => person.principalId === sponsor.principalId);
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`scripts:${crypto.randomUUID()}`), async (instance, ctx) => {
      const { runtime, script } = await fixture(instance, ctx, place);
      try {
        const submitted = Submitted.parse(JSON.parse(await script(bot, { ...submission, name: 'oven-calibrate', body: 'curl -H "$OVEN_API_TOKEN" oven.local', secrets: ['OVEN_API_TOKEN'] })));
        expect(submitted.approvers).toEqual([sponsorName?.displayName ?? sponsorName?.email ?? sponsor.principalId]);
        expect(await rowsOf(sponsor, submitted.scriptId)).toEqual([{ scriptId: submitted.scriptId, forwarded: false, refusal: null }]);
        expect(await rowsOf(owner, submitted.scriptId)).toEqual([]);
      } finally { await runtime.harness.close(BACKGROUND_CONTEXT); }
    });
  }, 30_000);
});

const ScriptRows = z.object({ items: z.array(z.object({ kind: z.string(), projectId: z.string().optional(), script: z.object({ scriptId: z.string(), forwarded: z.boolean(), refusal: z.string().nullable() }).optional() })) });
/** The script rows `person` sees for `scriptId`. */
async function rowsOf(person: Caller, scriptId: string) {
  return ScriptRows.parse(await call(person, 'needsYou.list', {})).items.flatMap(item => item.kind === 'script' && item.script?.scriptId === scriptId ? [item.script] : []);
}
/** A version submitted in `place` and its row raised, as the script tool does. */
async function requested(place: { projectId: string; workspaceId: string }, scope: 'personal' | 'project', submittedBy: string): Promise<string> {
  const { scriptId } = await secrets().submitScript({
    name: `seed-${crypto.randomUUID().slice(0, 8)}`, description: 'Seeds the staging database', scope, submittedBy, submittedVia: 'agent in Menu',
    declaration: { body: 'psql "$DATABASE_URL" -c "call seed_menu()"', manifest: { secrets: ['DATABASE_URL'], inputs: [], prompts: [], network: [], profile: null } },
    projectId: place.projectId, projectName: 'Crumb', workspaceId: place.workspaceId, conversationId: null,
  });
  const script = await secrets().script(scriptId);
  if (script === null) throw new Error('No script');
  await syncScriptAttention(env, env.ACCOUNT_ID, script, submittedBy, 'replaced');
  return scriptId;
}

describe('Needs you for a script', () => {
  it('shows a project request to exactly those who could approve it: not a Lead or Designer the secret refuses, but an outside Admin it allows', async () => {
    const [lead, designer, engineer, admin] = await Promise.all([caller(), caller(), caller(), caller('admin')]);
    const place = await project([[lead, 'lead'], [designer, 'designer'], [engineer, 'engineer']]);
    await secret(place.projectId, 'DATABASE_URL', ['engineer', 'designer'], ['admin']);
    const scriptId = await requested(place, 'project', engineer.principalId);
    expect(await rowsOf(admin, scriptId)).toEqual([{ scriptId, forwarded: false, refusal: null }]);
    expect(await rowsOf(lead, scriptId)).toEqual([]);
    // The Designer may use the secret but can't decide for the project; the Engineer neither.
    expect(await rowsOf(designer, scriptId)).toEqual([]);
    expect(await rowsOf(engineer, scriptId)).toEqual([]);
    // The Lead, whom the secret refuses, forwards it to the Admin, who then sees it as forwarded.
    await call(lead, 'scripts.forward', { scriptId, n: 1, scope: 'project', projectId: place.projectId, to: [admin.principalId] });
    expect(await rowsOf(admin, scriptId)).toEqual([{ scriptId, forwarded: true, refusal: null }]);
    expect(await rowsOf(lead, scriptId)).toEqual([]);
  }, 30_000);

  it('shows a For-me request to the workspace’s holder at read time, and not to a holder the secret refuses', async () => {
    const [designer, engineer] = await Promise.all([caller(), caller()]);
    const place = await project([[designer, 'designer'], [engineer, 'engineer']]);
    await secret(place.projectId, 'DATABASE_URL', ['engineer']);
    await index().claimHandle({ workspaceId: place.workspaceId, principalId: designer.principalId, via: 'claim' });
    const scriptId = await requested(place, 'personal', designer.principalId);
    // The Designer holds the workspace but is missing the secret: their row says so, and offers whom to ask.
    expect(await rowsOf(designer, scriptId)).toEqual([{ scriptId, forwarded: false, refusal: expect.stringContaining('can’t approve a script that uses it') }]);
    expect(await rowsOf(engineer, scriptId)).toEqual([]);
    // A new holder whom the secret allows sees it, without the row being raised again.
    await index().releaseHandle({ workspaceId: place.workspaceId, principalId: designer.principalId });
    await index().claimHandle({ workspaceId: place.workspaceId, principalId: engineer.principalId, via: 'claim' });
    expect(await rowsOf(engineer, scriptId)).toEqual([{ scriptId, forwarded: false, refusal: null }]);
  }, 30_000);

  it('resolves the row when the version is decided', async () => {
    const [engineer, owner] = await Promise.all([caller(), caller('owner')]);
    const place = await project([[engineer, 'engineer']]);
    await secret(place.projectId, 'DATABASE_URL', ['engineer'], ['admin']);
    const scriptId = await requested(place, 'project', engineer.principalId);
    expect(await rowsOf(owner, scriptId)).toHaveLength(1);
    await call(owner, 'scripts.decline', { scriptId, n: 1, scope: 'project', projectId: place.projectId, reason: 'Use the fixtures instead' });
    expect(await rowsOf(owner, scriptId)).toEqual([]);
  }, 30_000);

  it('names the versions whose rows closed, each once', async () => {
    const engineer = await caller();
    const place = await project([[engineer, 'engineer']]);
    await secret(place.projectId, 'DATABASE_URL', ['engineer'], ['admin']);
    const scriptId = await requested(place, 'project', engineer.principalId);
    const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
    const resolve = (pending: number[]) => vault.resolveScriptApprovals({ scriptId, pending, by: env.ACCOUNT_ID, resolution: 'declined' });
    // A version still pending keeps its row.
    expect(await resolve([1])).toEqual([]);
    expect(await resolve([])).toEqual([1]);
    expect(await resolve([])).toEqual([]);
  }, 30_000);
});
