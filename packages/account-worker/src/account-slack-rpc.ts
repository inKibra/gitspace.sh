import { accountObject } from './account-objects.js';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import {
  slackChannelsRemoveContract, slackChannelsSetContract, slackCredentialsSetContract, slackDisconnectContract, slackGetContract, slackInstallContract,
} from '@gitspace/protocol/rpc-contract';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { acrossRelease } from './release-worker.js';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The team's Slack app (`slack-app.ts`), kept in the credential vault. Changing it is `account.connections`, which the
 * account RPC checks before dispatch; `principalId` is who saved the credentials, started the install or added a
 * channel. */
export function slackCloudProcedures(env: Env, principalId: string) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const vault = () => accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const get = server.implement(slackGetContract).handler(async ({ errors }) => {
    try { return ok(await acrossRelease(() => vault().slackState())); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read the Slack app', message: message(error) })); }
  });
  const setCredentials = server.implement(slackCredentialsSetContract).handler(async ({ input, errors }) => {
    try { return ok(await acrossRelease(() => vault().setSlackCredentials(principalId, input))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'save the Slack app credentials', message: message(error) })); }
  });
  const install = server.implement(slackInstallContract).handler(async ({ errors }) => {
    try { return ok(await acrossRelease(() => vault().startSlackInstall(principalId))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'install the Slack app', message: message(error) })); }
  });
  const disconnect = server.implement(slackDisconnectContract).handler(async ({ errors }) => {
    try { return ok(await acrossRelease(() => vault().disconnectSlack())); }
    catch (error) { return err(errors.OperationFailed({ operation: 'disconnect the Slack app', message: message(error) })); }
  });
  const setChannel = server.implement(slackChannelsSetContract).handler(async ({ input, errors }) => {
    try { return ok(await acrossRelease(() => vault().setSlackChannel(principalId, input))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'add the Slack channel', message: message(error) })); }
  });
  const removeChannel = server.implement(slackChannelsRemoveContract).handler(async ({ input, errors }) => {
    try { return ok(await acrossRelease(() => vault().removeSlackChannel(input.channelId))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'remove the Slack channel', message: message(error) })); }
  });
  return { get, credentials: { set: setCredentials }, install, disconnect, channels: { set: setChannel, remove: removeChannel } };
}
