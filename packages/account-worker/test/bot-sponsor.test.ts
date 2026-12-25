import { credentialProtocolBase64, signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { parse, stringify } from 'devalue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ProjectSecretsDO, SecretUser, SponsoredUse } from '../src/project-secrets.js';
import { deliverSecrets, type SecretDeliveryInput } from '../src/secret-delivery.js';
import { browser, recoveryProof, type TestBrowser } from './fixtures/passkeys.js';
import { actAs } from './principals.js';

// A sponsor approves each use of their bot's `sponsor`-delivered secrets with a passkey (TEAMS-DESIGN §10, approvals
// map B4b): a use asks and waits, the sponsor gets a Needs-you row, an approval covers that one use, a denial fails it
// with the reason, only the sponsor decides, a blocked bot is refused, and the value is never in the row or the audit.

const NAME = 'NPM_PUBLISH_TOKEN';
type Caller = TestBrowser & { principalId: string };
async function caller(accountRole: 'owner' | 'admin' | 'member' = 'owner'): Promise<Caller> {
  const from = await browser();
  if (accountRole === 'owner') return { ...from, principalId: env.ACCOUNT_ID };
  const principalId = `p-${accountRole}-${crypto.randomUUID()}`;
  await actAs(from.deviceId, principalId, accountRole);
  return { ...from, principalId };
}
/** One signed `/rpc` call, as the bot `bot` when given, with a step-up proof when given. */
async function call(from: TestBrowser, path: string, input: unknown, options: { bot?: string; stepUp?: string } = {}) {
  const body = stringify({ v: 1, path, input });
  const target = options.bot === undefined ? '/rpc' : `/rpc?as=${encodeURIComponent(options.bot)}`;
  const headers = new Headers({
    'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID,
    'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: target, body: new TextEncoder().encode(body) }),
  });
  if (options.stepUp) headers.set(STEP_UP_HEADER, options.stepUp);
  const response = await SELF.fetch(new Request(new URL(target, env.ACCOUNT_URL), { method: 'POST', body, headers }));
  return { status: response.status, text: await response.text() };
}
const Answer = z.object({ status: z.literal('ok'), value: z.unknown() });
async function value(from: TestBrowser, path: string, input: unknown, options: { bot?: string; stepUp?: string } = {}): Promise<unknown> {
  const answered = await call(from, path, input, options);
  const parsed = Answer.safeParse(parse(answered.text));
  if (!parsed.success) throw new Error(`${path}: ${answered.text}`);
  return parsed.data.value;
}
/** Approves request `requestId` as `from`, with their passkey. */
async function approve(from: Caller, requestId: string) {
  const input = { requestId, decision: 'approved' };
  const stepUp = procedureStepUp('bots.secretRequests.decide', input);
  if (!stepUp) throw new Error('Approving takes a step-up');
  return call(from, 'bots.secretRequests.decide', input, { stepUp: await recoveryProof(from, stepUp.action) });
}

const BotSecretRows = z.object({ items: z.array(z.object({ kind: z.string() }).loose()) });
const BotSecretRow = z.object({ id: z.string(), kind: z.literal('bot-secret'), projectId: z.string(), botSecret: z.object({ requestId: z.string(), bot: z.object({ principalId: z.string(), name: z.string() }), name: z.string(), workspace: z.string(), use: z.object({ kind: z.string(), label: z.string() }) }) });
/** The `bot-secret` rows `from` sees in Needs you, and the whole answer's text. */
async function sponsorRows(from: TestBrowser) {
  const answer = await call(from, 'needsYou.list', {});
  const items = BotSecretRows.parse(Answer.parse(parse(answer.text)).value).items.flatMap((item) => item.kind === 'bot-secret' ? [BotSecretRow.parse(item)] : []);
  return { items, text: answer.text };
}

/** A bot sponsored by `sponsor`, holding its own secret `NAME` (value `secret`) on a `sponsor` rule. */
async function sponsoredBot(owner: Caller, sponsor: Caller, secret: string): Promise<string> {
  const input = { name: 'Release bot', handle: `r${crypto.randomUUID().slice(0, 8)}-bot`, description: 'Cuts releases', sponsorId: sponsor.principalId, projects: [] };
  const stepUp = procedureStepUp('bots.create', input);
  if (!stepUp) throw new Error('bots.create takes a step-up');
  const created = await call(owner, 'bots.create', input, { stepUp: await recoveryProof(owner, stepUp.action) });
  const bot = z.object({ status: z.literal('ok'), value: z.object({ principalId: z.string() }) }).parse(parse(created.text)).value.principalId;
  await env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(8)) });
  await value(sponsor, 'secrets.bot.set', { name: NAME, description: 'npm publish for @crumbco packages', value: secret }, { bot });
  await value(sponsor, 'secrets.bot.rule.set', { name: NAME, rule: { accountRoles: [], projectRoles: [], whileHolding: false, delivery: { kind: 'sponsor' }, shellForbidden: false } }, { bot });
  return bot;
}
/** A command of the bot's turn (a lifecycle phase) that needs `NAME`. */
const publish = (bot: string): SecretDeliveryInput => ({
  principalId: bot, actor: { principalId: bot, via: null, deviceId: null }, machineOwner: null, projectId: 'project-a', workspaceId: 'workspace-a', names: [NAME], purpose: 'publish', channel: 'script',
});
const fresh = () => ['bot', 'own', crypto.randomUUID()].join('-');

afterEach(() => { vi.restoreAllMocks(); });

describe('a sponsor approving each use of their bot’s secret', () => {
  it('pauses the use and gives the sponsor a row naming the bot, the secret, the workspace and the use; nobody else sees it', async () => {
    const [owner, sponsor, admin] = await Promise.all([caller('owner'), caller('admin'), caller('admin')]);
    const bot = await sponsoredBot(owner, sponsor, fresh());
    await expect(deliverSecrets(env, env.ACCOUNT_ID, publish(bot))).rejects.toThrow(`${NAME} is waiting for ${sponsor.principalId}’s approval`);
    // Asked again while it waits, the same request stands: one row.
    await expect(deliverSecrets(env, env.ACCOUNT_ID, publish(bot))).rejects.toThrow('is waiting for');
    const { items } = await sponsorRows(sponsor);
    expect(items).toEqual([expect.objectContaining({ projectId: 'project-a', botSecret: expect.objectContaining({ bot: { principalId: bot, name: 'Release bot' }, name: NAME, workspace: 'workspace-a', use: { kind: 'command', label: 'publish' } }) })]);
    expect((await sponsorRows(admin)).items).toEqual([]);
    expect((await sponsorRows(owner)).items).toEqual([]);
  }, 30_000);

  it('lets exactly the approved use through, with the sponsor’s passkey, and asks again for the next', async () => {
    const [owner, sponsor] = await Promise.all([caller('owner'), caller('admin')]);
    const secret = fresh();
    const bot = await sponsoredBot(owner, sponsor, secret);
    await expect(deliverSecrets(env, env.ACCOUNT_ID, publish(bot))).rejects.toThrow('is waiting for');
    const [row] = (await sponsorRows(sponsor)).items;
    if (row === undefined) throw new Error('No row');
    // Without the passkey, the decision isn't taken.
    const unconfirmed = await call(sponsor, 'bots.secretRequests.decide', { requestId: row.botSecret.requestId, decision: 'approved' });
    expect(unconfirmed).toMatchObject({ status: 403, text: expect.stringContaining('STEP_UP_ENROLL_REQUIRED') });
    await expect(deliverSecrets(env, env.ACCOUNT_ID, publish(bot))).rejects.toThrow('is waiting for');
    expect(Answer.parse(parse((await approve(sponsor, row.botSecret.requestId)).text)).value).toMatchObject({ requestId: row.botSecret.requestId, state: 'approved', decidedBy: sponsor.principalId });
    expect((await sponsorRows(sponsor)).items).toEqual([]);
    expect(await deliverSecrets(env, env.ACCOUNT_ID, publish(bot))).toEqual({ [NAME]: secret });
    // The approval covered that one use: the next asks again, with a new request.
    await expect(deliverSecrets(env, env.ACCOUNT_ID, publish(bot))).rejects.toThrow('is waiting for');
    const [again] = (await sponsorRows(sponsor)).items;
    expect(again?.botSecret.requestId).not.toBe(row.botSecret.requestId);
  }, 30_000);

  it('fails a denied use with the sponsor’s reason, and asks again for the next use', async () => {
    const [owner, sponsor] = await Promise.all([caller('owner'), caller('admin')]);
    const bot = await sponsoredBot(owner, sponsor, fresh());
    await expect(deliverSecrets(env, env.ACCOUNT_ID, publish(bot))).rejects.toThrow('is waiting for');
    const [row] = (await sponsorRows(sponsor)).items;
    if (row === undefined) throw new Error('No row');
    expect(await value(sponsor, 'bots.secretRequests.decide', { requestId: row.botSecret.requestId, decision: 'denied', reason: 'not before the freeze lifts' }))
      .toMatchObject({ state: 'denied', reason: 'not before the freeze lifts' });
    await expect(deliverSecrets(env, env.ACCOUNT_ID, publish(bot))).rejects.toThrow(`${sponsor.principalId} denied ${NAME} for this use: not before the freeze lifts`);
    await expect(deliverSecrets(env, env.ACCOUNT_ID, publish(bot))).rejects.toThrow('is waiting for');
  }, 30_000);

  it('lets only the bot’s sponsor decide: another Admin is refused, passkey or not', async () => {
    const [owner, sponsor, admin] = await Promise.all([caller('owner'), caller('admin'), caller('admin')]);
    const bot = await sponsoredBot(owner, sponsor, fresh());
    await expect(deliverSecrets(env, env.ACCOUNT_ID, publish(bot))).rejects.toThrow('is waiting for');
    const [row] = (await sponsorRows(sponsor)).items;
    if (row === undefined) throw new Error('No row');
    expect((await approve(admin, row.botSecret.requestId)).text).toContain(`Only ${sponsor.principalId} (its sponsor) approves Release bot’s use of its own secrets`);
    expect((await approve(owner, row.botSecret.requestId)).text).toContain('(its sponsor) approves');
    expect(await value(admin, 'bots.secretRequests.list', {})).toEqual([]);
    expect(await value(sponsor, 'bots.secretRequests.list', {})).toEqual([expect.objectContaining({ requestId: row.botSecret.requestId, state: 'open', name: NAME })]);
    await expect(deliverSecrets(env, env.ACCOUNT_ID, publish(bot))).rejects.toThrow('is waiting for');
  }, 30_000);

  it('never puts the value in the row, the audit log or the logs', async () => {
    const [owner, sponsor] = await Promise.all([caller('owner'), caller('admin')]);
    const secret = fresh();
    const logged: unknown[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(...args); });
    const bot = await sponsoredBot(owner, sponsor, secret);
    await expect(deliverSecrets(env, env.ACCOUNT_ID, publish(bot))).rejects.toThrow('is waiting for');
    const rows = await sponsorRows(sponsor);
    const [row] = rows.items;
    if (row === undefined) throw new Error('No row');
    expect(rows.text).not.toContain(secret);
    await approve(sponsor, row.botSecret.requestId);
    expect(await deliverSecrets(env, env.ACCOUNT_ID, publish(bot))).toEqual({ [NAME]: secret });
    const audit = await call(owner, 'audit.list', { filter: {} });
    expect(audit.text).toContain('secret.sponsor.approve');
    expect(audit.text).not.toContain(secret);
    expect(JSON.stringify(logged)).not.toContain(secret);
  }, 30_000);
});

describe('the sponsor gate in the secrets object', () => {
  const BOT = 'b-release';
  const SPONSOR = { principalId: 'p-theo', name: 'Theo' };
  const bot: SecretUser = {
    actor: { principalId: BOT, kind: 'bot', accountRole: 'member', projectRole: 'engineer', holding: true, device: 'machine' },
    name: 'Release bot', roleIds: [], projectName: 'Crumb', roleNames: {},
  };
  const sponsorRule = { accountRoles: [], projectRoles: [], whileHolding: false, delivery: { kind: 'sponsor' }, shellForbidden: false };
  async function seeded(instance: ProjectSecretsDO): Promise<void> {
    instance.bootstrap({ userId: 'user-a', vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(7)) });
    await instance.putBotSecret({ bot: BOT, name: NAME, description: 'npm publish', value: 'bot-own-value', updatedBy: BOT });
    instance.setBotSecretRule({ bot: BOT, name: NAME, rule: sponsorRule, updatedBy: BOT });
  }
  const use = (runKey: string, sponsor: SponsoredUse['sponsor'] = SPONSOR): SponsoredUse => ({ runKey, use: { kind: 'script', label: 'publish v1' }, sponsor });

  it('refuses a blocked bot’s use, asking no one', async () => {
    await runInDurableObject(env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`), async (instance: ProjectSecretsDO) => {
      await seeded(instance);
      const blocked = use('run-1', null);
      expect(() => instance.askSponsor({ projectId: 'project-a', names: [NAME], workspaceId: 'workspace-a', user: bot, sponsored: blocked, channel: 'script' }))
        .toThrow(`Release bot is blocked: it has no sponsor to approve ${NAME}, until an Admin or Owner takes it over`);
      await expect(instance.materialize({ projectId: 'project-a', names: [NAME], workspaceId: 'workspace-a', user: bot, sponsored: blocked, channel: 'script' })).rejects.toThrow('Release bot is blocked');
      expect(instance.openSponsorRequests([BOT])).toEqual([]);
    });
  });

  it('holds a bot’s script run unstarted, then lets that one run pull its secret once after approval', async () => {
    await runInDurableObject(env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`), async (instance: ProjectSecretsDO, state) => {
      await seeded(instance);
      const { scriptId } = await instance.submitScript({
        name: 'publish', description: 'Publishes the packages', scope: 'personal', submittedBy: BOT, submittedVia: 'agent in release',
        declaration: { body: 'npm publish', manifest: { secrets: [NAME], inputs: [], prompts: [], network: [], profile: null } },
        projectId: 'project-a', projectName: 'Crumb', workspaceId: 'workspace-a', conversationId: null,
      });
      state.storage.sql.exec("UPDATE approved_script_versions SET state = 'approved' WHERE script_id = ?", scriptId);
      const started = instance.startScriptRun({ scriptId, n: 1, inputs: {}, attemptId: 'attempt-1', projectId: 'project-a', workspaceId: 'workspace-a', principalId: BOT, machineId: 'm-1' });
      const runId = started.run.runId;
      const wait = instance.askSponsor({ projectId: 'project-a', names: [NAME], workspaceId: 'workspace-a', user: bot, sponsored: use(runId), channel: 'script' });
      expect(wait).toMatchObject({ refusal: `${NAME} is waiting for Theo’s approval`, requests: [{ raised: true, request: { name: NAME, runKey: runId, state: 'open', use: { kind: 'script', label: 'publish v1' } } }] });
      instance.holdScriptRun(runId);
      expect(instance.scriptRuns(scriptId, 5, null)).toMatchObject([{ runId, state: 'waiting-sponsor' }]);
      // While it waits, its machine can't pull the secret.
      await expect(instance.scriptRunValues({ runId, attemptId: 'attempt-1', projectId: 'project-a', workspaceId: 'workspace-a', user: bot, sponsor: SPONSOR })).rejects.toThrow('is waiting-sponsor');
      const requestId = wait?.requests[0]?.request.id ?? '';
      instance.decideSponsorRequest({ id: requestId, decision: 'approved', by: SPONSOR.principalId, confirmedWith: 'passkey-1', reason: null });
      expect(instance.askSponsor({ projectId: 'project-a', names: [NAME], workspaceId: 'workspace-a', user: bot, sponsored: use(runId), channel: 'script' })).toBeNull();
      instance.resumeScriptRun({ runId, attemptId: 'attempt-2', machineId: 'm-1' });
      const pull = () => instance.scriptRunValues({ runId, attemptId: 'attempt-2', projectId: 'project-a', workspaceId: 'workspace-a', user: bot, sponsor: SPONSOR });
      expect((await pull()).delivered).toEqual([{ name: NAME, scope: 'personal', value: 'bot-own-value' }]);
      // The approval is consumed: a second pull by the same run is refused.
      await expect(pull()).rejects.toThrow(`${NAME} reaches this use only once Theo approves it with a passkey`);
    });
  });

  it('refuses a run whose request was denied, and lets an hour-old request read expired', async () => {
    await runInDurableObject(env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`), async (instance: ProjectSecretsDO, state) => {
      await seeded(instance);
      const ask = (runKey: string) => instance.askSponsor({ projectId: 'project-a', names: [NAME], workspaceId: 'workspace-a', user: bot, sponsored: use(runKey), channel: 'script' });
      const first = ask('run-old')?.requests[0]?.request.id ?? '';
      state.storage.sql.exec('UPDATE sponsor_requests SET requested_at = requested_at - 3600000 WHERE id = ?', first);
      expect(instance.sponsorRequest(first)).toMatchObject({ state: 'expired' });
      expect(() => instance.decideSponsorRequest({ id: first, decision: 'approved', by: SPONSOR.principalId, confirmedWith: 'passkey-1', reason: null })).toThrow('is expired');
      expect(() => ask('run-old')).toThrow(`Theo didn’t approve ${NAME} within an hour, so this use goes without it`);
    });
  });

  it('starts an object holding only the tables from before sponsor requests', async () => {
    const seededStub = env.PROJECT_SECRETS.getByName(`secrets-${crypto.randomUUID()}`);
    await runInDurableObject(seededStub, async (instance: ProjectSecretsDO, state) => {
      await seeded(instance);
      state.storage.sql.exec('DROP TABLE sponsor_requests');
    });
    await runInDurableObject(seededStub, (_instance, state) => { state.abort('restart'); }).catch(() => undefined);
    const stub = env.PROJECT_SECRETS.get(seededStub.id);
    const wait = await stub.askSponsor({ projectId: 'project-a', names: [NAME], workspaceId: 'workspace-a', user: bot, sponsored: use('run-1'), channel: 'script' });
    expect(wait?.refusal).toBe(`${NAME} is waiting for Theo’s approval`);
  });
});
