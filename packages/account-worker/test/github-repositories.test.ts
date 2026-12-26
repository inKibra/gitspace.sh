// Which repository on GitHub a project means (src/github-repositories.ts), against a stand-in for GitHub: a project goes by
// GitHub's number for its repository, so another repository that has its name later decides nothing for it, until an Owner
// or Admin says so; and projects from before numbers were kept get theirs.
import { env, runInDurableObject } from 'cloudflare:test';
import type { ChangedRepository } from '@gitspace/protocol/people-contract';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CredentialVaultDO } from '../src/application.js';
import { GitHubAppDO } from '../src/github-app.js';
import { UserProjectIndexDO } from '../src/project-authority.js';
import { originAccess } from '../src/origin-access.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import { GitHubStandIn, joinAs as joinWith } from './fixtures/github-joining.js';
import { browser, type TestBrowser } from './fixtures/passkeys.js';
import { call, value } from './fixtures/rpc-call.js';
import { actAs } from './principals.js';

const github = () => env.GITHUB_APP.getByName(env.ACCOUNT_ID);
const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
const ORGANIZATION = 501;
const [MAYA, THEO, SAM] = [11, 12, 14];

let hub: GitHubStandIn;
let owner: TestBrowser;
let storefront: string;

async function project(name: string, remote: string): Promise<string> {
  const id = crypto.randomUUID();
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${id}`);
  const created = await authority.bootstrap({ id, name, repositoryReference: remote, baseBranch: 'main', createdBy: 'user' });
  await index().put(await authority.setProjectLifecycle(created.revision, 'active'));
  // It would read its origin by itself, with a token of its own, at any moment of a test.
  await authority.setOriginCheck('manual');
  return id;
}
/** Theo can use both repositories; Sam is in the organization and can use neither. */
beforeEach(async () => {
  hub = new GitHubStandIn();
  hub.member(MAYA, 'mayapark', 'Maya Park');
  hub.member(THEO, 'theolind', 'Theo Lind');
  hub.member(SAM, 'samode');
  hub.repository('crumbco/bakery', { [THEO]: 'write' });
  hub.repository('crumbco/storefront', { [THEO]: 'write' });
  owner = await browser();
  await env.USER_SETTINGS.getByName(env.ACCOUNT_ID).setHandle('bootstrap', 0, env.TENANT_ID);
  await project('Riverbend Bakery', 'https://github.com/crumbco/bakery.git');
  storefront = await project('Storefront', 'https://github.com/crumbco/storefront.git');
  vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeProjectNotice').mockResolvedValue(undefined);
  await hub.install();
});
afterEach(() => vi.restoreAllMocks());

async function letIn(): Promise<void> {
  await value(owner, 'team.join.set', { organizationId: ORGANIZATION, on: true, writers: false });
}
/** Somebody joins while the Owner has GitSpace open. */
const joinAs = (person: { id: number }) => joinWith(person, owner);
async function placesOf(login: string): Promise<Record<string, string>> {
  const person = z.custom<PersonView[]>().parse(await value(owner, 'people.list')).find((entry) => entry.github?.login === login);
  const { projects } = z.object({ projects: z.array(z.object({ project: z.string(), roleId: z.string() })) }).parse(await value(owner, 'people.get', { principalId: person?.principalId }));
  return Object.fromEntries(projects.map((place) => [place.project, place.roleId]));
}
/** GitSpace's next read of the installation after GitHub said something changed there, now. */
async function settled(): Promise<void> {
  await runInDurableObject(github(), (_instance, state) => { state.storage.sql.exec('UPDATE installation_reads SET due_at = 0'); });
  await runInDurableObject(github(), (instance) => instance.alarm());
}
/** GitSpace's next look at everybody who joined, now. */
async function look(): Promise<void> {
  await runInDurableObject(github(), (_instance, state) => { state.storage.sql.exec('UPDATE github_join_checks SET due_at = 0'); });
  await runInDurableObject(github(), (instance) => instance.alarm());
}
const changed = async () => z.object({ changed: z.custom<ChangedRepository[]>() }).parse(await value(owner, 'team.repositories.list')).changed;
/** What Needs you says about repositories. */
const waits = async (from: TestBrowser) => z.object({ settings: z.array(z.object({ id: z.string(), title: z.string() })) }).parse(await value(from, 'needsYou.list')).settings.filter(({ id }) => id.startsWith('repository:')).map(({ title }) => title);
/** The Storefront repository is renamed, and Sam makes another one with its former name, which he administers. */
async function nameTaken(): Promise<{ first: number; other: number }> {
  const first = hub.repositories[1];
  if (!first) throw new Error('No repository');
  hub.rename(first, 'crumbco/storefront-core');
  expect(await hub.tell('repository', { action: 'renamed' })).toBe(202);
  const other = hub.repository('crumbco/storefront', { [SAM]: 'admin' });
  expect(await hub.tell('repository', { action: 'created' })).toBe(202);
  await settled();
  return { first: first.id, other: other.id };
}

describe('joining', () => {
  it('goes by the repository a project was connected to when another one has its name, until an Owner or Admin says which is right', async () => {
    await letIn();
    await joinAs({ id: THEO });
    const both = { 'Riverbend Bakery': 'contributor', Storefront: 'contributor' };
    expect(await placesOf('theolind')).toEqual(both);
    const { other } = await nameTaken();

    expect((await joinAs({ id: SAM })).answer).toMatchObject({ status: 'refused', reason: 'no-project' });
    await look();
    expect(await placesOf('theolind')).toEqual(both);
    expect(await changed()).toEqual([{ projectId: storefront, project: 'Storefront', repository: 'crumbco/storefront', number: other, since: expect.any(String) }]);
    expect(await value(owner, 'team.join.preview', { organizationId: ORGANIZATION, writers: false })).toMatchObject({ people: 0, projects: [{ project: 'Riverbend Bakery' }] });

    const confirm = { projectId: storefront, repository: 'crumbco/storefront', number: other };
    const member = await browser();
    await actAs(member.deviceId, 'p-ines', 'member');
    expect([await waits(owner), await waits(member)]).toEqual([['Storefront’s repository isn’t the same one any more'], []]);
    expect((await call(member, 'team.repositories.list')).ok).toBe(false);
    expect((await call(member, 'team.repositories.confirm', confirm)).ok).toBe(false);
    expect((await call(owner, 'team.repositories.confirm', { ...confirm, number: other + 1 })).text).toContain('Look again');
    const admin = await browser();
    await actAs(admin.deviceId, 'p-maya', 'admin');
    await value(admin, 'team.repositories.confirm', confirm);
    expect(await changed()).toEqual([]);
    expect(await waits(owner)).toEqual([]);
    expect((await joinAs({ id: SAM })).answer).toMatchObject({ status: 'in', projects: [{ project: 'Storefront', role: 'Contributor' }] });
    await look();
    expect(await placesOf('theolind')).toEqual({ 'Riverbend Bakery': 'contributor' });
  });

  it('follows a repository to its new name, and back', async () => {
    await letIn();
    await joinAs({ id: THEO });
    const repository = hub.repositories[1];
    if (!repository) throw new Error('No repository');
    hub.rename(repository, 'crumbco/storefront-core');
    await hub.tell('repository', { action: 'renamed' });
    await settled();
    hub.member(15, 'inesfaro');
    repository.people.set(15, 'read');
    expect((await joinAs({ id: 15 })).answer).toMatchObject({ status: 'in', projects: [{ project: 'Storefront', role: 'Viewer' }] });
    await look();
    expect(await placesOf('theolind')).toMatchObject({ Storefront: 'contributor' });
    expect(await changed()).toEqual([]);
  });

  it('drops the row once the name is the project’s repository’s again', async () => {
    await nameTaken();
    expect(await changed()).toHaveLength(1);
    const [, first, other] = hub.repositories;
    if (!first || !other) throw new Error('No repositories');
    hub.rename(other, 'crumbco/sams-storefront');
    hub.rename(first, 'crumbco/storefront');
    await hub.tell('repository', { action: 'renamed' });
    await settled();
    expect(await changed()).toEqual([]);
  });

  it('drops the row once the other repository is gone, and GitHub answers the name with the project’s own', async () => {
    await nameTaken();
    expect(await changed()).toHaveLength(1);
    hub.repositories.pop();
    await hub.tell('repository', { action: 'deleted' });
    await settled();
    expect(await changed()).toEqual([]);
  });
});

describe('tokens', () => {
  it('are made for the repository’s number, and for no other that has its name', async () => {
    const { token } = await github().repositoryToken('crumbco/storefront', 'write', storefront);
    expect(token).toContain('contents');
    expect(hub.minted.at(-1)).toEqual({ repository_ids: [hub.repositories[1]?.id] });
    await nameTaken();
    const minted = hub.minted.length;
    await runInDurableObject(github(), async (instance) => {
      await expect(instance.repositoryToken('crumbco/storefront', 'read', storefront)).rejects.toThrow('is a different repository now');
      await expect(instance.canWrite('crumbco/storefront', 'samode', storefront)).rejects.toThrow('is a different repository now');
      await expect(instance.pullRequestFiles('crumbco/storefront', 1, storefront)).rejects.toThrow('is a different repository now');
    });
    expect(hub.minted.slice(minted).filter((entry) => entry.repositories || entry.repository_ids)).toEqual([]);
  });

  it('of a person are not given for another repository that has its name, covered by the App or not', async () => {
    vi.spyOn(CredentialVaultDO.prototype, 'openGitHubPersonTokens').mockResolvedValue([{ kind: 'fine-grained', login: 'samode', token: `person:${SAM}`, expiresAt: null }]);
    hub.repositories[1]?.people.set(SAM, 'write');
    expect(await github().personRepositoryToken('p-sam', 'crumbco/storefront', 'write', null, storefront)).toMatchObject({ token: `person:${SAM}`, source: 'fine-grained' });
    await nameTaken();
    const refused = async () => runInDurableObject(github(), async (instance) => {
      // What GitHub answered a token before is asked again after a few minutes.
      const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000);
      await expect(instance.personRepositoryToken('p-sam', 'crumbco/storefront', 'write', null, storefront)).rejects.toThrow('is a different repository now');
      await expect(instance.holderRepositoryToken('p-sam', ['p-sam'], 'crumbco/storefront', storefront)).rejects.toThrow('is a different repository now');
      later.mockRestore();
    });
    await refused();
    await runInDurableObject(github(), (_instance, state) => { state.storage.sql.exec('DELETE FROM installation_repositories'); });
    await refused();
  });

  it('and the App go with a repository to its new name', async () => {
    const repository = hub.repositories[1];
    if (!repository) throw new Error('No repository');
    hub.rename(repository, 'crumbco/storefront-core');
    await hub.tell('repository', { action: 'renamed' });
    await settled();
    const access = await originAccess(env, 'git@github.com:crumbco/storefront.git', storefront);
    expect(access).toMatchObject({ kind: 'github-app', repository: 'crumbco/storefront', remote: 'https://github.com/crumbco/storefront-core.git' });
    if (access.kind === 'github-app') await access.auth('read');
    expect(hub.minted.at(-1)).toEqual({ repository_ids: [repository.id] });
    expect((await github().state()).installations[0]?.projects).toContainEqual({ id: storefront, name: 'Storefront', repository: 'crumbco/storefront-core' });
    // For a project that never had the repository, its former name is nobody's.
    expect(await originAccess(env, 'https://github.com/crumbco/storefront', null)).toEqual({ kind: 'public', remote: 'https://github.com/crumbco/storefront.git' });
  });

  it('go on while the number is not known, which is learned at the first use', async () => {
    await runInDurableObject(index(), (_instance, state) => { state.storage.sql.exec('DELETE FROM project_repository_numbers'); });
    hub.down = true;
    await runInDurableObject(github(), async (instance, state) => {
      state.storage.sql.exec('UPDATE installation_repositories SET repository_number = NULL');
      await expect(instance.repositoryToken('crumbco/storefront', 'read', storefront)).rejects.toThrow('GitHub answered 503');
    });
    hub.down = false;
    // GitHub could not say which it is, so the token is for the name, as before.
    await github().repositoryToken('crumbco/storefront', 'read', storefront);
    expect(hub.minted.at(-1)).toEqual({ repositories: ['storefront'] });
    expect(await index().repositoryNumber(storefront, 'crumbco/storefront')).toBeNull();
    await runInDurableObject(github(), async (instance) => {
      const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
      await instance.repositoryToken('crumbco/storefront', 'read', storefront);
      later.mockRestore();
    });
    expect(hub.minted.at(-1)).toEqual({ repository_ids: [hub.repositories[1]?.id] });
    expect(await index().repositoryNumber(storefront, 'crumbco/Storefront')).toBe(hub.repositories[1]?.id);
  });
});

it('a push to another repository that has the name moves nothing in the project', async () => {
  const { first, other } = await nameTaken();
  const push = async (id: number, name = 'crumbco/storefront') => {
    await hub.tell('push', { ref: 'refs/heads/main', after: 'a'.repeat(40), repository: { id, full_name: name, html_url: `https://github.com/${name}` }, sender: { login: 'samode' }, commits: [] });
    return (await github().state()).deliveries[0]?.outcome;
  };
  expect(await push(other)).toContain('for 0 projects');
  expect(await push(first, 'crumbco/storefront-core')).toContain('for 1 project');
});

it('reads an installation once for the events of a moment, and a few times more when GitHub does not answer', async () => {
  const reads = () => runInDurableObject(github(), async (_instance, state) => ({ waiting: state.storage.sql.exec<{ due_at: number; failures: number }>('SELECT due_at, failures FROM installation_reads').toArray(), alarm: await state.storage.getAlarm() }));
  const [, repository] = hub.repositories;
  if (!repository) throw new Error('No repository');
  const before = hub.lists;
  hub.rename(repository, 'crumbco/storefront-core');
  const from = Date.now();
  for (const action of ['edited', 'renamed', 'privatized', 'publicized']) await hub.tell('repository', { action });
  const { waiting: [first], alarm } = await reads();
  expect(hub.lists).toBe(before);
  expect(alarm).toBe(first?.due_at);
  expect((first?.due_at ?? 0) - from).toBeLessThanOrEqual(5_000 + (Date.now() - from));
  await settled();
  expect(hub.lists).toBe(before + 1);
  expect((await reads()).waiting).toEqual([]);
  expect((await github().state()).installations[0]?.projects).toContainEqual({ id: storefront, name: 'Storefront', repository: 'crumbco/storefront-core' });

  hub.down = true;
  await hub.tell('repository', { action: 'renamed' });
  const delays: number[] = [];
  for (let failures = 1; failures < 8; failures += 1) {
    const now = Date.now();
    await settled();
    const { waiting: [again] } = await reads();
    expect(again?.failures).toBe(failures);
    delays.push(Math.floor(((again?.due_at ?? 0) - now) / 60_000));
  }
  expect(delays).toEqual([1, 2, 4, 8, 16, 32, 64]);
  await settled();
  expect(await reads()).toEqual({ waiting: [], alarm: null });
});

describe('projects from the release before', () => {
  /** The objects as the release before stored them, and started again on this one. */
  async function former(): Promise<void> {
    await runInDurableObject(index(), async (_instance, state) => {
      state.storage.sql.exec('DROP TABLE project_repository_numbers');
      new UserProjectIndexDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
    });
    await runInDurableObject(github(), async (_instance, state) => {
      for (const table of ['changed_repositories', 'repository_number_reads', 'installation_reads']) state.storage.sql.exec(`DROP TABLE ${table}`);
      for (const table of ['installation_repositories', 'deliveries']) state.storage.sql.exec(`ALTER TABLE ${table} DROP COLUMN repository_number`);
      new GitHubAppDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      expect(await state.storage.getAlarm()).not.toBeNull();
      // The test runs what is due itself.
      await state.storage.deleteAlarm();
    });
  }
  const numbers = async () => (await index().repositoryNumbers()).map((entry) => [entry.repository, entry.number]).sort();

  it('get their numbers once, on the alarm; until then nobody joins by them, nobody loses a place, and tokens go on', async () => {
    await letIn();
    await joinAs({ id: THEO });
    const places = await placesOf('theolind');
    hub.repository('ovenworks/controller', {}, true);
    const oven = await project('Oven Ops', 'git@github.com:ovenworks/controller.git');
    await project('Elsewhere', 'https://git.example.org/crumb/labels.git');
    await former();
    hub.repositories[0]?.people.set(SAM, 'write');

    hub.down = true;
    await runInDurableObject(github(), (instance) => instance.alarm());
    hub.down = false;
    expect(await numbers()).toEqual([]);
    expect((await joinAs({ id: SAM })).answer).toMatchObject({ status: 'refused', reason: 'no-project' });
    await runInDurableObject(github(), async (instance, state) => {
      const [again] = state.storage.sql.exec<{ due_at: number; failures: number }>('SELECT due_at, failures FROM repository_number_reads').toArray();
      expect(again).toEqual({ due_at: expect.any(Number), failures: 1 });
      state.storage.sql.exec('UPDATE repository_number_reads SET due_at = 0');
      await instance.alarm();
      expect(state.storage.sql.exec('SELECT 1 FROM repository_number_reads').toArray()).toEqual([]);
      // Run again, it changes nothing.
      state.storage.sql.exec('INSERT INTO repository_number_reads(id, due_at) VALUES (1, 0)');
      await instance.alarm();
    });
    expect(await numbers()).toEqual([['crumbco/bakery', 7001], ['crumbco/storefront', 7002], ['ovenworks/controller', 7003]]);
    expect(await index().repositoryNumber(oven, 'ovenworks/controller')).toBe(7003);
    expect(await placesOf('theolind')).toEqual(places);
    expect((await joinAs({ id: SAM })).answer).toMatchObject({ status: 'in', projects: [{ project: 'Riverbend Bakery' }] });
    // A project whose number is not known lets nobody in, whatever the App lists.
    hub.member(15, 'inesfaro');
    hub.repositories[0]?.people.set(15, 'write');
    await runInDurableObject(index(), (_instance, state) => { state.storage.sql.exec('DELETE FROM project_repository_numbers'); });
    expect((await joinAs({ id: 15 })).answer).toMatchObject({ status: 'refused', reason: 'no-project' });
    await look();
    expect(await placesOf('theolind')).toEqual(places);
  });
});
