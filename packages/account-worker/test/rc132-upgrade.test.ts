// Inference after the update from rc.132: who pays, which model and how much context, on rows rc.132 wrote
// (`fixtures/rc132-inference.json`, with invented accounts). Every expectation is what rc.132 did with the same rows,
// except where a test says it differs. The providers' answers are faked where a request leaves the workspace.
import { env, runInDurableObject } from 'cloudflare:test';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { inferenceProfileSchema, isRecord, type InferenceProfile } from '@gitspace/protocol/inference';
import { withOwnFirst } from '@gitspace/protocol/inference-model';
import { RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import type { ModelSelectionIntent } from '@gitspace/protocol-runtime/session-controls';
import type { AttemptEvent, AttemptRunner } from '@gitspace/runtime-core/inference';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AdmissionActor } from '../src/acting-person.js';
import { CredentialVaultDO } from '../src/application.js';
import { prepareAssistantModel } from '../src/assistant-agent.js';
import { createCloudRuntimeInference } from '../src/runtime-inference.js';
import { noTurns } from './admissions.js';
import stored from './fixtures/rc132-inference.json';

type Settings = InferenceProfile['settings'];
const PROJECT = 'oven-ops';
const RowsSchema = z.object({ tables: z.record(z.string(), z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])))), kept: z.record(z.string(), z.unknown()) });
/** `team`: a Claude and a ChatGPT sign-in and an API key of each company, the same of Maya's and Mina's own for
 * Anthropic, an OpenRouter key, and Slack. `moved`: the same after a turn whose Claude sign-in ran out. `paid`: after a
 * turn of Theo's that Mina's own sign-in paid. `owner`: five Claude sign-ins, a ChatGPT one, and what is turned off,
 * with a second profile that has only Bedrock. */
const FIXTURES = { team: RowsSchema.parse(stored.team), moved: RowsSchema.parse(stored.moved), paid: RowsSchema.parse(stored.paid), owner: RowsSchema.parse(stored.owner) };
type Fixture = keyof typeof FIXTURES;
/** Which of the accounts there are: whose, and of which kind. `off`: there, but turned off. */
type Accounts = { team?: readonly Kind[]; off?: readonly Kind[]; maya?: readonly Kind[]; mina?: readonly Kind[]; gateway?: boolean };
type Kind = 'sign-in' | 'key';
interface Rows extends Accounts { from?: Fixture; company?: 'anthropic' | 'openai'; settings?: Settings; assistant?: string }

beforeEach(() => {
  // What the providers list is asked over the network; pi's own rows stand for it.
  vi.spyOn(CredentialVaultDO.prototype, 'cloudProfileCatalog').mockResolvedValue('{}');
});
afterEach(() => { vi.restoreAllMocks(); });

/** Puts a fixture's rows in `state`, with the accounts and settings `rows` asks for, as rc.132 stores them. */
async function store(state: DurableObjectState, rows: Rows): Promise<void> {
  const { sql } = state.storage, { tables, kept } = FIXTURES[rows.from ?? 'team'], company = rows.company ?? 'anthropic';
  await state.storage.deleteAll();
  for (const ddl of Object.values(stored.ddl)) sql.exec(ddl);
  for (const [table, entries] of Object.entries(tables)) for (const entry of entries) {
    const names = Object.keys(entry);
    sql.exec(`INSERT INTO "${table}"(${names.map(name => `"${name}"`).join()}) VALUES (${names.map(() => '?').join()})`, ...Object.values(entry));
  }
  await state.storage.put(kept);
  sql.exec('UPDATE vault_config SET user_id = ?, root_public_key = ?', env.ACCOUNT_ID, env.AUTH_PUBLIC_KEY);
  // The hours and days of the fixture's own turn are now.
  sql.exec('UPDATE cloud_account_health SET cooldown_until = ? WHERE cooldown_until IS NOT NULL', Date.now() + 3_600_000);
  sql.exec('UPDATE credential_spend_v2 SET day = ?', new Date().toISOString().slice(0, 10));
  if (rows.from === 'owner') return;
  for (const [profileId, kinds] of [['default', rows.team], ['personal:maya', rows.maya], ['personal:mina', rows.mina]] as const) for (const kind of ['sign-in', 'key'] as const) {
    const at = `profile_id = ? AND provider != 'openrouter' AND expires_at ${kind === 'key' ? '=' : '!='} 0`;
    sql.exec(`DELETE FROM inference_credentials WHERE ${at} AND (provider != ? OR ?)`, profileId, company, kinds?.includes(kind) ? 0 : 1);
    if (profileId === 'default' && rows.off?.includes(kind)) sql.exec(`UPDATE inference_credentials SET state = 'disabled' WHERE ${at}`, profileId);
  }
  if (!rows.gateway) sql.exec("DELETE FROM inference_credentials WHERE provider = 'openrouter'");
  sql.exec('UPDATE slack_app SET assistant_model = ?', rows.assistant ?? null);
  if (rows.settings) change(state, () => rows.settings ?? {});
}
/** Changes the first profile's settings as rc.132 keeps them. */
function change(state: DurableObjectState, next: (settings: Settings) => Settings, revision = 0): void {
  const { sql } = state.storage, former = inferenceProfileSchema.parse(JSON.parse(sql.exec<{ profile_json: string }>("SELECT profile_json FROM inference_profiles WHERE profile_id = 'default'").one().profile_json));
  sql.exec("UPDATE inference_profiles SET profile_json = ? WHERE profile_id = 'default'", JSON.stringify({ ...former, revision: former.revision + revision, settings: next(former.settings) }));
}
/** The vault as this release opens it. */
async function opened(state: DurableObjectState): Promise<CredentialVaultDO> {
  const vault = new CredentialVaultDO(state, env);
  await state.blockConcurrencyWhile(async () => {});
  return vault;
}
/** `env` whose vault is `vault`, every call to it answered later, as a stub's is. */
function around(vault: object): Env {
  const stub = new Proxy(vault, { get(target, property) {
    const member: unknown = Reflect.get(target, property, target);
    return typeof member === 'function' ? async (...args: unknown[]) => Reflect.apply(member, target, args) : member;
  } });
  return { ...env, CREDENTIALS: { idFromName: (name: string) => name, get: () => stub, getByName: () => stub } } as unknown as Env;
}

/** Whose account a credential is and of which kind: `team sign-in`, `maya key`; one of several of a company, by name. */
function whose(state: DurableObjectState, id: string): string {
  const row = state.storage.sql.exec<{ profile_id: string; provider: string; expires_at: number; account_json: string }>('SELECT profile_id, provider, expires_at, account_json FROM inference_credentials WHERE rowid = ?', Number(id)).one();
  const { email } = z.object({ email: z.string().nullish() }).parse(JSON.parse(row.account_json)), who = email?.split('@')[0] ?? '';
  if (['oven', 'till', 'shelf', 'cart', 'crumb'].includes(who) && FIVE) return who;
  const gateway = ['openrouter', 'amazon-bedrock'].includes(row.provider) ? `${row.provider} ` : '';
  return `${row.profile_id.startsWith('personal:') ? row.profile_id.slice('personal:'.length) : 'team'} ${gateway}${row.expires_at === 0 ? 'key' : 'sign-in'}`;
}
let FIVE = false;
type Turn = { asked: string[]; model?: string; thinking?: string | null; window?: number; failed?: string };
/** `team sign-in > team key: claude-opus-5-5 high 120000`: the accounts asked in turn, and what the last was asked, with
 * the tokens it may read; with why it failed. */
const line = ({ asked, model, thinking, window, failed }: Turn): string => `${asked.join(' > ') || 'nobody'}${model && asked.length ? `: ${model} ${thinking ?? 'unset'} ${window}` : ''}${failed ? ` FAILED ${failed.replace(/ until .*? GMT/u, '')}` : ''}`;
type Runtime = Awaited<ReturnType<typeof createCloudRuntimeInference>>;
interface Workspace {
  runtime: Runtime;
  turn(options?: { by?: string; selection?: ModelSelectionIntent; conversation?: string }): Promise<string>;
  goesOn(conversationId: string): Promise<string>;
  uses(act: (runtime: Runtime, conversationId: string) => Promise<unknown>): Promise<string>;
}
interface Place { project?: string; workspaceId?: string; out?: readonly string[] }
/** A workspace. `out`: the accounts whose provider answers that their quota is used up. */
async function workspace(state: DurableObjectState, vault: object, { project = PROJECT, workspaceId = SIGN_IN_FIRST, out = [] }: Place = {}, open = createCloudRuntimeInference): Promise<Workspace> {
  let asked: { by: string; window: number }[] = [];
  const run: AttemptRunner = async function* (attempt): AsyncGenerator<AttemptEvent> {
    const by = whose(state, attempt.credential.id);
    asked.push({ by, window: attempt.model.contextWindow });
    const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], api: attempt.model.api, provider: attempt.model.provider, model: attempt.model.id, stopReason: 'stop', timestamp: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    if (out.includes(by)) {
      yield { type: 'response', status: 429, headers: { 'retry-after': '3600' } };
      if (attempt.method === 'webSearch') yield { type: 'webSearchError', errorMessage: 'usage limit reached' };
      else yield { type: 'error', reason: 'error', error: { ...message, stopReason: 'error', errorMessage: 'usage limit reached' } };
      return;
    }
    yield { type: 'response', status: 200, headers: {} };
    if (attempt.method === 'webSearch') yield { type: 'webSearch', found: { answer: 'Found.', results: [] } };
    else { yield { type: 'start', partial: message }; yield { type: 'done', reason: 'stop', message }; }
  };
  // A request id starts with whoever started its turn; an automation's with nobody.
  const actor = (requestId: string): AdmissionActor | null => { const [who] = requestId.split(':'); return who !== undefined && who !== 'automation' ? { principalId: who, via: null, deviceId: null, turnId: requestId } : null; };
  const turns = { ...noTurns, admitted: async ({ requestId }: { requestId: string }) => { const found = actor(requestId); return found && { actor: found }; } };
  const runtime = await open(state, around(vault), RuntimeIdentitySchema.parse({ projectId: project, workspaceId }), project === PROJECT && await state.storage.get('runtime-inference:["active","long"]') !== undefined ? ['long'] : [], run, turns, { hold: async () => {}, flush: async () => {} });
  const failure = (error: unknown): Turn => ({ asked: asked.map(({ by }) => by), failed: (error instanceof Error ? error.message : String(error)).split('\n')[0] });
  async function send(conversationId: string, requestIds: string[], name: { provider: string; modelId: string }): Promise<Turn> {
    const { signal } = new AbortController();
    await runtime.bindInferenceConversation(conversationId, signal, [], requestIds, { fastMode: false });
    const model = runtime.models.getModel(name.provider, name.modelId);
    if (!model) throw new Error('The model is not there');
    const answer = await runtime.models.streamSimple(model, { messages: [{ role: 'user', content: 'Go', timestamp: 0 }] }, { signal }).result(), last = asked.at(-1);
    return { asked: asked.map(({ by }) => by), ...(last ? { window: last.window } : {}), ...(answer.stopReason === 'error' ? { failed: answer.errorMessage?.split('\n').filter(Boolean).join(' ') ?? '' } : {}) };
  }
  /** One turn: admitted, bound and sent, as the harness does. */
  async function turn(options: Parameters<Workspace['turn']>[0] = {}): Promise<string> {
    asked = [];
    const conversationId = options.conversation ?? `conversation-${count}`, requestId = `${options.by ?? 'automation'}:now:${count++}`;
    try {
      const admitted = await runtime.admitInference({ conversationId, requestId, ...(options.selection ? { selection: options.selection } : {}) });
      return line({ ...await send(conversationId, [requestId], admitted), model: admitted.modelId, thinking: admitted.thinking ?? null });
    } catch (error) { return line(failure(error)); }
  }
  return {
    runtime, turn,
    /** The next request of a turn already admitted. */
    async goesOn(conversationId) {
      asked = [];
      try { const { asked: by, failed } = await send(conversationId, [], { provider: 'anthropic', modelId: 'claude-opus-5-5' }); return line({ asked: by, ...(failed === undefined ? {} : { failed }) }); }
      catch (error) { return line(failure(error)); }
    },
    async uses(act) {
      const conversationId = `uses-${count}`;
      await turn({ conversation: conversationId });
      asked = [];
      try { const answer = await act(runtime, conversationId); return `${line({ asked: asked.map(({ by }) => by) })} -> ${String(answer)}`; }
      catch (error) { return line(failure(error)); }
    },
  };
}
/** Turns so far, for ids that no two share. */
let count = 0;
const inVault = <T>(act: (state: DurableObjectState) => Promise<T>) => runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => act(state));
/** What `act` sees in a workspace once this release has opened `rows`. */
async function on<T>(rows: Rows, act: (workspace: Workspace, vault: CredentialVaultDO, state: DurableObjectState) => Promise<T>, place: Place = {}): Promise<T> {
  return inVault(async state => {
    await store(state, rows);
    const vault = await opened(state);
    return act(await workspace(state, vault, place), vault, state);
  });
}
/** The first of a profile's two accounts of a company that rc.132 starts a workspace on. */
const starts = (workspaceId: string, company: string) => { let hash = 2166136261; for (const char of `${workspaceId}\0${company}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619); return (hash >>> 0) % 2; };
const named = (at: number) => { for (let n = 0; ; n++) if (starts(`shift-${n}`, 'anthropic') === at && starts(`shift-${n}`, 'openai') === at) return `shift-${n}`; };
const SIGN_IN_FIRST = named(0), KEY_FIRST = named(1);

const OPUS = 'anthropic/claude-opus-5-5', HAIKU = 'anthropic/claude-haiku-4-5';
const claude = (more: Settings = {}): Settings => ({ enabledModels: [], modelRoles: { default: `${OPUS}:high`, fast: HAIKU }, contextLimits: { default: 120_000 }, ...more });
const chatgpt = (more: Settings = {}): Settings => ({ enabledModels: [], modelRoles: { default: 'openai/gpt-5.5:low', fast: 'openai/gpt-5.4-mini' }, contextLimits: { default: 120_000 }, ...more });
/** A Claude subscription beside an Anthropic API key. */
const pair: Rows = { team: ['sign-in', 'key'], settings: claude() };
const role = (name: string): ModelSelectionIntent => ({ kind: 'role', role: name });
const chosen: ModelSelectionIntent = { kind: 'explicit', provider: 'anthropic', modelId: 'claude-opus-5-5' };
const twice = async (w: Workspace) => [await w.turn(), await w.turn()];
/** Saves the first profile's settings as this release's page does. */
async function saves(vault: CredentialVaultDO, next: (settings: Settings) => Settings): Promise<void> {
  const [profile] = (await vault.teamInference()).profiles;
  if (!profile) throw new Error('No profile');
  const { id, name, revision, settings, roleNotes, ownModels } = profile;
  expect(await vault.saveProfile({ profileId: id, expectedRevision: revision, name, form: { settings: next(settings), roleNotes, ownModels } })).toMatchObject({ status: 'ok' });
}

describe.each([
  { name: 'Anthropic', rows: { settings: claude() } satisfies Rows, main: 'claude-opus-5-5 high 120000', fast: 'claude-haiku-4-5 unset 200000', own: 'anthropic:subscription' },
  { name: 'OpenAI', rows: { company: 'openai', settings: chatgpt() } satisfies Rows, main: 'gpt-5.5 low 120000', fast: 'gpt-5.4-mini unset 400000', own: 'openai:subscription' },
])('$name: a subscription and an API key', ({ rows, main, fast, own }) => {
  const both = { ...rows, team: ['sign-in', 'key'] } satisfies Rows;
  it('runs each role on the account it ran on, under the role’s limit, with one of them or one turned off', async () => {
    const roles = async (w: Workspace) => [await w.turn(), await w.turn({ selection: role('fast') })];
    for (const [team, off, account] of [[['sign-in'], [], 'team sign-in'], [['key'], [], 'team key'], [['sign-in', 'key'], ['key'], 'team sign-in'], [['sign-in', 'key'], ['sign-in'], 'team key']] as const) {
      expect(await on({ ...rows, team, off }, roles)).toEqual([`${account}: ${main}`, `${account}: ${fast}`]);
    }
    // A key alone, in a profile that let people's own subscriptions pay.
    expect(await on({ ...rows, team: ['key'], settings: { ...rows.settings, providers: { personal: [own] } } }, w => w.turn())).toBe(`team key: ${main}`);
  });
  it('goes on with the key in the turn that uses the subscription up, and stays there under the same limit', async () => {
    expect(await on(both, twice, { out: ['team sign-in'] })).toEqual([`team sign-in > team key: ${main}`, `team key: ${main}`]);
  });
  it('differs: starts on the subscription also where rc.132 started on the key', async () => {
    expect(await on(both, twice, { workspaceId: KEY_FIRST })).toEqual([`team sign-in: ${main}`, `team sign-in: ${main}`]);
  });
});

describe('a subscription or a key that somebody chose alone', () => {
  const only = (provider: string, list = [`${provider}/*`]) => (settings: Settings): Settings => ({ ...settings, enabledModels: list, modelRoles: { default: `${provider}/claude-opus-5-5:high`, fast: `${provider}/claude-haiku-4-5` } });
  const all = ['claude-subscription/*', 'anthropic/*'];
  it.each([
    ['claude-subscription', 'team sign-in', 'The Anthropic API is connected too, but only the Claude subscription was chosen for this.'],
    ['anthropic', 'team key', 'The Claude subscription is connected too, but only the Anthropic API was chosen for this.'],
  ])('never leaves %s, whether the other is allowed or not, and says why it stopped', async (provider, account, why) => {
    const other: ModelSelectionIntent = { ...chosen, connection: provider };
    for (const list of [[`${provider}/*`], all]) {
      const [first, next] = await on(pair, async (w, vault) => { await saves(vault, only(provider, list)); return twice(w); }, { out: [account] });
      expect(first).toMatch(new RegExp(`^${account}: claude-opus-5-5 high 120000 FAILED usage limit reached`, 'u'));
      expect(first).toContain(why);
      expect(next).toMatch(/^nobody FAILED Every /u);
      expect(next).toContain(why);
    }
    // Chosen for one conversation, beside a role that may use both.
    const [picked] = await on(pair, async w => [await w.turn({ selection: other }), await w.turn()], { out: [account] });
    expect(picked).toContain(`${account}: claude-opus-5-5 unset 120000 FAILED usage limit reached`);
    expect(picked).toContain(why);
    // What a script names by the company alone stays inside the list.
    expect(await on(pair, async (w, vault) => { await saves(vault, only(provider)); return w.uses((runtime, conversationId) => runtime.modelHelper({ operation: 'completion', args: { prompt: 'Go', model: OPUS }, conversationId })); }, { out: [account] })).toContain(why);
  });
});

describe('what a list allows', () => {
  const ran = 'team sign-in: claude-opus-5-5 high 120000', picked = 'team sign-in: claude-opus-5-5 unset 120000', other = 'team sign-in: claude-opus-4-5 unset 200000', haiku = 'team sign-in: claude-haiku-4-5 unset 200000';
  const noFast = 'nobody FAILED Inference profile has no admitted model for role fast', refused = 'nobody FAILED Model anthropic/claude-opus-4-5 is not available in this inference profile; choose another model.';
  it.each([
    [[], [ran, haiku, picked, other]], [['anthropic/*'], [ran, haiku, picked, other]], [[OPUS], [ran, noFast, picked, refused]], [['claude-opus-*'], [ran, noFast, picked, other]],
  ])('allows what it allowed: %j', async (enabledModels, expected) => {
    expect(await on({ ...pair, settings: claude({ enabledModels }) }, async w => [await w.turn(), await w.turn({ selection: role('fast') }), await w.turn({ selection: chosen }), await w.turn({ selection: { ...chosen, modelId: 'claude-opus-4-5' } })])).toEqual(expected);
  });
});

describe('people’s own accounts', () => {
  const kinds = [['sign-in'], ['key'], ['sign-in', 'key']] as const;
  it('pay where the profile let their kind, before the team’s of either kind, and never for an automation', async () => {
    const paid: Record<string, string> = {};
    for (const personal of [[], ['subscription'], ['api_key'], ['subscription', 'api_key']]) for (const maya of kinds) {
      const seen = await Promise.resolve().then(async () => {
        const each: string[] = [];
        for (const team of kinds) each.push(...await on({ team, maya, settings: claude({ providers: { personal: personal.map(kind => `anthropic:${kind}`) } }) }, async w => [await w.turn({ by: 'maya' }), await w.turn()]));
        return each.map(text => text.split(':')[0]);
      });
      expect(seen.filter((_, at) => at % 2 === 1)).toEqual(['team sign-in', 'team key', 'team sign-in']);
      paid[`${personal.join('+') || 'none'}; Maya has ${maya.join('+')}`] = [...new Set(seen.filter((_, at) => at % 2 === 0))].join();
    }
    const team = 'team sign-in,team key';
    expect(paid).toEqual({
      'none; Maya has sign-in': team, 'none; Maya has key': team, 'none; Maya has sign-in+key': team,
      'subscription; Maya has sign-in': 'maya sign-in', 'subscription; Maya has key': team, 'subscription; Maya has sign-in+key': 'maya sign-in',
      'api_key; Maya has sign-in': team, 'api_key; Maya has key': 'maya key', 'api_key; Maya has sign-in+key': 'maya key',
      'subscription+api_key; Maya has sign-in': 'maya sign-in', 'subscription+api_key; Maya has key': 'maya key', 'subscription+api_key; Maya has sign-in+key': 'maya sign-in',
    });
  }, 60_000);
  it('pay for nobody where none did, a profile the team connected nothing to included, until somebody lets them', async () => {
    expect(await on({ maya: ['sign-in'], settings: claude() }, w => w.turn({ by: 'maya' }))).toBe('nobody FAILED Inference profile has no admitted model for role default');
    const rows: Rows = { team: ['sign-in', 'key'], maya: ['key'], settings: claude() };
    expect(await on(rows, async (w, vault) => { await saves(vault, settings => withOwnFirst(true)({ settings, roleNotes: {}, ownModels: true }).settings); return w.turn({ by: 'maya' }); })).toBe('maya key: claude-opus-5-5 high 120000');
    expect(await on({ ...rows, settings: claude({ providers: { personal: ['anthropic:api_key'] } }) }, async (w, vault) => { await saves(vault, settings => withOwnFirst(false)({ settings, roleNotes: {}, ownModels: true }).settings); return w.turn({ by: 'maya' }); })).toBe('team sign-in: claude-opus-5-5 high 120000');
  });
  it('go on with whoever paid last, of a workspace’s two holders', async () => {
    const index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
    await index.putWorkspaceLocation(SIGN_IN_FIRST, PROJECT);
    await index.claimHandle({ workspaceId: SIGN_IN_FIRST, principalId: 'maya', via: 'claim' });
    await index.assignHandle({ workspaceId: SIGN_IN_FIRST, principalId: 'mina', by: 'maya' });
    const rows: Rows = { from: 'paid', team: ['sign-in'], maya: ['sign-in'], mina: ['sign-in'] };
    expect(await on(rows, w => w.turn({ by: 'theo' }))).toBe('mina sign-in: claude-opus-5-5 high 120000');
    // Where nobody's pays, a holder's own pays for no colleague either.
    expect(await on({ team: ['key'], maya: ['key'], settings: claude() }, w => w.turn({ by: 'mina' }))).toBe('team key: claude-opus-5-5 high 120000');
  });
});

describe('a conversation from before the update', () => {
  it('goes on with the key in a turn that rc.132 had moved there, and in one that is running when the subscription runs out', async () => {
    expect(await on({ from: 'moved', team: ['sign-in', 'key'] }, w => w.goesOn('long'), { out: ['team sign-in'] })).toBe('team key');
    expect(await on(pair, async w => { await w.turn({ conversation: 'long' }); return w.goesOn('long'); }, { out: ['team sign-in'] })).toBe('team key');
  });
  it('keeps the model it chose, on the subscription first and then the key', async () => {
    const key = 'team key: claude-opus-5-5 unset 120000', pick = (w: Workspace) => w.turn({ selection: chosen });
    expect(await on(pair, async w => [await pick(w), await pick(w), await pick(w)], { out: ['team sign-in'] })).toEqual([`team sign-in > ${key}`, key, key]);
    for (const kind of ['sign-in', 'key'] as const) expect(await on({ ...pair, team: [kind] }, pick)).toBe(`team ${kind}: claude-opus-5-5 unset 120000`);
  });
});

describe('models named outside a role', () => {
  const pays = async (rows: Rows, act: (w: Workspace) => Promise<string>) => [await on(rows, act), await on(rows, act, { out: ['team sign-in'] }), await on({ ...rows, off: ['sign-in'] }, act)].map(text => text.replace(/^(?:team sign-in > )/u, '').split(' -> ')[0]);
  const either = ['team sign-in', 'team key', 'team key'];
  it('search the web, answer a script and read images on the subscription, then on the key', async () => {
    expect(await pays({ ...pair, settings: claude({ search: HAIKU }) }, w => w.uses((runtime, conversationId) => runtime.webSearch({ conversationId, args: { query: 'rye' } }).then(({ answer }) => answer)))).toEqual(either);
    for (const model of [OPUS, 'claude-opus-5-5']) expect(await pays(pair, w => w.uses((runtime, conversationId) => runtime.modelHelper({ operation: 'completion', args: { prompt: 'Go', model }, conversationId })))).toEqual(either);
    const blind: Rows = { company: 'openai', team: ['sign-in', 'key'], settings: { enabledModels: [], modelRoles: { default: 'openai/gpt-4' }, visionFallback: 'openai/gpt-5-mini' } };
    expect(await on({ ...blind, off: ['sign-in'] }, w => w.uses(async (runtime, conversationId) => {
      const { signal } = new AbortController();
      await runtime.bindInferenceConversation(conversationId, signal, [], [], { fastMode: false });
      return JSON.stringify(await runtime.describeImages(signal, [{ role: 'user', content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }], timestamp: 0 }]));
    }))).toMatch(/^team key -> .*Image described by openai\/gpt-5-mini/u);
  });
  /** Every request the isolate itself sends, by the credential and model it carries; each is refused. */
  function requests(): string[] {
    const sent: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init), { model } = z.object({ model: z.string().optional() }).catch({}).parse(await request.clone().json().catch(() => ({})));
      sent.push(`${new URL(request.url).host}${new URL(request.url).pathname} ${(request.headers.get('x-api-key') ?? request.headers.get('authorization') ?? '').replace('Bearer ', '')} ${model}`);
      return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'no' } }, { status: 400 });
    });
    return sent;
  }
  it('ask OpenAI’s API for a decision, and OpenRouter for an image only it has, with everything connected', async () => {
    const sent = requests(), openai: Rows = { company: 'openai', team: ['sign-in', 'key'], gateway: true };
    await on({ ...openai, gateway: false, settings: chatgpt({ decisions: 'openai/gpt-6-luna' }) }, async w => { sent.length = 0; return w.uses((runtime, conversationId) => runtime.decide({ args: { state: 'x', questions: { rye: { type: 'bool', instructions: 'Rye?' } } }, conversationId })); }, { workspaceId: KEY_FIRST });
    expect(sent.filter(request => request.includes('/decisions'))).toEqual([expect.stringContaining('api.openai.com/v1/decisions key-chat')]);
    const drawn = await on({ ...openai, settings: chatgpt({ images: 'openai/gpt-5-image' }) }, async w => { sent.length = 0; return w.uses((runtime, conversationId) => runtime.generateImage({ args: { prompt: 'A loaf' }, conversationId })); });
    expect(drawn).toContain('Image generation uses openrouter/openai/gpt-5-image');
    expect(sent).toHaveLength(1);
  });
  it('answer in Slack with the model chosen for it, on the subscription and then on the key', async () => {
    const sent = requests(), answers = (off: readonly Kind[]) => on({ ...pair, off, assistant: HAIKU }, async (_w, vault) => {
      sent.length = 0;
      await (await prepareAssistantModel(around(vault)))?.respond({ messages: [{ role: 'user', content: 'Hi', timestamp: 0 }] }, new AbortController().signal);
      return sent.map(request => request.split(' ').slice(1).join(' '));
    });
    expect(await answers([])).toEqual(['access-crumb claude-haiku-4-5']);
    expect(await answers(['sign-in'])).toEqual(['key-crumb claude-haiku-4-5']);
  });
  it('go to OpenRouter only while OpenAI is off, not while it is out of quota, and so for a role with a second model', async () => {
    const rows: Rows = { company: 'openai', team: ['key'], gateway: true, settings: { enabledModels: [], modelRoles: { default: 'openai/gpt-5-mini', writer: ['openai/gpt-5-mini', 'openrouter/openai/gpt-5.4-mini'] } } };
    const openai = 'team key: gpt-5-mini unset 400000', turns = async (w: Workspace) => [await w.turn(), await w.turn({ selection: role('writer') })];
    expect(await on(rows, turns)).toEqual([openai, openai]);
    expect(await on({ ...rows, off: ['key'] }, turns)).toEqual(['team openrouter key: openai/gpt-5-mini unset 400000', 'team openrouter key: openai/gpt-5-mini unset 400000']);
    const [first, next] = await on(rows, turns, { out: ['team key'] });
    expect(first).toMatch(/^team key: gpt-5-mini unset 400000 FAILED usage limit reached/u);
    expect(next).toBe('nobody FAILED Every openai account in this inference profile that offers gpt-5-mini is out');
  });
});

describe('five Claude sign-ins, one of ChatGPT, and a profile with Bedrock alone', () => {
  beforeEach(() => { FIVE = true; });
  afterEach(() => { FIVE = false; });
  const rows: Rows = { from: 'owner' };
  it('keeps each workspace on its account, and each role on its model and thinking', async () => {
    const on_ = async (workspaceId: string) => on(rows, async w => [await w.turn(), await w.turn({ selection: role('deep') }), await w.turn({ selection: role('fast') }), await w.turn({ selection: chosen })], { workspaceId });
    const ran = (who: string) => [`${who}: claude-opus-5-5 medium 1000000`, `${who}: claude-opus-5-5 high 1000000`, `${who}: claude-sonnet-4-5 medium 200000`, `${who}: claude-opus-5-5 unset 1000000`];
    expect([await on_('space-1'), await on_('space-2'), await on_('space-3')]).toEqual([ran('cart'), ran('crumb'), ran('shelf')]);
    expect(await on(rows, w => w.turn({ selection: { kind: 'explicit', provider: 'openai', modelId: 'gpt-5.5' } }))).toBe('team sign-in: gpt-5.5 unset 272000');
  });
  it('goes through all five within a turn as they run out, and then says so as before', async () => {
    const order = ['cart', 'crumb', 'oven', 'till', 'shelf'], ran = 'claude-opus-5-5 medium 1000000';
    for (let used = 1; used < order.length; used++) {
      expect(await on(rows, twice, { workspaceId: 'space-1', out: order.slice(0, used) })).toEqual([`${order.slice(0, used + 1).join(' > ')}: ${ran}`, `${order[used]}: ${ran}`]);
    }
    expect(await on(rows, twice, { workspaceId: 'space-1', out: order })).toEqual([`${order.join(' > ')}: ${ran} FAILED usage limit reached shelf@crumbco.example ran out.`, 'nobody FAILED Every anthropic account in this inference profile that offers claude-opus-5-5 is out']);
  });
  it('searches the web and reads images on the same account', async () => {
    // A model that sees no images, on the ChatGPT sign-in, has the profile's Sonnet describe them.
    const read = await on(rows, async w => {
      await w.runtime.session.catalog();
      const blind = w.runtime.models.getModels('openai').find(model => !model.input.includes('image'));
      if (!blind) throw new Error(`None among ${w.runtime.models.getModels('openai').map(({ id }) => id).join()}`);
      await w.turn({ conversation: 'blind', selection: { kind: 'explicit', provider: 'openai', modelId: blind.id } });
      return w.uses(async runtime => {
        const { signal } = new AbortController();
        await runtime.bindInferenceConversation('blind', signal, [], [], { fastMode: false });
        return JSON.stringify(await runtime.describeImages(signal, [{ role: 'user', content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }], timestamp: 0 }]));
      });
    }, { workspaceId: 'space-1' });
    expect(read).toMatch(/^cart -> .*Image described by claude-subscription\/claude-sonnet-4-5/u);
    expect(await on(rows, w => w.uses((runtime, conversationId) => runtime.webSearch({ conversationId, args: { query: 'rye' } }).then(({ answer }) => answer)), { workspaceId: 'space-1' })).toBe('cart -> Found.');
  });
  it('leaves what was off turned off, names each account for what it is, and Bedrock’s profile and usage alone', async () => {
    const owner = FIXTURES.owner.tables, bedrock = owner.inference_profiles?.find(({ profile_id }) => profile_id !== 'default');
    const seen = await on(rows, async (_w, vault, state) => ({
      accounts: state.storage.sql.exec('SELECT rowid AS "rowid", * FROM inference_credentials ORDER BY rowid').toArray(), former: state.storage.sql.exec<{ profile_json: string }>('SELECT profile_json FROM inference_profiles ORDER BY rowid').toArray().map(row => row.profile_json),
      assignments: state.storage.sql.exec<{ project_id: string; profile_id: string }>('SELECT project_id, profile_id FROM inference_assignments ORDER BY project_id').toArray(),
      spent: state.storage.sql.exec('SELECT model, requests, input, output, cost_usd FROM credential_spend_v2').toArray(), team: await vault.teamInference(),
    }));
    expect(seen.accounts).toEqual(owner.inference_credentials);
    expect(seen.former.map(text => JSON.parse(text))).toEqual(owner.inference_profiles?.map(({ profile_json }) => JSON.parse(String(profile_json))));
    expect(seen.assignments).toEqual([{ project_id: 'oven-ops', profile_id: 'default' }, { project_id: 'storefront', profile_id: bedrock?.profile_id }]);
    expect(seen.spent).toEqual([{ model: 'amazon-bedrock/us.anthropic.claude-opus-4-5-20251101-v1:0', requests: 1, input: 1200, output: 300, cost_usd: 0.42 }]);
    const [main, other] = seen.team.profiles;
    expect(main?.settings).toMatchObject({ modelRoles: { default: 'claude-subscription/claude-opus-5-5:medium' }, search: 'claude-subscription/claude-haiku-4-5', providers: { personal: [] } });
    expect(main?.settings.enabledModels).toEqual(['claude-subscription/*', 'chatgpt-subscription/*', 'amazon-bedrock/*', 'bedrock-mantle/*']);
    expect(other?.settings).toMatchObject({ enabledModels: ['amazon-bedrock/*'], modelRoles: { default: 'amazon-bedrock/us.anthropic.claude-opus-4-5-20251101-v1:0' } });
    expect(await on(rows, async w => [await w.turn(), await w.turn({ selection: role('fast') })], { project: 'storefront' })).toEqual(['team amazon-bedrock key: us.anthropic.claude-opus-4-5-20251101-v1:0 unset 200000', 'team amazon-bedrock key: us.anthropic.claude-haiku-4-5-20251001-v1:0 low 200000']);
  });
});

describe('back to rc.132 and forward again', () => {
  const profile = (state: DurableObjectState): unknown => JSON.parse(state.storage.sql.exec<{ profile_json: string }>("SELECT profile_json FROM inference_profiles WHERE profile_id = 'default'").one().profile_json);
  it('hands rc.132 the profile as it was, and takes the accounts and permissions it gives there', () => inVault(async state => {
    await store(state, { ...pair, team: ['sign-in'], maya: ['sign-in'], settings: claude({ providers: { personal: ['anthropic:subscription'] } }) });
    const was = profile(state);
    await opened(state);
    expect(profile(state)).toEqual(was);
    // There somebody connects a key and lets nobody's own pay any more.
    const key = FIXTURES.team.tables.inference_credentials?.find(row => row.profile_id === 'default' && row.provider === 'anthropic' && row.expires_at === 0) ?? {}, names = Object.keys(key);
    state.storage.sql.exec(`INSERT INTO inference_credentials(${names.map(name => `"${name}"`).join()}) VALUES (${names.map(() => '?').join()})`, ...Object.values(key));
    const vault = await opened(state);
    expect((await vault.teamInference()).profiles[0]?.settings.enabledModels).toEqual(['claude-subscription/*', 'anthropic/*']);
    expect(await (await workspace(state, vault, { out: ['maya sign-in', 'team sign-in'] })).turn({ by: 'maya', selection: chosen })).toBe('maya sign-in > team sign-in > team key: claude-opus-5-5 unset 120000');
    state.storage.sql.exec('DELETE FROM cloud_account_health');
    change(state, settings => ({ ...settings, providers: { ...(isRecord(settings.providers) ? settings.providers : {}), personal: [] } }), 1);
    expect(await (await workspace(state, await opened(state))).turn({ by: 'maya' })).toBe('team sign-in: claude-opus-5-5 high 120000');
  }));
});
