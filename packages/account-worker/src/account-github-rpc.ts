import { accountObject } from './account-objects.js';
import { normalizeRemoteRepositoryUrl, type GitSpaceRpcContext } from '@gitspace/protocol';
import {
  githubAppRemoveContract, githubAppRotateKeyContract, githubAppStartContract, githubInstallationConfirmContract, githubInstallationUninstallContract, githubInstallStartContract, githubPersonConnectContract,
  githubPersonDisconnectContract, githubPersonEmailContract, githubPersonGetContract, githubPersonSetContract, githubPersonSignInContract, githubPersonTokenSetContract,
  githubProjectAccessContract, githubRemoteAccessContract, githubRemovedClearContract, githubRepositoryAccessContract, githubRequestCancelContract, githubRequestRecordContract,
  githubStateContract, githubUninstalledDismissContract,
} from '@gitspace/protocol/rpc-contract';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { remoteDefaultBranch } from './cloud-project.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';
import { settleCopiedProject } from './cloud-workspace-lifecycle.js';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The tenant's GitHub App; creating, installing, keeping, uninstalling and rotating its key change what GitHub lets
 * GitSpace do, so they require account administration, which the account RPC checks before dispatch. `person.*` is the
 * caller's own GitHub (`viewer.principalId`), never anyone else's; a project's is for those in it. */
export function githubCloudProcedures(env: Env, viewer: ProjectViewer) {
  const { principalId } = viewer;
  const server = serverRpc.context<GitSpaceRpcContext>();
  const github = accountObject(env.GITHUB_APP, env.ACCOUNT_ID);
  const state = server.implement(githubStateContract).handler(async ({ errors }) => {
    try { return ok(await github.state()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read GitHub App', message: message(error) })); }
  });
  const startApp = server.implement(githubAppStartContract).handler(async ({ input, errors }) => {
    try { return ok(await github.startApp(input.owner)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'create GitHub App', message: message(error) })); }
  });
  const rotateKey = server.implement(githubAppRotateKeyContract).handler(async ({ input, errors }) => {
    try { return ok(await github.rotateKey(input.privateKey)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'replace GitHub App key', message: message(error) })); }
  });
  const removeApp = server.implement(githubAppRemoveContract).handler(async ({ errors }) => {
    try { return ok(await acrossRelease(() => github.removeApp())); }
    catch (error) { return err(errors.OperationFailed({ operation: 'remove the GitHub App', message: message(error) })); }
  });
  const startInstall = server.implement(githubInstallStartContract).handler(async ({ input, errors }) => {
    try { return ok(await github.startInstall(input.projectId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'install GitHub App', message: message(error) })); }
  });
  const cancelRequest = server.implement(githubRequestCancelContract).handler(async ({ input, errors }) => {
    try { return ok(await github.cancelRequest(input.requestId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'cancel GitHub install request', message: message(error) })); }
  });
  const recordRequest = server.implement(githubRequestRecordContract).handler(async ({ input, errors }) => {
    try { return ok(await github.recordStartedRequest(input.projectId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'record GitHub install request', message: message(error) })); }
  });
  const confirm = server.implement(githubInstallationConfirmContract).handler(async ({ input, errors }) => {
    try { return ok(await github.confirmInstallation(input.installationId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'keep GitHub installation', message: message(error) })); }
  });
  const uninstall = server.implement(githubInstallationUninstallContract).handler(async ({ input, errors }) => {
    try { return ok(await github.uninstall(input.installationId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'uninstall GitHub App', message: message(error) })); }
  });
  const dismissUninstalled = server.implement(githubUninstalledDismissContract).handler(async ({ input, errors }) => {
    try { return ok(await github.dismissUninstalled(input.installationId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'dismiss uninstalled GitHub installation', message: message(error) })); }
  });
  const clearRemoved = server.implement(githubRemovedClearContract).handler(async ({ errors }) => {
    try { return ok(await github.clearRemoved()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'clear removed GitHub installations', message: message(error) })); }
  });
  const getPerson = server.implement(githubPersonGetContract).handler(async ({ errors }) => {
    try { return ok(await github.person(principalId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read your GitHub', message: message(error) })); }
  });
  const personEmail = server.implement(githubPersonEmailContract).handler(async ({ errors }) => {
    try { return ok({ email: await acrossRelease(() => github.personEmail(principalId)) }); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read your GitHub email', message: message(error) })); }
  });
  const setPerson = server.implement(githubPersonSetContract).handler(async ({ input, errors }) => {
    try { return ok(await github.setPerson(principalId, input.login)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'save your GitHub login', message: message(error) })); }
  });
  const signIn = server.implement(githubPersonSignInContract).handler(async ({ errors }) => {
    try { return ok(await acrossRelease(() => github.startPersonSignIn(principalId))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'sign in with GitHub', message: message(error) })); }
  });
  const connect = server.implement(githubPersonConnectContract).handler(async ({ input, errors }) => {
    try { return ok(await acrossRelease(() => github.connectPerson(principalId, input.state))); }
    catch (error) { return err(errors.OperationFailed({ operation: 'connect your GitHub', message: message(error) })); }
  });
  const setToken = server.implement(githubPersonTokenSetContract).handler(async ({ input, errors }) => {
    try {
      await acrossRelease(() => accountObject(env.CREDENTIALS, env.ACCOUNT_ID).setGitHubPersonToken(principalId, input.token));
      return ok(await github.person(principalId));
    } catch (error) { return err(errors.OperationFailed({ operation: 'save your GitHub token', message: message(error) })); }
  });
  const disconnect = server.implement(githubPersonDisconnectContract).handler(async ({ input, errors }) => {
    try {
      await acrossRelease(() => accountObject(env.CREDENTIALS, env.ACCOUNT_ID).removeGitHubPersonToken(principalId, input.kind));
      return ok(await github.person(principalId));
    } catch (error) { return err(errors.OperationFailed({ operation: 'disconnect your GitHub', message: message(error) })); }
  });
  /** Refuses a project the caller isn't in. */
  const inProject = async (projectId: string): Promise<void> => {
    const access = await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).projectAccess(viewer, projectId);
    if (access.status === 'refused') throw new Error(access.reason);
  };
  const projectAccess = server.implement(githubProjectAccessContract).handler(async ({ input, errors }) => {
    try {
      await inProject(input.projectId);
      const access = await github.projectAccess(input.projectId);
      // A project only a machine reads is the one a machine copies in; once copied, its refused import stops showing.
      if (access.state !== 'ready' && access.state !== 'awaits-copy' && !access.awaitsCopy) {
        await settleCopiedProject(env, input.projectId).catch((error: unknown) => console.error(JSON.stringify({ event: 'settle-copied-project-failed', projectId: input.projectId, message: message(error) })));
      }
      return ok(access);
    } catch (error) { return err(errors.OperationFailed({ operation: 'read project repository access', message: message(error) })); }
  });
  const repositoryAccess = server.implement(githubRepositoryAccessContract).handler(async ({ input, errors }) => {
    try {
      await inProject(input.projectId);
      return ok(await github.projectRepositoryAccess(input.projectId));
    } catch (error) { return err(errors.OperationFailed({ operation: 'read project repositories access', message: message(error) })); }
  });
  const remoteAccess = server.implement(githubRemoteAccessContract).handler(async ({ input, errors }) => {
    try {
      const url = normalizeRemoteRepositoryUrl(input.url);
      const [defaultBranch, access] = await Promise.all([remoteDefaultBranch(env, url, null), github.remoteAccess(url)]);
      return ok({ url, defaultBranch, access });
    } catch (error) { return err(errors.OperationFailed({ operation: 'check repository access', message: message(error) })); }
  });
  return {
    state, app: { start: startApp, rotateKey, remove: removeApp }, install: { start: startInstall }, request: { cancel: cancelRequest, record: recordRequest },
    installation: { confirm, uninstall }, uninstalled: { dismiss: dismissUninstalled }, removed: { clear: clearRemoved },
    person: { get: getPerson, email: personEmail, set: setPerson, signIn, connect, token: { set: setToken }, disconnect }, projectAccess,
    repositoryAccess, remoteAccess,
  };
}
