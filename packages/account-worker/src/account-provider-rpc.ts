import { accountObject } from './account-objects.js';
import type { GitSpaceRpcContext, ProviderView, VerifiedDevice } from '@gitspace/protocol';
import {
  listProvidersContract, setProviderApiKeyContract, logoutProviderContract,
  disableProviderAccountContract, enableProviderAccountContract, removeProviderAccountContract,
  startProviderLoginContract, providerLoginEventsContract, respondProviderLoginContract,
  cancelProviderLoginContract, providerUsageContract, serviceUsageContract, listAvailableModelsContract,
} from '@gitspace/protocol/rpc-contract';
import { acrossRelease } from './release-worker.js';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Provider management never routes through a machine or exports refresh credentials. */
export function providerCloudProcedures(env: Env, userId: string, requireAdministration: () => Promise<VerifiedDevice>) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const vault = accountObject(env.CREDENTIALS, userId);
  /** Changes the accounts of the provider's credential store, then answers the provider as it now is. */
  async function changed(input: { profileId: string; providerId: string }, change: (credentialProvider: string) => Promise<void>): Promise<ProviderView> {
    await requireAdministration();
    const selected = (await vault.cloudProviders(input.profileId)).find(entry => entry.id === input.providerId);
    if (!selected) throw new Error('Provider is unavailable');
    await change(selected.credentialProvider);
    const provider = (await vault.cloudProviders(input.profileId)).find(entry => entry.id === input.providerId);
    if (!provider) throw new Error('Provider is unavailable');
    return provider;
  }
  const list = server.implement(listProvidersContract).handler(async ({ input, errors }) => {
    try { return ok({ providers: await vault.cloudProviders(input.profileId) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list providers', message: message(error) })); }
  });
  const set = server.implement(setProviderApiKeyContract).handler(async ({ input, errors }) => {
    try {
      await requireAdministration();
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
  const start = server.implement(startProviderLoginContract).handler(async ({ input, errors }) => {
    try { await requireAdministration(); return ok(await vault.cloudLoginStart(input)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'start provider login', message: message(error) })); }
  });
  const respond = server.implement(respondProviderLoginContract).handler(async ({ input, errors }) => {
    try { await requireAdministration(); await vault.cloudLoginRespond(input); return ok({}); }
    catch (error) { return err(errors.OperationFailed({ operation: 'respond to provider login', message: message(error) })); }
  });
  const cancel = server.implement(cancelProviderLoginContract).handler(async ({ input, errors }) => {
    try { await requireAdministration(); await vault.cloudLoginCancel(input); return ok({}); }
    catch (error) { return err(errors.OperationFailed({ operation: 'cancel provider login', message: message(error) })); }
  });
  const events = server.implement(providerLoginEventsContract).handler(async ({ input, errors }) => {
    try { await requireAdministration(); return ok(await vault.cloudLoginEvents(input)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read provider login', message: message(error) })); }
  });
  const usage = server.implement(providerUsageContract).handler(async ({ input, errors }) => {
    try { return ok(await vault.cloudUsage(input.profileId, input.providerId, input.refresh)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read provider usage', message: message(error) })); }
  });
  // The vault method is new in this release.
  const serviceUsage = server.implement(serviceUsageContract).handler(async ({ input, errors }) => {
    try { return ok({ rows: await acrossRelease(() => vault.serviceUsage(input.profileId, input.days)) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read service usage', message: message(error) })); }
  });
  const models = server.implement(listAvailableModelsContract).handler(async ({ input, errors }) => {
    try { return ok(await vault.cloudModels(input.profileId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list available models', message: message(error) })); }
  });
  return { list, apiKey: { set }, logout, account: { disable, enable, remove }, login: { start, events, respond, cancel }, usage, serviceUsage, models };
}
