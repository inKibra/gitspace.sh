// A profile's settings and accounts as inference runs them. The credential vault keeps accounts by company and answers
// so, since a workspace may still run a former release: here each is put at the provider it is (`model-providers.ts`).
import type { CreditMeter, VaultAccess } from '@gitspace/runtime-core/inference';
import type { InferenceProfile } from '@gitspace/protocol/inference';
import { profileFormSchema, upgradedSettings, withOwnModels } from '@gitspace/protocol/inference-profiles';
import { companyProvider, connectionProvider } from '@gitspace/protocol-runtime/model-providers';
import { z } from 'zod';
import type { CredentialVaultDO } from './application.js';
import { acrossRelease } from './release-worker.js';

type Vault = Pick<DurableObjectStub<CredentialVaultDO>, 'cloudCredentialAccounts' | 'cloudResolveCredential' | 'cloudCredentialFailure' | 'recordSpend' | 'cloudProfileCatalog' | 'resolveCloudInference' | 'teamInference'>;
/** A profile as a run holds it: `settings` name each provider apart, with the starter's own models first. */
export type RunProfile = Pick<InferenceProfile, 'id' | 'name' | 'revision' | 'settings'> & { roleNotes: Readonly<Record<string, string>> };

/** The vault as a catalog reads it. `vault` is asked for at each call: a stub that saw an error stays broken. */
export function vaultAccess(vault: () => Vault, meter?: CreditMeter): VaultAccess {
  return {
    async list(profileId, provider, people) {
      const named = provider === undefined ? null : [provider].flat(), [company, ...others] = new Set(named?.map(companyProvider));
      const accounts = await vault().cloudCredentialAccounts(profileId, others.length ? undefined : company, people ?? []);
      return accounts.map(account => ({ ...account, provider: connectionProvider(account.provider, account.type) })).filter(account => named === null || named.includes(account.provider));
    },
    async resolve({ profileId, credentialId, forceRefresh, people, signal }) {
      signal?.throwIfAborted();
      const resolved = await vault().cloudResolveCredential({ profileId, credentialId, ...(forceRefresh === undefined ? {} : { forceRefresh }), ...(people ? { people } : {}) });
      return { ...resolved, provider: connectionProvider(resolved.provider, resolved.credential.type) };
    },
    recordFailure: failure => vault().cloudCredentialFailure(failure),
    recordSpend: spend => acrossRelease(() => vault().recordSpend(spend)),
    async catalog(profileId, refresh) {
      const { ProfileCatalogSchema } = await import('@gitspace/runtime-core/inference');
      return ProfileCatalogSchema.parse(JSON.parse(await vault().cloudProfileCatalog(profileId, refresh)));
    },
    ...(meter ? { meter } : {}),
  };
}

/** The providers a profile has active accounts of. */
export async function connectedProviders(vault: Vault, profileId: string, people: readonly string[] = []): Promise<string[]> {
  const accounts = await vault.cloudCredentialAccounts(profileId, undefined, people);
  return [...new Set(accounts.map(account => connectionProvider(account.provider, account.type)))];
}

/** What a vault on this release adds to its answers; one still on the release before says neither. */
const AddedSchema = z.object({ form: profileFormSchema.optional(), choices: z.record(z.string(), z.string()).default({}) });
/** What a vault's answer says a profile holds, with the models chosen for its roles first. `connected`: the providers
 * it has accounts of, asked only when the vault is on the release before. */
export async function heldProfile(answer: { profile: InferenceProfile }, connected: () => Promise<readonly string[]>): Promise<RunProfile> {
  const { form, choices } = AddedSchema.parse(answer), { id, name, revision, settings } = answer.profile;
  return { id, name, revision, settings: withOwnModels(form?.settings ?? upgradedSettings(settings, await connected()), choices), roleNotes: form?.roleNotes ?? {} };
}
/** The profile a project's run uses, or `profileId`'s, with the models `principalId` chose for its roles; `former` is
 * its settings as a former release reads them. */
export async function projectInference(vault: Vault, projectId: string, options: { profileId?: string; principalId?: string | null } = {}): Promise<{ profile: RunProfile; former: InferenceProfile; assignmentRevision: number | null }> {
  const resolved = await vault.resolveCloudInference(projectId, options.profileId, options.principalId ?? null);
  return { profile: await heldProfile(resolved, () => connectedProviders(vault, resolved.profile.id)), former: resolved.profile, assignmentRevision: resolved.assignmentRevision };
}
/** The profile the team falls back on, and what the GitSpace assistant answers with: `models`, the one it has of its own
 * at each provider it may use, in order; none for its profile's Main. */
export async function teamDefaults(vault: () => Vault): Promise<{ profile: RunProfile; assistant: { profile: RunProfile; models: readonly string[] } }> {
  const team = await acrossRelease(() => vault().teamInference());
  const named = (id: string) => {
    const profile = team.profiles.find(entry => entry.id === id);
    if (!profile) throw new Error('This team has no default inference profile');
    return profile;
  };
  return { profile: named(team.defaultProfileId), assistant: { profile: named(team.assistant.profileId ?? team.defaultProfileId), models: team.assistant.model === null ? [] : [team.assistant.model, ...team.assistant.then] } };
}
