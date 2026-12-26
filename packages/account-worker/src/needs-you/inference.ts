// For whom inference doesn't run, and who fixes it: a person their own refused account, or a provider nobody connected
// for their work; an Owner or Admin a profile of the team's. The same functions decide it here as on the Inference pages
// (`protocol/inference-model`), over a catalog of what each profile's list names: the models themselves aren't read.
import { GITSPACE_PROVIDER } from '@gitspace/protocol/credits';
import {
  accountState, catalogOf, connectedBy, connectionFault, credentialName, held, listed, listedProviders, ownPays, places, profileFault, profileOfProject, providerOf, triesFor,
  type Account, type Catalog, type Held,
} from '@gitspace/protocol/inference-model';
import { patternAllows, rootSettings, type ModelProvider, type PersonModel, type TeamInference, type TeamProfile } from '@gitspace/protocol/inference-profiles';
import { MODEL_PROVIDER_NAMES, companyProvider, providersNamed } from '@gitspace/protocol-runtime/model-providers';
import { accountObject, principalObject } from '../account-objects.js';
import { acrossRelease } from '../release-worker.js';
import type { NeedRow, NeedsSource } from './reader.js';

/** What the vault answers of the team's inference and one person's (`inferenceAccounts`). */
export interface InferenceAccounts { team: TeamInference; accounts: Readonly<Record<string, readonly Account[]>>; own: readonly Account[]; choices: readonly PersonModel[]; names: Readonly<Record<string, string>> }

/** What `settings` allows, as a catalog: a model for each pattern of its list, at each provider the pattern reaches. */
function namedIn(settings: TeamProfile['settings'], names: Readonly<Record<string, string>>): Catalog {
  const patterns = rootSettings(settings).enabledModels, known = [...new Set([...Object.keys(names).flatMap((company) => providersNamed(company)), GITSPACE_PROVIDER])];
  const models = new Map<string, Set<string>>();
  for (const pattern of Array.isArray(patterns) ? patterns.filter((entry) => typeof entry === 'string') : []) {
    const slash = pattern.indexOf('/'), head = pattern.slice(0, Math.max(0, slash)), model = pattern.slice(slash + 1).replaceAll('*', '') || 'any';
    for (const provider of head === '' || head.includes('*') ? known.filter((id) => patternAllows(pattern, id, model)) : [head]) models.set(provider, (models.get(provider) ?? new Set()).add(model));
  }
  return catalogOf([...models].map(([id, ids]): ModelProvider => {
    const company = companyProvider(id);
    return {
      id, company, name: MODEL_PROVIDER_NAMES[id] ?? (id === GITSPACE_PROVIDER ? 'GitSpace credits' : names[company] ?? id), connect: { signIn: false, apiKey: false, credits: id === GITSPACE_PROVIDER },
      models: [...ids].map((model) => ({ id: model, name: model, contextWindow: null, images: false })),
    };
  }));
}
/** A profile of the team's, read without its providers' models. */
export const readProfile = (profile: TeamProfile, names: Readonly<Record<string, string>>): Held => held(profile.name, profile, namedIn(profile.settings, names));

export const inferenceNeeds: NeedsSource = {
  part: 'inference',
  async read(reader) {
    const { env, userId, viewer: { principalId } } = reader;
    const [{ team, accounts, own, choices, names }, projects] = await Promise.all([acrossRelease(() => accountObject(env.CREDENTIALS, userId).inferenceAccounts(principalId)), reader.projects()]);
    const refused = own.filter((account) => accountState(account).kind === 'refused').map((account): NeedRow => {
      const provider = catalogOf([]).provider(account.provider), named = { ...provider, name: MODEL_PROVIDER_NAMES[account.provider] ?? names[account.company] ?? provider.name };
      return {
        id: `account:${account.id}`, page: 'my-inference', title: account.type === 'oauth' ? `Sign in to your ${named.name} again` : `Replace your ${credentialName(named, 'api_key')}`,
        text: `${named.name} refused it.`, action: { label: account.type === 'oauth' ? 'Sign in again…' : 'Replace its key…', does: `account:${account.id}` },
      };
    });

    const mine = connectedBy(own), faults: NeedRow[] = [];
    // The projects where nothing the person's Main tries is connected, by what would connect it.
    const lacking = new Map<string, { profile: TeamProfile; providers: ReadonlyMap<string, string>; people: boolean; projectIds: string[] }>();
    for (const profile of team.profiles) {
      const used = [...projects.values()].filter(({ id }) => profileOfProject(team, id)?.id === profile.id);
      if (used.length === 0) continue;
      const read = readProfile(profile, names), there = accounts[profile.id] ?? [], on = connectedBy(there), projectIds = used.map(({ id }) => id);
      const whole = profileFault(read), at = listedProviders(read).flatMap(({ provider }) => { const fault = connectionFault(read, there, provider.id, []); return fault ? [{ provider, fault }] : []; })[0];
      if (whole || at) {
        if (reader.staff) faults.push({
          id: `profile:${profile.id}`, page: 'inference', item: profile.id, projectIds, ...(whole ? { title: `${whole.title.replace(/\.$/u, '')} in ${profile.name}`, text: whole.stuck, action: { label: 'Fix it', does: whole.part } } : {
            title: `The team’s ${at?.provider.name ?? 'provider'} is out in ${profile.name}`, text: `${at?.fault.badge ?? 'Not connected'}. ${at?.fault.stuck ?? ''}`, action: { label: 'Fix it', does: 'connections' },
          }),
        });
        if (whole || reader.staff) continue;
      }
      for (const project of used) {
        const all = triesFor(read, choices, project.id, 'default');
        if (all.length === 0 || all.some((model) => mine(providerOf(model)) && ownPays(read, providerOf(model)) || on(providerOf(model)))) continue;
        // Only the team's connections help where people's own pay nothing, and only an Owner or Admin makes one.
        const people = all.some((model) => ownPays(read, providerOf(model)));
        if (!people && !reader.staff) continue;
        const providers = new Map([...new Set(all.map(providerOf))].filter((id) => id !== GITSPACE_PROVIDER).map((id) => [id, read.catalog.provider(id).name]));
        // One that is refused, off or out for a while has a row of its own, or comes back by itself.
        if (providers.size === 0 || [...own, ...there].some((account) => providers.has(account.provider))) continue;
        const key = `${[...providers.keys()].join()}${people ? '' : ':team'}`, found = lacking.get(key);
        if (found) found.projectIds.push(project.id);
        else lacking.set(key, { profile, providers, people, projectIds: [project.id] });
      }
    }
    const connect = [...lacking].map(([key, { profile, providers, people, projectIds }]): NeedRow => {
      const said = providers.size > 4 ? 'a model provider' : listed([...providers.values()], 'or'), [only, ...others] = providers.keys(), where = places(projectIds.map((id) => projects.get(id)?.name ?? id));
      return {
        id: `connect:${key}`, projectIds, title: `Connect ${said}`,
        ...(reader.staff ? { page: 'inference', item: profile.id, text: `Agents in ${where} can’t run until it is connected${people ? ', for the team or by each person' : ' for the team'}.`, action: { label: 'Connect…', does: 'connections' } }
          : { page: 'my-inference', text: `Your agents in ${where} can’t run until you do.`, action: { label: 'Connect…', does: only !== undefined && others.length === 0 ? `connect:${only}` : 'read' } }),
      };
    });
    if (faults.length + connect.length === 0) return refused;
    // Somebody new has connecting as one of their first steps.
    const steps = await acrossRelease(() => principalObject(env.USER_SETTINGS, principalId).firstSteps());
    return [...refused, ...(steps === null ? [...faults, ...connect] : [])];
  },
};
