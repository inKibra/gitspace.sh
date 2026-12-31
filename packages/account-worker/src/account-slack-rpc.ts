import { accountObject } from './account-objects.js';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import type { VerifiedDevice } from '@gitspace/protocol/device-grant';
import {
  slackAssistantViewSetContract, slackChannelsRemoveContract, slackChannelsSetContract, slackCredentialsSetContract, slackDisconnectContract, slackGetContract, slackInstallContract, slackModelSetContract,
  slackLinkConfirmContract, slackLinkPreviewContract, slackLinkRemoveContract, slackLinksGetContract,
} from '@gitspace/protocol/rpc-contract';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { acrossRelease } from './release-worker.js';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The team's Slack app (`slack-app.ts`), kept in the credential vault. Changing it is `account.connections`, which the
 * account RPC checks before dispatch; `principalId` is who saved the credentials, started the install or added a
 * channel. A person's own Slack links are theirs: `principalId` links and unlinks for themselves, and confirming a
 * link (which gives that Slack user what `principalId` sees) is done only from a browser (`currentDevice`). */
export function slackCloudProcedures(env: Env, principalId: string, currentDevice: () => Promise<VerifiedDevice>) {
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
  const setAssistantView = server.implement(slackAssistantViewSetContract).handler(async ({ input, errors }) => {
    try { return ok(await acrossRelease(() => vault().setSlackAssistantView(principalId, input))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'change Slack’s Agents & AI Apps surface', message: message(error) })); }
  });
  const setModel = server.implement(slackModelSetContract).handler(async ({ input, errors }) => {
    try { return ok(await acrossRelease(() => vault().setSlackAssistantModel(input))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'change the model @GitSpace answers with in Slack', message: message(error) })); }
  });
  const links = server.implement(slackLinksGetContract).handler(async ({ errors }) => {
    try { return ok(await acrossRelease(() => vault().slackLinks(principalId))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read your Slack links', message: message(error) })); }
  });
  const preview = server.implement(slackLinkPreviewContract).handler(async ({ input, errors }) => {
    try { return ok(await acrossRelease(() => vault().slackLinkOffer(input.token))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read the Slack link', message: message(error) })); }
  });
  const confirm = server.implement(slackLinkConfirmContract).handler(async ({ input, errors }) => {
    try {
      if ((await currentDevice()).kind !== 'browser') throw new Error('A Slack link is confirmed in a signed-in GitSpace browser');
      return ok(await acrossRelease(() => vault().confirmSlackLink(principalId, input.token)));
    } catch (error) { return err(errors.OperationFailed({ operation: 'link your Slack account', message: message(error) })); }
  });
  const unlink = server.implement(slackLinkRemoveContract).handler(async ({ input, errors }) => {
    try { return ok(await acrossRelease(() => vault().unlinkSlack(principalId, input.slackUserId))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'unlink the Slack account', message: message(error) })); }
  });
  return {
    get, credentials: { set: setCredentials }, install, disconnect, channels: { set: setChannel, remove: removeChannel }, assistantView: { set: setAssistantView }, model: { set: setModel },
    links: { get: links }, link: { preview, confirm, remove: unlink },
  };
}
