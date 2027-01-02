import { accountObject } from './account-objects.js';
import type { AvailableModel, GitSpaceRpcContext, ProviderView } from '@gitspace/protocol';
import { companyProvider } from '@gitspace/protocol-runtime/model-providers';
import { personalCredentialsId, personalCredentialsOwner } from '@gitspace/protocol/inference';
import { BOT_SUBSCRIPTION_REFUSAL } from '@gitspace/protocol/bots';
import {
  listProvidersContract, setProviderApiKeyContract, logoutProviderContract,
  disableProviderAccountContract, enableProviderAccountContract, removeProviderAccountContract,
  startProviderLoginContract, providerLoginEventsContract, respondProviderLoginContract,
  cancelProviderLoginContract, providerUsageContract, serviceUsageContract, listAvailableModelsContract,
  listPersonalProvidersContract, setPersonalProviderApiKeyContract, disablePersonalProviderAccountContract,
  enablePersonalProviderAccountContract, removePersonalProviderAccountContract, startPersonalProviderLoginContract,
  personalProviderLoginEventsContract, respondPersonalProviderLoginContract, cancelPersonalProviderLoginContract,
  personalProviderUsageContract, enableProviderCreditsContract, creditsViewContract, listTeamKeysContract, replaceTeamKeyContract, removeTeamKeyContract, type CredentialSpendRow,
} from '@gitspace/protocol/rpc-contract';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { acrossRelease } from './release-worker.js';
import { creditRefusalSentence, CreditsViewSchema, GITSPACE_PROVIDER } from '@gitspace/protocol/credits';
import { accountHost } from './host.js';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** A profile's procedures never reach a person's own credentials: those are `personal.providers.*`, the caller's only. */
function assertTeamProfile(profileId: string): void {
  if (personalCredentialsOwner(profileId) !== null) throw new Error('Inference profile is unavailable');
}

/** `rows` as a caller reads them (TEAMS-DESIGN §4, §7): every row for an Owner or Admin (`own` null). For a Member
 * (`own` their principal; a bot acting is one) a row whose payer or starter is another principal joins one row per day
 * and model marked `others`, without payer, starter, project or workspace; the team's accounts (null payer), `system`
 * and an unrecorded starter name no one. A bot's sponsor is an Owner or Admin, so reads the bot's rows. Newest day
 * first, then by cost. */
export function visibleSpend(rows: readonly CredentialSpendRow[], own: string | null): CredentialSpendRow[] {
  if (own === null) return [...rows];
  const named = (id: string | null | undefined) => id !== null && id !== undefined && id !== SYSTEM_ACTOR && id !== own;
  const kept: CredentialSpendRow[] = [];
  const others = new Map<string, CredentialSpendRow>();
  for (const row of rows) {
    if (!named(row.principalId) && !named(row.actorId)) { kept.push(row); continue; }
    const key = `${row.day}\n${row.model}`;
    const sum = others.get(key) ?? { day: row.day, principalId: null, model: row.model, actorId: null, projectId: null, workspaceId: null, requests: 0, input: 0, output: 0, costUsd: 0, others: true };
    others.set(key, { ...sum, requests: sum.requests + row.requests, input: sum.input + row.input, output: sum.output + row.output, costUsd: sum.costUsd + row.costUsd });
  }
  return [...kept, ...others.values()].sort((left, right) => right.day.localeCompare(left.day) || right.costUsd - left.costUsd);
}

/** `rows` under their companies' names, one a model: the one that can run now where a company's two providers have it. */
function byCompany(rows: readonly AvailableModel[]): AvailableModel[] {
  const kept = new Map<string, AvailableModel>();
  for (const row of rows) {
    const provider = companyProvider(row.provider), key = `${provider}/${row.id}`, held = kept.get(key);
    if (!held || held.unavailable !== null && row.unavailable === null) kept.set(key, { ...row, provider });
  }
  return [...kept.values()];
}

/** Provider management never routes through a machine or exports refresh credentials. Its writes need account
 * administration, which the account RPC checks before dispatch. */
export function providerCloudProcedures(env: Env, userId: string, ownSpend: string | null) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const vault = accountObject(env.CREDENTIALS, userId);
  /** Changes the accounts of the provider's credential store, then answers the provider as it now is. */
  async function changed(input: { profileId: string; providerId: string }, change: (credentialProvider: string) => Promise<void>): Promise<ProviderView> {
    assertTeamProfile(input.profileId);
    const selected = (await vault.cloudProviders(input.profileId)).find(entry => entry.id === input.providerId);
    if (!selected) throw new Error('Provider is unavailable');
    await change(selected.credentialProvider);
    const provider = (await vault.cloudProviders(input.profileId)).find(entry => entry.id === input.providerId);
    if (!provider) throw new Error('Provider is unavailable');
    return provider;
  }
  const list = server.implement(listProvidersContract).handler(async ({ input, errors }) => {
    try { assertTeamProfile(input.profileId); return ok({ providers: await vault.cloudProviders(input.profileId) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list providers', message: message(error) })); }
  });
  const set = server.implement(setProviderApiKeyContract).handler(async ({ input, errors }) => {
    try {
      assertTeamProfile(input.profileId);
      await vault.cloudSetApiKey(input);
      const provider = (await vault.cloudProviders(input.profileId)).find(entry => entry.id === input.providerId);
      if (!provider) throw new Error('Provider is unavailable');
      return ok({ provider });
    } catch (error) { return err(errors.OperationFailed({ operation: 'set provider API key', message: message(error) })); }
  });
  const logout = server.implement(logoutProviderContract).handler(async ({ input, errors }) => {
    try { return ok({ provider: await changed(input, provider => vault.logoutBrowserCredentials(input.profileId, provider)) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'sign out provider', message: message(error) })); }
  });
  // The vault method is new in this release.
  const creditsEnable = server.implement(enableProviderCreditsContract).handler(async ({ input, errors }) => {
    try {
      await acrossRelease(() => vault.cloudEnableCredits(input.profileId));
      const provider = (await vault.cloudProviders(input.profileId)).find(entry => entry.id === GITSPACE_PROVIDER);
      if (!provider) throw new Error('Provider is unavailable');
      return ok({ provider });
    } catch (error) { return err(errors.OperationFailed({ operation: 'turn on GitSpace credits', message: message(error) })); }
  });
  const disable = server.implement(disableProviderAccountContract).handler(async ({ input, errors }) => {
    try { return ok({ provider: await changed(input, provider => vault.disableProviderAccount(input.profileId, provider, input.credentialId)) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'disable provider account', message: message(error) })); }
  });
  const enable = server.implement(enableProviderAccountContract).handler(async ({ input, errors }) => {
    try { return ok({ provider: await changed(input, provider => vault.enableProviderAccount(input.profileId, provider, input.credentialId)) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'enable provider account', message: message(error) })); }
  });
  const remove = server.implement(removeProviderAccountContract).handler(async ({ input, errors }) => {
    try { return ok({ provider: await changed(input, provider => vault.removeProviderAccount(input.profileId, provider, input.credentialId)) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'remove provider account', message: message(error) })); }
  });
  const listKeys = server.implement(listTeamKeysContract).handler(async ({ errors }) => {
    try { return ok({ keys: await acrossRelease(() => vault.teamKeys()) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list the team’s keys', message: message(error) })); }
  });
  const replaceKey = server.implement(replaceTeamKeyContract).handler(async ({ input, errors }) => {
    try { return ok({ keys: await acrossRelease(() => vault.replaceTeamKey(input.id, input.key)) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'replace the key', message: message(error) })); }
  });
  const removeKey = server.implement(removeTeamKeyContract).handler(async ({ input, errors }) => {
    try { return ok({ keys: await acrossRelease(() => vault.removeTeamKey(input.id)) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'delete the key', message: message(error) })); }
  });
  const start = server.implement(startProviderLoginContract).handler(async ({ input, errors }) => {
    try { assertTeamProfile(input.profileId); return ok(await vault.cloudLoginStart(input)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'start provider login', message: message(error) })); }
  });
  const respond = server.implement(respondProviderLoginContract).handler(async ({ input, errors }) => {
    try { assertTeamProfile(input.profileId); await vault.cloudLoginRespond(input); return ok({}); }
    catch (error) { return err(errors.OperationFailed({ operation: 'respond to provider login', message: message(error) })); }
  });
  const cancel = server.implement(cancelProviderLoginContract).handler(async ({ input, errors }) => {
    try { assertTeamProfile(input.profileId); await vault.cloudLoginCancel(input); return ok({}); }
    catch (error) { return err(errors.OperationFailed({ operation: 'cancel provider login', message: message(error) })); }
  });
  const events = server.implement(providerLoginEventsContract).handler(async ({ input, errors }) => {
    try { assertTeamProfile(input.profileId); return ok(await vault.cloudLoginEvents(input)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read provider login', message: message(error) })); }
  });
  const usage = server.implement(providerUsageContract).handler(async ({ input, errors }) => {
    try { assertTeamProfile(input.profileId); return ok(await vault.cloudUsage(input.profileId, input.providerId, input.refresh)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read provider usage', message: message(error) })); }
  });
  // The vault methods are new in this release.
  const serviceUsage = server.implement(serviceUsageContract).handler(async ({ input, errors }) => {
    try {
      assertTeamProfile(input.profileId);
      const payers = await acrossRelease(() => vault.credentialSpend(input.profileId, input.days));
      return ok({ rows: await acrossRelease(() => vault.serviceUsage(input.profileId, input.days)), payers: visibleSpend(payers, ownSpend) });
    } catch (error) { return err(errors.OperationFailed({ operation: 'read service usage', message: message(error) })); }
  });
  const models = server.implement(listAvailableModelsContract).handler(async ({ input, errors }) => {
    try {
      assertTeamProfile(input.profileId);
      const found = await vault.cloudModels(input.profileId);
      return ok(input.byConnection ? found : { models: byCompany(found.models), imageModels: byCompany(found.imageModels), decisionModels: byCompany(found.decisionModels) });
    } catch (error) { return err(errors.OperationFailed({ operation: 'list available models', message: message(error) })); }
  });
  return { list, apiKey: { set }, keys: { list: listKeys, replace: replaceKey, remove: removeKey }, credits: { enable: creditsEnable }, logout, account: { disable, enable, remove }, login: { start, events, respond, cancel }, usage, serviceUsage, models };
}

/** The account's GitSpace credits, read from the platform's `GET /credits` while it offers them. A host with no credits
 * ledger (a direct install), or a platform without the route (404), offers none. */
export function creditsCloudProcedures(env: Env) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const notOffered = { offered: false, reason: creditRefusalSentence({ kind: 'not-offered' }), view: null };
  const view = server.implement(creditsViewContract).handler(async ({ errors }) => {
    try {
      const credits = accountHost(env).credits;
      if (!credits) return ok(notOffered);
      if (!await acrossRelease(() => accountObject(env.ACCOUNT_STATE, 'account').creditsOffer())) return ok(notOffered);
      const response = await credits.view(AbortSignal.timeout(5_000));
      if (response.status === 404) return ok(notOffered);
      if (!response.ok) throw new Error(creditRefusalSentence({ kind: 'unreachable' }));
      return ok({ offered: true, reason: null, view: CreditsViewSchema.parse(await response.json()) });
    } catch (error) { return err(errors.OperationFailed({ operation: 'read GitSpace credits', message: message(error) })); }
  });
  return { view };
}

/** The caller's own provider accounts, under `personal:<principalId>`: the profile procedures' vault methods, with the
 * credential store fixed to the caller's. A profile pays with them, of the kinds its `providers.personal` names, while
 * the caller holds the workspace or starts its turn (TEAMS-DESIGN §7). A bot (`bot`) signs in to no subscription. */
export function personalProviderCloudProcedures(env: Env, userId: string, principalId: string, bot: boolean) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const vault = accountObject(env.CREDENTIALS, userId);
  const profileId = personalCredentialsId(principalId);
  async function changed(providerId: string, change: (credentialProvider: string) => Promise<void>): Promise<ProviderView> {
    const selected = (await vault.cloudProviders(profileId)).find(entry => entry.id === providerId);
    if (!selected) throw new Error('Provider is unavailable');
    await change(selected.credentialProvider);
    const provider = (await vault.cloudProviders(profileId)).find(entry => entry.id === providerId);
    if (!provider) throw new Error('Provider is unavailable');
    return provider;
  }
  const list = server.implement(listPersonalProvidersContract).handler(async ({ errors }) => {
    try { return ok({ providers: await vault.cloudProviders(profileId) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list your providers', message: message(error) })); }
  });
  const set = server.implement(setPersonalProviderApiKeyContract).handler(async ({ input, errors }) => {
    try {
      await vault.cloudSetApiKey({ profileId, providerId: input.providerId, key: input.key });
      const provider = (await vault.cloudProviders(profileId)).find(entry => entry.id === input.providerId);
      if (!provider) throw new Error('Provider is unavailable');
      return ok({ provider });
    } catch (error) { return err(errors.OperationFailed({ operation: 'set your provider API key', message: message(error) })); }
  });
  const disable = server.implement(disablePersonalProviderAccountContract).handler(async ({ input, errors }) => {
    try { return ok({ provider: await changed(input.providerId, provider => vault.disableProviderAccount(profileId, provider, input.credentialId)) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'disable your provider account', message: message(error) })); }
  });
  const enable = server.implement(enablePersonalProviderAccountContract).handler(async ({ input, errors }) => {
    try { return ok({ provider: await changed(input.providerId, provider => vault.enableProviderAccount(profileId, provider, input.credentialId)) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'enable your provider account', message: message(error) })); }
  });
  const remove = server.implement(removePersonalProviderAccountContract).handler(async ({ input, errors }) => {
    try { return ok({ provider: await changed(input.providerId, provider => vault.removeProviderAccount(profileId, provider, input.credentialId)) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'remove your provider account', message: message(error) })); }
  });
  const start = server.implement(startPersonalProviderLoginContract).handler(async ({ input, errors }) => {
    if (bot) return err(errors.OperationFailed({ operation: 'start your provider login', message: BOT_SUBSCRIPTION_REFUSAL }));
    try { return ok(await vault.cloudLoginStart({ profileId, providerId: input.providerId, ...(input.accountId === undefined ? {} : { accountId: input.accountId }) })); }
    catch (error) { return err(errors.OperationFailed({ operation: 'start your provider login', message: message(error) })); }
  });
  const respond = server.implement(respondPersonalProviderLoginContract).handler(async ({ input, errors }) => {
    try { await vault.cloudLoginRespond({ profileId, flowId: input.flowId, promptId: input.promptId, value: input.value }); return ok({}); }
    catch (error) { return err(errors.OperationFailed({ operation: 'respond to your provider login', message: message(error) })); }
  });
  const cancel = server.implement(cancelPersonalProviderLoginContract).handler(async ({ input, errors }) => {
    try { await vault.cloudLoginCancel({ profileId, flowId: input.flowId }); return ok({}); }
    catch (error) { return err(errors.OperationFailed({ operation: 'cancel your provider login', message: message(error) })); }
  });
  const events = server.implement(personalProviderLoginEventsContract).handler(async ({ input, errors }) => {
    try { return ok(await vault.cloudLoginEvents({ profileId, flowId: input.flowId, after: input.after })); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read your provider login', message: message(error) })); }
  });
  const usage = server.implement(personalProviderUsageContract).handler(async ({ input, errors }) => {
    try { return ok(await vault.cloudUsage(profileId, input.providerId, input.refresh)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read your provider usage', message: message(error) })); }
  });
  return { list, apiKey: { set }, account: { disable, enable, remove }, login: { start, events, respond, cancel }, usage };
}
