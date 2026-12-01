import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { credentialProtocolBase64, signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { parse, stringify } from 'devalue';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { actAs } from './principals.js';
import { auditOutbox, browser, recoveryProof, type TestBrowser } from './fixtures/passkeys.js';
import { secretUser } from '../src/secret-delivery.js';
import { turnCommitCredits } from '../src/turn-starters.js';

type Caller = TestBrowser & { principalId: string };
/** The account's Owner's browser, or a browser of a new person with `accountRole`. */
async function caller(accountRole: 'owner' | 'admin' | 'member' = 'owner'): Promise<Caller> {
  const from = await browser();
  if (accountRole === 'owner') return { ...from, principalId: env.ACCOUNT_ID };
  const principalId = `p-${accountRole}-${crypto.randomUUID()}`;
  await actAs(from.deviceId, principalId, accountRole);
  return { ...from, principalId };
}
const Answer = z.object({ status: z.string(), value: z.unknown().optional() });
/** One signed `/rpc` call from `from`, with a step-up when given; the answer's text. */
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
/** The recovery-key proof the create-bot dialog sends for `input`. */
async function proofFor(from: TestBrowser, input: unknown): Promise<string> {
  const stepUp = procedureStepUp('bots.create', input);
  if (!stepUp) throw new Error('bots.create takes a step-up');
  return recoveryProof(from, stepUp.action);
}
const Bot = z.object({ principalId: z.string(), kind: z.literal('bot'), accountRole: z.string(), status: z.string(), bot: z.object({ handle: z.string(), description: z.string(), sponsor: z.object({ principalId: z.string(), name: z.string() }).nullable() }) });
/** A bot made by `from` with `sponsorId`, confirmed with a passkey; its handle unique to the test unless given. */
async function createBot(from: TestBrowser, sponsorId: string, extra: { handle?: string; projects?: { projectId: string; roleId: string }[] } = {}) {
  const input = { name: 'Release bot', handle: extra.handle ?? `r${crypto.randomUUID().slice(0, 8)}-bot`, description: 'Cuts releases', sponsorId, projects: extra.projects ?? [] };
  return Bot.parse(await value(from, 'bots.create', input, await proofFor(from, input)));
}
/** A project in the account's index, named Crumb. */
async function project(): Promise<string> {
  const projectId = `project-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name: 'Crumb', repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.setProjectLifecycle(created.revision, 'active'));
  return projectId;
}

it('creates a bot only for an Owner or Admin, with a passkey naming its handle and its sponsor', async () => {
  const [admin, member] = await Promise.all([caller('admin'), caller('member')]);
  const input = { name: 'Release bot', handle: 'release-bot', description: 'Cuts releases', sponsorId: admin.principalId, projects: [] };
  expect(await call(member, 'bots.create', input, await proofFor(member, input))).toContain('Your account role (Member) can\'t manage bots');
  expect(await call(admin, 'bots.create', input)).toContain('use your recovery key, to confirm this');
  expect(await call(admin, 'bots.create', input, await proofFor(admin, { ...input, handle: 'deploy-bot' }))).toContain('issued for another action');
  const bot = Bot.parse(await value(admin, 'bots.create', input, await proofFor(admin, input)));
  expect(bot).toMatchObject({ kind: 'bot', accountRole: 'member', status: 'active', bot: { handle: 'release-bot', description: 'Cuts releases', sponsor: { principalId: admin.principalId } } });
  expect((await auditOutbox()).filter((row) => row.action === 'bot.create')).toEqual([
    { action: 'bot.create', actor: admin.principalId, subject: bot.principalId, detail: { handle: 'release-bot', sponsor: admin.principalId, projects: [] }, confirmedWith: 'root' },
  ]);
});

it('keeps a bot handle unique, takes only an Owner or Admin as sponsor, and tells a sponsor someone else named', async () => {
  const [owner, admin, member] = await Promise.all([caller('owner'), caller('admin'), caller('member')]);
  const handle = `n${crypto.randomUUID().slice(0, 8)}-bot`;
  const bot = await createBot(owner, admin.principalId, { handle });
  expect(await call(owner, 'bots.create', { name: 'Again', handle, description: '', sponsorId: admin.principalId, projects: [] }, await proofFor(owner, { handle, sponsorId: admin.principalId }))).toContain(`${handle} is taken: pick another`);
  const other = { name: 'Deps', handle: `d${crypto.randomUUID().slice(0, 8)}-bot`, description: '', sponsorId: member.principalId, projects: [] };
  expect(await call(owner, 'bots.create', other, await proofFor(owner, other))).toContain(`A bot’s sponsor must be an Admin or Owner: ${member.principalId} is a Member`);
  const notices = z.array(z.object({ kind: z.string(), actor: z.string() }).loose()).parse(await value(admin, 'people.notices', {}));
  expect(notices).toContainEqual({ id: expect.any(Number), at: expect.any(String), kind: 'bot.sponsored', actor: owner.principalId, bot: { principalId: bot.principalId, name: 'Release bot', handle } });
  // Sponsoring their own bot tells no one.
  await createBot(admin, admin.principalId);
  expect(z.array(z.object({ kind: z.string() }).loose()).parse(await value(admin, 'people.notices', {})).filter((notice) => notice.kind === 'bot.sponsored')).toHaveLength(1);
});

it('lists bots with their sponsor among the account’s people, never online, and keeps their account role Member', async () => {
  const [owner, admin] = await Promise.all([caller('owner'), caller('admin')]);
  const bot = await createBot(owner, admin.principalId);
  const people = z.array(z.object({ principalId: z.string(), kind: z.string() }).loose()).parse(await value(admin, 'people.list', {}));
  expect(people.find((entry) => entry.principalId === bot.principalId)).toMatchObject({ kind: 'bot', email: null, passkeys: 0, bot: { sponsor: { principalId: admin.principalId, name: admin.principalId } } });
  expect(people.find((entry) => entry.principalId === admin.principalId)).toMatchObject({ kind: 'person', bot: null });
  const presence = z.array(z.object({ principalId: z.string() }).loose()).parse(await value(admin, 'people.presence', {}));
  expect(presence.map((entry) => entry.principalId)).not.toContain(bot.principalId);
  // A bot is never invited or made Admin: its account role is Member.
  expect(await call(owner, 'people.setAccountRole', { principalId: bot.principalId, accountRole: 'admin' })).toContain('A bot’s account role is Member, never more');
});

it('lets a Lead add a bot to their project and change its role, within their own role there', async () => {
  const owner = await caller('owner');
  const projectId = await project();
  const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
  const coordinator = await index.createProjectRole({ name: 'Coordinator', description: 'Manages members.', allowed: ['members.manage', 'chatter.post'] });
  const poster = await index.createProjectRole({ name: 'Poster', description: 'Posts.', allowed: ['chatter.post'] });
  const [lead, organizer] = await Promise.all([caller('member'), caller('member')]);
  await index.putProjectMember({ projectId, principalId: lead.principalId, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  await index.putProjectMember({ projectId, principalId: organizer.principalId, roleId: coordinator.roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  const bot = await createBot(owner, env.ACCOUNT_ID);
  const member = (roleId: string) => ({ projectId, principalId: bot.principalId, roleId });
  expect(await call(organizer, 'projects.members.add', member('engineer'))).toContain('Engineer is above your own project role in Crumb (Coordinator): you give a bot roles within your own');
  expect(await value(organizer, 'projects.members.add', member(poster.roleId))).toMatchObject({ principalId: bot.principalId, roleId: poster.roleId });
  expect(await value(lead, 'projects.members.setRole', member('engineer'))).toMatchObject({ principalId: bot.principalId, roleId: 'engineer', accountRole: 'member' });
  expect(await call(organizer, 'projects.members.setRole', member('lead'))).toContain('Lead is above your own project role in Crumb (Coordinator)');
  // At creation, the creator's own roles bound it too.
  expect(await createBot(owner, env.ACCOUNT_ID, { projects: [{ projectId, roleId: 'engineer' }] })).toMatchObject({ kind: 'bot' });
  expect(z.array(z.object({ principalId: z.string(), roleId: z.string() }).loose()).parse(await value(lead, 'projects.members.list', { projectId })).filter((row) => row.principalId === bot.principalId).map((row) => row.roleId)).toEqual(['engineer']);
});

it('gives a bot with a project role a scripts secret, and never a cleared shell', async () => {
  const owner = await caller('owner');
  const projectId = await project();
  const bot = await createBot(owner, env.ACCOUNT_ID, { projects: [{ projectId, roleId: 'engineer' }] });
  const secrets = env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID);
  await secrets.bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(crypto.getRandomValues(new Uint8Array(32))) });
  await secrets.put({ projectId, name: 'DEPLOY_KEY', value: 'deploy-value', updatedBy: env.ACCOUNT_ID });
  const roleIds = (await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).projectRoles()).map((role) => role.roleId);
  const rule = (delivery: { kind: 'scripts' } | { kind: 'shell'; minutes: number }) => ({ accountRoles: [], projectRoles: [{ projectId, roles: ['engineer'] }], whileHolding: false, delivery, shellForbidden: false });
  await secrets.setRule({ target: { scope: 'project', projectId, name: 'DEPLOY_KEY' }, rule: rule({ kind: 'scripts' }), roleIds, updatedBy: env.ACCOUNT_ID });
  const user = await secretUser(env, env.ACCOUNT_ID, { principalId: bot.principalId, projectId, workspaceId: null });
  expect(user.actor).toMatchObject({ kind: 'bot', accountRole: 'member', projectRole: 'engineer' });
  expect((await secrets.materialize({ projectId, names: ['DEPLOY_KEY'], workspaceId: null, user, channel: 'script' })).map((secret) => secret.value)).toEqual(['deploy-value']);
  await secrets.setRule({ target: { scope: 'project', projectId, name: 'DEPLOY_KEY' }, rule: rule({ kind: 'shell', minutes: 30 }), roleIds, updatedBy: env.ACCOUNT_ID });
  const holding = { ...user, actor: { ...user.actor, holding: true } };
  await runInDurableObject(secrets, (instance) => {
    expect(() => instance.openShells({ projectId, workspaceId: projectId, names: ['DEPLOY_KEY'], minutes: 5, user: holding, confirmedWith: null })).toThrow('A bot has no passkey, so DEPLOY_KEY never opens in its shell');
  });
});

it('authors a bot’s commits as <handle>@bots.<account host>', async () => {
  const owner = await caller('owner');
  const handle = `c${crypto.randomUUID().slice(0, 8)}-bot`;
  const bot = await createBot(owner, env.ACCOUNT_ID, { handle });
  const credits = await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:bot-commits-${crypto.randomUUID()}`), (_instance, state) =>
    turnCommitCredits(env, state.storage, { principalId: bot.principalId, via: null, deviceId: null, turnId: 'turn-bot', system: false }));
  expect(credits.principal).toEqual({ principalId: bot.principalId, git: { name: 'Release bot', email: `${handle}@bots.${new URL(env.ACCOUNT_URL).host}` } });
});

it('names a bot’s sponsor at the time on what it does, in the audit log', async () => {
  const [owner, admin] = await Promise.all([caller('owner'), caller('admin')]);
  const bot = await createBot(owner, admin.principalId);
  const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
  await vault.appendAccountAudit({ actor: bot.principalId, action: 'machine.sleep', subject: null, via: 'Claude Code', detail: {} });
  // Reassigned afterwards: the earlier row keeps the sponsor it had.
  await value(owner, 'bots.reassign', { principalId: bot.principalId, sponsorId: env.ACCOUNT_ID });
  await vault.forwardAudit();
  const page = z.object({ entries: z.array(z.object({ action: z.string(), actor: z.string() }).loose()) }).parse(await value(owner, 'audit.list', { filter: { actor: bot.principalId } }));
  expect(page.entries.map((row) => [row.action, row.actor])).toEqual([['machine.sleep', `Release bot (sponsored by ${admin.principalId}) via Claude Code`]]);
});
