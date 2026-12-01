import { accountObject } from './account-objects.js';
import { normalizeRemoteRepositoryUrl, type GitSpaceRpcContext, type VerifiedDevice } from '@gitspace/protocol';
import {
  githubAppRotateKeyContract, githubAppStartContract, githubInstallationConfirmContract, githubInstallationUninstallContract, githubInstallStartContract, githubPersonSetContract,
  githubProjectAccessContract, githubRemoteAccessContract, githubRemovedClearContract, githubRepositoryAccessContract, githubRequestCancelContract, githubRequestRecordContract,
  githubStateContract, githubUninstalledDismissContract,
} from '@gitspace/protocol/rpc-contract';
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import { remoteDefaultBranch } from './cloud-project.js';
import { settleCopiedProject } from './cloud-workspace-lifecycle.js';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The tenant's GitHub App; creating, installing, keeping, uninstalling and rotating its key change what GitHub lets
 * GitSpace do, so they require account administration. */
export function githubCloudProcedures(env: Env, requireAdministration: () => Promise<VerifiedDevice>) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const github = accountObject(env.GITHUB_APP, env.ACCOUNT_ID);
  const state = server.implement(githubStateContract).handler(async ({ errors }) => {
    try { return ok(await github.state()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read GitHub App', message: message(error) })); }
  });
  const startApp = server.implement(githubAppStartContract).handler(async ({ input, errors }) => {
    try { await requireAdministration(); return ok(await github.startApp(input.owner)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'create GitHub App', message: message(error) })); }
  });
  const rotateKey = server.implement(githubAppRotateKeyContract).handler(async ({ input, errors }) => {
    try { await requireAdministration(); return ok(await github.rotateKey(input.privateKey)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'replace GitHub App key', message: message(error) })); }
  });
  const startInstall = server.implement(githubInstallStartContract).handler(async ({ input, errors }) => {
    try { await requireAdministration(); return ok(await github.startInstall(input.projectId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'install GitHub App', message: message(error) })); }
  });
  const cancelRequest = server.implement(githubRequestCancelContract).handler(async ({ input, errors }) => {
    try { await requireAdministration(); return ok(await github.cancelRequest(input.requestId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'cancel GitHub install request', message: message(error) })); }
  });
  const recordRequest = server.implement(githubRequestRecordContract).handler(async ({ input, errors }) => {
    try { await requireAdministration(); return ok(await github.recordStartedRequest(input.projectId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'record GitHub install request', message: message(error) })); }
  });
  const confirm = server.implement(githubInstallationConfirmContract).handler(async ({ input, errors }) => {
    try { await requireAdministration(); return ok(await github.confirmInstallation(input.installationId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'keep GitHub installation', message: message(error) })); }
  });
  const uninstall = server.implement(githubInstallationUninstallContract).handler(async ({ input, errors }) => {
    try { await requireAdministration(); return ok(await github.uninstall(input.installationId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'uninstall GitHub App', message: message(error) })); }
  });
  const dismissUninstalled = server.implement(githubUninstalledDismissContract).handler(async ({ input, errors }) => {
    try { await requireAdministration(); return ok(await github.dismissUninstalled(input.installationId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'dismiss uninstalled GitHub installation', message: message(error) })); }
  });
  const clearRemoved = server.implement(githubRemovedClearContract).handler(async ({ errors }) => {
    try { await requireAdministration(); return ok(await github.clearRemoved()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'clear removed GitHub installations', message: message(error) })); }
  });
  const setPerson = server.implement(githubPersonSetContract).handler(async ({ input, errors }) => {
    try { await requireAdministration(); return ok(await github.setPerson(input.login)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'save your GitHub login', message: message(error) })); }
  });
  const projectAccess = server.implement(githubProjectAccessContract).handler(async ({ input, errors }) => {
    try {
      const access = await github.projectAccess(input.projectId);
      // A project only a machine reads is the one a machine copies in; once copied, its refused import stops showing.
      if (access.state !== 'ready' && access.state !== 'awaits-copy' && !access.awaitsCopy) {
        await settleCopiedProject(env, input.projectId).catch((error: unknown) => console.error(JSON.stringify({ event: 'settle-copied-project-failed', projectId: input.projectId, message: message(error) })));
      }
      return ok(access);
    } catch (error) { return err(errors.OperationFailed({ operation: 'read project repository access', message: message(error) })); }
  });
  const repositoryAccess = server.implement(githubRepositoryAccessContract).handler(async ({ input, errors }) => {
    try { return ok(await github.projectRepositoryAccess(input.projectId)); }
    catch (error) { return err(errors.OperationFailed({ operation: 'read project repositories access', message: message(error) })); }
  });
  const remoteAccess = server.implement(githubRemoteAccessContract).handler(async ({ input, errors }) => {
    try {
      const url = normalizeRemoteRepositoryUrl(input.url);
      const [defaultBranch, access] = await Promise.all([remoteDefaultBranch(env, url), github.remoteAccess(url)]);
      return ok({ url, defaultBranch, access });
    } catch (error) { return err(errors.OperationFailed({ operation: 'check repository access', message: message(error) })); }
  });
  return {
    state, app: { start: startApp, rotateKey }, install: { start: startInstall }, request: { cancel: cancelRequest, record: recordRequest },
    installation: { confirm, uninstall }, uninstalled: { dismiss: dismissUninstalled }, removed: { clear: clearRemoved }, person: { set: setPerson }, projectAccess,
    repositoryAccess, remoteAccess,
  };
}
