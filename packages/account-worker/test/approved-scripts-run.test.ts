// Approvals map V5: an agent runs an approved script by name through the `script` tool. The account resolves it,
// checks its inputs and the machine, records the run and sends the approved body with no secret in it; the machine's
// pull of the run's secrets is checked again (version still approved, script visible, each secret's rule for the run's
// person); the run ends with the machine's exit code and is audited, and `scripts.get` shows it.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { createModels, createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { Result } from 'better-result';
import { credentialProtocolBase64, signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { RuntimeAttachInputSchema, RuntimeGitCheckpointSchema, RuntimeIdentitySchema, RuntimeScriptDispatchArgumentsSchema, RuntimeToolDispatchSchema, type RuntimeToolDispatch } from '@gitspace/protocol-runtime';
import { scriptFileHash } from '@gitspace/protocol/script-files';
import type { SecretRule } from '@gitspace/protocol/secret-rules';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { AttachmentStore, createWorkspaceRuntime, type WorkspaceRuntime, type WorkspaceRuntimeOptions } from '@gitspace/runtime-workspace-do';
import { WorkspaceDoc } from '@gitspace/runtime-core';
import { parse, stringify } from 'devalue';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createRuntimeServices } from '../src/runtime-services.js';
import { discoveryAskerKey, inferenceKey } from '../src/acting-person.js';
import { deliverScriptRunSecrets } from '../src/secret-delivery.js';
import { automationValue } from '../src/project-automations.js';
import type { WorkspaceEnvironment } from '../src/space-environment.js';
import { actAs } from './principals.js';
import { browser, recoveryProof, type TestBrowser } from './fixtures/passkeys.js';

const unsupported = async (): Promise<never> => { throw new Error('Unexpected external operation'); };
type Caller = TestBrowser & { principalId: string };
async function caller(accountRole: 'owner' | 'member' = 'member'): Promise<Caller> {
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
/** A project secret `name` whose rule gives it to `roles` in the project and to `accountRoles`; its value is returned. */
async function secret(projectId: string, name: string, roles: readonly string[], accountRoles: SecretRule['accountRoles'] = []): Promise<string> {
  const value = `value-of-${name.toLowerCase()}-${crypto.randomUUID()}`;
  await secrets().put({ projectId, name, value, updatedBy: env.ACCOUNT_ID });
  const rule: SecretRule = { accountRoles, projectRoles: [{ projectId, roles: [...roles] }], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false };
  await secrets().setRule({ target: { scope: 'project', projectId, name }, rule, roleIds: ['lead', 'engineer', 'designer', 'contributor', 'viewer'], updatedBy: env.ACCOUNT_ID });
  return value;
}

/** What the fake machine did with one `script` dispatch: the values its pull delivered, or why the pull was refused. */
type Pull = { readonly dispatch: RuntimeToolDispatch; readonly values: Record<string, string> | null; readonly refusal: string | null };

/** A workspace runtime on the real services whose machine is a fake: for a `script` dispatch it pulls the run's secrets
 * through the account (`deliverScriptRunSecrets`, after `beforePull`) and answers exit code 0 naming what it received,
 * or fails with the pull's refusal. `machine(capabilities)` attaches it ready, reporting those features. `script(as,
 * args)` calls the script tool acting as `as` (`null`: no person), answering its text or the error it failed with. `files`:
 * what the workspace's working copy holds. */
async function fixture(environment: WorkspaceEnvironment, ctx: DurableObjectState, identity: { projectId: string; workspaceId: string }, files: Readonly<Record<string, string>> = {}) {
  const checkpoint = RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/checkpoints', headCommit: 'a'.repeat(40), branch: 'main', indexCommit: 'b'.repeat(40), trackedWorktreeCommit: 'c'.repeat(40), worktreeCommit: 'c'.repeat(40), indexTree: 'd'.repeat(40), worktreeTree: 'e'.repeat(40) });
  const code: WorkspaceRuntimeOptions['code'] = {
    readFile: async (_repository, _commit, path) => files[path] === undefined ? null : new Blob([files[path]]), listSnapshotPaths: async () => Object.keys(files), changedSnapshotPaths: async () => [],
    reader: () => ({ readTree: async () => null, readBlob: async () => null, close: async () => {} }),
    mergeSnapshot: unsupported, async writeSnapshot() { return Result.ok(checkpoint); },
  };
  let runtime: WorkspaceRuntime | undefined;
  const runtimeIdentity = RuntimeIdentitySchema.parse(identity);
  const services = createRuntimeServices({ ctx, env, identity: runtimeIdentity, environment, images: { store: async image => image, load: async image => image }, runtime: () => { if (!runtime) throw new Error('Runtime not initialized'); return runtime; }, schedule: async () => {}, model: unsupported, generateImage: unsupported, webSearch: unsupported, decide: unsupported, judge: unsupported, profileId: async () => 'conversation-profile', instructionLoader: { read: unsupported, loadInstructions: async () => '', rootFileChanges: async () => [], directory: unsupported }, requestAttachment: unsupported, documentMarkdown: async () => null });
  const reports: unknown[] = [];
  const models = createModels();
  /** `beforePull`: what happens on the fake machine before it pulls a run's secrets. `duringTurn`: what happens while a
   * turn's model request is open, before it answers. */
  const hooks = { beforePull: async (): Promise<void> => {}, duringTurn: async (): Promise<void> => {} };
  const stream = () => {
    const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'Complete.' }], api: 'fixture', provider: 'fixture', model: 'fixture', stopReason: 'stop', timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const events = createAssistantMessageEventStream();
    void hooks.duringTurn().finally(() => {
      events.push({ type: 'done', reason: 'stop', message });
      events.end(message);
    });
    return events;
  };
  models.setProvider({ id: 'fixture', name: 'Fixture', auth: { apiKey: { name: 'Fixture', resolve: async () => ({ auth: { apiKey: 'fixture' } }) } }, getModels: () => [{ id: 'fixture', name: 'Fixture', provider: 'fixture', api: 'fixture', baseUrl: 'https://fixture.invalid', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: false, contextWindow: 200000, maxTokens: 1024 }], stream, streamSimple: stream });
  const pulls: Pull[] = [];
  const answer = async (dispatch: RuntimeToolDispatch) => {
    const args = RuntimeScriptDispatchArgumentsSchema.parse(dispatch.args);
    await hooks.beforePull();
    try {
      const values = await deliverScriptRunSecrets(env, env.ACCOUNT_ID, { runId: args.runId, principalId: dispatch.principal?.principalId ?? null, machineId: dispatch.machineId, machineOwner: null, projectId: dispatch.projectId, workspaceId: dispatch.workspaceId, attemptId: dispatch.attemptId });
      pulls.push({ dispatch, values, refusal: null });
      return { status: 'completed', content: [{ type: 'text', text: `Ran ${args.name} v${args.n}\nExit code: 0\nreceived ${Object.keys(values).join(',') || 'nothing'}` }] };
    } catch (error) {
      const refusal = error instanceof Error ? error.message : String(error);
      pulls.push({ dispatch, values: null, refusal });
      return { status: 'failed', content: [], error: { code: 'SCRIPT_REFUSED', message: refusal } };
    }
  };
  const attachments: WorkspaceRuntimeOptions['attachments'] = {
    seal: async value => value, open: async value => value,
    dispatch: async ({ body }) => {
      const dispatch = RuntimeToolDispatchSchema.parse(JSON.parse(body));
      return Response.json({ requestId: dispatch.requestId, attemptId: dispatch.attemptId, ...await answer(dispatch) });
    },
  };
  runtime = await createWorkspaceRuntime({ ...services, onReport: error => { reports.push(error); }, storage: ctx.storage, identity: runtimeIdentity, code, initialCheckpoint: async () => checkpoint, models, model: { provider: 'fixture', modelId: 'fixture' }, lfs: { has: unsupported, get: unsupported, put: unsupported }, retainLfs: async () => {}, retainedRules: { loadRules: async () => [] }, editTool: () => 'edit', admitInference: unsupported, bindInferenceConversation: async () => undefined, refuseRequest: () => {}, session: { catalog: async () => ({ models: [], roles: [] }), reload: unsupported }, attachments, waitUntil: value => ctx.waitUntil(value), schedule: async () => {} });
  await runtime.harness.commit(async tx => { (await tx.doc(WorkspaceDoc)).phase = 'code'; }, BACKGROUND_CONTEXT);
  const root = await runtime.harness.root(BACKGROUND_CONTEXT);
  const conversationId = String(root.id);
  const machine = async (capabilities: string[]) => {
    const stored = ctx.storage.sql.exec<{ id: string; record: string }>('SELECT id, record FROM runtime_attachments').toArray()[0];
    if (stored) {
      ctx.storage.sql.exec('UPDATE runtime_attachments SET record = ? WHERE id = ?', JSON.stringify({ ...z.looseObject({}).parse(JSON.parse(stored.record)), capabilities }), stored.id);
      return;
    }
    const { attachment } = await new AttachmentStore(ctx.storage, attachments).attach(RuntimeAttachInputSchema.parse({ ...identity, machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, capabilities }), true);
    ctx.storage.sql.exec('UPDATE runtime_attachments SET record = ? WHERE id = ?', JSON.stringify({ ...attachment, state: 'ready' }), attachment.attachmentId);
  };
  const script = async (as: string | null, args: Record<string, unknown>): Promise<string> => {
    if (as === null) await ctx.storage.delete(inferenceKey('active', conversationId));
    else await ctx.storage.put(inferenceKey('active', conversationId), { actor: { principalId: as, via: null, deviceId: null, turnId: `turn-${as}` } });
    const id = crypto.randomUUID();
    try {
      const result = await services.tools.invoke({ tool: 'script', args: z.record(z.string(), z.json()).parse(args), conversationId, taskId: id, requestId: id, attemptId: id, replay: 'unsafe' });
      const text = result.content.map(item => item.type === 'text' ? item.text : '').join('');
      return result.status === 'failed' ? result.error.message : text;
    } catch (error) { return error instanceof Error ? error.message : String(error); }
  };
  /** Runs automation run `runId`'s turn in this workspace (`automation:<runId>`, its watch marked started, as
   * `submitAutomationTurn` and the turn's hooks record it), calling `during` while it runs. */
  const automationTurn = async (runId: string, during: () => Promise<void>) => {
    const requestId = `automation:${runId}`;
    ctx.storage.sql.exec('INSERT OR REPLACE INTO workspace_automation_turns(request_id, started) VALUES (?, 1)', requestId);
    hooks.duringTurn = during;
    try {
      await root.submit({ type: 'input', requestId, content: 'Seed the database.' }, BACKGROUND_CONTEXT);
      await root.waitForIdle(withAbortSignal(AbortSignal.timeout(20_000), BACKGROUND_CONTEXT));
    } finally {
      hooks.duringTurn = async () => {};
      ctx.storage.sql.exec('DELETE FROM workspace_automation_turns WHERE request_id = ?', requestId);
    }
  };
  const close = async () => {
    await runtime?.harness.close(BACKGROUND_CONTEXT);
    if (reports.length) throw new AggregateError(reports, 'Runtime fixture reported errors');
  };
  /** What a button in an app that runs a script answers, pressed by `by` (`SpaceAuthorityDO.runtimeRunScript`). */
  const pressed = async (by: string, args: { name: string; inputs: Record<string, string> }): Promise<string> => {
    const requestId = `app-run:${crypto.randomUUID()}`;
    await ctx.storage.put(discoveryAskerKey(requestId), by);
    const result = await runtime?.manage({ tool: 'script', requestId, args: { method: 'run', ...args } }).catch((error: Error) => ({ status: 'failed' as const, content: [], error: { message: error.message } }));
    return result?.status === 'failed' ? result.error.message : (result?.content ?? []).map(item => item.type === 'text' ? item.text : '').join('');
  };
  return { machine, script, pressed, pulls, hooks, automationTurn, close, conversationId };
}

const Submitted = z.object({ scriptId: z.string(), n: z.number() });
const seed = { method: 'submit', name: 'seed-staging-db', description: 'Seeds the staging database', body: 'psql "$DATABASE_URL" -v target="$TARGET" -c "call seed_menu()"', secrets: ['DATABASE_URL'], inputs: [{ name: 'TARGET', kind: 'enum', values: ['staging', 'preview'] }], scope: 'project' };
/** Approves version `n` of `scriptId` as `by` for `scope` (with `projectId` for a project), with their passkey, once they
 * opened every file it runs. */
async function approve(by: Caller, scriptId: string, n: number, scope: 'project' | 'personal', projectId?: string): Promise<void> {
  const versionHash = (await secrets().script(scriptId))?.versions.find(version => version.n === n)?.versionHash ?? '';
  const input = { scriptId, n, versionHash, scope, revokeOld: true, ...(projectId === undefined ? {} : { projectId }) };
  for (const file of await secrets().scriptFiles(scriptId, n) ?? []) await call(by, 'scripts.openFile', { scriptId, n, path: file.path });
  const stepUp = procedureStepUp('scripts.approve', input);
  if (!stepUp) throw new Error('scripts.approve takes a step-up');
  await call(by, 'scripts.approve', input, await recoveryProof(by, stepUp.action));
}
const room = () => env.SPACE_AUTHORITY.getByName(`script-runs:${crypto.randomUUID()}`);

describe('script run', () => {
  it('runs an approved project script as the turn’s person: no secret in the dispatch, the pull delivers it with one secret.use, the run is recorded, audited and shown by scripts.get', async () => {
    const [engineer, owner] = await Promise.all([caller(), caller('owner')]);
    const place = await project([[engineer, 'engineer']]);
    const value = await secret(place.projectId, 'DATABASE_URL', ['engineer'], ['admin']);
    const from = new Date().toISOString();
    await runInDurableObject(room(), async (instance, ctx) => {
      const f = await fixture(instance, ctx, place);
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await f.script(engineer.principalId, seed)));
        await approve(owner, scriptId, 1, 'project', place.projectId);
        await f.machine(['approved-scripts']);
        const ran = await f.script(engineer.principalId, { method: 'run', name: 'seed-staging-db', inputs: { TARGET: 'staging' } });
        expect(ran).toBe('Ran seed-staging-db v1\nExit code: 0\nreceived DATABASE_URL');
        const [pull] = f.pulls;
        expect(pull?.values).toEqual({ DATABASE_URL: value });
        // The dispatch the workspace keeps names the run's person and its typed inputs, never a secret's value.
        expect(pull?.dispatch.principal?.principalId).toBe(engineer.principalId);
        expect(pull?.dispatch.args).toMatchObject({ name: 'seed-staging-db', n: 1, inputs: { TARGET: 'staging' } });
        expect(JSON.stringify(pull?.dispatch)).not.toContain(value);
        expect(await secrets().scriptRuns(scriptId, 10, null)).toEqual([expect.objectContaining({
          scriptId, n: 1, projectId: place.projectId, workspaceId: place.workspaceId, principalId: engineer.principalId, machineId: 'machine', inputs: { TARGET: 'staging' }, state: 'ended', exitCode: 0,
        })]);
        const detail = z.object({ runs: z.array(z.unknown()) }).parse(await call(owner, 'scripts.get', { scriptId }));
        expect(detail.runs).toEqual([expect.objectContaining({ n: 1, by: { principalId: engineer.principalId, name: expect.any(String) }, workspace: { id: place.workspaceId, name: 'Menu' }, state: 'ended', exitCode: 0 })]);
      } finally { await f.close(); }
    });
    await env.CREDENTIALS.getByName(env.ACCOUNT_ID).forwardAudit();
    const { rows } = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 100 });
    const mine = rows.filter(row => row.projectId === place.projectId);
    expect(mine.filter(row => row.action === 'secret.use').map(row => ({ actor: row.actor, detail: row.detail }))).toEqual([
      { actor: engineer.principalId, detail: { name: 'DATABASE_URL', scope: 'project', channel: 'script', script: 'seed-staging-db' } },
    ]);
    expect(mine.filter(row => row.action === 'script.run').map(row => ({ actor: row.actor, detail: row.detail }))).toEqual([
      { actor: engineer.principalId, detail: expect.objectContaining({ script: 'seed-staging-db', n: '1', machine: 'machine', inputs: ['TARGET=staging'], exit: '0' }) },
    ]);
  }, 60_000);

  it('runs from a button in an app, outside any turn, as whoever pressed it', async () => {
    const [engineer, owner, contributor] = await Promise.all([caller(), caller('owner'), caller()]);
    const place = await project([[engineer, 'engineer'], [contributor, 'contributor']]);
    const value = await secret(place.projectId, 'DATABASE_URL', ['engineer'], ['admin']);
    await runInDurableObject(room(), async (instance, ctx) => {
      const f = await fixture(instance, ctx, place);
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await f.script(engineer.principalId, seed)));
        await approve(owner, scriptId, 1, 'project', place.projectId);
        await f.machine(['approved-scripts']);
        // Somebody else's turn is the conversation's: the button is not theirs.
        await ctx.storage.put(inferenceKey('active', f.conversationId), { actor: { principalId: contributor.principalId, via: null, deviceId: null, turnId: 'turn' } });
        expect(await f.pressed(engineer.principalId, { name: 'seed-staging-db', inputs: { TARGET: 'staging' } })).toBe('Ran seed-staging-db v1\nExit code: 0\nreceived DATABASE_URL');
        expect(f.pulls[0]?.values).toEqual({ DATABASE_URL: value });
        expect(await secrets().scriptRuns(scriptId, 10, null)).toEqual([expect.objectContaining({ principalId: engineer.principalId, state: 'ended', exitCode: 0 })]);
        expect(await f.pressed(engineer.principalId, { name: 'seed-staging-db', inputs: { TARGET: 'nowhere' } })).toContain('TARGET');
      } finally { await f.close(); }
    });
  }, 60_000);

  it('gives a Contributor’s run a new project secret, and a team one turned on in their project, with no rule changed', async () => {
    const [contributor, owner] = await Promise.all([caller(), caller('owner')]);
    const place = await project([[contributor, 'contributor']]);
    const shared = `SHARED_${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    await call(owner, 'secrets.put', { projectId: place.projectId, name: 'DATABASE_URL', value: 'project-value' });
    await call(owner, 'secrets.account.put', { name: shared, value: 'team-value' });
    await call(owner, 'secrets.account.grant', { name: shared, projectId: place.projectId, projectSpaceEnabled: true, workspacesEnabled: true });
    await runInDurableObject(room(), async (instance, ctx) => {
      const f = await fixture(instance, ctx, place);
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await f.script(contributor.principalId, { ...seed, body: `${seed.body} -v key="$${shared}"`, secrets: ['DATABASE_URL', shared] })));
        await approve(owner, scriptId, 1, 'project', place.projectId);
        await f.machine(['approved-scripts']);
        expect(await f.script(contributor.principalId, { method: 'run', name: 'seed-staging-db', inputs: { TARGET: 'staging' } })).toContain('Exit code: 0');
        expect(f.pulls.map(pull => pull.values)).toEqual([{ DATABASE_URL: 'project-value', [shared]: 'team-value' }]);
      } finally { await f.close(); }
    });
  }, 60_000);

  it('asks a Contributor, and a custom role that may hold a workspace, for their own value and gives it to their script; asks no Viewer', async () => {
    const [contributor, viewer, tester, poster, owner] = await Promise.all([caller(), caller(), caller(), caller(), caller('owner')]);
    const custom = async (allowed: string[]) => (await index().createProjectRole({ name: `Oven ${crypto.randomUUID()}`, description: 'Bakes', allowed })).roleId;
    const place = await project([[contributor, 'contributor'], [viewer, 'viewer'], [tester, await custom(['workspace.claim'])], [poster, await custom(['chatter.post'])]]);
    const ask = { projectId: place.projectId, name: 'DATABASE_URL' };
    await call(owner, 'secrets.asks.set', { ...ask, description: 'Your own staging database' });
    const Asked = z.array(z.object({ name: z.string(), wanted: z.boolean() }));
    const wanted = async (from: Caller) => Asked.parse(await call(from, 'secrets.personal.asked', {})).filter(entry => entry.wanted).map(entry => entry.name);
    expect(await Promise.all([contributor, tester, viewer, poster].map(wanted))).toEqual([['DATABASE_URL'], ['DATABASE_URL'], [], []]);
    await call(contributor, 'secrets.personal.set', { ...ask, value: 'contributor-value' });
    expect(await wanted(contributor)).toEqual(['DATABASE_URL']);
    await index().claimHandle({ workspaceId: place.workspaceId, principalId: contributor.principalId, via: 'claim' });
    await runInDurableObject(room(), async (instance, ctx) => {
      const f = await fixture(instance, ctx, place);
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await f.script(contributor.principalId, seed)));
        await approve(owner, scriptId, 1, 'project', place.projectId);
        await f.machine(['approved-scripts']);
        expect(await f.script(contributor.principalId, { method: 'run', name: 'seed-staging-db', inputs: { TARGET: 'staging' } })).toContain('Exit code: 0');
        expect(f.pulls.map(pull => pull.values)).toEqual([{ DATABASE_URL: 'contributor-value' }]);
      } finally { await f.close(); }
    });
  }, 60_000);

  it('refuses before anything is sent: a machine from before approved scripts, with the update message, and an input off its declared type', async () => {
    const [engineer, owner] = await Promise.all([caller(), caller('owner')]);
    const place = await project([[engineer, 'engineer']]);
    await secret(place.projectId, 'DATABASE_URL', ['engineer'], ['admin']);
    await runInDurableObject(room(), async (instance, ctx) => {
      const f = await fixture(instance, ctx, place);
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await f.script(engineer.principalId, seed)));
        await approve(owner, scriptId, 1, 'project', place.projectId);
        await f.machine([]);
        expect(await f.script(engineer.principalId, { method: 'run', name: 'seed-staging-db', inputs: { TARGET: 'staging' } }))
          .toBe('machine needs a machine release to run approved scripts: update GitSpace on it, then run seed-staging-db again');
        await f.machine(['approved-scripts']);
        expect(await f.script(engineer.principalId, { method: 'run', name: 'seed-staging-db', inputs: { TARGET: 'production' } }))
          .toBe('seed-staging-db v1 did not run: TARGET must be one of staging, preview');
        expect(f.pulls).toEqual([]);
        expect(await secrets().scriptRuns(scriptId, 10, null)).toEqual([]);
      } finally { await f.close(); }
    });
  }, 60_000);

  it('a run by someone the secret’s rule refuses is refused at the pull, naming their role and the secret, and the run is recorded as failed', async () => {
    const [engineer, designer, owner] = await Promise.all([caller(), caller(), caller('owner')]);
    const place = await project([[engineer, 'engineer'], [designer, 'designer']]);
    await secret(place.projectId, 'DATABASE_URL', ['engineer'], ['admin']);
    await runInDurableObject(room(), async (instance, ctx) => {
      const f = await fixture(instance, ctx, place);
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await f.script(engineer.principalId, seed)));
        await approve(owner, scriptId, 1, 'project', place.projectId);
        await f.machine(['approved-scripts']);
        const refused = await f.script(designer.principalId, { method: 'run', name: 'seed-staging-db', inputs: { TARGET: 'preview' } });
        expect(refused).toContain(`’s project role in ${place.name} (Designer) can’t use DATABASE_URL`);
        // The agent reads whom its person can ask.
        expect(refused).toMatch(/Tell them to ask .+ to change who can use DATABASE_URL/u);
        expect(f.pulls.map(pull => pull.values)).toEqual([null]);
        expect(await secrets().scriptRuns(scriptId, 10, null)).toEqual([expect.objectContaining({ principalId: designer.principalId, state: 'failed', exitCode: null })]);
      } finally { await f.close(); }
    });
  }, 60_000);

  it('sends the files it runs with the hashes they were approved with, only to a machine that checks them, and a submission after one changed waits for approval again', async () => {
    const [engineer, owner] = await Promise.all([caller(), caller('owner')]);
    const place = await project([[engineer, 'engineer']]);
    const files: Record<string, string> = { 'tools/photos.sh': 'source tools/names.sh\necho "$FIRST"', 'tools/names.sh': 'FIRST=rye' };
    await runInDurableObject(room(), async (instance, ctx) => {
      const f = await fixture(instance, ctx, place, files);
      try {
        const photos = { method: 'submit', name: 'photos', description: 'Lists the menu photos', body: './tools/photos.sh', scope: 'project' };
        const first = z.object({ scriptId: z.string(), files: z.array(z.string()) }).parse(JSON.parse(await f.script(engineer.principalId, photos)));
        expect(first.files).toEqual(['tools/names.sh', 'tools/photos.sh']);
        expect(await f.script(engineer.principalId, { ...photos, name: 'gone', body: 'bash tools/gone.sh' })).toContain('The script runs tools/gone.sh, which GitSpace can’t read');
        await approve(owner, first.scriptId, 1, 'project', place.projectId);
        await f.machine(['approved-scripts']);
        expect(await f.script(engineer.principalId, { method: 'run', name: 'photos' })).toContain('needs a machine release to run scripts that run other files');
        await f.machine(['approved-scripts', 'approved-script-files']);
        expect(await f.script(engineer.principalId, { method: 'run', name: 'photos' })).toContain('Ran photos v1');
        const hash = async (path: string) => scriptFileHash(new TextEncoder().encode(files[path]));
        expect(f.pulls[0]?.dispatch.args).toMatchObject({ files: [{ path: 'tools/names.sh', hash: await hash('tools/names.sh') }, { path: 'tools/photos.sh', hash: await hash('tools/photos.sh') }] });
        // The same body with a file that holds something else is a version nobody approved.
        expect(JSON.parse(await f.script(engineer.principalId, photos))).toMatchObject({ n: 1, state: 'approved' });
        files['tools/names.sh'] = 'FIRST=spelt';
        expect(JSON.parse(await f.script(engineer.principalId, photos))).toMatchObject({ n: 2, state: 'pending' });
      } finally { await f.close(); }
    });
  }, 60_000);

  it('a revoked script doesn’t run: revoked after it was sent, its pull is refused; revoked before, no script answers to its name', async () => {
    const [engineer, owner] = await Promise.all([caller(), caller('owner')]);
    const place = await project([[engineer, 'engineer']]);
    await secret(place.projectId, 'DATABASE_URL', ['engineer'], ['admin']);
    await runInDurableObject(room(), async (instance, ctx) => {
      const f = await fixture(instance, ctx, place);
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await f.script(engineer.principalId, seed)));
        await approve(owner, scriptId, 1, 'project', place.projectId);
        await f.machine(['approved-scripts']);
        f.hooks.beforePull = async () => {
          const revoke = { scriptId, scope: 'project', projectId: place.projectId, reason: 'Rotating the database' };
          const stepUp = procedureStepUp('scripts.revoke', revoke);
          if (!stepUp) throw new Error('scripts.revoke takes a step-up');
          await call(owner, 'scripts.revoke', revoke, await recoveryProof(owner, stepUp.action));
        };
        expect(await f.script(engineer.principalId, { method: 'run', name: 'seed-staging-db', inputs: { TARGET: 'staging' } })).toBe('seed-staging-db was revoked: Rotating the database');
        expect(f.pulls.map(pull => pull.values)).toEqual([null]);
        f.hooks.beforePull = async () => {};
        expect(await f.script(engineer.principalId, { method: 'run', name: 'seed-staging-db', inputs: { TARGET: 'staging' } })).toBe('No approved script named seed-staging-db is available here');
        expect(f.pulls).toHaveLength(1);
      } finally { await f.close(); }
    });
  }, 60_000);

  it('a For-me script runs only while its owner holds the workspace', async () => {
    const owner = await caller('owner');
    const place = await project();
    await index().claimHandle({ workspaceId: place.workspaceId, principalId: owner.principalId, via: 'claim' });
    await runInDurableObject(room(), async (instance, ctx) => {
      const f = await fixture(instance, ctx, place);
      try {
        const mine = { method: 'submit', name: 'export-frames', description: 'Exports the frames', body: 'echo "frames for $PAGE"', inputs: [{ name: 'PAGE', kind: 'pattern', pattern: '[0-9]+:[0-9]+', example: '12:345' }], scope: 'personal' };
        const { scriptId } = Submitted.parse(JSON.parse(await f.script(owner.principalId, mine)));
        await approve(owner, scriptId, 1, 'personal');
        await f.machine(['approved-scripts']);
        const run = { method: 'run', name: 'export-frames', inputs: { PAGE: '12:345' } };
        expect(await f.script(owner.principalId, run)).toBe('Ran export-frames v1\nExit code: 0\nreceived nothing');
        await index().releaseHandle({ workspaceId: place.workspaceId, principalId: owner.principalId });
        expect(await f.script(owner.principalId, run)).toBe('No approved script named export-frames is available here');
        expect(f.pulls).toHaveLength(1);
      } finally { await f.close(); }
    });
  }, 60_000);

  it('a turn no person started doesn’t run a script that uses secrets', async () => {
    const [engineer, owner] = await Promise.all([caller(), caller('owner')]);
    const place = await project([[engineer, 'engineer']]);
    await secret(place.projectId, 'DATABASE_URL', ['engineer'], ['admin']);
    await runInDurableObject(room(), async (instance, ctx) => {
      const f = await fixture(instance, ctx, place);
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await f.script(engineer.principalId, seed)));
        await approve(owner, scriptId, 1, 'project', place.projectId);
        await f.machine(['approved-scripts']);
        expect(await f.script(null, { method: 'run', name: 'seed-staging-db', inputs: { TARGET: 'staging' } }))
          .toBe('seed-staging-db uses DATABASE_URL, and no person started this turn: a script with secrets runs only as a person (an automation’s, the one who enabled it)');
        expect(f.pulls).toEqual([]);
      } finally { await f.close(); }
    });
  }, 60_000);

  it('an automation’s turn runs a script as the person who enabled the automation, and is refused once they lose the role its secret needs', async () => {
    const lead = await caller();
    const place = await project([[lead, 'lead']]);
    const value = await secret(place.projectId, 'DATABASE_URL', ['lead']);
    const automationId = await enabledAutomation(place, lead);
    const runId = await automationRun(place, automationId);
    const from = new Date().toISOString();
    await runInDurableObject(room(), async (instance, ctx) => {
      const f = await fixture(instance, ctx, place);
      try {
        const { scriptId } = Submitted.parse(JSON.parse(await f.script(lead.principalId, seed)));
        await approve(lead, scriptId, 1, 'project', place.projectId);
        await f.machine(['approved-scripts']);
        const run = { method: 'run', name: 'seed-staging-db', inputs: { TARGET: 'staging' } };
        let ran = '';
        // No person started the automation's turn: it runs as the Lead who enabled the automation.
        await f.automationTurn(runId, async () => { ran = await f.script(null, run); });
        expect(ran).toBe('Ran seed-staging-db v1\nExit code: 0\nreceived DATABASE_URL');
        expect(f.pulls[0]?.values).toEqual({ DATABASE_URL: value });
        expect(f.pulls[0]?.dispatch.principal?.principalId).toBe(lead.principalId);
        // The enabler is now an Engineer: the automation's next run's script is refused at the pull, naming them.
        await index().putProjectMember({ projectId: place.projectId, principalId: lead.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
        let refused = '';
        await f.automationTurn(await automationRun(place, automationId), async () => { refused = await f.script(null, run); });
        expect(refused).toContain(`${lead.principalId}’s project role in ${place.name} (Engineer) can’t use DATABASE_URL`);
        expect(f.pulls[1]?.values).toBeNull();
      } finally { await f.close(); }
    });
    await env.CREDENTIALS.getByName(env.ACCOUNT_ID).forwardAudit();
    const { rows } = await env.AUDIT_LOG.getByName(env.ACCOUNT_ID).list({ filter: { from }, scope: { kind: 'all' }, cursor: null, limit: 100 });
    expect(rows.filter(row => row.projectId === place.projectId && row.action === 'secret.use').map(row => ({ actor: row.actor, detail: row.detail }))).toEqual([
      { actor: lead.principalId, detail: { name: 'DATABASE_URL', scope: 'project', channel: 'script', script: 'seed-staging-db' } },
    ]);
  }, 60_000);
});

/** An automation of `place` that `by` enabled, messaging its workspace. Answers its id. */
async function enabledAutomation(place: { projectId: string; workspaceId: string }, by: Caller): Promise<string> {
  return automationValue(await env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${place.projectId}`).create({
    projectId: place.projectId, by: { principalId: by.principalId, name: 'Lena' },
    draft: { name: 'Seed nightly', trigger: { kind: 'manual' }, conditions: [], action: { kind: 'messageWorkspace', workspaceId: place.workspaceId, instruction: 'Seed the database.' }, enabled: true },
  })).id;
}
/** A run of `automationId` running in `place`'s workspace, as a delivered run leaves it; any earlier run finished.
 * Answers the run's id. */
async function automationRun(place: { projectId: string; workspaceId: string }, automationId: string): Promise<string> {
  const runId = crypto.randomUUID(), now = Date.now();
  await runInDurableObject(env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${place.projectId}`), (_instance, state) => {
    state.storage.sql.exec("UPDATE automation_runs SET state = 'finished', finished_at = ? WHERE automation_id = ? AND state = 'running'", now, automationId);
    state.storage.sql.exec(`INSERT INTO automation_runs(id, automation_id, automation_name, trigger, kind, checks_json, state, workspace_id, target_name, message, timeline_json, scheduled_for, created_at, started_at)
      VALUES (?, ?, 'Seed nightly', 'manual', 'message', '[]', 'running', ?, 'Menu', 'Seed the database.', '[]', ?, ?, ?)`, runId, automationId, place.workspaceId, now, now, now);
  });
  return runId;
}
