// A project's repository changed by somebody who is no Owner or Admin (src/github-repository-changes.ts), against a stand-in
// for GitHub: where people who are not on the team could join the project by it, the change waits for an Owner or Admin.
import { env, runInDurableObject } from 'cloudflare:test';
import type { RepositoryChangePreview, WaitingRepositoryChange } from '@gitspace/protocol/people-contract';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { GitHubAppDO } from '../src/github-app.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import { GitHubStandIn, joinAs, joiningOn, turnJoiningOn } from './fixtures/github-joining.js';
import { browser, type TestBrowser } from './fixtures/passkeys.js';
import { call, value } from './fixtures/rpc-call.js';
import { actAs } from './principals.js';

const github = () => env.GITHUB_APP.getByName(env.ACCOUNT_ID);
const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
const [MAYA, THEO, MINA, SAM] = [11, 12, 13, 14];
/** The handbook's address, as GitSpace keeps it. */
const HANDBOOK = 'https://github.com/crumbco/handbook.git';

let hub: GitHubStandIn;
let owner: TestBrowser;
/** Leads Storefront, and is a Member of the team. */
let lead: TestBrowser;
let storefront: string;

/** Theo can use Storefront's repository. Everybody in the organization can use the handbook but he. */
beforeEach(async () => {
  hub = new GitHubStandIn();
  hub.member(MAYA, 'mayapark', 'Maya Park');
  hub.member(THEO, 'theolind', 'Theo Lind');
  hub.member(MINA, 'minasato', 'Mina Sato');
  hub.member(SAM, 'samode');
  hub.repository('crumbco/storefront', { [THEO]: 'write' });
  hub.repository('crumbco/handbook', { [SAM]: 'read', [MINA]: 'write', [MAYA]: 'read' });
  hub.repository('crumbco/shelves', { [THEO]: 'write' });
  owner = await browser();
  await env.USER_SETTINGS.getByName(env.ACCOUNT_ID).setHandle('bootstrap', 0, env.TENANT_ID);
  storefront = crypto.randomUUID();
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${storefront}`);
  const created = await authority.bootstrap({ id: storefront, name: 'Storefront', repositoryReference: 'https://github.com/crumbco/storefront', baseBranch: 'main', createdBy: 'user' });
  await index().put(await authority.setProjectLifecycle(created.revision, 'active'));
  await authority.setOriginCheck('manual');
  vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
  vi.spyOn(ArtifactsCodeStore.prototype, 'discardEmptyProject').mockResolvedValue(false);
  await hub.install();
  lead = await browser();
  await actAs(lead.deviceId, 'p-lead', 'member');
  await index().putProjectMember({ projectId: storefront, principalId: 'p-lead', roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
});
afterEach(() => vi.restoreAllMocks());

const letIn = () => turnJoiningOn(owner);
const current = async () => (await index().list('active')).find((project) => project.id === storefront);
async function change(from: TestBrowser, repositoryUrl: string): Promise<{ text: string; ok: boolean }> {
  return call(from, 'project.setRepository', { projectId: storefront, expectedRevision: (await current())?.revision, repositoryUrl });
}
const waiting = async () => z.object({ waiting: z.custom<WaitingRepositoryChange[]>() }).parse(await value(owner, 'team.repositories.list')).waiting;
const preview = async (from: TestBrowser, repositoryUrl: string) => z.custom<RepositoryChangePreview>().parse(await value(from, 'team.repositories.preview', { projectId: storefront, repositoryUrl }));
/** What the project's own settings say about a change, to the Lead. */
const said = async () => z.object({ change: z.custom<WaitingRepositoryChange>().nullable(), deciders: z.array(z.string()) }).parse(await value(lead, 'project.repositoryChange', { projectId: storefront }));
async function placeOf(login: string): Promise<string | null> {
  const person = z.custom<PersonView[]>().parse(await value(owner, 'people.list')).find((entry) => entry.github?.login === login);
  return (await index().principalProjects(person?.principalId ?? '')).find((project) => project.projectId === storefront)?.roleId ?? null;
}
/** GitSpace's next look at everybody who joined, now. */
async function look(): Promise<void> {
  await runInDurableObject(github(), (_instance, state) => { state.storage.sql.exec('UPDATE github_join_checks SET due_at = 0'); });
  await runInDurableObject(github(), (instance) => instance.alarm());
}

it('waits for an Owner or Admin where the organization’s members can join, and changes nothing until one accepts', async () => {
  await letIn();
  await joinAs({ id: THEO }, owner);
  const asked = await change(lead, 'crumbco/handbook');
  expect(asked.ok).toBe(false);
  expect(asked.text).toContain('Whoever can use it there, now or later, could join Storefront. 3 people who aren’t on the team could right now.');
  expect((await current())?.repositoryReference).toBe('https://github.com/crumbco/storefront');
  expect((await joinAs({ id: SAM }, owner)).answer).toMatchObject({ status: 'refused', reason: 'no-project' });
  await look();
  expect(await placeOf('theolind')).toBe('contributor');

  const [change1] = await waiting();
  expect(change1).toMatchObject({ projectId: storefront, project: 'Storefront', repository: 'crumbco/handbook', people: 3, declinedBy: null });
  expect((await said()).change?.changeId).toBe(change1?.changeId);
  const shown = await preview(owner, HANDBOOK);
  expect(shown).toMatchObject({ known: true, people: [{ login: 'mayapark', name: 'Maya Park', role: 'Viewer' }, { login: 'minasato', name: 'Mina Sato', role: 'Contributor' }, { login: 'samode', name: null, role: 'Viewer' }] });
  const decide = { projectId: storefront, changeId: change1?.changeId, accept: true, number: shown.number };
  // The Lead can neither decide nor read who they are.
  expect((await call(lead, 'team.repositories.decide', decide)).ok).toBe(false);
  expect((await call(lead, 'team.repositories.preview', { projectId: storefront, repositoryUrl: HANDBOOK })).ok).toBe(false);
  expect((await call(lead, 'team.repositories.list')).ok).toBe(false);
  // Another repository than the one shown is looked at again first.
  expect((await call(owner, 'team.repositories.decide', { ...decide, number: (shown.number ?? 0) + 1 })).text).toContain('Look again');
  await value(owner, 'team.repositories.decide', decide);
  expect((await current())?.repositoryReference).toBe(HANDBOOK);
  expect(await waiting()).toEqual([]);
  expect((await said()).change).toBeNull();
  expect((await joinAs({ id: SAM }, owner)).answer).toMatchObject({ status: 'in', projects: [{ project: 'Storefront', role: 'Viewer' }] });
  await look();
  expect(await placeOf('theolind')).toBeNull();
});

it('is in Needs you of Owners and Admins, and an Admin who is not in the project may decide', async () => {
  await letIn();
  await change(lead, HANDBOOK);
  const rows = async (from: TestBrowser) => z.object({ settings: z.array(z.object({ id: z.string(), title: z.string(), projectIds: z.array(z.string()).nullable().optional() })) }).parse(await value(from, 'needsYou.list')).settings.filter(({ id }) => id.startsWith('change:'));
  expect(await rows(owner)).toMatchObject([{ title: 'Storefront’s repository is to be another one', projectIds: [storefront] }]);
  expect(await rows(lead)).toEqual([]);
  const admin = await browser();
  await actAs(admin.deviceId, 'p-theo', 'admin');
  expect(await rows(admin)).toHaveLength(1);
  // Of a project they are not in, an Admin reads only who could join by the change that waits.
  expect((await call(admin, 'team.repositories.preview', { projectId: storefront, repositoryUrl: 'https://github.com/crumbco/shelves' })).ok).toBe(false);
  const shown = await preview(admin, HANDBOOK);
  const [change1] = await waiting();
  await value(admin, 'team.repositories.decide', { projectId: storefront, changeId: change1?.changeId, accept: true, number: shown.number });
  expect((await current())?.repositoryReference).toBe(HANDBOOK);
  expect(await rows(owner)).toEqual([]);
});

it('stays as it was when an Owner declines, which the Lead reads until they put it away, and the Lead may take it back', async () => {
  await letIn();
  await change(lead, HANDBOOK);
  const [change1] = await waiting();
  await value(owner, 'team.repositories.decide', { projectId: storefront, changeId: change1?.changeId, accept: false, number: null });
  expect(await waiting()).toEqual([]);
  expect((await said()).change).toMatchObject({ changeId: change1?.changeId, declinedBy: expect.any(String) });
  expect((await call(owner, 'team.repositories.decide', { projectId: storefront, changeId: change1?.changeId, accept: true, number: (await preview(owner, HANDBOOK)).number })).text).toContain('does not wait any more');
  expect((await current())?.repositoryReference).toBe('https://github.com/crumbco/storefront');

  await change(lead, HANDBOOK);
  const [change2] = await waiting();
  const reader = await browser();
  await actAs(reader.deviceId, 'p-ines', 'member');
  await index().putProjectMember({ projectId: storefront, principalId: 'p-ines', roleId: 'contributor', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  expect((await call(reader, 'project.withdrawRepositoryChange', { projectId: storefront, changeId: change2?.changeId })).ok).toBe(false);
  await value(lead, 'project.withdrawRepositoryChange', { projectId: storefront, changeId: change2?.changeId });
  expect(await waiting()).toEqual([]);
  expect((await said()).change).toBeNull();
});

it('is made at once where nobody joins by it: joining is off, or the repository is elsewhere', async () => {
  hub.repository('ovenworks/labels', {}, true);
  expect((await change(lead, HANDBOOK)).ok).toBe(true);
  expect((await change(lead, 'https://github.com/crumbco/storefront')).ok).toBe(true);
  await letIn();
  expect((await change(lead, 'https://github.com/ovenworks/labels')).ok).toBe(true);
  expect((await change(lead, 'https://git.riverbend.example/ovens.git')).ok).toBe(true);
  expect(await waiting()).toEqual([]);
});

it('waits while GitHub does not say whose repository it is, and for one GitSpace can’t see in an organization that is let in', async () => {
  await letIn();
  hub.down = true;
  expect((await change(lead, 'https://github.com/crumbco/shelves')).ok).toBe(false);
  expect(await waiting()).toMatchObject([{ people: null }]);
  expect(await preview(owner, 'https://github.com/crumbco/shelves')).toEqual({ known: false, number: null, people: [] });
  hub.down = false;
  expect((await change(lead, 'https://github.com/crumbco/payroll')).ok).toBe(false);
  expect(await waiting()).toMatchObject([{ repository: 'crumbco/payroll', people: null }]);
});

it('is made at once by an Owner or Admin, who reads first who could join, and puts away what waited', async () => {
  await letIn();
  await change(lead, HANDBOOK);
  expect((await preview(owner, HANDBOOK)).people).toHaveLength(3);
  expect((await change(owner, HANDBOOK)).ok).toBe(true);
  expect((await current())?.repositoryReference).toBe(HANDBOOK);
  expect(await waiting()).toEqual([]);
});

it('leaves restoring an archived project to an Owner or Admin where people who are not on the team could then join it', async () => {
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${storefront}`);
  const archive = async () => { await index().put(await authority.setProjectLifecycle((await authority.getProject())?.revision ?? 0, 'archived')); };
  const restore = async (from: TestBrowser) => call(from, 'project.restore', { projectId: storefront, expectedRevision: (await authority.getProject())?.revision });
  const restored = () => vi.waitFor(async () => expect((await current())?.id).toBe(storefront), { timeout: 10_000 });
  // Nobody joins with GitHub: a Lead restores it, as before.
  await archive();
  const first = await restore(lead);
  expect(first.ok).toBe(true);
  await restored();

  // Theo is in the organization and can use its repository; turning joining on showed the active projects only.
  await archive();
  await letIn();
  const refused = await restore(lead);
  expect(refused.ok).toBe(false);
  expect(refused.text).toContain('Only an Owner or Admin can restore Storefront now');
  expect(refused.text).toContain('1 person who isn’t on the team could right now.');
  hub.down = true;
  expect((await restore(lead)).text).toContain('GitHub didn’t say whose repository that is');
  hub.down = false;
  expect((await authority.getProject())?.lifecycle).toBe('archived');
  // Trying one again that failed is restoring it.
  const { id } = z.object({ id: z.string() }).parse(first.value);
  await vi.waitFor(async () => expect((await authority.getOperation(id)).state).toBe('succeeded'));
  await authority.updateOperation({ id, state: 'failed', steps: [], error: 'It stopped' });
  expect((await call(lead, 'project.operations.retry', { projectId: storefront, operationId: id })).text).toContain('Only an Owner or Admin can restore Storefront now');
  const admin = await browser();
  await actAs(admin.deviceId, 'p-theo', 'admin');
  await index().putProjectMember({ projectId: storefront, principalId: 'p-theo', roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  expect(await restore(admin)).toMatchObject({ ok: true });
  await restored();

  // Everybody who can use it is on the team.
  await joinAs({ id: THEO }, owner);
  await archive();
  expect(await restore(lead)).toMatchObject({ ok: true });
  await restored();
});

it('waits though nobody new could join right now, so people added to the repository later get nothing by it', async () => {
  await letIn();
  await joinAs({ id: THEO }, owner);
  const own = hub.repository('crumbco/shelf-plans', {});
  await hub.tell('installation_repositories', { action: 'added' });
  const asked = await change(lead, 'crumbco/shelf-plans');
  expect(asked.ok).toBe(false);
  expect(asked.text).toContain('That repository belongs to @crumbco, whose members can join with GitHub.');
  const [waits] = await waiting();
  expect(waits).toMatchObject({ repository: 'crumbco/shelf-plans', organization: 'crumbco', people: 0 });
  own.people.set(SAM, 'write');
  await hub.tell('member', { action: 'added' });
  await look();
  expect((await joinAs({ id: SAM }, owner)).answer).toMatchObject({ status: 'refused', reason: 'no-project' });
  expect(await placeOf('theolind')).toBe('contributor');
  expect((await current())?.repositoryReference).toBe('https://github.com/crumbco/storefront');
  // Whoever decides reads who could join by now.
  const shown = await preview(owner, 'https://github.com/crumbco/shelf-plans.git');
  expect(shown.people.map(({ login }) => login)).toEqual(['samode']);
  await value(owner, 'team.repositories.decide', { projectId: storefront, changeId: waits?.changeId, accept: true, number: shown.number });
  expect((await joinAs({ id: SAM }, owner)).answer).toMatchObject({ status: 'in' });
});

it('lets nobody join by a repository that moves into the organization until an Owner or Admin says yes, and nobody lose it', async () => {
  await letIn();
  await joinAs({ id: THEO }, owner);
  // In another organization, nobody could join by it: a Lead sets it at once.
  const labels = hub.repository('ovenworks/labels', { [SAM]: 'write' }, true);
  expect((await change(lead, 'https://github.com/ovenworks/labels')).ok).toBe(true);
  hub.rename(labels, 'crumbco/labels');
  await hub.tell('repository', { action: 'transferred' });
  await runInDurableObject(github(), (_instance, state) => { state.storage.sql.exec('UPDATE installation_reads SET due_at = 0'); });
  await look();
  expect((await joinAs({ id: SAM }, owner)).answer).toMatchObject({ status: 'refused', reason: 'no-project' });
  expect(await placeOf('theolind')).toBe('contributor');
  const [entered] = await waiting();
  expect(entered).toMatchObject({ projectId: storefront, organization: 'crumbco', askedBy: null });
  const rows = z.object({ settings: z.array(z.object({ id: z.string(), title: z.string() })) }).parse(await value(owner, 'needsYou.list')).settings;
  expect(rows.some(({ id }) => id.startsWith('change:'))).toBe(true);
  // Nobody asked for it, so nobody takes it back.
  await call(lead, 'project.withdrawRepositoryChange', { projectId: storefront, changeId: entered?.changeId });
  expect(await waiting()).toHaveLength(1);
  const shown = await preview(owner, entered?.repositoryUrl ?? '');
  expect(shown.people.map(({ login }) => login)).toEqual(['samode']);
  await value(owner, 'team.repositories.decide', { projectId: storefront, changeId: entered?.changeId, accept: true, number: shown.number });
  expect((await joinAs({ id: SAM }, owner)).answer).toMatchObject({ status: 'in', projects: [{ project: 'Storefront' }] });
});

it('accepts only what whoever let the organization in was shown: a repository changed since then waits', async () => {
  const { shown } = z.object({ shown: z.array(z.string()) }).parse(await value(owner, 'team.join.preview', { organizationId: 501, writers: false }));
  expect((await change(lead, HANDBOOK)).ok).toBe(true);
  await value(owner, 'team.join.set', { ...joiningOn(owner), shown });
  expect(await waiting()).toMatchObject([{ repository: 'crumbco/handbook', askedBy: null }]);
  expect((await joinAs({ id: SAM }, owner)).answer).toMatchObject({ status: 'refused', reason: 'no-project' });
  // Shown again with it, the Owner accepts it.
  await letIn();
  expect(await waiting()).toEqual([]);
  expect((await joinAs({ id: SAM }, owner)).answer).toMatchObject({ status: 'in' });
});

it('gives an object from the release before its tables', async () => {
  await runInDurableObject(github(), (_instance, state) => {
    for (const table of ['waiting_repository_changes', 'repositories_let_in']) state.storage.sql.exec(`DROP TABLE ${table}`);
    new GitHubAppDO(state, env);
    for (const table of ['waiting_repository_changes', 'repositories_let_in']) expect(state.storage.sql.exec(`SELECT * FROM ${table}`).toArray()).toEqual([]);
  });
  await letIn();
  await change(lead, HANDBOOK);
  expect(await waiting()).toHaveLength(1);
});
