// Which sites agents open in somebody's Chrome: a project's list, which Leads decide, a person's own, and what an agent
// that needs a site hears of their answer.
import { env, runInDurableObject } from 'cloudflare:test';
import { browserOriginHash, type LifecycleActor } from '@gitspace/protocol-environment';
import { SITE_CHOICES, SITE_OPENED, type RuntimeSiteQuestion } from '@gitspace/protocol-runtime';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { chromeSites } from '../src/chrome-sites.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import { bakery, member } from './bakery.js';

interface Person { (path: string, input: unknown): Promise<unknown>; principalId: string }
const Site = z.object({ pattern: z.string(), level: z.string(), app: z.boolean(), by: z.string().nullable(), proposed: z.boolean() });
const ProjectList = z.object({ sites: z.array(Site), mayAllow: z.boolean(), leads: z.array(z.string()) });
const OwnList = z.object({
  sites: z.array(z.object({ pattern: z.string(), projects: z.array(z.string()) })),
  projects: z.array(z.object({ id: z.string(), always: z.boolean(), offer: z.boolean(), missing: z.array(Site) })),
});
const Needs = z.object({ settings: z.array(z.object({ id: z.string(), page: z.string(), item: z.string().nullable() })) });
/** What a call answers, read as `schema`. */
async function value<T>(schema: z.ZodType<T>, person: Person, path: string, input: unknown): Promise<T> {
  const answer = await person(path, input), read = z.object({ status: z.literal('ok'), value: z.unknown() }).safeParse(answer);
  if (!read.success) throw new Error(`${path}: ${JSON.stringify(answer)}`);
  return schema.parse(read.data.value);
}
const patterns = (sites: readonly { pattern: string }[]): string[] => sites.map(({ pattern }) => pattern);
async function people() {
  const { projectId, spaceId } = await bakery();
  return { projectId, spaceId, mina: await member(projectId, 'lead', 'mina'), sam: await member(projectId, 'engineer', 'sam') };
}
afterEach(() => { vi.restoreAllMocks(); });

it('a Lead allows a site at once, anybody else proposes one, which a Lead finds in Needs you and decides', async () => {
  const { projectId, mina, sam } = await people();
  expect((await value(ProjectList, mina, 'projects.sites.put', { projectId, pattern: 'https://Orders.example/today', level: 'interact', app: false })).sites).toEqual([{ pattern: 'orders.example', level: 'interact', app: false, by: expect.any(String), proposed: false }]);
  const proposed = await value(ProjectList, sam, 'projects.sites.put', { projectId, pattern: 'maps.example', level: 'read', app: false });
  expect(proposed.mayAllow).toBe(false);
  expect(proposed.sites.map(({ pattern, proposed: waits }) => [pattern, waits])).toEqual([['maps.example', true], ['orders.example', false]]);
  // Somebody who only proposes neither raises a site nor takes one off, and decides nothing.
  expect(JSON.stringify(await sam('projects.sites.put', { projectId, pattern: 'orders.example', level: 'full', app: false }))).toContain('orders.example is allowed already');
  expect(JSON.stringify(await sam('projects.sites.remove', { projectId, pattern: 'orders.example' }))).toContain('Only a Lead');
  expect(await sam('projects.sites.decide', { projectId, pattern: 'maps.example', allow: true })).toMatchObject({ status: 'error' });

  const rows = async (person: Person) => (await value(Needs, person, 'needsYou.list', {})).settings.filter(({ page }) => page === 'project-sites').map(({ item }) => item);
  expect(await rows(mina)).toEqual(['maps.example']);
  expect(await rows(sam)).toEqual([]);
  expect((await value(ProjectList, mina, 'projects.sites.decide', { projectId, pattern: 'maps.example', allow: true })).sites.every((site) => !site.proposed)).toBe(true);
  expect(await rows(mina)).toEqual([]);
  expect(JSON.stringify(await mina('projects.sites.put', { projectId, pattern: 'not a site', level: 'read', app: false }))).toContain('Write a site as example.com');
});

it('takes over what the Environment declares: approved sites as they were, the others as proposals, and none twice', async () => {
  const { projectId, mina } = await people();
  const project = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`), base = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  await runInDurableObject(project, (instance) => { instance.ensureBaseWorkspace({ userId: env.ACCOUNT_ID, projectId }); });
  const saved = async (expected: number | null, ...origins: string[]) => { await project.saveEnvironmentRevision({ expected, snapshot: { instructions: '# Ovens', profiles: [], browser: { origins } }, summary: 'Sites', by: 'mina', via: null }); };
  await saved(null, 'orders.example', 'maps.example');
  const human: LifecycleActor = { actorId: 'mina', machineId: 'browser', kind: 'browser', lifecycleControl: true }, at = { projectId, workspaceId: projectId };
  await base.refreshBrowserOrigins(at);
  // As a project approved a site before it had a list.
  await base.mutateLifecycleState(at, { op: 'approval', scope: 'project', executionHash: await browserOriginHash('orders.example'), approved: true, level: 'interact' }, human);
  await runInDurableObject(project, (_instance, state) => { state.storage.sql.exec('DELETE FROM project_sites; DELETE FROM project_sites_adopted'); });
  const listed = await value(ProjectList, mina, 'projects.sites.get', { projectId });
  expect(listed.sites.map(({ pattern, level, proposed, by }) => ({ pattern, level, proposed, by }))).toEqual([
    { pattern: 'maps.example', level: 'read', proposed: true, by: null }, { pattern: 'orders.example', level: 'interact', proposed: false, by: null },
  ]);
  expect((await base.refreshBrowserOrigins(at)).sites).toEqual([{ pattern: 'orders.example', level: 'interact' }]);
  // Declined and taken off: a revision that still names them brings neither back.
  await value(ProjectList, mina, 'projects.sites.decide', { projectId, pattern: 'maps.example', allow: false });
  await value(ProjectList, mina, 'projects.sites.remove', { projectId, pattern: 'orders.example' });
  await saved(1, 'orders.example', 'maps.example', 'new.example');
  expect((await base.refreshBrowserOrigins(at)).sites).toEqual([]);
  expect((await value(ProjectList, mina, 'projects.sites.get', { projectId })).sites.map(({ pattern, proposed }) => [pattern, proposed])).toEqual([['new.example', true]]);
});

it('a person’s own Chrome opens what both lists have; “always” adds what the project allows later, and one taken off stays off', async () => {
  const { projectId, mina, sam } = await people();
  const allow = (pattern: string) => value(ProjectList, mina, 'projects.sites.put', { projectId, pattern, level: 'read', app: false });
  const open = async () => patterns(await chromeSites(env, projectId, sam.principalId, (await value(ProjectList, mina, 'projects.sites.get', { projectId })).sites));
  await allow('orders.example');
  expect(await open()).toEqual([]);
  const offered = (await value(OwnList, sam, 'settings.sites.get', {})).projects.find(({ id }) => id === projectId);
  expect(offered).toMatchObject({ always: false, offer: true, missing: [{ pattern: 'orders.example' }] });
  await value(OwnList, sam, 'settings.sites.change', { kind: 'add', patterns: ['orders.example', 'recipes.example'], project: { id: projectId, always: true } });
  // recipes.example is on Sam's list alone: no project's agents open it.
  expect(await open()).toEqual(['orders.example']);
  await allow('maps.example');
  expect(await open()).toEqual(['maps.example', 'orders.example']);
  await value(OwnList, sam, 'settings.sites.change', { kind: 'remove', pattern: 'maps.example' });
  expect(await open()).toEqual(['orders.example']);
  const now = await value(OwnList, sam, 'settings.sites.get', {});
  expect(now.projects.find(({ id }) => id === projectId)).toMatchObject({ always: true, offer: false, missing: [{ pattern: 'maps.example' }] });
  expect(now.sites).toEqual([{ pattern: 'orders.example', projects: [expect.any(String)] }, { pattern: 'recipes.example', projects: [] }]);
  // A team Chrome goes by the project's list alone.
  expect(patterns(await chromeSites(env, projectId, null, [{ pattern: 'maps.example' }]))).toEqual(['maps.example']);
});

it('somebody whose Chrome was approved for the project before there were lists goes on as before, unasked', async () => {
  const { projectId, mina, sam } = await people();
  const relay = env.RELAY.getByName(env.RELAY_NAME), pairingId = crypto.randomUUID(), forgotten = crypto.randomUUID(), other = crypto.randomUUID();
  const trust = await env.ACCOUNT_STATE.getByName(env.ACCOUNT_ID).browserTrust();
  const paired = (owner: string | null, id: string) => ({ pairingId: id, generation: 2, trust, ownerPrincipal: owner, state: 'confirmed', code: null, expiresAt: null, publicKey: 'key', note: '' });
  await runInDurableObject(relay, async (_instance, state) => {
    await state.storage.delete('browser.relay.approved-before-lists');
    await state.storage.put('browser.relay.pairings', { pairings: [paired(sam.principalId, pairingId), paired(null, other), paired(mina.principalId, forgotten)] });
    // A row from long ago, which nothing reads any more, keeps nobody from going on.
    await state.storage.put('browser.relay.project:long-gone', { approvals: 'unknown' });
    // Mina's Chrome was paired again since: its old approval counts for nothing.
    await state.storage.put(`browser.relay.project:${projectId}`, { revision: 1, defaultPairingId: null, approvals: [{ pairingId, powers: [], generation: 2, approvalId: crypto.randomUUID() }, { pairingId: other, powers: [], generation: 2, approvalId: crypto.randomUUID() }, { pairingId: forgotten, powers: [], generation: 1, approvalId: crypto.randomUUID() }] });
  });
  await value(ProjectList, mina, 'projects.sites.put', { projectId, pattern: 'orders.example', level: 'full', app: false });
  const of = async (person: Person) => (await value(OwnList, person, 'settings.sites.get', {})).projects.find(({ id }) => id === projectId);
  expect(patterns(await chromeSites(env, projectId, sam.principalId, [{ pattern: 'orders.example' }]))).toEqual(['orders.example']);
  expect(await of(sam)).toMatchObject({ always: true, offer: false, missing: [] });
  expect(await of(mina)).toMatchObject({ always: false, offer: true, missing: [{ pattern: 'orders.example' }] });
});

it('an agent’s question: whose Chrome it is may open the site where the project allows it, else asks a Lead, whose decision the agent hears', async () => {
  const { projectId, spaceId, mina, sam } = await people();
  // Only who holds a workspace answers its agent.
  const holds = async (next: Person, last?: Person) => {
    if (last) expect(await last('workspace.handle.release', { workspaceId: spaceId })).toMatchObject({ status: 'ok' });
    expect(await next('workspace.handle.claim', { workspaceId: spaceId })).toMatchObject({ status: 'ok' });
  };
  const question = (host: string, person: Person): RuntimeSiteQuestion => ({ host, level: 'interact', reason: 'To check the order.', callId: 'call', browser: 'Work laptop', owner: { principalId: person.principalId, name: 'Sam' } });
  let asked: RuntimeSiteQuestion | null = question('orders.example', sam);
  vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeSiteQuestion').mockImplementation(async () => asked);
  const told: { questionId: string; choice: string; text: string; by: string }[] = [];
  vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeSiteAnswered').mockImplementation(async (_at, { questionId, choice, text, starter }) => { told.push({ questionId, choice, text, by: starter.principalId }); });
  const answer = (person: Person, chosen: string, level = 'interact') => person('projects.sites.answer', { projectId, workspaceId: spaceId, questionId: 'question', answer: chosen, level });

  // Mina leads the project, but it is Sam's Chrome.
  await holds(mina);
  expect(JSON.stringify(await answer(mina, 'open'))).toContain('only they can open a site there');
  await holds(sam, mina);
  expect(JSON.stringify(await answer(sam, 'open'))).toContain('ask a Lead');
  await value(z.object({}), sam, 'projects.sites.answer', { projectId, workspaceId: spaceId, questionId: 'question', answer: 'ask', level: 'interact' });
  expect(told).toEqual([]);
  expect((await value(ProjectList, mina, 'projects.sites.get', { projectId })).sites).toEqual([expect.objectContaining({ pattern: 'orders.example', level: 'interact', proposed: true })]);
  await value(ProjectList, mina, 'projects.sites.decide', { projectId, pattern: 'orders.example', allow: true });
  expect(told).toEqual([{ questionId: 'question', choice: SITE_OPENED, text: expect.stringContaining('orders.example is open to you'), by: mina.principalId }]);
  // It went on Sam's list when they asked, so the agent can go on at once.
  expect(patterns(await chromeSites(env, projectId, sam.principalId, [{ pattern: 'orders.example' }]))).toEqual(['orders.example']);

  // A Lead whose own Chrome it is allows the site and opens it in one answer.
  await holds(mina, sam);
  told.length = 0; asked = question('maps.example', mina);
  expect(await answer(mina, 'open')).toMatchObject({ status: 'ok' });
  expect(told.map(({ choice }) => choice)).toEqual([SITE_OPENED]);
  expect((await value(ProjectList, sam, 'projects.sites.get', { projectId })).sites.find(({ pattern }) => pattern === 'maps.example')).toMatchObject({ level: 'interact', proposed: false });
  asked = null;
  expect(JSON.stringify(await answer(mina, 'open'))).toContain('answered already');
  // Whoever holds the workspace may send the agent to the cloud browser, which opens nothing.
  await holds(sam, mina);
  told.length = 0; asked = question('bank.example', mina);
  expect(await answer(sam, 'cloud')).toMatchObject({ status: 'ok' });
  expect(told.map(({ choice }) => choice)).toEqual([SITE_CHOICES.cloud]);
  expect(patterns((await value(ProjectList, mina, 'projects.sites.get', { projectId })).sites)).toEqual(['maps.example', 'orders.example']);
});
