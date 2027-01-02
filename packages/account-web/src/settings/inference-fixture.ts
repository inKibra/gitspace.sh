// A made-up team's inference for tests and for looking at the pages: two or three profiles with their connections, and a
// server that keeps what it is told the way the real one does (a revision a save, a refusal for an older one).
import type { ProviderAccount, ProviderLoginEvent, ProviderUsage, ProviderView, ServiceUsageRow } from '@gitspace/protocol';
import type { ModelProvider, PersonModel, ProfileForm, TeamInference, TeamProfile } from '@gitspace/protocol/inference-profiles';
import { rpcErrors, type TeamKey } from '@gitspace/protocol/rpc-contract';
import type { InferenceController } from '../InferenceContext.js';

const claude = [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', contextWindow: 200_000, images: true }, { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', contextWindow: 1_000_000, images: true }, { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', contextWindow: 200_000, images: true }];
const gpt = [{ id: 'gpt-6', name: 'GPT-6', contextWindow: 400_000, images: true }, { id: 'gpt-6-mini', name: 'GPT-6 mini', contextWindow: 400_000, images: true }];
const many = ['Qwen Coder', 'DeepSeek', 'Mistral Large', 'Mistral Small', 'Kimi', 'GLM', 'MiniMax', 'Grok', 'Command', 'Gemma'].map((name) => ({ id: `lab/${name.toLowerCase().replaceAll(' ', '-')}`, name, contextWindow: 128_000, images: false }));
const signs = { signIn: true, apiKey: false, credits: false }, keyed = { signIn: false, apiKey: true, credits: false };
export const PROVIDERS: ModelProvider[] = [
  { id: 'amazon-bedrock', name: 'Amazon Bedrock', company: 'amazon-bedrock', connect: keyed, models: [...claude.map((model) => ({ ...model, id: `anthropic.${model.id}` })), { id: 'nova', name: 'Nova', contextWindow: 300_000, images: true }, { id: 'llama', name: 'Llama', contextWindow: 128_000, images: false }] },
  { id: 'anthropic', name: 'Anthropic API', company: 'anthropic', connect: keyed, models: claude },
  { id: 'claude-subscription', name: 'Claude subscription', company: 'anthropic', connect: signs, models: claude },
  { id: 'chatgpt-subscription', name: 'ChatGPT subscription', company: 'openai', connect: signs, models: gpt },
  { id: 'cloudflare-workers-ai', name: 'Cloudflare Workers AI', company: 'cloudflare-workers-ai', connect: keyed, models: [{ id: '@cf/meta/llama', name: 'Llama', contextWindow: 128_000, images: false }] },
  { id: 'google', name: 'Gemini API', company: 'google', connect: keyed, models: [{ id: 'gemini-pro', name: 'Gemini Pro', contextWindow: 1_000_000, images: true }, { id: 'gemini-flash', name: 'Gemini Flash', contextWindow: 1_000_000, images: true }] },
  { id: 'openai', name: 'OpenAI API', company: 'openai', connect: keyed, models: [...gpt, { id: 'gpt-6-nano', name: 'GPT-6 nano', contextWindow: 400_000, images: true }] },
  { id: 'openrouter', name: 'OpenRouter', company: 'openrouter', connect: { signIn: true, apiKey: true, credits: false }, models: many },
];

const STAMP = '2026-11-30T00:00:00.000Z';
export const profile = (id: string, name: string, enabledModels: string[], roles: Record<string, string | string[]>, more: { settings?: ProfileForm['settings']; roleNotes?: Record<string, string>; ownModels?: boolean } = {}): TeamProfile => ({
  id, name, revision: 3, updatedAt: STAMP, settings: { enabledModels, modelRoles: roles, ...more.settings }, roleNotes: more.roleNotes ?? {}, ownModels: more.ownModels ?? true,
});
export const account = (id: string, type: ProviderAccount['type'], label: string, more: Partial<ProviderAccount> = {}): ProviderAccount => ({ id, type, label, email: type === 'oauth' ? label : null, disabled: false, outUntil: null, outReason: null, ...more });
/** Provider lists as `providers.list` gives them, by company. */
export function providerViews(accounts: Readonly<Record<string, readonly ProviderAccount[]>>): ProviderView[] {
  return [...new Set(PROVIDERS.map(({ company }) => company))].map((company) => {
    const own = accounts[company] ?? [], known = PROVIDERS.filter((provider) => provider.company === company);
    return { id: company, credentialProvider: company, name: known[0]?.name ?? company, available: true, loginable: known.some(({ connect }) => connect.signIn), supportsOAuth: known.some(({ connect }) => connect.signIn), supportsApiKey: known.some(({ connect }) => connect.apiKey), authKind: 'none', hasAuth: own.some(({ disabled }) => !disabled), source: null, accounts: [...own], hasUsage: company === 'anthropic' };
  });
}

/** Default is used by Riverbend Bakery, which follows the default; Oven Ops and Storefront were given Ovens and shop. */
export function team(): TeamInference {
  return {
    revision: 10, defaultProfileId: 'main',
    profiles: [
      profile('main', 'Default', ['claude-subscription/*', 'anthropic/claude-sonnet-5-5', 'anthropic/claude-haiku-5-5', 'amazon-bedrock/anthropic.claude-opus-5-5', 'google/gemini-flash'], {
        default: ['claude-subscription/claude-opus-5-5', 'amazon-bedrock/anthropic.claude-opus-5-5'], fast: ['claude-subscription/claude-haiku-5-5:off', 'google/gemini-flash:off'], writer: ['claude-subscription/claude-sonnet-5-5', 'pi/default'],
      }, { roleNotes: { writer: 'When writing something a customer or the whole team will read.' } }),
      profile('shop', 'Ovens and shop', ['anthropic/*', 'chatgpt-subscription/gpt-6', 'openai/gpt-6', 'openai/gpt-6-mini'], { default: ['openai/gpt-6'], deep: ['chatgpt-subscription/gpt-6:high', 'pi/default'], fast: 'openai/gpt-6-mini' }, { ownModels: false }),
    ],
    assignments: [{ projectId: 'riverbend', profileId: 'main', revision: 1, followsDefault: true }, { projectId: 'oven-ops', profileId: 'shop', revision: 1, followsDefault: false }, { projectId: 'storefront', profileId: 'shop', revision: 1, followsDefault: false }],
    assistant: { profileId: null, model: null, then: [] },
  };
}
export const PROJECTS = [{ id: 'riverbend', name: 'Riverbend Bakery' }, { id: 'oven-ops', name: 'Oven Ops' }, { id: 'storefront', name: 'Storefront' }];

const ok = <T>(value: T): { status: 'ok'; value: T } => ({ status: 'ok', value });
export const refused = (message: string) => ({ status: 'error' as const, error: rpcErrors.operationFailed({ operation: 'x', message }) });
interface FakeAutomation { id: string; projectId: string; name: string; enabled: boolean; proposal: null; action: { kind: 'startWorkspace'; role?: string } | { kind: 'messageProjectAgent' } }
export const automation = (id: string, projectId: string, name: string, role?: string): FakeAutomation => ({ id, projectId, name, enabled: true, proposal: null, action: { kind: 'startWorkspace', ...(role === undefined ? {} : { role }) } });

/** The calls the pages make, over one team kept in memory. `accounts`: by profile id, or `personal`, then by company.
 * `keys`: what the team stored, whose change also changes the accounts of the profiles that keep it. `events`: what a
 * sign-in answers. `refuseKey`: why a key is refused. */
export function inferenceServer(start: { team?: TeamInference; accounts?: Record<string, Record<string, readonly ProviderAccount[]>>; keys?: TeamKey[]; choices?: PersonModel[]; automations?: FakeAutomation[]; usage?: ProviderUsage; spent?: ServiceUsageRow[] } = {}) {
  const world = { team: start.team ?? team(), accounts: start.accounts ?? {}, keys: start.keys ?? [], choices: start.choices ?? [], automations: start.automations ?? [], events: [] as readonly ProviderLoginEvent[], refuseKey: null as string | null, calls: [] as { path: string; input: unknown }[] };
  const noted = (path: string, input: unknown) => { world.calls.push({ path, input }); };
  const change = (next: Partial<TeamInference>) => { world.team = { ...world.team, ...next, revision: world.team.revision + 1 }; return ok(world.team); };
  const conflict = (resource: 'inference-profile' | 'inference-assignment', expected: number, actual: number) => ({ status: 'error' as const, error: rpcErrors.settingsConflict({ resource, expected, actual }) });
  const edit = (id: string, patch: Partial<TeamProfile>) => change({ profiles: world.team.profiles.map((entry) => entry.id === id ? { ...entry, ...patch, revision: entry.revision + 1 } : entry) });
  const views = (store: string) => ok({ providers: providerViews(world.accounts[store] ?? {}) });
  const put = (store: string, company: string, next: (own: readonly ProviderAccount[]) => readonly ProviderAccount[]) => { const kept = world.accounts[store] ?? {}; world.accounts = { ...world.accounts, [store]: { ...kept, [company]: next(kept[company] ?? []) } }; return ok({ provider: providerViews(world.accounts[store] ?? {}).find(({ id }) => id === company) }); };
  const accountCalls = (store: (input: { profileId?: string }) => string, path: string) => ({
    list: async (input: { profileId?: string }) => views(store(input)),
    usage: async (input: { profileId?: string }) => { noted(`${path}.usage`, input); return ok(start.usage ?? { generatedAt: STAMP, reports: [], errors: [] }); },
    apiKey: { set: async (input: { profileId?: string; providerId: string; key: string }) => { noted(`${path}.apiKey.set`, input); return world.refuseKey ? refused(world.refuseKey) : put(store(input), input.providerId, (own) => [...own.filter(({ type }) => type !== 'api_key'), account(`${input.providerId}-key`, 'api_key', 'API key')]); } },
    account: {
      enable: async (input: { profileId?: string; providerId: string; credentialId: string }) => { noted(`${path}.account.enable`, input); return put(store(input), input.providerId, (own) => own.map((entry) => entry.id === input.credentialId ? { ...entry, disabled: false } : entry)); },
      disable: async (input: { profileId?: string; providerId: string; credentialId: string }) => { noted(`${path}.account.disable`, input); return put(store(input), input.providerId, (own) => own.map((entry) => entry.id === input.credentialId ? { ...entry, disabled: true } : entry)); },
      remove: async (input: { profileId?: string; providerId: string; credentialId: string }) => { noted(`${path}.account.remove`, input); return put(store(input), input.providerId, (own) => own.filter((entry) => entry.id !== input.credentialId)); },
    },
    login: {
      start: async (input: { profileId?: string; providerId: string }) => { noted(`${path}.login.start`, input); return ok({ flowId: 'flow-1' }); },
      events: async (input: { after: number }) => ok({ events: world.events.slice(input.after), done: world.events.some(({ type }) => type === 'done') }),
      respond: async (input: { promptId: string; value: string }) => { noted(`${path}.login.respond`, input); return ok({}); },
      cancel: async (input: { flowId: string }) => { noted(`${path}.login.cancel`, input); return ok({}); },
    },
  });
  const keyCalls = {
    list: async () => ok({ keys: world.keys }),
    replace: async (input: { id: string; key: string }) => {
      noted('providers.keys.replace', input);
      if (world.refuseKey) return refused(world.refuseKey);
      world.keys = world.keys.map((entry) => entry.id === input.id ? { ...entry, id: `${entry.id}-new`, ending: input.key.slice(-4), places: entry.places.filter(({ profileName }) => profileName !== null).map((place) => ({ ...place, changedAt: '2026-12-02T00:00:00.000Z' })) } : entry);
      return ok({ keys: world.keys });
    },
    remove: async (input: { id: string }) => {
      noted('providers.keys.remove', input);
      const gone = world.keys.find(({ id }) => id === input.id);
      for (const { profileId } of gone?.places ?? []) put(profileId, gone?.providerId ?? '', (own) => own.filter(({ type }) => type !== gone?.type));
      world.keys = world.keys.filter(({ id }) => id !== input.id);
      return ok({ keys: world.keys });
    },
  };
  const client = {
    inference: {
      team: async () => ok(world.team),
      models: async () => ok({ providers: PROVIDERS }),
      delete: async (input: { profileId: string; expectedRevision: number }) => { noted('inference.delete', input); change({ profiles: world.team.profiles.filter(({ id }) => id !== input.profileId), assignments: world.team.assignments.map((entry) => entry.profileId === input.profileId ? { ...entry, profileId: world.team.defaultProfileId, followsDefault: true, revision: entry.revision + 1 } : entry) }); return ok({}); },
      profile: {
        create: async (input: { name: string; form: ProfileForm; projectIds: string[] }) => { noted('inference.profile.create', input); const id = `new-${world.team.profiles.length}`; change({ profiles: [...world.team.profiles, { id, name: input.name, revision: 0, updatedAt: STAMP, ...input.form }] }); return ok({ profileId: id, team: world.team }); },
        save: async (input: { profileId: string; expectedRevision: number; name: string; form: ProfileForm }) => {
          noted('inference.profile.save', input);
          const now = world.team.profiles.find(({ id }) => id === input.profileId);
          return now && now.revision !== input.expectedRevision ? conflict('inference-profile', input.expectedRevision, now.revision) : edit(input.profileId, { name: input.name, ...input.form });
        },
        default: async (input: { profileId: string }) => { noted('inference.profile.default', input); return change({ defaultProfileId: input.profileId, assignments: world.team.assignments.map((entry) => entry.followsDefault || entry.profileId === input.profileId ? { ...entry, profileId: input.profileId, followsDefault: true, revision: entry.revision + 1 } : entry) }); },
        project: async (input: { projectId: string; profileId: string | null; expectedRevision: number }) => {
          noted('inference.profile.project', input);
          const now = world.team.assignments.find(({ projectId }) => projectId === input.projectId);
          if (now && now.revision !== input.expectedRevision) return conflict('inference-assignment', input.expectedRevision, now.revision);
          return change({ assignments: world.team.assignments.map((entry) => entry.projectId === input.projectId ? { projectId: entry.projectId, profileId: input.profileId ?? world.team.defaultProfileId, followsDefault: input.profileId === null || input.profileId === world.team.defaultProfileId, revision: entry.revision + 1 } : entry) });
        },
      },
      role: { change: async (input: { profileId: string; role: string; to: string | null }) => { noted('inference.role.change', input); const used = world.automations.filter(({ action }) => action.kind === 'startWorkspace' && action.role === input.role); const now = world.team.profiles.find(({ id }) => id === input.profileId); const roles = now?.settings.modelRoles; const entries = roles !== null && typeof roles === 'object' && !Array.isArray(roles) ? Object.entries(roles) : []; edit(input.profileId, { settings: { ...now?.settings, modelRoles: Object.fromEntries(entries.flatMap(([id, value]) => id !== input.role ? [[id, value]] : input.to === null ? [] : [[input.to, value]])) } }); return ok({ team: world.team, automations: used.length, missed: ['storefront'] }); } },
      assistant: { set: async (input: { profileId: string | null; model: string | null }) => { noted('inference.assistant.set', input); return change({ assistant: { ...input, then: [] } }); } },
    },
    providers: { ...accountCalls((input) => input.profileId ?? '', 'providers'), keys: keyCalls, models: async () => ok({ models: [], imageModels: [], decisionModels: [] }), serviceUsage: async () => ok({ rows: start.spent ?? [], payers: [] }), credits: { enable: async () => refused('GitSpace credits are not offered here') } },
    personal: {
      providers: accountCalls(() => 'personal', 'personal.providers'),
      models: {
        list: async () => ok({ choices: world.choices }),
        set: async (input: { projectId: string | null; role: string; model: string | null }) => { noted('personal.models.set', input); const others = world.choices.filter((entry) => entry.projectId !== input.projectId || entry.role !== input.role); world.choices = input.model === null ? others : [...others, { projectId: input.projectId, role: input.role, model: input.model }]; return ok({ choices: world.choices }); },
      },
    },
    automations: { list: async (input: { projectId: string }) => ok({ automations: world.automations.filter(({ projectId }) => projectId === input.projectId) }) },
    credits: { view: async () => ok({ offered: false, reason: null, view: null }) },
    speech: { clip: async () => refused('No voice in tests') },
  };
  return { client, world };
}

/** A controller that holds `state` and refuses every change, for what only reads the inference state. */
export function readOnlyInference(state: TeamInference | null, more: Partial<InferenceController> = {}): InferenceController {
  const unused = async (): Promise<never> => { throw new Error('Nothing changes the inference here'); };
  return { state, loading: state === null, error: null, refresh: async () => undefined, create: unused, save: unused, remove: unused, makeDefault: unused, use: unused, changeRole: unused, setAssistant: unused, ...more };
}
/** A team with one profile, the default, that every project named follows. It allows nothing unless `settings` do. */
export function oneProfile(settings: ProfileForm['settings'], projectIds: readonly string[] = [], id = 'main'): TeamInference {
  return { revision: 1, defaultProfileId: id, profiles: [{ id, name: 'Default', revision: 1, updatedAt: STAMP, settings: { enabledModels: [], ...settings }, roleNotes: {}, ownModels: true }], assignments: projectIds.map((projectId) => ({ projectId, profileId: id, revision: 1, followsDefault: true })), assistant: { profileId: null, model: null, then: [] } };
}
