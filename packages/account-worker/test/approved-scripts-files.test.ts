// The files an approved script runs: whoever approves it has opened each at the version they approve, and what they hold is
// part of that version. And what people ask each other about one waiting: a colleague to check it, help from someone who
// may approve it, or a value it asks for.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { credentialProtocolBase64, signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { ScriptAsksSchema, ScriptStandingSchema, type ScriptAsks, type ScriptScopeKind, type ScriptStanding } from '@gitspace/protocol/approved-scripts';
import { scriptFileHash, type ScriptFileContent } from '@gitspace/protocol/script-files';
import type { SecretRule } from '@gitspace/protocol/secret-rules';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { parse, stringify } from 'devalue';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { syncScriptAttention } from '../src/account-scripts-rpc.js';
import { ProjectSecretsDO } from '../src/project-secrets.js';
import { actAs } from './principals.js';
import { auditOutbox, browser, recoveryProof, type TestBrowser } from './fixtures/passkeys.js';

type Caller = TestBrowser & { principalId: string };
async function caller(accountRole: 'owner' | 'admin' | 'member' = 'member'): Promise<Caller> {
  const from = await browser();
  if (accountRole === 'owner') return { ...from, principalId: env.ACCOUNT_ID };
  const principalId = `p-${accountRole}-${crypto.randomUUID()}`;
  await actAs(from.deviceId, principalId, accountRole);
  return { ...from, principalId };
}
const Answer = z.object({ status: z.string(), value: z.unknown().optional() });
async function call(from: TestBrowser, path: string, input: unknown, stepUp: string | null = null): Promise<string> {
  const body = stringify({ v: 1, path, input });
  const headers = new Headers({
    'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID,
    'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body) }),
  });
  if (stepUp) headers.set(STEP_UP_HEADER, stepUp);
  return (await SELF.fetch(new Request(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', body, headers }))).text();
}
async function value(from: TestBrowser, path: string, input: unknown, stepUp: string | null = null): Promise<unknown> {
  const text = await call(from, path, input, stepUp);
  const answer = Answer.parse(parse(text));
  if (answer.status !== 'ok') throw new Error(`${path}: ${text}`);
  return answer.value;
}
const secrets = () => env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID);
const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
/** A project named Crumb and a short id (names are unique in an account), with a workspace in it; `members` join with
 * the given project roles. */
async function project(members: readonly (readonly [Caller, string])[] = []): Promise<{ projectId: string; workspaceId: string; name: string }> {
  const projectId = `project-${crypto.randomUUID()}`;
  const name = `Crumb ${projectId.slice(8, 16)}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await index().put(await authority.setProjectLifecycle(created.revision, 'active'));
  for (const [member, roleId] of members) await index().putProjectMember({ projectId, principalId: member.principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  const workspaceId = `${projectId}-ws`;
  await index().putWorkspaceLocation(workspaceId, projectId);
  await secrets().bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(5)) });
  return { projectId, workspaceId, name };
}
/** A project secret `name` whose rule gives it to `roles` in the project and to `accountRoles`. */
async function secret(projectId: string, name: string, roles: readonly string[], accountRoles: SecretRule['accountRoles'] = []): Promise<void> {
  await secrets().put({ projectId, name, value: `value-of-${name.toLowerCase()}`, updatedBy: env.ACCOUNT_ID });
  const rule: SecretRule = { accountRoles, projectRoles: [{ projectId, roles: [...roles] }], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false };
  await secrets().setRule({ target: { scope: 'project', projectId, name }, rule, roleIds: ['lead', 'engineer', 'designer', 'contributor', 'viewer'], updatedBy: env.ACCOUNT_ID });
}
const file = async (path: string, text: string): Promise<ScriptFileContent> => ({ path, text, hash: await scriptFileHash(new TextEncoder().encode(text)) });
/** An agent's submission of `name`, as the script tool sends it, with its Needs-you row. */
async function submit(place: { projectId: string; workspaceId: string }, input: { name: string; body?: string; secrets?: string[]; prompts?: object[]; scope: ScriptScopeKind; submittedBy: string; files?: ScriptFileContent[] }): Promise<{ scriptId: string; n: number }> {
  const { scriptId, n } = await secrets().submitScript({
    name: input.name, description: 'Loads the menu', scope: input.scope, submittedBy: input.submittedBy, submittedVia: 'agent in Menu', projectId: place.projectId, projectName: 'Crumb', workspaceId: place.workspaceId, conversationId: null,
    declaration: { body: input.body ?? 'bash load.sh', manifest: { secrets: input.secrets ?? [], inputs: [], prompts: input.prompts ?? [], network: [], profile: null } }, ...(input.files === undefined ? {} : { files: input.files }),
  });
  const script = await secrets().script(scriptId);
  if (script === null) throw new Error('No script');
  await syncScriptAttention(env, env.ACCOUNT_ID, script, input.submittedBy, 'replaced');
  return { scriptId, n };
}
/** Approves version `n` as `by`, answering what the account said. */
async function approve(by: Caller, scriptId: string, n: number, scope: ScriptScopeKind, projectId: string): Promise<string> {
  const versionHash = (await secrets().script(scriptId))?.versions.find((version) => version.n === n)?.versionHash ?? '';
  const input = { scriptId, n, versionHash, scope, revokeOld: true, ...(scope === 'project' ? { projectId } : {}) };
  const stepUp = procedureStepUp('scripts.approve', input);
  if (!stepUp) throw new Error('scripts.approve takes a step-up');
  return call(by, 'scripts.approve', input, await recoveryProof(by, stepUp.action));
}
const standing = async (by: Caller, scriptId: string, n: number): Promise<ScriptStanding> => ScriptStandingSchema.parse(await value(by, 'scripts.standing', { scriptId, n }));
const asksOf = async (by: Caller): Promise<ScriptAsks> => ScriptAsksSchema.parse(await value(by, 'scripts.asks', {}));
const Rows = z.object({ items: z.array(z.object({ kind: z.string(), script: z.object({ scriptId: z.string(), refusal: z.string().nullable() }).optional() })) });
const needs = async (by: Caller, scriptId: string): Promise<boolean> => Rows.parse(await value(by, 'needsYou.list', {})).items.some((item) => item.script?.scriptId === scriptId);
const Needs = z.object({ settings: z.array(z.object({ page: z.string(), item: z.string().nullable(), title: z.string(), text: z.string(), note: z.string().nullable(), action: z.object({ does: z.string() }), more: z.object({ does: z.string() }).nullable(), waitsFor: z.string().nullable() })) });
/** Its row in Settings, as `by` reads it. */
const inSettings = async (by: Caller, scriptId: string) => Needs.parse(await value(by, 'needsYou.list', {})).settings.find((row) => row.item === scriptId);
const unique = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}`;

it('is approved only by someone who opened every file it runs, as each is in that version', async () => {
  const [lead, holder] = await Promise.all([caller(), caller()]);
  const place = await project([[lead, 'lead'], [holder, 'engineer']]);
  const name = unique('load');
  const names = await file('lib/names.sh', 'FIRST=rye');
  const first = await submit(place, { name, scope: 'project', submittedBy: holder.principalId, files: [await file('load.sh', 'source lib/names.sh'), names] });
  expect((await standing(lead, first.scriptId, 1)).files).toEqual([expect.objectContaining({ path: 'lib/names.sh', opened: false, change: null }), expect.objectContaining({ path: 'load.sh', opened: false })]);
  expect(await approve(lead, first.scriptId, 1, 'project', place.projectId)).toContain('Open lib/names.sh, load.sh first');
  expect(await value(lead, 'scripts.openFile', { scriptId: first.scriptId, n: 1, path: 'load.sh' })).toMatchObject({ text: 'source lib/names.sh', before: null });
  // What somebody else opened doesn't count.
  await value(holder, 'scripts.openFile', { scriptId: first.scriptId, n: 1, path: 'lib/names.sh' });
  expect(await approve(lead, first.scriptId, 1, 'project', place.projectId)).toContain('Open lib/names.sh first');
  await value(lead, 'scripts.openFile', { scriptId: first.scriptId, n: 1, path: 'lib/names.sh' });
  expect(await approve(lead, first.scriptId, 1, 'project', place.projectId)).toContain('"approved"');

  // One file changed: another version, and only that file is to be read again, beside what it held.
  const second = await submit(place, { name, scope: 'project', submittedBy: holder.principalId, files: [await file('load.sh', 'source lib/names.sh\necho "$FIRST"'), names] });
  expect(second).toEqual({ scriptId: first.scriptId, n: 2 });
  expect((await standing(lead, first.scriptId, 2)).files).toEqual([expect.objectContaining({ path: 'lib/names.sh', opened: true, change: 'same' }), expect.objectContaining({ path: 'load.sh', opened: false, change: 'changed' })]);
  expect(await approve(lead, first.scriptId, 2, 'project', place.projectId)).toContain('Open load.sh first');
  expect(await value(lead, 'scripts.openFile', { scriptId: first.scriptId, n: 2, path: 'load.sh' })).toMatchObject({ text: 'source lib/names.sh\necho "$FIRST"', before: 'source lib/names.sh' });
  expect(await approve(lead, first.scriptId, 2, 'project', place.projectId)).toContain('"approved"');

  // An edit keeps the files, and can't name one nobody could read from here.
  const edit = { scriptId: first.scriptId, scope: 'project', projectId: place.projectId };
  expect(await call(lead, 'scripts.edit', { ...edit, body: 'bash other.sh' })).toContain('It runs other.sh, which v2 doesn’t');
  await value(lead, 'scripts.edit', { ...edit, body: 'bash load.sh --all' });
  expect((await standing(lead, first.scriptId, 3)).files?.map((entry) => entry.path)).toEqual(['lib/names.sh', 'load.sh']);
}, 60_000);

it('shows a file only to who sees the script', async () => {
  const [holder, outsider] = await Promise.all([caller(), caller()]);
  const place = await project([[holder, 'engineer']]);
  const { scriptId } = await submit(place, { name: unique('load'), scope: 'project', submittedBy: holder.principalId, files: [await file('load.sh', 'echo rye')] });
  expect(await call(outsider, 'scripts.openFile', { scriptId, n: 1, path: 'load.sh' })).toContain('No approved script you can see has that id');
  expect(await call(outsider, 'scripts.standing', { scriptId, n: 1 })).toContain('No approved script you can see has that id');
});

it('keeps versions from before their files were kept: an approved one stays, a waiting one that runs files is submitted again', async () => {
  const lead = await caller();
  const place = await project([[lead, 'lead']]);
  const old = await submit(place, { name: unique('load'), scope: 'project', submittedBy: lead.principalId });
  const plain = await submit(place, { name: unique('plain'), body: 'echo rye', scope: 'project', submittedBy: lead.principalId });
  // The storage as the former release leaves it, opened by this one.
  await runInDurableObject(secrets(), async (_instance, state) => {
    state.storage.sql.exec('ALTER TABLE approved_script_versions DROP COLUMN files_saved_at');
    for (const table of ['approved_script_files', 'approved_script_file_texts', 'approved_script_file_opens', 'approved_script_asks']) state.storage.sql.exec(`DROP TABLE ${table}`);
    const upgraded = new ProjectSecretsDO(state, env);
    expect(upgraded.script(old.scriptId)?.versions).toHaveLength(1);
    expect(upgraded.scriptFiles(old.scriptId, 1)).toBeNull();
  });
  expect(await standing(lead, old.scriptId, 1)).toMatchObject({ files: null, unkept: ['load.sh'] });
  expect(await approve(lead, old.scriptId, 1, 'project', place.projectId)).toContain('was submitted before GitSpace kept the files a script runs');
  expect(await approve(lead, plain.scriptId, 1, 'project', place.projectId)).toContain('"approved"');
}, 30_000);

it('lets someone who may approve ask a colleague to check it: the colleague sees it, answers, and the answer never carries over to other content', async () => {
  const [holder, colleague, other, outsider] = await Promise.all([caller(), caller(), caller(), caller()]);
  const place = await project([[holder, 'engineer'], [colleague, 'designer'], [other, 'engineer']]);
  await index().claimHandle({ workspaceId: place.workspaceId, principalId: holder.principalId, via: 'claim' });
  const name = unique('mine');
  const { scriptId } = await submit(place, { name, scope: 'personal', submittedBy: holder.principalId, files: [await file('load.sh', 'echo rye')] });
  const ask = { scriptId, n: 1, kind: 'check', to: [colleague.principalId], note: 'Is this safe on staging?' };
  expect(await call(colleague, 'scripts.review', { scriptId, n: 1 })).toContain('No approved script you can see has that id');
  expect(await call(holder, 'scripts.ask', { ...ask, to: [outsider.principalId] })).toContain('isn’t in ');
  await value(holder, 'scripts.ask', ask);
  // The colleague now sees this one script of somebody else's, may read its files, and can't decide it.
  expect(await needs(colleague, scriptId)).toBe(true);
  expect(await inSettings(colleague, scriptId)).toMatchObject({ page: 'my-scripts', title: expect.stringContaining(`Check ${name} for `), note: '“Is this safe on staging?”' });
  expect(await needs(other, scriptId)).toBe(false);
  await value(colleague, 'scripts.openFile', { scriptId, n: 1, path: 'load.sh' });
  expect(await approve(colleague, scriptId, 1, 'personal', place.projectId)).not.toContain('"approved"');
  expect(await call(colleague, 'scripts.ask', { ...ask, to: [other.principalId] })).toContain('Only someone who could approve the script');
  const [asked] = (await asksOf(colleague)).asks;
  expect(asked).toMatchObject({ kind: 'check', state: 'open', note: 'Is this safe on staging?', from: { principalId: holder.principalId } });
  const askId = asked?.id ?? '';
  expect(await call(other, 'scripts.answer', { askId, answer: 'yes' })).toContain('No request to you waits');
  expect(await call(colleague, 'scripts.answer', { askId, answer: 'no' })).toContain('Say why');
  await value(colleague, 'scripts.answer', { askId, answer: 'yes' });
  expect((await asksOf(holder)).asks).toEqual([expect.objectContaining({ state: 'yes', by: expect.objectContaining({ principalId: colleague.principalId }) })]);
  expect(await inSettings(holder, scriptId)).toMatchObject({ title: `Approve ${name}`, note: expect.stringContaining('checked it: it looks right.') });
  expect(await needs(colleague, scriptId)).toBe(false);
  expect((await auditOutbox()).filter((row) => row.detail.scriptId === scriptId).map((row) => row.action)).toEqual(['script.ask', 'script.answer']);
  // Someone who left the project sees it no longer.
  await index().removeProjectMember(place.projectId, colleague.principalId);
  expect(await call(colleague, 'scripts.openFile', { scriptId, n: 1, path: 'load.sh' })).toContain('No approved script you can see has that id');
  // Submitted again with other content, nobody has checked it.
  await submit(place, { name, scope: 'personal', submittedBy: holder.principalId, files: [await file('load.sh', 'echo spelt')] });
  expect((await asksOf(holder)).asks).toEqual([]);
}, 60_000);

it('deletes the files of somebody’s own scripts and what was asked about them with the scripts, and nobody else’s', async () => {
  const [holder, colleague] = await Promise.all([caller(), caller()]);
  const place = await project([[holder, 'engineer'], [colleague, 'engineer']]);
  await index().claimHandle({ workspaceId: place.workspaceId, principalId: holder.principalId, via: 'claim' });
  const shared = `echo ${crypto.randomUUID()}`, own = `echo ${crypto.randomUUID()}`;
  const mine = await submit(place, { name: unique('mine'), scope: 'personal', submittedBy: holder.principalId, files: [await file('load.sh', shared), await file('own.sh', own)] });
  const theirs = await submit(place, { name: unique('theirs'), scope: 'personal', submittedBy: colleague.principalId, files: [await file('load.sh', shared)] });
  await value(holder, 'scripts.openFile', { scriptId: mine.scriptId, n: 1, path: 'own.sh' });
  await value(holder, 'scripts.ask', { scriptId: mine.scriptId, n: 1, kind: 'check', to: [colleague.principalId], note: 'Is this safe?' });
  expect(await secrets().deletePersonalStored(holder.principalId)).toMatchObject({ scriptIds: [mine.scriptId] });
  await runInDurableObject(secrets(), async (_instance, state) => {
    for (const table of ['approved_scripts', 'approved_script_versions', 'approved_script_files', 'approved_script_file_opens', 'approved_script_asks']) {
      expect([table, state.storage.sql.exec(`SELECT 1 FROM ${table} WHERE ${table === 'approved_scripts' ? 'id' : 'script_id'} = ?`, mine.scriptId).toArray()]).toEqual([table, []]);
    }
    expect(state.storage.sql.exec('SELECT text FROM approved_script_file_texts WHERE text IN (?, ?)', shared, own).toArray()).toEqual([{ text: shared }]);
  });
  expect((await secrets().scriptFiles(theirs.scriptId, 1))?.map(({ path }) => path)).toEqual(['load.sh']);
}, 60_000);

it('tells someone whose agent is stuck why and whom to ask, and passes the request on to only them', async () => {
  const [holder, lead, engineer] = await Promise.all([caller(), caller(), caller()]);
  const place = await project([[holder, 'designer'], [lead, 'lead'], [engineer, 'engineer']]);
  await secret(place.projectId, 'DATABASE_URL', ['lead', 'engineer']);
  await index().claimHandle({ workspaceId: place.workspaceId, principalId: holder.principalId, via: 'claim' });
  const { scriptId } = await submit(place, { name: unique('photos'), body: 'psql "$DATABASE_URL" -c "select 1"', secrets: ['DATABASE_URL'], scope: 'personal', submittedBy: holder.principalId, files: [] });
  expect(await needs(holder, scriptId)).toBe(true);
  const [stuck] = (await asksOf(holder)).stuck;
  expect(stuck).toMatchObject({ scriptId, n: 1, why: 'needs DATABASE_URL, which Designers can’t use' });
  expect(stuck?.helpers.map((person) => person.principalId)).toContain(lead.principalId);
  expect(stuck?.helpers.map((person) => person.principalId)).not.toContain(engineer.principalId);
  expect(await inSettings(holder, scriptId)).toMatchObject({ page: 'my-scripts', title: expect.stringContaining('Your agent is stuck on photos'), text: 'It needs DATABASE_URL, which Designers can’t use.', action: { does: 'help' }, waitsFor: null });
  expect([await inSettings(lead, scriptId), await inSettings(engineer, scriptId)]).toEqual([undefined, undefined]);
  const ask = { scriptId, n: 1, kind: 'help' };
  expect(await call(holder, 'scripts.ask', { ...ask, to: [engineer.principalId] })).toContain('can’t approve');
  expect(await call(lead, 'scripts.ask', { ...ask, to: [engineer.principalId] })).toContain('No approved script you can see has that id');
  await value(holder, 'scripts.ask', { ...ask, to: [lead.principalId] });
  expect(await needs(lead, scriptId)).toBe(true);
  // Whoever is asked decides; whoever asked waits, in gray.
  expect(await inSettings(lead, scriptId)).toMatchObject({ page: 'my-scripts', title: expect.stringContaining('’s agent is stuck on photos'), action: { does: 'read' }, more: { does: 'refuse' }, waitsFor: null });
  expect(await inSettings(holder, scriptId)).toMatchObject({ title: expect.stringContaining('Your agent is stuck on photos'), waitsFor: lead.principalId });
  const askId = (await asksOf(lead)).asks[0]?.id ?? '';
  expect(await call(lead, 'scripts.answer', { askId, answer: 'yes' })).toContain('Approve the script to help with it');
  await value(lead, 'scripts.answer', { askId, answer: 'no', note: 'Use the export instead' });
  expect((await asksOf(holder)).asks).toEqual([expect.objectContaining({ kind: 'help', state: 'no', answer: 'Use the export instead' })]);
  expect(await inSettings(holder, scriptId)).toMatchObject({ note: expect.stringContaining('said no: “Use the export instead”'), waitsFor: null, action: { does: 'help' } });
  expect(await inSettings(lead, scriptId)).toBeUndefined();
  expect(await approve(lead, scriptId, 1, 'project', place.projectId)).toContain('"approved"');
  expect(await asksOf(holder)).toMatchObject({ asks: [], stuck: [] });
}, 60_000);

it('lets someone only a secret keeps from approving ask for it, and for help', async () => {
  const [lead, holder] = await Promise.all([caller(), caller()]);
  const place = await project([[lead, 'lead'], [holder, 'engineer']]);
  await secret(place.projectId, 'BILLING_KEY', ['engineer']);
  const { scriptId } = await submit(place, { name: unique('bill'), body: 'curl -H "key: $BILLING_KEY" https://billing.example', secrets: ['BILLING_KEY'], scope: 'project', submittedBy: holder.principalId, files: [] });
  expect(await standing(lead, scriptId, 1)).toMatchObject({ viewer: lead.principalId, stuck: { why: expect.stringContaining('needs BILLING_KEY, which Leads can’t use') } });
  expect(await call(lead, 'scripts.ask', { scriptId, n: 1, kind: 'check', to: [holder.principalId] })).toContain('Only someone who could approve the script');
  await value(lead, 'scripts.ask', { scriptId, n: 1, kind: 'value', about: 'BILLING_KEY', to: [holder.principalId] });
  expect((await asksOf(holder)).asks).toEqual([expect.objectContaining({ kind: 'value', about: 'BILLING_KEY', state: 'open' })]);
}, 30_000);

it('lets someone who may approve say they don’t have a value it asks for, and answers where to get it', async () => {
  const [lead, holder] = await Promise.all([caller(), caller()]);
  const place = await project([[lead, 'lead'], [holder, 'engineer']]);
  const { scriptId } = await submit(place, { name: unique('rotate'), body: 'code=$(gitspace prompt VENDOR_CODE)', prompts: [{ name: 'VENDOR_CODE', label: 'The code from the oven vendor', kind: 'code', answeredBy: 'scope' }], scope: 'project', submittedBy: holder.principalId, files: [] });
  const ask = { scriptId, n: 1, kind: 'value', to: [holder.principalId] };
  expect(await call(lead, 'scripts.ask', { ...ask, about: 'OTHER' })).toContain('asks for no value OTHER');
  await value(lead, 'scripts.ask', { ...ask, about: 'VENDOR_CODE' });
  const askId = (await asksOf(holder)).asks[0]?.id ?? '';
  expect(await call(holder, 'scripts.answer', { askId, answer: 'yes' })).toContain('where to get it');
  expect(await call(holder, 'scripts.answer', { askId, answer: 'yes', note: `ghp_${'a'.repeat(30)}` })).toContain('looks like a password or a key');
  await value(holder, 'scripts.answer', { askId, answer: 'yes', note: 'It is on the vendor’s portal' });
  expect((await asksOf(lead)).asks).toEqual([expect.objectContaining({ about: 'VENDOR_CODE', state: 'yes', answer: 'It is on the vendor’s portal' })]);
}, 30_000);
