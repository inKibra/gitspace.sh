/**
 * The account Worker of `account-move.test.ts` (`vitest.config.ts`, project `move`): the account's own objects, and beside
 * them those of a second install at another address, empty and asleep. The second set are the same classes in namespaces
 * of their own (`NEW_<binding>`), each given the second install's environment, so nothing they call reaches the first.
 */
import * as account from '../src/index.js';

export * from '../src/index.js';
// By name: the pool finds a Worker's entrypoints (`ctx.exports`) in the main module's own text.
export { BrowserSessionCdp, BrowserSessionFiles, GatewayFetch, ImageReader } from '../src/index.js';
export default account.default;

type Namespaces = Pick<Env, 'RELAY' | 'CREDENTIALS' | 'USER_STORAGE' | 'SPACE_AUTHORITY' | 'FLEET_CATALOG' | 'USER_SETTINGS' | 'PROJECT_SECRETS' | 'PROJECT_AUTOMATIONS' | 'PROJECT_CHATTER' | 'SPACE_CONTEXT'
  | 'USER_SKILLS' | 'USER_PROJECTS' | 'PROJECT_AUTHORITY' | 'USER_MCP_CONNECTIONS' | 'TENANT_RELEASES' | 'HOSTED_ROUTES' | 'ACCOUNT_STATE' | 'GITHUB_APP' | 'BROWSER_SESSION' | 'STORAGE_MIGRATION' | 'AUDIT_LOG'
  | 'ASSISTANT_THREADS' | 'MAILBOX_REGISTRY' | 'WORKSPACE_MAILBOX'>;
type MoveTestEnv = Env & { [Binding in keyof Namespaces as `NEW_${Binding}`]: Namespaces[Binding] } & { NEW_DATA: R2Bucket };

function hasNewInstall(env: Env): env is MoveTestEnv { return 'NEW_CREDENTIALS' in env; }

/** What the second install is deployed with; a test that wakes it changes this and restarts its objects. */
export const newInstall = { asleep: true };
export const NEW_INSTALL = { handle: 'work', url: 'https://work.riverbend.test', relayUrl: 'https://work-relay.riverbend.test', bucket: 'riverbend-work', serviceSuffix: '--work-srv.riverbend.test' };

const environments = new WeakMap<Env, Env>();
/** The second install's environment, made from the first one's. */
export function newInstallEnv(env: Env): Env {
  const made = environments.get(env);
  if (made) return made;
  if (!hasNewInstall(env)) throw new Error('This test runs without the second install (project `move`)');
  const own: Env = {
    ...env,
    RELAY: env.NEW_RELAY, CREDENTIALS: env.NEW_CREDENTIALS, USER_STORAGE: env.NEW_USER_STORAGE, SPACE_AUTHORITY: env.NEW_SPACE_AUTHORITY, FLEET_CATALOG: env.NEW_FLEET_CATALOG,
    USER_SETTINGS: env.NEW_USER_SETTINGS, PROJECT_SECRETS: env.NEW_PROJECT_SECRETS, PROJECT_AUTOMATIONS: env.NEW_PROJECT_AUTOMATIONS, PROJECT_CHATTER: env.NEW_PROJECT_CHATTER,
    SPACE_CONTEXT: env.NEW_SPACE_CONTEXT, USER_SKILLS: env.NEW_USER_SKILLS, USER_PROJECTS: env.NEW_USER_PROJECTS, PROJECT_AUTHORITY: env.NEW_PROJECT_AUTHORITY,
    USER_MCP_CONNECTIONS: env.NEW_USER_MCP_CONNECTIONS, TENANT_RELEASES: env.NEW_TENANT_RELEASES, HOSTED_ROUTES: env.NEW_HOSTED_ROUTES, ACCOUNT_STATE: env.NEW_ACCOUNT_STATE,
    GITHUB_APP: env.NEW_GITHUB_APP, BROWSER_SESSION: env.NEW_BROWSER_SESSION, STORAGE_MIGRATION: env.NEW_STORAGE_MIGRATION, AUDIT_LOG: env.NEW_AUDIT_LOG,
    ASSISTANT_THREADS: env.NEW_ASSISTANT_THREADS, MAILBOX_REGISTRY: env.NEW_MAILBOX_REGISTRY, WORKSPACE_MAILBOX: env.NEW_WORKSPACE_MAILBOX,
    DATA: env.NEW_DATA, BLOBS: env.NEW_DATA, STORAGE_BUCKET: NEW_INSTALL.bucket,
    TENANT_ID: NEW_INSTALL.handle, RELAY_NAME: NEW_INSTALL.handle, ACCOUNT_URL: NEW_INSTALL.url, RELAY_URL: NEW_INSTALL.relayUrl, ACCOUNT_DOMAIN: 'riverbend.test', SERVICE_DOMAIN: 'riverbend.test',
    CELL_OBJECT_KEYS: 'true', PLATFORM_URL: undefined, PLATFORM_TOKEN: undefined,
  };
  Object.defineProperty(own, 'ACCOUNT_ASLEEP', { enumerable: true, configurable: true, get: () => newInstall.asleep ? 'true' : undefined });
  environments.set(env, own);
  return own;
}

export class NewUserRelayDO extends account.UserRelayDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewCredentialVaultDO extends account.CredentialVaultDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewUserStorageDO extends account.UserStorageDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewSpaceAuthorityDO extends account.SpaceAuthorityDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewFleetCatalogDO extends account.FleetCatalogDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewUserSettingsDO extends account.UserSettingsDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewProjectSecretsDO extends account.ProjectSecretsDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewProjectAutomationsDO extends account.ProjectAutomationsDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewProjectChatterDO extends account.ProjectChatterDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewSpaceContextDO extends account.SpaceContextDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewUserSkillsDO extends account.UserSkillsDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewUserProjectIndexDO extends account.UserProjectIndexDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewProjectAuthorityDO extends account.ProjectAuthorityDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewUserMcpConnectionsDO extends account.UserMcpConnectionsDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewTenantReleasesDO extends account.TenantReleasesDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewHostedRouteRegistryDO extends account.HostedRouteRegistryDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewAccountStateDO extends account.AccountStateDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewGitHubAppDO extends account.GitHubAppDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewBrowserSessionDO extends account.BrowserSessionDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewStorageMigrationDO extends account.StorageMigrationDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewAccountAuditDO extends account.AccountAuditDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewAssistantThreadDO extends account.AssistantThreadDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewMailboxRegistryDO extends account.MailboxRegistryDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
export class NewWorkspaceMailboxDO extends account.WorkspaceMailboxDO { constructor(ctx: DurableObjectState, env: Env) { super(ctx, newInstallEnv(env)); } }
