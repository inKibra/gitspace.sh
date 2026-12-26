import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { credentialProtocolBase64, signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { BOT_SUBSCRIPTION_REFUSAL } from '@gitspace/protocol/bots';
import { BOT_ACT_PARAM, procedureStepUp } from '@gitspace/protocol/teams';
import { HttpResponse, http } from 'msw';
import { parse, stringify } from 'devalue';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
import { deliverSecrets, type SecretDeliveryInput } from '../src/secret-delivery.js';
import { actAs } from './principals.js';
import { browser, recoveryProof, vault, type TestBrowser } from './fixtures/passkeys.js';
import { network } from './network.js';

// "Settings for" a bot (TEAMS-DESIGN §10, step 10 B3): an Owner or Admin calls the bot's own settings procedures with
// `?as=<bot>`, and the batch runs as the bot, with account role Member.

type Caller = TestBrowser & { principalId: string };
/** The account's Owner's browser, or a browser of a new person with `accountRole`. */
async function caller(accountRole: 'owner' | 'admin' | 'member' = 'owner'): Promise<Caller> {
  const from = await browser();
  if (accountRole === 'owner') return { ...from, principalId: env.ACCOUNT_ID };
  const principalId = `p-${accountRole}-${crypto.randomUUID()}`;
  await actAs(from.deviceId, principalId, accountRole);
  return { ...from, principalId };
}

/** One signed `/rpc` call from `from`, for the bot `bot` when given: its status and text. */
async function call(from: TestBrowser, path: string, input: unknown, bot: string | null = null, stepUp: string | null = null) {
  const body = stringify({ v: 1, path, input });
  const target = bot === null ? '/rpc' : `/rpc?${BOT_ACT_PARAM}=${encodeURIComponent(bot)}`;
  const headers = new Headers({
    'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID,
    'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: target, body: new TextEncoder().encode(body) }),
  });
  if (stepUp) headers.set(STEP_UP_HEADER, stepUp);
  const response = await SELF.fetch(new Request(new URL(target, env.ACCOUNT_URL), { method: 'POST', body, headers }));
  return { status: response.status, text: await response.text() };
}
const Answer = z.object({ status: z.literal('ok'), value: z.unknown() });
async function value(from: TestBrowser, path: string, input: unknown, bot: string | null = null): Promise<unknown> {
  const answered = await call(from, path, input, bot);
  const parsed = Answer.safeParse(parse(answered.text));
  if (!parsed.success) throw new Error(`${path}: ${answered.text}`);
  return parsed.data.value;
}

/** Release bot, made by the Owner with a passkey, sponsored by `sponsorId`. */
async function releaseBot(owner: Caller, sponsorId: string): Promise<string> {
  const input = { name: 'Release bot', handle: `r${crypto.randomUUID().slice(0, 8)}-bot`, description: 'Cuts releases', sponsorId, projects: [] };
  const stepUp = procedureStepUp('bots.create', input);
  if (!stepUp) throw new Error('bots.create takes a step-up');
  const created = await call(owner, 'bots.create', input, null, await recoveryProof(owner, stepUp.action));
  return z.object({ status: z.literal('ok'), value: z.object({ principalId: z.string() }) }).parse(parse(created.text)).value.principalId;
}

const Providers = z.object({ providers: z.array(z.object({ id: z.string(), hasAuth: z.boolean() })) });
/** Whether `from` (for `bot` when given) has its own OpenAI key. */
async function ownOpenAi(from: TestBrowser, bot: string | null): Promise<boolean | undefined> {
  return Providers.parse(await value(from, 'personal.providers.list', {}, bot)).providers.find((provider) => provider.id === 'openai')?.hasAuth;
}

describe('acting for a bot', () => {
  it('lets the sponsor set the bot’s own API key, and any Admin, as the bot; refuses a Member; audits it via the manager', async () => {
    const [owner, sponsor, admin, member] = await Promise.all([caller('owner'), caller('admin'), caller('admin'), caller('member')]);
    const bot = await releaseBot(owner, sponsor.principalId);
    const key = ['sk', 'bot', 'own'].join('-');
    expect(await value(sponsor, 'personal.providers.apiKey.set', { providerId: 'openai', key }, bot)).toMatchObject({ provider: { id: 'openai', hasAuth: true } });
    // The key is the bot's: the sponsor's own accounts are untouched.
    expect(await ownOpenAi(sponsor, bot)).toBe(true);
    expect(await ownOpenAi(sponsor, null)).toBe(false);
    // An Admin who isn't its sponsor manages it too.
    expect(await ownOpenAi(admin, bot)).toBe(true);
    expect(await call(member, 'personal.providers.list', {}, bot)).toMatchObject({ status: 403, text: expect.stringContaining(`Only ${sponsor.principalId} (its sponsor), Owners and Admins manage Release bot`) });

    const Rows = z.object({ entries: z.array(z.object({ action: z.string(), actorId: z.string().nullable(), via: z.string().nullable() }).loose()) });
    const rows = Rows.parse(await value(owner, 'audit.list', { filter: { actor: bot } })).entries.filter((row) => row.action === 'personal.providers.apiKey.set');
    expect(rows).toEqual([expect.objectContaining({ actorId: bot, via: `${sponsor.principalId} for Release bot` })]);
  });

  it('refuses, for a bot, every call that isn’t its own settings, and a bot that isn’t one', async () => {
    const [owner, admin] = await Promise.all([caller('owner'), caller('admin')]);
    const bot = await releaseBot(owner, admin.principalId);
    // A step-up procedure: a bot has no passkey, and creating a bot is its manager's own act.
    const input = { name: 'Deploy bot', handle: `d${crypto.randomUUID().slice(0, 8)}-bot`, description: '', sponsorId: admin.principalId, projects: [] };
    const stepUp = procedureStepUp('bots.create', input);
    if (!stepUp) throw new Error('bots.create takes a step-up');
    expect(await call(admin, 'bots.create', input, bot, await recoveryProof(admin, stepUp.action))).toMatchObject({ status: 403, text: expect.stringContaining('bots.create is never done for a bot') });
    // A subscription is signed in to as a human, and devices are never a bot's.
    expect(await call(admin, 'personal.providers.login.start', { providerId: 'anthropic' }, bot)).toMatchObject({ status: 403, text: expect.stringContaining('personal.providers.login.start is never done for a bot') });
    expect(await call(admin, 'devices.list', {}, bot)).toMatchObject({ status: 403, text: expect.stringContaining('devices.list is never done for a bot') });
    // A person is not a bot.
    expect(await call(owner, 'settings.get', {}, admin.principalId)).toMatchObject({ status: 403, text: expect.stringContaining('No such bot is on this team') });
  });

  it('refuses a bot a subscription sign-in', async () => {
    const [owner, admin] = await Promise.all([caller('owner'), caller('admin')]);
    const bot = await releaseBot(owner, admin.principalId);
    // A device acting as the bot, as its own MCP clients do.
    const own = await browser();
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec('INSERT INTO device_principal(device_id, principal_id) VALUES (?, ?)', own.deviceId, bot); });
    invalidateDeviceAuthority();
    expect(parse((await call(own, 'personal.providers.login.start', { providerId: 'anthropic' })).text)).toMatchObject({ status: 'error', error: { data: { message: BOT_SUBSCRIPTION_REFUSAL } } });
  });

  it('keeps the fine-grained token a manager sets for the bot as the bot’s, the one its turns use', async () => {
    const [owner, admin] = await Promise.all([caller('owner'), caller('admin')]);
    const bot = await releaseBot(owner, admin.principalId);
    network.use(http.get('https://api.github.com/user', () => HttpResponse.json({ id: 4195272, login: 'release-machine' })));
    const token = ['github', 'pat', crypto.randomUUID()].join('_');
    expect(await value(admin, 'github.person.token.set', { token }, bot)).toMatchObject({ tokens: [{ kind: 'fine-grained', login: 'release-machine' }] });
    expect(await vault().openGitHubPersonTokens(bot, null)).toEqual([expect.objectContaining({ kind: 'fine-grained', login: 'release-machine', token })]);
    expect(await vault().openGitHubPersonTokens(admin.principalId, null)).toEqual([]);
  });

  it('reads the GitHub address of the caller’s own connection, never another person’s, and refuses one GitHub revoked', async () => {
    const [ada, bo] = await Promise.all([caller('member'), caller('member')]);
    const token = ['github', 'pat', crypto.randomUUID()].join('_');
    network.use(http.get('https://api.github.com/user', () => HttpResponse.json({ id: 4195271, login: 'ada-lane' })));
    await value(ada, 'github.person.token.set', { token });
    expect(await value(ada, 'github.person.email', {})).toEqual({ email: '4195271+ada-lane@users.noreply.github.com' });
    expect(parse((await call(bo, 'github.person.email', {})).text)).toMatchObject({ status: 'error' });
    network.use(http.get('https://api.github.com/user', () => HttpResponse.json({ message: 'Bad credentials' }, { status: 401 })));
    expect(parse((await call(ada, 'github.person.email', {})).text)).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('Connect GitHub again') } } });
  });

  it('lets the sponsor and any Admin edit the bot’s own agent preferences as the bot, refuses a Member, and audits it via the manager', async () => {
    const [owner, sponsor, admin, member] = await Promise.all([caller('owner'), caller('admin'), caller('admin'), caller('member')]);
    const bot = await releaseBot(owner, sponsor.principalId);
    const text = 'Write release notes in the past tense.';
    expect(await value(sponsor, 'settings.agent.set', { expectedRevision: 0, text }, bot)).toMatchObject({ text, revision: 1 });
    // The preferences are the bot's: the sponsor's own are untouched.
    expect(await value(sponsor, 'settings.agent.get', {})).toMatchObject({ text: '', revision: 0 });
    expect(await value(admin, 'settings.agent.get', {}, bot)).toMatchObject({ text, revision: 1 });
    expect(await call(member, 'settings.agent.set', { expectedRevision: 1, text: 'Overwrite' }, bot)).toMatchObject({ status: 403, text: expect.stringContaining('Owners and Admins manage Release bot') });
    expect(await value(owner, 'settings.agent.get', {}, bot)).toMatchObject({ text, revision: 1 });

    const Rows = z.object({ entries: z.array(z.object({ action: z.string(), actorId: z.string().nullable(), via: z.string().nullable(), text: z.string() }).loose()) });
    const rows = Rows.parse(await value(owner, 'audit.list', { filter: { actor: bot } })).entries.filter((row) => row.action === 'settings.agent.set');
    expect(rows).toEqual([expect.objectContaining({ actorId: bot, via: `${sponsor.principalId} for Release bot`, text: `Saved agent preferences, revision 1 (${text.length} bytes)` })]);
  });

  it('lets the sponsor set the bot’s own secret as the bot, refuses a Member and a person’s own call, and delivers it to the bot’s turns only', async () => {
    const [owner, sponsor, member] = await Promise.all([caller('owner'), caller('admin'), caller('member')]);
    const bot = await releaseBot(owner, sponsor.principalId);
    await env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID).bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(8)) });
    const secret = ['bot', 'own', crypto.randomUUID()].join('-');
    expect(await value(sponsor, 'secrets.bot.set', { name: 'NPM_PUBLISH_TOKEN', description: 'npm publish for @crumbco packages', value: secret }, bot))
      .toMatchObject({ name: 'NPM_PUBLISH_TOKEN', revision: 1, rule: { whileHolding: true, delivery: { kind: 'scripts' } } });
    expect(await call(member, 'secrets.bot.set', { name: 'NPM_PUBLISH_TOKEN', description: 'Overwrite', value: 'member-value' }, bot))
      .toMatchObject({ status: 403, text: expect.stringContaining('Owners and Admins manage Release bot') });
    expect(parse((await call(sponsor, 'secrets.bot.list', {})).text)).toMatchObject({ status: 'error', error: { data: { message: expect.stringContaining('Only a bot has its own secrets here') } } });
    const always = { accountRoles: [], projectRoles: [], whileHolding: false, delivery: { kind: 'scripts' }, shellForbidden: false };
    expect(await value(sponsor, 'secrets.bot.rule.set', { name: 'NPM_PUBLISH_TOKEN', rule: always }, bot)).toMatchObject({ rule: always });
    expect(await value(owner, 'secrets.bot.list', {}, bot)).toEqual([expect.objectContaining({ name: 'NPM_PUBLISH_TOKEN', description: 'npm publish for @crumbco packages', rule: always })]);

    // A command of a turn the bot started gets it; one of its sponsor's own turns doesn't.
    const use = (principalId: string): SecretDeliveryInput => ({
      principalId, actor: { principalId, via: null, deviceId: null }, machineOwner: null, projectId: 'project-a', workspaceId: 'workspace-a', names: ['NPM_PUBLISH_TOKEN'], purpose: 'publish', channel: 'script',
    });
    expect(await deliverSecrets(env, env.ACCOUNT_ID, use(bot))).toEqual({ NPM_PUBLISH_TOKEN: secret });
    expect(await deliverSecrets(env, env.ACCOUNT_ID, use(sponsor.principalId))).toEqual({});
  });
});
