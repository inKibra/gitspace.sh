interface Env {
  CODEMODE_LOADER: WorkerLoader;
  BROWSER: Fetcher;
  AI: Ai;
  IMAGES: ImagesBinding;
  RELAY: DurableObjectNamespace<import('./src/index').UserRelayDO>;
  CREDENTIALS: DurableObjectNamespace<import('./src/index').CredentialVaultDO>;
  USER_STORAGE: DurableObjectNamespace<import('./src/index').UserStorageDO>;
  SPACE_AUTHORITY: DurableObjectNamespace<import('./src/index').SpaceAuthorityDO>;
  FLEET_CATALOG: DurableObjectNamespace<import('./src/index').FleetCatalogDO>;
  USER_SETTINGS: DurableObjectNamespace<import('./src/index').UserSettingsDO>;
  PROJECT_SECRETS: DurableObjectNamespace<import('./src/index').ProjectSecretsDO>;
  PROJECT_AUTOMATIONS: DurableObjectNamespace<import('./src/index').ProjectAutomationsDO>;
  PROJECT_CHATTER: DurableObjectNamespace<import('./src/index').ProjectChatterDO>;
  SPACE_CONTEXT: DurableObjectNamespace<import('./src/index').SpaceContextDO>;
  USER_SKILLS: DurableObjectNamespace<import('./src/index').UserSkillsDO>;
  USER_PROJECTS: DurableObjectNamespace<import('./src/index').UserProjectIndexDO>;
  PROJECT_AUTHORITY: DurableObjectNamespace<import('./src/index').ProjectAuthorityDO>;
  USER_MCP_CONNECTIONS: DurableObjectNamespace<import('./src/index').UserMcpConnectionsDO>;
  TENANT_RELEASES: DurableObjectNamespace<import('./src/index').TenantReleasesDO>;
  HOSTED_ROUTES: DurableObjectNamespace<import('./src/index').HostedRouteRegistryDO>;
  ACCOUNT_STATE: DurableObjectNamespace<import('./src/index').AccountStateDO>;
  GITHUB_APP: DurableObjectNamespace<import('./src/index').GitHubAppDO>;
  BROWSER_SESSION: DurableObjectNamespace<import('./src/index').BrowserSessionDO>;
  STORAGE_MIGRATION: DurableObjectNamespace<import('./src/index').StorageMigrationDO>;
  GHOSTS: DurableObjectNamespace<import('./src/index').GhostDO>;
  AUDIT_LOG: DurableObjectNamespace<import('./src/index').AccountAuditDO>;
  ASSISTANT_THREADS: DurableObjectNamespace<import('./src/index').AssistantThreadDO>;
  MAILBOX_REGISTRY: DurableObjectNamespace<import('./src/index').MailboxRegistryDO>;
  WORKSPACE_MAILBOX: DurableObjectNamespace<import('./src/index').WorkspaceMailboxDO>;
  /** Configured inbound domain for workspace mailboxes (e.g. `inbox.example.com`). Unset disables minting. */
  INBOUND_MAIL_DOMAIN?: string;
  /** Outbound `send_email` binding (Cloudflare Email Service / Cell SES or Resend provider). */
  EMAIL?: { send(message: Record<string, unknown>): Promise<{ messageId: string }> };
  DATA: R2Bucket;
  BLOBS: R2Bucket;
  ARTIFACTS: Artifacts;
  ASSETS: Fetcher;
  AUTH_PUBLIC_KEY: string;
  ACCOUNT_ID: string;
  TENANT_ID: string;
  RELAY_NAME: string;
  ACCOUNT_URL: string;
  RELAY_URL: string;
  /** The install's domains (`@gitspace/protocol-environment/domains`); unset on an install at GitSpace's own. */
  ACCOUNT_DOMAIN?: string;
  SERVICE_DOMAIN?: string;
  /** `true` on an inkibra Cell install: contexts and browser sessions whose names are past Cell's 160-character key limit
   * are called by their compact ones (`compactObjectName`). Unset on Cloudflare, which calls them by their old names. */
  CELL_OBJECT_KEYS?: string;
  /** The public half of a move's operator key (base64, Ed25519), while the account is moved from or to this install
   * (`account-move.ts`). Unset otherwise: nothing can be exported or imported. */
  ACCOUNT_MOVE_KEY?: string;
  /** `true` on an install that does nothing by itself and changes nothing (`asleep.ts`). */
  ACCOUNT_ASLEEP?: string;
  /** GitSpace's platform (`host.ts` `platformHost`); with `PLATFORM_TOKEN`, bound on a hosted account only. */
  PLATFORM_URL?: string;
  DEFAULT_ACCOUNT_RELEASE?: string;
  /** GitSpace's published releases, read only (`channel.ts`, `packages/release-channel`). */
  RELEASE_CHANNEL: Fetcher;
  PLATFORM_SERVICE?: Fetcher;
  PLATFORM_TOKEN?: string;
  /** A direct install's own sandbox Worker (`host.ts` `directCompute`); unbound on a hosted account. */
  SANDBOX?: Fetcher;
  STORAGE_BUCKET: string;
  COMPOSIO_API_KEY?: string;
  GITSPACE_DEV_BOOTSTRAP_TOKEN?: string;
}
