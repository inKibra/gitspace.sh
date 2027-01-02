import { accountObject, personalObjectName, principalObject } from './account-objects.js';
import { accountHostname, accountUrl, domainsFromSettings, handleOfAccountHostname, hostedServiceSuffix, relayUrl as relayUrlOf, withDomainsPage } from '@gitspace/protocol-environment/domains';
import { registerLazyBedrockProvider } from '@earendil-works/pi-ai/lazy-bedrock-provider';
import { machineProjectBaseUpdate, runtimeMachineControl } from './account-runtime-control.js';
import { bearerMatchesSecret } from './browser-share.js';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { storedVaultCredentialSchema } from '@gitspace/provider-auth';
import { z } from 'zod';
import { rpcErrors } from '@gitspace/protocol/rpc-contract';
import { storageMigrationStatusInputSchema } from '@gitspace/protocol/storage-migration';
import { PORTABLE_MANIFEST_FILE } from '@gitspace/protocol/machine-release';
import { MachineDiscardRequired, machineDiscardConfirmationSchema, type MachineDiscardConfirmation, type MachineDiscardScope } from '@gitspace/protocol/machine-discard';
import { GITSPACE_SOURCE_PROJECT_ROLE, hostedServiceRouteSchema, hostedServiceUrlKind } from '@gitspace/protocol/project-authority';
import { FiledIssueListInputSchema, FiledIssueResolveInputSchema } from '@gitspace/protocol-runtime/workspace-controls';
import { beginLogin, respondLogin, pollLogin, publicLogin, loginStateSchema, storedOAuthCredentialSchema, workerOAuthProviderSchema, gitspaceOAuthProviderSchema, type LoginState, type UpstreamOAuthProvider } from '@gitspace/provider-auth';
import { isUpstreamOAuthProvider, tokenEmail, loopbackCallback, refreshUpstreamCredential, storedUpstreamCredential, upstreamLoginEvent, upstreamOAuth, upstreamPromptText, upstreamRequestAuth } from './upstream-oauth.js';
import { collectUsage, ProviderUsageError, providerUsageReportSchema, usageObservation, type UsageObservation } from '@gitspace/provider-auth';
import { connectionAccount, describeCloudProviders, describeModelProviders, listCloudModels, listCloudModelsOfType, ProfileCatalogSchema, publishedProviderSource, withListedModels, createDurableModelsStore, noAmbientAuth } from '@gitspace/runtime-core/inference';
import type { AccountFailure, CredentialAccount, ProfileCatalog, ResolvedCredential } from '@gitspace/runtime-core/inference';
import { createModels, type AnyModel } from '@earendil-works/pi-ai';
import { listAccountModels, accountModelSchema, ACCOUNT_MODEL_PROVIDERS, type AccountModel } from '@gitspace/provider-auth';
import type { CredentialSpendRow, McpConnectionStatus, ProviderView, ProviderLoginEvent, ProviderUsage, ServiceUsageRow } from '@gitspace/protocol';
import { ProviderLoginEventCodec } from '@gitspace/protocol';
import { cloudImageProviderCall, resolveCloudImage } from './sandbox-rollout.js';
import { cloudImageOperationActive, cloudImageProviderStatusSchema, cloudImageSelectionSchema, type CloudImageSelection } from '@gitspace/protocol/cloud-image';
import { handleAccountCloudRpc } from './account-cloud-rpc.js';
import { serveArtifactShare } from './account-inspector-data.js';
import { serveArtifactFile } from './artifact-file-url.js';
import { serveRuntimeImage } from './runtime-images.js';
import { serveWait } from './wait-link.js';
import { serveGuideShare } from './guide-shares.js';
import { serveServiceShareApi } from './service-shares.js';
import { serveTraceSyncBundle, serveTraceSyncIngest, serveTraceSyncManifest } from './trace-sync.js';
import { TRACE_SYNC_BUNDLE_PATH, TRACE_SYNC_INGEST_PATH, TRACE_SYNC_MANIFEST_PATH } from '@gitspace/protocol/trace-sync';
import { ensureAccountGitSpaceProject } from './gitspace-project.js';
import { accountIdOfRootKey, createDeviceBinding, delegationDepth, deviceGrantDependency, encodeApiKey, STEP_UP_HEADER, type StepUpAction } from '@gitspace/protocol/device-grant';
import { passkeySignInOptionsRequestSchema, passkeySignInRequestSchema, type PasskeyOperation, type PasskeyView } from '@gitspace/protocol/passkey-access';
import { PASSKEY_TABLES, PasskeyVault, stepUpConfirmation } from './passkeys.js';
import { ConfirmationVault, PENDING_CONFIRMATION_TABLES, type ConfirmationAnswer, type ConfirmationCall } from './pending-confirmations.js';
import { mcpAccessConnectionRequestSchema, mcpAccessCreateRequestSchema, mcpAccessRegrantRequestSchema, mcpAccessStatusRequestSchema, mcpConnectionViewSchema, type McpAccessOperation, type McpAccessResult, type McpAccessView, type McpConnectionKind } from '@gitspace/protocol/mcp-access';
import { MCP_OAUTH_ACCESS_TOKEN, MCP_STEP_UP_CAPABILITIES } from '@gitspace/protocol/mcp-authorization';
import { mcpGrantRefusal, sliceProjectIds, sliceWidens, type SliceCeiling } from '@gitspace/protocol/mcp-slice';
import { mcpWaySchema, type McpWay } from '@gitspace/protocol/mcp-way';
import type { McpAuthorizationVault, McpConnectionRecord } from './mcp-authorization.js';
import { GitLfsKeepInputSchema, GitLfsKeptSchema, GitLfsObjectSchema, GitLfsProtectionSchema, GitLfsSnapshotSchema, projectStorageRoot, type SpaceAuthorityRecord } from '@gitspace/protocol-workspace';
import {
  credentialAccessRequestSchema,
  gitIdentityUpdateSchema,
  credentialProtocolBase64,
  sealCredentialForMachine,
  signedControlRequestSchema,
  SIGNED_REQUEST_EXPIRED_CODE,
  SIGNED_REQUEST_EXPIRED_MESSAGE,
  SIGNED_REQUEST_MAX_AGE_MS,
  SIGNED_UPLOAD_MAX_AGE_MS,
  verifyCredentialAccessRequest,
  verifyCredentialAuthorityGrant,
  signCredentialAuthorityGrant,
  verifyRelayAuthorization,
  signedCredentialAuthorityGrantSchema,
  type CredentialAccessRequest,
  type SignedControlRequest,
  type SignedCredentialAuthorityGrant,
  deviceBindingSchema,
  deviceGrantExpiresAt,
  MAX_DELEGATION_DEPTH,
  signedDeviceInviteSchema,
  deviceInvitePayload,
  verifyDeviceInvite,
  verifyDeviceBinding,
  verifyDeviceGrantRecord,
  type DeviceBinding,
  type DeviceGrantRecord,
  type SignedDeviceInvite,
  decodeSignedRpcHeader,
  verifyRpcSignature,
  RPC_DEVICE_HEADER,
  MACHINE_PAIRING_TTL_MS,
  credentialAuthorityGrantPayload,
  type CredentialAuthorityGrant,
  type DeviceCapability,
  type VerifiedDevice,
  runtimeSettingValueSchema,
  dataObjectReadSchema,
  dataObjectWriteSchema,
  dataMultipartPartSchema,
  dataMultipartCompleteSchema,
  dataMultipartAbortSchema,
  DATA_PUT_MAX_BYTES,
  TENANT_OBJECT_PART_BYTES,
} from '@gitspace/protocol';
import {
  DEFAULT_INFERENCE_PROFILE_ID, applyInferenceSettings, inferenceCreateInputSchema, inferenceUpdateInputSchema, personalCredentialsId, personalCredentialsOwner,
  inferenceDeleteInputSchema, inferenceAssignInputSchema, inferenceProfileSchema,
  type InferenceProfile, type InferenceState,
} from '@gitspace/protocol/inference';
import { assistantInferenceInputSchema, personalKinds, type ModelProvider, type PersonModel, type ProfileForm, type TeamInference } from '@gitspace/protocol/inference-profiles';
import { accountsIn } from '@gitspace/protocol/inference-model';
import type { InferenceAccounts } from './needs-you/inference.js';
import { MODEL_PROVIDER_NAMES, companyProvider, connectionProvider, providersNamed } from '@gitspace/protocol-runtime/model-providers';
import { InferenceProfileStore, inferenceProfileTables, type ProfileWrite } from './inference-profile-store.js';
import { HostedIngressRegistrationSchema, LifecycleMutationSchema, SERVICE_TOKEN_MAX_TTL_S, ServiceTokenRequestSchema, authorizeLifecycleMachineMutation, environmentFailure, executionHash, parseServiceIngressContent, serviceIngressGroupsContent, type LifecycleState } from '@gitspace/protocol-environment';
import { createManagedKey, ManagedKeySchema, mintServiceToken, sha256Hex, signManagedToken, type ManagedKey, type SignedServiceToken } from './service-tokens.js';
import { LiveChanges } from './live-changes.js';
import { sendSized, tenantNamespace, tenantStore, TenantObjectIntegrityError, verifying, type TenantNamespace } from './tenant-store.js';
import { requireWorkspaceAccess } from './runtime-access.js';
import { RuntimeIdentitySchema, RuntimeScriptPromptRequestSchema, RuntimeSecureInputQuestionSchema, ServiceUsageSchema } from '@gitspace/protocol-runtime';
import type { ScriptPromptInputRecord, SecureInputRecord } from './secure-input.js';
import { SignInAttentionSchema, SignInRows, type SignInAsking, type SignInAttention, type SignInEnd, type SignInRecord } from './sign-ins.js';
import { migratedRoleSettings } from './inference-role-migration.js';
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import { notifyBrowsers } from './live-notices.js';
import {
  stageReleaseInputSchema,
  machineDeploymentStatusSchema,
  machineProtocolInputSchema,
  launchProgressSchema,
  launcherStartedInputSchema,
  FRONTEND_RELEASE_HEADER,
  FRONTEND_RELEASES_BEHIND_HEADER,
  WORKER_VERSION_HEADER,
  type DeploymentStatus,
  type ReleaseTarget,
} from '@gitspace/protocol/deployment';
import { refreshCredential, ProviderRefreshError, type StoredOAuthCredential } from './providers.js';
import { ComposioPluginGateway } from './composio-plugins.js';
import { completeMcpSignIn, MCP_OAUTH_CALLBACK_PATH, mcpSignInPage } from './mcp-oauth.js';
import { endGitHubAuthorization, GitHubApiError, githubRequest, importGitHubAppPrivateKey, signGitHubAppJwt, verifyGitHubSignature } from './github-api.js';
import { GitHubLoginSchema, type GitHubPersonTokenKind, type GitHubPersonTokenView } from '@gitspace/protocol/github';
import { githubRoute } from './github-app.js';
import { joinRoute } from './join-route.js';
import { GITHUB_JOIN_TABLES, GitHubJoinVault, type Admission, type AskedState, type GitHubIdentity, type Joiner, type JoinNews, type JoinNewsCopy, type JoinRule, type JoinStanding, type NewsProject, type RoleChange } from './github-joiners.js';
import { finishLeavings } from './leaving.js';
import { LEAVING_LEASE_MS, LeavingRecords, makeLeavingTables, type Leaving, type LeavingKey, type LeftItem, type TeamLeaving } from './leaving-records.js';
import { SlackApp, escaped, migrateSlackTables, slackDeviceUser, slackRoute, type SlackPost } from './slack-app.js';
import {
  InspectorConflictError,
  InspectorStateError,
} from './space-context.js';
import {
  ProjectAuthorityDO,
} from './project-authority.js';
export * from './project-authority.js';
export * from './storage.js';
export * from './fleet-catalog.js';
export * from './space-authority.js';
export * from './user-settings.js';
export * from './sandbox-provisioner.js';
export * from './machine-providers.js';
export * from './project-secrets.js';
export * from './user-skills.js';
export * from './project-automations.js';
export * from './space-context.js';
export * from './local-mcp.js';
export * from './composio-plugins.js';
export * from './hosted-route-registry.js';
export * from './account-state.js';
export * from './github-app.js';
export { TenantReleasesDO } from './tenant-releases.js';
import { FleetCatalogDO, type FleetMachineDefinition } from './fleet-catalog.js';
import { SettingsRevisionConflict } from './user-settings.js';
import { accountHost, InstallManagedReleases, NO_CLOUD_MACHINES, requireLaunchable, runningWorkerVersion } from './host.js';
import { accountDistributionResponse } from './distribution.js';
import { admitPortableRelease } from './portable-release.js';
import { CHANNEL_PREFIX, publishedFrontendTreeHash, publishedRelease, publishedStageInput, releaseFile } from './channel.js';
import { acrossRelease, deployReleaseWorker, objectFailed, onEitherRelease, ReleaseUpdatingError, repeatedRead, restartObjectsForRelease } from './release-worker.js';
import { creditRefusalSentence, GITSPACE_PROVIDER, type CreditsOffer } from '@gitspace/protocol/credits';
import { aiOffers, offeredChatModels } from './ai-offer.js';
import { refreshProjectRemote } from './project-remote.js';
import { forwardTunnelRequest, tunnelTarget } from './relay-request.js';
import { accountAccessResponse, accountStatus, activeAccount, authorizeControl } from './account-access.js';
import { DEVICE_AUTHORITY_UNAVAILABLE, DeviceVerifier, invalidateDeviceAuthority, withDeviceAuthority, type DeviceRegistrySnapshot, type MachineCredential, type PrincipalRecord } from './device-authority.js';
import { MACHINE_ACCESS_DENIED, MachineRefusal, admitMachine, machineCallers, machineRefusalResponse, machineStanding, ownerAccountRefusal, ownerProjectRefusal, recordFailedAsk, recordMachineRefusal, refuseMachine, refusedThere, type AdmittedMachine } from './machine-access.js';
import { hasWork, noWork, wasAsked } from './team-machine-access.js';
import { machineSecretRefusal } from './machine-secret-use.js';
import { assertExecutionHashes } from './lifecycle-approvals.js';
import { hostnameServesWorkspace } from './service-access.js';
import { pretendVariables } from './pretend-sign-ins.js';
import { accountChangeNeedsStepUp, allowedDomainRefusal, allowedEntryLabel, credentialRevokeNeedsStepUp, inviteEmailRefusal, isAccountRole, lastOwnerRefusal, seesMachine, TEAM_INVITE_TTL_MS, whyAccount, whyChangeAccountRole, whyRevokeCredential, type AccountRole, type PersonCredentialKind } from '@gitspace/protocol/teams';
import { API_CLIENT_CUTOVER_MS, API_CLIENTS_ENDED, BLOCKED_SIGNIN_TTL_MS, BLOCKED_WARNING_MS, apiClientCutoverStage, botAccountRoleRefusal, botHandleRefusal, botSignInRefusal, botSignInStage, sponsorLapse, sponsorRefusal, SponsorUseSchema, type BotBlockReason } from '@gitspace/protocol/bots';
import { AuditDetailSchema, auditEntry, isAuditAction, SYSTEM_ACTOR, type AuditChange, type AuditEntry } from '@gitspace/protocol/audit';
import { CUT_OFF_KINDS, cutOffDigest, LEFT_STEPS, SIGN_IN_LINK_TTL_MS, SIGN_IN_LINK_WAIT_MS, type CutOff, type JoinAnswer, type JoinAsk, type JoinRequest, type JoinState, type KeptOut, type LeftStep } from '@gitspace/protocol/people-contract';
import type { AllowedDomain, PersonConnections, PersonView, PrincipalNotice, SignInLinkWait, TeamInvite, TeamKey } from '@gitspace/protocol/rpc-contract';
import { applyTeamJoins } from './account-team-rpc.js';
import { machineProviderFor } from './machine-providers.js';
import { releaseMachineAttachments } from './runtime-machine-loss.js';
import { notifyMachines } from './machine-notices.js';
import { deliverSecrets, secretUser } from './secret-delivery.js';
import {
  McpConnectionNotFoundError,
  McpConnectionRevisionConflictError,
  McpConnectionValidationError,
  UserMcpConnectionsDO,
} from './local-mcp.js';
import {
  ACCOUNT_LAUNCHER,
  launchReleaseInputSchema,
  machineAppliedInputSchema,
  machineChannelAppliedInputSchema,
  ReleaseNotFoundError,
  type FrontendRelease,
  type LaunchResult,
} from './tenant-releases.js';
import { BudgetedDurableObject, WORKER_VERSION } from './storage-quarantine.js';
import type { MovePolicy } from './object-move.js';
import { ASLEEP, isAsleep } from './asleep.js';
import { isStorageQuarantined, WORKSPACE_PAUSED_CODE } from '@gitspace/protocol/storage-breaker';

// Pi's variable-specifier Bedrock import cannot run inside a Worker bundle. The literal import this registers is
// bundled, and the AWS SDK behind it initializes on the first Bedrock request instead of at startup.
registerLazyBedrockProvider();

/**
 * Tolerated clock skew for persisted enrollment material (invite `issuedAt`, binding
 * `boundAt`). Not a request-signature window: it bounds pre-dating inside the
 * five-minute invitation lifetime, which a wider window would make vacuous.
 */
const ENROLLMENT_CLOCK_SKEW_MS = 60_000;
export const REQUEST_MAX_BYTES = 512 * 1024;
/** Release objects (plaintext, outside tenant storage) keep their whole-object limit. */
const DATA_OBJECT_MAX_BYTES = 64 * 1024 * 1024;
/** Root wrap key per version: HMAC(vault_key, label). New scope keys are wrapped under the current version. */
const SCOPE_KEY_ROOT_VERSION = 1;
const SCOPE_KEY_ROOT_LABELS: Record<number, string> = { 1: 'gitspace/scope-key-wrap/v1' };
const DATA_REQUEST_HEADER_MAX_BYTES = 8 * 1024;
const ACCESS_REFRESH_SKEW_MS = 60_000;
const SUPPORTED_PROVIDERS = new Set<string>(workerOAuthProviderSchema.options);
const REMOTE_REFRESH_SENTINEL = '__remote__' as const;

const BROWSER_INVITATION_TTL_MS = 5 * 60_000;
const browserInvitationCreateSchema = z.strictObject({
  userId: z.string().regex(/^u-[a-f0-9]{32}$/u),
  invite: signedDeviceInviteSchema,
});
const browserInvitationReferenceSchema = z.strictObject({
  userId: z.string().regex(/^u-[a-f0-9]{32}$/u),
  inviteId: z.uuid(),
});
interface BrowserInvitationRow extends Record<string, SqlStorageValue> {
  invite_id: string;
  creator_device_id: string;
  invite_payload: string;
  expires_at: number;
  status: 'pending' | 'redeemed' | 'cancelled' | 'expired';
  device_id: string | null;
  /** The principal the invited browser joins as; null on invitations created before principals, read as the owner. */
  principal_id: string | null;
}
interface BrowserInvitationValue {
  inviteId: string;
  expiresAt: number;
  status: BrowserInvitationRow['status'];
  deviceId: string | null;
}
const credentialUploadSchema = z.strictObject({
  provider: z.string().trim().min(1).max(160),
  credential: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('api_key'), key: z.string().min(1), source: z.literal('login').optional() }),
    z.object({
      type: z.literal('oauth'),
      refresh: z.string().min(1).refine((value) => value !== REMOTE_REFRESH_SENTINEL),
      access: z.string().min(1),
      expires: z.number().nonnegative(),
      apiEndpoint: z.string().optional(),
      enterpriseUrl: z.string().optional(),
      accountId: z.string().optional(),
      email: z.string().optional(),
      orgId: z.string().optional(),
      orgName: z.string().optional(),
      authorizedAt: z.number().optional(),
    }).passthrough(),
  ]),
}).refine(({ provider, credential }) => credential.type !== 'oauth' || SUPPORTED_PROVIDERS.has(provider));
type StoredVaultOAuthCredential = StoredOAuthCredential & { type?: 'oauth' };
type StoredVaultCredential = StoredVaultOAuthCredential | (Extract<z.infer<typeof credentialUploadSchema>['credential'], { type: 'api_key' }> & { provider: string });
const pairingMachineSchema = z.strictObject({
  machineId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u),
  label: z.string().trim().min(1).max(160),
  signingPublicKey: z.string().min(40).max(64),
  exchangePublicKey: z.string().min(40).max(64),
});
interface PairingRow extends Record<string, SqlStorageValue> {
  pairing_id: string;
  creator_device_id: string;
  token_hash: string;
  expires_at: number;
  state: 'created' | 'claimed' | 'approved' | 'enrolled' | 'cancelled';
  machine_json: string | null;
  grant_json: string | null;
  /** Whose machine it pairs (P5); null pairs a team machine. */
  owner_principal: string | null;
}
type MachinePairingValue =
  | { pairingId: string; token: string; expiresAt: number }
  | { pairingId: string; state: PairingRow['state'] }
  | { pairingId: string; state: PairingRow['state']; expiresAt: number; machine: z.infer<typeof pairingMachineSchema> | null; grant: CredentialAuthorityGrant | null; issuerChain: DeviceGrantRecord[] }
  | { state: 'pending' }
  | { state: 'enrolled'; userId: string; handle: string; accountUrl: string; relayUrl: string; apiUrl: string; rootPublicKey: string; machineId: string; grant: SignedCredentialAuthorityGrant };
const PAIRING_CAPABILITIES: DeviceCapability[] = ['devices.manage', 'fleet.control', 'rpc.write', 'session.prompt', 'deployment.control'];

const SignedInAccountSchema = z.object({ type: z.enum(['api_key', 'oauth']), identity: z.string().nullable(), email: z.string().nullable() });
function credentialAccount(credential: StoredVaultCredential): z.infer<typeof SignedInAccountSchema> {
  return credential.type === 'api_key'
    ? { type: 'api_key', identity: null, email: null }
    : { type: 'oauth', identity: credentialIdentity(credential), email: credential.email ?? tokenEmail(credential.access) ?? null };
}
const KeyFileSchema = z.object({ token: z.string().optional(), client_email: z.string().optional() });
/** What tells a stored key apart and gives nothing of it away: its last four characters, or who a service account is. */
function shownOfKey(key: string): { ending: string | null; account: string | null } {
  let parts: z.infer<typeof KeyFileSchema> = { token: key };
  // Workers AI's token comes with its account, and a service account's key is a file.
  if (key.startsWith('{')) {
    try { parts = KeyFileSchema.parse(JSON.parse(key)); } catch { parts = {}; }
  }
  return { ending: parts.token !== undefined && parts.token.length >= 16 ? parts.token.slice(-4) : null, account: parts.client_email ?? null };
}

function credentialIdentity(credential: StoredVaultCredential): string | null {
  if (credential.type === 'api_key') return null;
  const account = credential.accountId?.trim();
  const email = credential.email?.trim().toLowerCase();
  if (credential.provider === 'anthropic' || credential.provider === 'openai-codex' || credential.provider === 'openai') {
    const base = email ? `email:${email}` : account ? `account:${account}` : null;
    const org = credential.orgId?.trim();
    return org ? (base ? `${base}|org:${org}` : `org:${org}`) : base;
  }
  return account ? `account:${account}` : email ? `email:${email}` : null;
}

type SignedInAccount = z.infer<typeof SignedInAccountSchema>;
/** How an account is named to its owner, on the providers screen and in a turn it ran out of. */
function accountLabel(id: string, account: SignedInAccount | null): string {
  return account?.email ?? account?.identity ?? (account?.type === 'api_key' ? 'API key' : `Account ${id}`);
}

/** How long an account's model list is used before it is read again; new models reach the picker within this. */
const ACCOUNT_MODELS_TTL_MS = 6 * 3_600_000;
/** How soon an account whose model list read failed is read again. */
const ACCOUNT_MODELS_RETRY_MS = 5 * 60_000;
/** Token-endpoint statuses that refuse the grant itself (`invalid_grant`, `authentication_error`, `permission_error`):
 * the account needs a new sign-in. */
const SIGN_IN_REFUSALS: Readonly<Record<string, true>> = { 400: true, 401: true, 403: true };
/** `signin_reason`: how the provider refused the account's sign-in (`HTTP 401, authentication_error`); inference skips
 * it until it is signed in again or a token refresh succeeds. Absent from a table no write has migrated yet. */
type AccountHealthRow = { credential_id: string; cooldown_until: number; cooldown_reason: string | null; report_json: string | null; signin_reason?: string | null };
/** An account's latest usage observation, until when inference skips it and why: the later of a failure's cooldown and
 * the reset of a usage window it has used up; and how the provider refused its sign-in, which has no end time. */
function accountHealth(row: AccountHealthRow | undefined, now: number): { usage?: UsageObservation; out: { until: number; reason: string } | null; signIn: string | null } {
  if (!row) return { out: null, signIn: null };
  const usage = row.report_json ? usageObservation(providerUsageReportSchema.parse(JSON.parse(row.report_json))) : undefined;
  const out = usage?.exhausted && usage.exhausted.until > row.cooldown_until
    ? { until: usage.exhausted.until, reason: `${usage.exhausted.label} usage limit reached` }
    : { until: row.cooldown_until, reason: row.cooldown_reason ?? 'The provider refused this account' };
  return { ...(usage ? { usage } : {}), out: out.until > now ? out : null, signIn: row.signin_reason ?? null };
}


function accountIdForRootPublicKey(rootPublicKey: string): string | null {
  try {
    const decoded = credentialProtocolBase64.decode(rootPublicKey);
    return decoded.byteLength === 32 ? accountIdOfRootKey(decoded) : null;
  } catch {
    return null;
  }
}

export type CredentialVaultResult<T> =
  | { status: 'ok'; value: T }
  | { status: 'error'; error: { code: string; message: string; retryAfterMs?: number } };

interface PrincipalRow extends Record<string, SqlStorageValue> {
  principal_id: string;
  kind: string;
  display_name: string | null;
  created_at: number;
  /** Null on rows written before account roles, read as owner. */
  account_role: string | null;
  /** Null means active. */
  status: string | null;
}
interface AccountAuditRow extends Record<string, SqlStorageValue> {
  id: number;
  at: number;
  actor_principal: string;
  kind: string;
  subject_principal: string | null;
  detail_json: string;
  /** Null on rows written before the audit log. */
  context_json: string | null;
}
/** An outbox row's context: what a team change records beyond its actor, subject and detail. */
const AUDIT_CONTEXT = z.object({
  via: z.string().nullable().default(null),
  viaDevice: z.string().nullable().default(null),
  projectId: z.string().nullable().default(null),
  workspaceId: z.string().nullable().default(null),
  confirmedWith: z.string().nullable().default(null),
  sponsor: z.string().nullable().default(null),
});
/** Outbox rows one forward sends at a time. */
const AUDIT_FORWARD_BATCH = 200;
/** How soon the alarm tries again when the audit log could not be reached. */
const AUDIT_FORWARD_RETRY_MS = 60_000;
/** Forwarded outbox rows are kept this long, then deleted: the audit log is the record. */
const AUDIT_OUTBOX_KEEP_MS = 30 * 24 * 60 * 60_000;

/** Who makes a team change: the principal the signed device acts as, the device (step-ups are issued to it), the
 * step-up it presented (`x-gitspace-step-up`), and any passkey confirmation (`confirmedWith`, `via`, `viaDevice`)
 * already verified by `handleAccountCloudRpc` or `/confirm/<id>`. */
export interface TeamActor {
  principalId: string;
  deviceId: string;
  stepUp: string | null;
  confirmedWith?: string | null;
  via?: string | null;
  viaDevice?: string | null;
}

/** A `credential.revoked` notice's detail: what was revoked. */
const credentialNoticeDetailSchema = z.object({ kind: z.enum(['device', 'passkey', 'mcp-client', 'plugin']), id: z.string(), label: z.string() });
/** A `provider.signin-refused` notice's detail: the provider and the owner's own account whose sign-in it refused. */
const signInNoticeDetailSchema = z.object({ provider: z.string(), label: z.string() });
/** A model request's spending as the workspace object reports it (`VaultAccess.recordSpend`); `attribution` is absent
 * outside a workspace turn and from a workspace object on the release before it. */
const CredentialSpendSchema = z.object({
  profileId: z.string().min(1), credentialId: z.string().min(1), model: z.string().min(1), input: z.number().int().nonnegative(), output: z.number().int().nonnegative(), costUsd: z.number().nonnegative(),
  attribution: z.object({ principalId: z.string().min(1), projectId: z.string().min(1), workspaceId: z.string().min(1) }).optional(),
});
/** Every spend row (`#credentialSpendTable`): `credential_spend_v2`'s, with '' read as null, then the rows written
 * before attribution, which have no starter, project or workspace. */
const CREDENTIAL_SPEND_ROWS = `SELECT day, owner_principal, profile_id, model, NULLIF(actor_principal, '') AS actor_principal, NULLIF(project_id, '') AS project_id, NULLIF(workspace_id, '') AS workspace_id, requests, input, output, cost_usd FROM credential_spend_v2
  UNION ALL SELECT day, owner_principal, profile_id, model, NULL, NULL, NULL, requests, input, output, cost_usd FROM credential_spend`;
const noticeWorkspaceSchema = z.object({ workspaceId: z.string(), name: z.string(), projectId: z.string() });
/** A `bot.sponsored` notice's detail: the bot its reader now sponsors. */
const botNoticeDetailSchema = z.object({ bot: z.object({ principalId: z.string(), name: z.string(), handle: z.string() }) });
/** A `machine-profile.declined` notice's detail: the profile proposed and why it was declined. */
const profileDeclinedNoticeDetailSchema = z.object({ profile: z.object({ name: z.string(), reason: z.string() }) });
/** A `chromes.unpaired` notice's detail: how many Chromes this release unpaired because they had no owner. */
const chromesUnpairedNoticeDetailSchema = z.object({ count: z.number().int().positive() });
/** A `chrome.unpaired` notice's detail: the name of the reader's Chrome that was unpaired. */
const chromeUnpairedNoticeDetailSchema = z.object({ name: z.string() });
/** A `sign-in-link.made` or `sign-in-link.used` notice's detail: whom the link signs in, and the browser it did on. */
const signInLinkNoticeDetailSchema = z.object({ person: z.object({ principalId: z.string(), name: z.string() }), browser: z.string().nullable() });
/** A handle or note notice's detail, by kind (TEAMS-DESIGN §6). */
const handleNoticeDetailSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('handle.requested'), workspace: noticeWorkspaceSchema, note: z.string() }),
  z.object({ kind: z.literal('handle.request-accepted'), workspace: noticeWorkspaceSchema, mode: z.enum(['add', 'hand-over']) }),
  z.object({ kind: z.literal('handle.request-declined'), workspace: noticeWorkspaceSchema }),
  z.object({ kind: z.literal('handle.taken-over'), workspace: noticeWorkspaceSchema }),
  z.object({ kind: z.literal('handle.assigned'), workspace: noticeWorkspaceSchema }),
  z.object({ kind: z.literal('handle.released'), workspace: noticeWorkspaceSchema }),
  z.object({ kind: z.literal('note.dismissed'), workspace: noticeWorkspaceSchema, excerpt: z.string() }),
  z.object({ kind: z.literal('note.answered'), workspace: noticeWorkspaceSchema, excerpt: z.string(), noteId: z.string() }),
]);
export type HandleNotice = z.infer<typeof handleNoticeDetailSchema>;
/** Who a Needs-you row is for, read against the account when listed: the Owners and Admins (`staff`), the Leads of
 * `leadsOf`, and `principals`. */
const attentionAudienceSchema = z.object({ staff: z.boolean(), leadsOf: z.string().nullable(), principals: z.array(z.string()) });
export type AttentionAudience = z.infer<typeof attentionAudienceSchema>;
/** A failing automation's row: the latest failed run, and who last enabled it (null before that was recorded). */
const automationAttentionSchema = z.object({ automationId: z.string(), name: z.string(), runId: z.string(), outcome: z.string(), enabledBy: z.string().nullable() });
export type AutomationAttention = z.infer<typeof automationAttentionSchema>;
/** A blocked bot's row: the bot, the sponsor whose leaving or demotion blocked it and why, when, and its stage
 * (`botSignInStage`), which the alarm moves on. */
const botAttentionSchema = z.object({
  principalId: z.string(), name: z.string(), formerSponsor: z.string(), reason: z.enum(['left', 'lost Admin']), blockedAt: z.number(), stage: z.enum(['blocked', 'expiring', 'expired']),
});
export type BotAttention = z.infer<typeof botAttentionSchema>;
/** The legacy API clients' row: when they are revoked. The clients it names are read when it is listed. */
const apiClientsAttentionSchema = z.object({ revokesAt: z.number() });
/** The one legacy API clients' row. */
const API_CLIENTS_ATTENTION = 'api-clients';
/** The Slack app update's row: the assistant scopes its install lacks. One row, for the Owners and Admins. */
const slackUpdateAttentionSchema = z.object({ scopes: z.array(z.string()) });
const SLACK_UPDATE_ATTENTION = 'slack-update';
/** An open Environment proposal's row: revision `n`, proposed by `by` against revision `baseN` (null: none was saved),
 * its summary and the sections it changes. For the project's Leads and the Owners and Admins (`account.instructions`). */
const environmentAttentionSchema = z.object({ n: z.number().int().positive(), baseN: z.number().int().positive().nullable(), summary: z.string(), by: z.string(), sections: z.array(z.string()) });
export type EnvironmentAttention = z.infer<typeof environmentAttentionSchema>;
/** A script version waiting for approval (approvals map §3c), keyed `script:<id>@<n>`: its name, description, the scope
 * it is requested for, the workspace and person that submitted it. Shown to whoever could approve it now
 * (`ProjectSecretsDO.scriptDecisionRefusals`, read when listed), and to the audience's `principals`, those it was
 * forwarded to. */
const scriptAttentionSchema = z.object({
  scriptId: z.string(), n: z.number().int().positive(), name: z.string(), description: z.string(), scope: z.enum(['personal', 'project', 'team']),
  workspaceId: z.string().nullable(), by: z.string(),
});
export type ScriptAttention = z.infer<typeof scriptAttentionSchema>;
/** An open machine profile proposal (approvals map §4i), keyed `machine-profile:<proposal id>`: the profile it adds
 * (`profileId` null) or versions against version `base`, its name, the proposer's note and who proposed it. For the
 * Owners and Admins. */
const profileProposalAttentionSchema = z.object({ proposalId: z.string(), profileId: z.string().nullable(), name: z.string(), base: z.number().int().positive().nullable(), note: z.string(), by: z.string() });
export type ProfileProposalAttention = z.infer<typeof profileProposalAttentionSchema>;
/** A profile version waiting for a personal machine's owner (Q-F2), keyed `profile-machine:<machine>:<profile>`: the
 * machine (its id and label) and version `n` (`hash`) of the profile. For the owner only. */
const profileMachineAttentionSchema = z.object({ machineId: z.string(), machine: z.string(), profileId: z.string(), name: z.string(), n: z.number().int().positive(), hash: z.string() });
export type ProfileMachineAttention = z.infer<typeof profileMachineAttentionSchema>;
/** A run's prompt waiting for a person (ENVIRONMENT-DESIGN §5), keyed `script-prompt:<run>:<step>`: the script and
 * version, the prompt's name, label and kind, the workspace (its id and name), its secure-input page and until when.
 * For the audience's `principals`: the workspace's holders (a bot's sponsor in its place) for a holder prompt, the
 * project's members for a scope prompt, read when it was asked. Never the answer. */
const scriptPromptAttentionSchema = z.object({
  runId: z.string(), step: z.number().int().nonnegative(), script: z.string(), n: z.number().int().positive(), prompt: z.string(), label: z.string(),
  kind: z.enum(['code', 'password', 'choice', 'link']), workspaceId: z.string(), workspace: z.string(), url: z.string(), expiresAt: z.string(),
});
export type ScriptPromptAttention = z.infer<typeof scriptPromptAttentionSchema>;
/** A bot's request that its sponsor approve one use of its own secret (TEAMS-DESIGN §10), keyed `sponsor:<request>`:
 * the request, the bot, the secret's name, the workspace (its id, null for the project space, and name), the use and
 * when the request expires. For the sponsor only. Never the value. */
const botSecretAttentionSchema = z.object({
  requestId: z.string(), bot: z.string(), name: z.string(), workspaceId: z.string().nullable(), workspace: z.string(), use: SponsorUseSchema, expiresAt: z.number(),
});
export type BotSecretAttention = z.infer<typeof botSecretAttentionSchema>;
/** A legacy API client (TEAMS-DESIGN §10): a client grant, not revoked, that no MCP connection or bot sign-in holds;
 * `principalId` is the person it acts as. */
export interface LegacyApiClient { deviceId: string; label: string; principalId: string }
/** One open Needs-you row as stored: `count` raises since it opened. */
export type AttentionRecord = { id: string; subjectKey: string; since: string; updatedAt: string; count: number; audience: AttentionAudience }
  & ({ kind: 'automation'; projectId: string; automation: AutomationAttention } | { kind: 'bot'; bot: BotAttention }
    | { kind: 'api-clients'; apiClients: { revokesAt: number; clients: LegacyApiClient[] } }
    | { kind: 'slack-update'; slackUpdate: z.infer<typeof slackUpdateAttentionSchema> }
    | { kind: 'environment'; projectId: string; environment: EnvironmentAttention }
    | { kind: 'script'; projectId: string; script: ScriptAttention }
    | { kind: 'machine-profile'; proposal: ProfileProposalAttention }
    | { kind: 'profile-machine'; profileMachine: ProfileMachineAttention }
    | { kind: 'script-prompt'; projectId: string; scriptPrompt: ScriptPromptAttention }
    | { kind: 'bot-secret'; projectId: string; botSecret: BotSecretAttention }
    | { kind: 'sign-in'; projectId: string; signIn: SignInAttention });

/** A project an invitation puts its person in, as `roleId`. */
export interface InviteProject {
  projectId: string;
  roleId: string;
}

/** An accepted invitation whose projects and onboarding are not yet applied; `createdBy` added the person. */
export interface TeamJoin {
  inviteId: string;
  principalId: string;
  createdBy: string;
  projects: InviteProject[];
  /** The workspace they were invited with. */
  workspace: { projectId: string; workspaceId: string } | null;
}

/** What the join page shows before redeeming: whom an invitation is for, as what, and from whom. `inviter`: the
 * sender's name in the vault, null when it has none. */
export interface TeamInvitePreview {
  email: string;
  accountRole: AccountRole;
  inviter: { principalId: string; name: string | null };
  status: TeamInvite['status'];
  expiresAt: string;
}

interface TeamInviteRow extends Record<string, SqlStorageValue> {
  invite_id: string;
  principal_id: string;
  email: string;
  account_role: string;
  projects_json: string;
  status: BrowserInvitationRow['status'];
  created_by: string;
  created_at: number;
  expires_at: number;
}

/** A team invitation's status is its browser invitation's. */
const TEAM_INVITE_STATUS: Readonly<Record<BrowserInvitationRow['status'], TeamInvite['status']>> = { pending: 'pending', redeemed: 'accepted', cancelled: 'revoked', expired: 'expired' };
const INVITE_PROJECTS = z.array(z.strictObject({ projectId: z.string(), roleId: z.string() }));
/** Public invitation lookups each client may make per window. */
const INVITE_LOOKUPS_PER_WINDOW = 20;
const INVITE_LOOKUP_WINDOW_MS = 60_000;

interface MachineRow extends Record<string, SqlStorageValue> {
  machine_id: string;
  signing_public_key: string;
  exchange_public_key: string;
  capabilities_json: string;
  generation: number;
  grant_json: string | null;
  registered_at: number | null;
}

/** A row whose stored grant or capabilities no longer parse is not a credential: it authorizes nothing. */
function machineCredential(row: MachineRow): MachineCredential | null {
  const capabilities = z.array(z.string()).safeParse(JSON.parse(row.capabilities_json));
  const grant = row.grant_json === null ? null : signedCredentialAuthorityGrantSchema.safeParse(JSON.parse(row.grant_json));
  if (!capabilities.success || (grant && !grant.success)) return null;
  return {
    machineId: row.machine_id,
    signingPublicKey: row.signing_public_key,
    exchangePublicKey: row.exchange_public_key,
    capabilities: capabilities.data,
    generation: row.generation,
    grant: grant ? grant.data : null,
    ...(grant && row.registered_at !== null ? { registeredAt: row.registered_at } : {}),
  };
}

interface CredentialRow extends Record<string, SqlStorageValue> {
  id: string;
  provider: string;
  sealed_json: string;
  revision: number;
  expires_at: number;
  state: string;
}

interface InferenceProfileRow extends Record<string, SqlStorageValue> {
  profile_id: string;
  profile_json: string;
  deleted_at: string | null;
  credential_generation: number;
}
/** `profile` is in the form releases before the four providers read, for a workspace still running one; `form` is what
 * it holds, and `choices` the viewer's own models for its roles. */
export interface CloudInferenceCatalog {
  profile: InferenceProfile;
  form: ProfileForm;
  choices: Record<string, string>;
  assignmentRevision: number;
  /** The profile's last built source models as JSON (`cloudProfileCatalog`); null before the first build. */
  catalogJson: string | null;
  accounts: CredentialAccount[];
}
export type InferenceWriteResult = ProfileWrite<InferenceState>;

interface ProfileCredentialRow extends CredentialRow {
  row_id: number;
  updated_at: string;
}
interface ProviderSecretRow extends Record<string, SqlStorageValue> {
  provider: string;
  sealed_json: string;
  revision: number;
  updated_at: string;
}
interface GitHubAppSecretRow extends Record<string, SqlStorageValue> {
  app_id: number;
  sealed_private_key: string;
  sealed_webhook_secret: string;
  sealed_client_secret: string;
  revision: number;
}
interface GitHubAppSecrets {
  appId: number;
  privateKey: string;
  webhookSecret: string;
  clientSecret: string;
}
/** Sealing context: binds each secret to its App, field and revision, so no sealed value can be replayed into another. */
function githubSecretContext(appId: number, field: 'private-key' | 'webhook-secret' | 'client-secret', revision: number): string {
  return `github-app:${appId}:${field}\n${revision}`;
}
/** A shared-guide reader's GitHub session lasts at most this long. */
const GITHUB_READER_SECONDS = 8 * 60 * 60;
const githubReaderSessionSchema = z.object({ token: z.string().min(1), login: z.string().min(1), expiresAt: z.number().int() }).strict();
/** An account on GitHub, as GitHub names whoever a token signs in: its number never changes hands, its login can. */
const GitHubAccountSchema = z.object({ id: z.number().int().positive(), login: GitHubLoginSchema });
/** GitHub's OAuth token endpoint's answer to a code or refresh grant; an App that expires user tokens adds the refresh
 * token and both lifetimes. */
const githubUserGrantSchema = z.object({
  access_token: z.string().min(1), expires_in: z.number().int().positive().optional(),
  refresh_token: z.string().min(1).optional(), refresh_token_expires_in: z.number().int().positive().optional(),
});
/** What `github_person_tokens.sealed_json` seals. */
const githubPersonSecretSchema = z.object({ token: z.string().min(1), refreshToken: z.string().min(1).nullable() }).strict();
/** A person's App user token is refreshed when less than this remains of it. */
const GITHUB_PERSON_REFRESH_MARGIN_MS = 5 * 60_000;
interface GitHubPersonTokenRow extends Record<string, SqlStorageValue> {
  principal_id: string;
  kind: GitHubPersonTokenKind;
  login: string;
  sealed_json: string;
  revision: number;
  expires_at: number | null;
  refresh_expires_at: number | null;
  created_at: number;
}
/** A person's GitHub token opened for one use; `expiresAt` null when GitSpace knows no expiry. */
export interface GitHubPersonToken { kind: GitHubPersonTokenKind; login: string; token: string; expiresAt: number | null }
/** Sealing context: binds a person's token to them, its kind and its revision. */
function githubPersonContext(principalId: string, kind: GitHubPersonTokenKind, revision: number): string {
  return `github-person:${principalId}:${kind}:${revision}`;
}
function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  return owned.buffer;
}

async function vaultCryptoKey(vaultKey: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', ownedBuffer(vaultKey), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function sealVaultCredential(credential: StoredVaultCredential, vaultKey: Uint8Array, id: string, revision: number): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM',
    iv: ownedBuffer(nonce),
    additionalData: ownedBuffer(new TextEncoder().encode(`${id}\n${revision}`)),
  }, await vaultCryptoKey(vaultKey), ownedBuffer(new TextEncoder().encode(JSON.stringify(credential))));
  const sealed = new Uint8Array(nonce.byteLength + ciphertext.byteLength);
  sealed.set(nonce);
  sealed.set(new Uint8Array(ciphertext), nonce.byteLength);
  return credentialProtocolBase64.encode(sealed);
}

async function openVaultCredential(row: CredentialRow, vaultKey: Uint8Array): Promise<StoredVaultCredential> {
  const sealed = credentialProtocolBase64.decode(row.sealed_json);
  if (sealed.byteLength <= 12) throw new Error('Stored credential is malformed');
  const plaintext = await crypto.subtle.decrypt({
    name: 'AES-GCM',
    iv: ownedBuffer(sealed.subarray(0, 12)),
    additionalData: ownedBuffer(new TextEncoder().encode(`${row.id}\n${row.revision}`)),
  }, await vaultCryptoKey(vaultKey), ownedBuffer(sealed.subarray(12)));
  return storedVaultCredentialSchema.parse(JSON.parse(new TextDecoder().decode(plaintext)));
}
async function sealVaultText(value: string, vaultKey: Uint8Array, context: string): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM',
    iv: ownedBuffer(nonce),
    additionalData: ownedBuffer(new TextEncoder().encode(context)),
  }, await vaultCryptoKey(vaultKey), ownedBuffer(new TextEncoder().encode(value)));
  const sealed = new Uint8Array(nonce.byteLength + ciphertext.byteLength);
  sealed.set(nonce);
  sealed.set(new Uint8Array(ciphertext), nonce.byteLength);
  return credentialProtocolBase64.encode(sealed);
}

async function openVaultText(sealedValue: string, vaultKey: Uint8Array, context: string): Promise<string> {
  const sealed = credentialProtocolBase64.decode(sealedValue);
  if (sealed.byteLength <= 12) throw new Error('Stored provider credential is malformed');
  const plaintext = await crypto.subtle.decrypt({
    name: 'AES-GCM',
    iv: ownedBuffer(sealed.subarray(0, 12)),
    additionalData: ownedBuffer(new TextEncoder().encode(context)),
  }, await vaultCryptoKey(vaultKey), ownedBuffer(sealed.subarray(12)));
  return new TextDecoder().decode(plaintext);
}

/** `settled` resolves once the login's code has returned, so its loopback listener is closed, and the flow has ended.
 * `confirm` is set while the flow asks whether to store a credential of another account than the row it named; the
 * credential waits in the flow's task. */
type UpstreamLogin = { provider: UpstreamOAuthProvider; abort: AbortController; answer: { promptId: string; resolve(value: string): void } | null; confirm: { promptId: string; resolve(confirmed: boolean): void } | null; settled: Promise<void> };
type CloudLoginRow = {
  flow_id: string; profile_id: string; provider: string; revision: number; sealed_state: string;
  events_json: string; status: 'pending' | 'busy' | 'done'; expires_at: number;
};
/** A credential a "Sign in again" produced for another account than the row it named, kept until the person answers:
 * `signedInAs` labels the account it signs in, `account` the named row. */
const heldSignInSchema = z.object({ credential: storedOAuthCredentialSchema, signedInAs: z.string(), account: z.string() });
type HeldSignIn = z.infer<typeof heldSignInSchema>;
/** What a stepped login seals beside the provider's state: the account row a "Sign in again" named, and the credential
 * held while the person is asked. A flow sealed with neither is a sign-in that named no row. */
const signInAgainStateSchema = z.object({ namedAccount: z.string().optional(), held: heldSignInSchema.optional() });
/** What a finished "Sign in again" does with its credential: `store` it as any sign-in's (it is the named account's, or
 * the provider named no one), `ask` first (it is another account's; `connected`: that account has a row already), or
 * end refused (`gone`: the named row is no longer an OAuth account of this profile and provider). */
type SignInAgainOutcome = { kind: 'store' } | { kind: 'ask'; held: HeldSignIn; connected: boolean } | { kind: 'gone' };
const ACCOUNT_NOT_CONNECTED = 'That account is no longer connected. Use Add account to sign in.';

/** The answer to a login's `confirm` event: store the held credential, or drop it. */
function loginConfirmed(value: string): boolean {
  if (value === 'confirm') return true;
  if (value === 'cancel') return false;
  throw new Error('Answer confirm or cancel');
}

interface ServiceTokenKeyRow extends Record<string, SqlStorageValue> {
  kid: string;
  public_jwk: string;
  created_at: string;
  signs_until: string;
  verifies_until: string;
}

function serviceTokenKey(row: ServiceTokenKeyRow): ManagedKey {
  return ManagedKeySchema.parse({ kid: row.kid, jwk: JSON.parse(row.public_jwk), createdAt: row.created_at, signsUntil: row.signs_until, verifiesUntil: row.verifies_until });
}

function publicError(code: string, message: string, retryAfterMs?: number): CredentialVaultResult<never> {

  return { status: 'error', error: { code, message, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) } };
}

function teamInviteView(row: TeamInviteRow): TeamInvite {
  return {
    inviteId: row.invite_id, principalId: row.principal_id, email: row.email, accountRole: z.enum(['owner', 'admin', 'member']).parse(row.account_role),
    projects: INVITE_PROJECTS.parse(JSON.parse(row.projects_json)), status: TEAM_INVITE_STATUS[row.status], createdBy: row.created_by,
    createdAt: new Date(row.created_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString(),
  };
}

export class CredentialVaultDO extends BudgetedDurableObject {
  private inferenceMigration: Promise<InferenceState> | null = null;
  private readonly inferenceChanges: LiveChanges;
  /** The team's inference profiles, which one is the default, and people's own models. */
  private readonly profiles: InferenceProfileStore;
  private readonly activeLoginAttempts = new Set<string>();
  /** Pi sign-in flows run in this object's memory; a restart abandons them (the row then reports an interruption). */
  private readonly upstreamLogins = new Map<string, UpstreamLogin>();
  /** Refreshes in flight, one per credential; see `singleFlight`. */
  private readonly profileRefreshes = new Map<string, Promise<void>>();
  private readonly legacyRefreshes = new Map<string, Promise<StoredVaultOAuthCredential>>();
  /** A person's App user token refreshes in flight, one per person (`openGitHubPersonTokens`). */
  private readonly githubPersonRefreshes = new Map<string, Promise<GitHubPersonToken>>();
  /** Public invitation lookups per client in the current window (`teamInvitePreview`). */
  private readonly inviteLookups = new Map<string, { startedAt: number; count: number }>();
  /** The team's Slack app, in this object's storage with its secrets sealed under the vault key. */
  private readonly slack: SlackApp;
  /** The sign-ins workspaces wait for, rows of `attention` (`sign-ins.ts`). */
  private readonly signIns: SignInRows;
  /** A device credential changed: this isolate's registry drops its view, the relay rechecks its machine sockets and
   * service sessions against it, and connected machines refetch their device list. */
  private deviceCredentialsChanged(): void {
    invalidateDeviceAuthority();
    this.ctx.waitUntil(this.env.RELAY.getByName(this.env.RELAY_NAME).machineCredentialsChanged().catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'relay_credentials_recheck_failed', message: error instanceof Error ? error.message : String(error) }));
    }));
    this.ctx.waitUntil(notifyMachines(this.env, 'all', ['devices']));
  }
  /** A vault that moved still gives the storage keys it has, for the files its account stored last. */
  protected override movePolicy(): MovePolicy {
    return { addresses: { service_token_urls: ['hostname'] }, answers: ['storedScopeKey', 'scopeKeyRow', 'openScopeKey', 'scopeWrapKey', 'config'] };
  }
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.inferenceChanges = new LiveChanges(ctx.storage, (notices) => { ctx.waitUntil(notifyBrowsers(env, notices)); });
    this.profiles = new InferenceProfileStore(ctx.storage, {
      changed: () => this.inferenceChanged(),
      knownProviders: () => describeCloudProviders().flatMap(({ id }) => providersNamed(id)),
      modelIds: provider => describeModelProviders({}, {}).find(({ id }) => id === provider)?.models.map(({ id }) => id) ?? [],
    });
    this.signIns = new SignInRows(ctx.storage.sql);
    const vaultKey = () => {
      const config = this.config();
      if (!config) throw new Error('This team has no credential vault');
      return credentialProtocolBase64.decode(config.vault_key);
    };
    this.slack = new SlackApp({
      sql: ctx.storage.sql, env,
      seal: (value, context) => sealVaultText(value, vaultKey(), context),
      open: (sealed, context) => openVaultText(sealed, vaultKey(), context),
      personName: (principalId) => ctx.storage.sql.exec<{ name: string }>('SELECT COALESCE(display_name, email, principal_id) AS name FROM principals WHERE principal_id = ?', principalId).toArray()[0]?.name ?? principalId,
      audit: (change) => this.audit(change),
      updateNeeded: (missing, by) => {
        if (missing.length > 0) this.upsertAttention({ kind: 'slack-update', projectId: null, subjectKey: SLACK_UPDATE_ATTENTION, detail: { scopes: [...missing] }, audience: { staff: true, leadsOf: null, principals: [] } });
        else this.resolveAttention({ subjectKey: SLACK_UPDATE_ATTENTION, by: by ?? SYSTEM_ACTOR, resolution: 'updated' });
      },
    });
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS vault_config (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          user_id TEXT NOT NULL,
          root_public_key TEXT NOT NULL,
          vault_key TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS credential_devices (
          machine_id TEXT PRIMARY KEY,
          signing_public_key TEXT NOT NULL,
          exchange_public_key TEXT NOT NULL,
          capabilities_json TEXT NOT NULL,
          generation INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS device_grants (
          device_id TEXT PRIMARY KEY,
          invite_id TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL,
          record_json TEXT NOT NULL,
          generation INTEGER NOT NULL,
          revoked_at INTEGER,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS browser_invitations (
          invite_id TEXT PRIMARY KEY,
          creator_device_id TEXT NOT NULL,
          invite_payload TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'redeemed', 'cancelled', 'expired')),
          device_id TEXT,
          principal_id TEXT
        );
        CREATE TABLE IF NOT EXISTS machine_pairings (
          pairing_id TEXT PRIMARY KEY,
          creator_device_id TEXT NOT NULL,
          token_hash TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('created', 'claimed', 'approved', 'enrolled', 'cancelled')),
          machine_json TEXT,
          grant_json TEXT,
          owner_principal TEXT
        );
        CREATE TABLE IF NOT EXISTS oauth_credentials (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          sealed_json TEXT NOT NULL,
          revision INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('active', 'refresh-uncertain', 'disabled')),
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS provider_secrets (
          provider TEXT PRIMARY KEY,
          sealed_json TEXT NOT NULL,
          revision INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mcp_oauth (
          connection_id TEXT PRIMARY KEY,
          sealed_json TEXT NOT NULL,
          revision INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mcp_oauth_pending (
          state TEXT PRIMARY KEY,
          connection_id TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS github_app_secrets (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          app_id INTEGER NOT NULL,
          sealed_private_key TEXT NOT NULL,
          sealed_webhook_secret TEXT NOT NULL,
          sealed_client_secret TEXT NOT NULL,
          revision INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS github_person_tokens (
          principal_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('app-user', 'fine-grained')),
          login TEXT NOT NULL,
          sealed_json TEXT NOT NULL,
          revision INTEGER NOT NULL,
          expires_at INTEGER,
          refresh_expires_at INTEGER,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (principal_id, kind)
        );
        CREATE TABLE IF NOT EXISTS mcp_connections (
          id TEXT PRIMARY KEY, label TEXT NOT NULL, device_id TEXT NOT NULL, sealed_key TEXT NOT NULL,
          token_hash TEXT UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, oauth_json TEXT, principal_id TEXT
        );
        CREATE TABLE IF NOT EXISTS mcp_access_revision (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
          client_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('dynamic', 'metadata-document')),
          client_json TEXT NOT NULL, secret_hash TEXT, created_at INTEGER NOT NULL, expires_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS mcp_oauth_requests (
          request_id TEXT PRIMARY KEY, request_json TEXT NOT NULL, expires_at INTEGER NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending', 'decided'))
        );
        CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
          token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('code', 'access', 'refresh')), connection_id TEXT NOT NULL,
          expires_at INTEGER, used_at INTEGER, code_json TEXT
        );
        CREATE INDEX IF NOT EXISTS mcp_oauth_tokens_connection ON mcp_oauth_tokens(connection_id);
        DROP TABLE IF EXISTS request_nonces;
        DROP TABLE IF EXISTS refresh_leases;
        UPDATE oauth_credentials SET state = 'active' WHERE state = 'refresh-uncertain';
        CREATE TABLE IF NOT EXISTS retired_credential_rowid (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          row_id INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS credential_snapshot (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          generation INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS inference_profiles (
          profile_id TEXT PRIMARY KEY, profile_json TEXT NOT NULL,
          deleted_at TEXT, credential_generation INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS inference_assignments (
          project_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, revision INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS inference_deleted_projects (project_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS inference_migration (
          id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL,
          revision INTEGER NOT NULL, settings_generation INTEGER
        );
        CREATE TABLE IF NOT EXISTS scope_keys (
          scope TEXT PRIMARY KEY, wrapped BLOB NOT NULL, root_version INTEGER NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS service_token_urls (
          hostname TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, service TEXT NOT NULL, port TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS service_token_urls_service ON service_token_urls(workspace_id, service);
        CREATE TABLE IF NOT EXISTS service_token_keys (
          kid TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, service TEXT NOT NULL, sealed_private_key TEXT NOT NULL,
          public_jwk TEXT NOT NULL, created_at TEXT NOT NULL, signs_until TEXT NOT NULL, verifies_until TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS service_token_keys_service ON service_token_keys(workspace_id, service);
        CREATE TABLE IF NOT EXISTS secure_input_requests (
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
          question_id TEXT NOT NULL, record_json TEXT NOT NULL, expires_at INTEGER NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('open', 'used')), device_id TEXT, used_at TEXT
        );
        CREATE TABLE IF NOT EXISTS site_credentials (
          id TEXT PRIMARY KEY, owner TEXT NOT NULL, origin TEXT NOT NULL, kind TEXT NOT NULL, sealed_value TEXT NOT NULL,
          created_at TEXT NOT NULL, created_by TEXT NOT NULL, request_id TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS site_credentials_origin ON site_credentials(owner, origin, kind);
        CREATE TABLE IF NOT EXISTS site_credential_audit (
          id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, event TEXT NOT NULL, origin TEXT NOT NULL,
          request_id TEXT NOT NULL, credential_id TEXT, device_id TEXT NOT NULL, project_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL, detail TEXT, principal_id TEXT
        );
        CREATE TABLE IF NOT EXISTS principals (
          principal_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('person','bot','system')), display_name TEXT, created_at INTEGER NOT NULL,
          account_role TEXT CHECK (account_role IN ('owner','admin','member')), status TEXT CHECK (status IN ('invited','active','removed')), email TEXT
        );
        CREATE TABLE IF NOT EXISTS device_principal (device_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL);
        -- The email domains team invitations may go to.
        CREATE TABLE IF NOT EXISTS allowed_domains (domain TEXT PRIMARY KEY, added_by TEXT NOT NULL, added_at TEXT NOT NULL);
        -- Append-only: the outbox of the account audit log (src/audit-log.ts). Team changes are written here in their own
        -- transaction, then forwarded as vault:<id>; forwarded_at is set once the log has the row, and forwarded rows go
        -- after 30 days. kind is the action; context_json the change's via, project, workspace and step-up.
        CREATE TABLE IF NOT EXISTS account_audit (
          id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor_principal TEXT NOT NULL, kind TEXT NOT NULL,
          subject_principal TEXT, detail_json TEXT NOT NULL, context_json TEXT, forwarded_at INTEGER
        );
        -- What was done to something a principal connected, for them to read (TEAMS-DESIGN question 17).
        CREATE TABLE IF NOT EXISTS principal_notices (
          id INTEGER PRIMARY KEY AUTOINCREMENT, principal_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
          actor_principal TEXT NOT NULL, detail_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS principal_notices_by_principal ON principal_notices(principal_id, id);
        -- Needs-you rows no workspace owns (TEAMS-DESIGN §4): one per subject (an automation is
        -- 'automation:<project>:<id>'); a raise while open updates it, a resolve closes it, a raise after reopens it.
        -- audience_json is read against the account's roles and the project's Leads when listed.
        CREATE TABLE IF NOT EXISTS attention (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, project_id TEXT, subject_key TEXT NOT NULL UNIQUE, detail_json TEXT NOT NULL,
          audience_json TEXT NOT NULL, raised INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          resolved_at INTEGER, resolved_by TEXT, resolution TEXT
        );
        -- When a device's tab last opened the account directory socket, written at most every five minutes per device.
        CREATE TABLE IF NOT EXISTS device_use (device_id TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL);
        -- A team invitation: the browser invitation of the same id holds its link's status, expiry and principal. A
        -- resend moves the row to its new link's id. memberships_applied: its projects and the person's onboarding were
        -- applied after they joined.
        -- The workspace somebody is invited with: they hold it once they join.
        CREATE TABLE IF NOT EXISTS invited_workspaces (principal_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS team_invites (
          invite_id TEXT PRIMARY KEY, email TEXT NOT NULL, account_role TEXT NOT NULL CHECK (account_role IN ('owner','admin','member')),
          projects_json TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, memberships_applied INTEGER NOT NULL DEFAULT 0
        );
        -- When this account first ran the release that stopped minting API clients (TEAMS-DESIGN §10): its legacy API
        -- clients are revoked 30 days later. Written once, at that first start.
        CREATE TABLE IF NOT EXISTS api_client_cutover (id INTEGER PRIMARY KEY CHECK (id = 1), started_at INTEGER NOT NULL);
        INSERT OR IGNORE INTO inference_migration(id, version, revision) VALUES (1, 0, 0);
      `);
      this.ctx.storage.sql.exec(PASSKEY_TABLES);
      this.ctx.storage.sql.exec(GITHUB_JOIN_TABLES);
      makeLeavingTables(this.ctx.storage.sql);
      // Which browser invitations are sign-in links an Owner made for somebody without a passkey (`createSignInLink`).
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS sign_in_links (invite_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL)');
      this.ctx.storage.sql.exec(PENDING_CONFIRMATION_TABLES);
      migrateSlackTables(this.ctx.storage.sql);
      this.ctx.storage.sql.exec('INSERT OR IGNORE INTO credential_snapshot(id, generation) VALUES (1, ?)', Date.now());
      this.ctx.storage.sql.exec('INSERT OR IGNORE INTO api_client_cutover(id, started_at) VALUES (1, ?)', Date.now());
      // Principals gained an account role, a status and an email; a null role reads as owner, a null status as active.
      const principalColumns = this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(principals)').toArray();
      if (!principalColumns.some(column => column.name === 'account_role')) this.ctx.storage.sql.exec("ALTER TABLE principals ADD COLUMN account_role TEXT CHECK (account_role IN ('owner','admin','member'))");
      if (!principalColumns.some(column => column.name === 'status')) this.ctx.storage.sql.exec("ALTER TABLE principals ADD COLUMN status TEXT CHECK (status IN ('invited','active','removed'))");
      if (!principalColumns.some(column => column.name === 'email')) this.ctx.storage.sql.exec('ALTER TABLE principals ADD COLUMN email TEXT');
      // Bots (TEAMS-DESIGN §10) gained a handle, unique among principals, what they are for, and their sponsor.
      if (!principalColumns.some(column => column.name === 'handle')) this.ctx.storage.sql.exec('ALTER TABLE principals ADD COLUMN handle TEXT');
      if (!principalColumns.some(column => column.name === 'description')) this.ctx.storage.sql.exec('ALTER TABLE principals ADD COLUMN description TEXT');
      if (!principalColumns.some(column => column.name === 'sponsor_principal')) this.ctx.storage.sql.exec('ALTER TABLE principals ADD COLUMN sponsor_principal TEXT');
      // A blocked bot (sponsor_principal null) keeps who sponsored it, when it was blocked and why ('left' | 'lost Admin').
      if (!principalColumns.some(column => column.name === 'former_sponsor')) this.ctx.storage.sql.exec('ALTER TABLE principals ADD COLUMN former_sponsor TEXT');
      if (!principalColumns.some(column => column.name === 'blocked_at')) this.ctx.storage.sql.exec('ALTER TABLE principals ADD COLUMN blocked_at INTEGER');
      if (!principalColumns.some(column => column.name === 'blocked_reason')) this.ctx.storage.sql.exec('ALTER TABLE principals ADD COLUMN blocked_reason TEXT');
      // When they got the account role they have (`signInLinkWait`); null for whoever had theirs before this was kept.
      if (!principalColumns.some(column => column.name === 'role_since')) this.ctx.storage.sql.exec('ALTER TABLE principals ADD COLUMN role_since INTEGER');
      this.ctx.storage.sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS principals_handle ON principals(handle)');
      this.seedOwnerPrincipal();
      // Passkeys, browser invitations and secure-input audit rows name a principal; older rows hold none (owner, or the device's).
      for (const table of ['passkeys', 'browser_invitations', 'site_credential_audit']) {
        const tableColumns = this.ctx.storage.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray();
        if (!tableColumns.some(column => column.name === 'principal_id')) this.ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN principal_id TEXT`);
      }
      if (!this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(passkeys)').toArray().some(column => column.name === 'ended_by_principal')) this.ctx.storage.sql.exec('ALTER TABLE passkeys ADD COLUMN ended_by_principal TEXT');
      // Joining with GitHub gained the rule as its browser signed it, and logins GitHub knows nobody by.
      for (const [table, column, type] of [['github_join_rules', 'signed_rule', 'TEXT'], ['github_kept_out', 'login_unfound', 'INTEGER NOT NULL DEFAULT 0']] as const) {
        if (!this.ctx.storage.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().some(existing => existing.name === column)) this.ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
      // The audit table became the audit log's outbox.
      const auditColumns = this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(account_audit)').toArray();
      if (!auditColumns.some(column => column.name === 'context_json')) this.ctx.storage.sql.exec('ALTER TABLE account_audit ADD COLUMN context_json TEXT');
      if (!auditColumns.some(column => column.name === 'forwarded_at')) this.ctx.storage.sql.exec('ALTER TABLE account_audit ADD COLUMN forwarded_at INTEGER');
      this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS account_audit_outbox ON account_audit(forwarded_at, id)');
      // Notices gained a cleared time: "Got it" in the Inbox.
      if (!this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(principal_notices)').toArray().some(column => column.name === 'cleared_at')) this.ctx.storage.sql.exec('ALTER TABLE principal_notices ADD COLUMN cleared_at INTEGER');
      const columns = this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(credential_devices)').toArray();
      if (!columns.some((column) => column.name === 'grant_json')) this.ctx.storage.sql.exec('ALTER TABLE credential_devices ADD COLUMN grant_json TEXT');
      if (!columns.some((column) => column.name === 'registered_at')) {
        this.ctx.storage.sql.exec('ALTER TABLE credential_devices ADD COLUMN registered_at INTEGER');
        // A grant row was last written when its grant was registered; removing the machine later empties its
        // capabilities, so it authorizes nothing whatever this reads.
        for (const row of this.ctx.storage.sql.exec<{ machine_id: string; updated_at: string }>('SELECT machine_id, updated_at FROM credential_devices WHERE grant_json IS NOT NULL').toArray()) {
          this.ctx.storage.sql.exec('UPDATE credential_devices SET registered_at = ? WHERE machine_id = ?', Date.parse(row.updated_at), row.machine_id);
        }
      }
      // A device revoked by its person's removal still vouches for what it issued before then (`issuerVouching`).
      if (!this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(device_grants)').toArray().some((column) => column.name === 'revoked_by_removal')) this.ctx.storage.sql.exec('ALTER TABLE device_grants ADD COLUMN revoked_by_removal INTEGER');
      if (!this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(machine_pairings)').toArray().some((column) => column.name === 'owner_principal')) this.ctx.storage.sql.exec('ALTER TABLE machine_pairings ADD COLUMN owner_principal TEXT');
      const legacyColumns = this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(oauth_credentials)').toArray();
      if (!legacyColumns.some(column => column.name === 'profile_id')) this.ctx.storage.sql.exec("ALTER TABLE oauth_credentials ADD COLUMN profile_id TEXT NOT NULL DEFAULT 'default'");
      // The non-secret account a credential signs in as, so listing providers decrypts nothing; filled on write, or once on first list.
      // `owner_principal`: the person whose own credential a `personal:<principalId>` row is; null for a profile's.
      for (const table of ['oauth_credentials', 'inference_credentials']) {
        const tableColumns = this.ctx.storage.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray();
        if (tableColumns.length && !tableColumns.some(column => column.name === 'account_json')) this.ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN account_json TEXT`);
        if (tableColumns.length && !tableColumns.some(column => column.name === 'owner_principal')) this.ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN owner_principal TEXT`);
      }
      if (this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'inference_credentials'").toArray().length) {
        this.ctx.storage.sql.exec("UPDATE inference_credentials SET state = 'active' WHERE state = 'refresh-uncertain'");
      }
      // Approval mode was removed; profiles drop its stored default once.
      for (const row of this.ctx.storage.sql.exec<InferenceProfileRow>("SELECT * FROM inference_profiles WHERE profile_json LIKE '%\"approval%'").toArray()) {
        const profile = z.looseObject({ settings: z.record(z.string(), z.json()) }).parse(JSON.parse(row.profile_json));
        profile.settings = Object.fromEntries(Object.entries(profile.settings).filter(([path]) => path !== 'approval' && !path.startsWith('approval.')));
        this.ctx.storage.sql.exec('UPDATE inference_profiles SET profile_json = ? WHERE profile_id = ?', JSON.stringify(profile), row.profile_id);
      }
      // OMP-era settings no profile reads were removed, Thinking/Fast became Deep/Fast and the `image` role became the
      // Images service (`images`); profiles are rewritten once.
      for (const row of this.ctx.storage.sql.exec<InferenceProfileRow>('SELECT * FROM inference_profiles').toArray()) {
        const profile = z.looseObject({ revision: z.number(), settings: z.record(z.string(), runtimeSettingValueSchema) }).parse(JSON.parse(row.profile_json));
        const settings = migratedRoleSettings(profile.settings);
        if (JSON.stringify(settings) === JSON.stringify(profile.settings)) continue;
        this.ctx.storage.sql.exec('UPDATE inference_profiles SET profile_json = ? WHERE profile_id = ?', JSON.stringify({ ...profile, settings, revision: profile.revision + 1, updatedAt: new Date().toISOString() }), row.profile_id);
      }
      inferenceProfileTables(this.ctx.storage.sql);
      if (this.ctx.storage.sql.exec<{ version: number }>('SELECT version FROM inference_migration WHERE id = 1').one().version === 1) {
        this.profiles.reconcile();
        this.takeSlackAssistantModel();
      }
      // OAuth connections have no bearer of their own: `token_hash` became nullable and `oauth_json` names the client.
      if (this.ctx.storage.sql.exec<{ name: string; notnull: number }>('PRAGMA table_info(mcp_connections)').toArray().some(column => column.name === 'token_hash' && column.notnull === 1)) {
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec(`
            CREATE TABLE mcp_connections_next (
              id TEXT PRIMARY KEY, label TEXT NOT NULL, device_id TEXT NOT NULL, sealed_key TEXT NOT NULL,
              token_hash TEXT UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, oauth_json TEXT
            );
            INSERT INTO mcp_connections_next(id, label, device_id, sealed_key, token_hash, created_at, updated_at)
              SELECT id, label, device_id, sealed_key, token_hash, created_at, updated_at FROM mcp_connections;
            DROP TABLE mcp_connections;
            ALTER TABLE mcp_connections_next RENAME TO mcp_connections;
          `);
        });
      }
      // An account's one MCP grant became a list of connections: the grant moves over with its token unchanged.
      if (this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mcp_access'").toArray().length) {
        this.ctx.storage.transactionSync(() => {
          const legacy = this.ctx.storage.sql.exec<{ revision: number; device_id: string | null; sealed_key: string | null; token_hash: string | null; updated_at: string }>('SELECT revision, device_id, sealed_key, token_hash, updated_at FROM mcp_access WHERE id = 1').toArray()[0];
          if (legacy?.device_id && legacy.sealed_key && legacy.token_hash) {
            this.ctx.storage.sql.exec("INSERT OR IGNORE INTO mcp_connections(id, label, device_id, sealed_key, token_hash, created_at, updated_at) VALUES (?, 'GitSpace MCP', ?, ?, ?, ?, ?)", crypto.randomUUID(), legacy.device_id, legacy.sealed_key, legacy.token_hash, legacy.updated_at, legacy.updated_at);
          }
          if (legacy) this.ctx.storage.sql.exec('INSERT OR REPLACE INTO mcp_access_revision(id, revision) VALUES (1, ?)', legacy.revision);
          this.ctx.storage.sql.exec('DROP TABLE mcp_access');
        });
      }
      // A connection names its person; older rows hold none until `fillMcpConnectionPrincipals` fills them.
      if (!this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(mcp_connections)').toArray().some(column => column.name === 'principal_id')) {
        this.ctx.storage.sql.exec('ALTER TABLE mcp_connections ADD COLUMN principal_id TEXT');
      }
      // A connection's kind (TEAMS-DESIGN §10): a bearer token, OAuth, or a bot's client secret, whose client id and
      // secret hash it keeps. Older rows are tokens or OAuth by whether they hold an OAuth record.
      if (!this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(mcp_connections)').toArray().some(column => column.name === 'kind')) {
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec("ALTER TABLE mcp_connections ADD COLUMN kind TEXT CHECK (kind IN ('token','oauth','client-secret'))");
          this.ctx.storage.sql.exec('ALTER TABLE mcp_connections ADD COLUMN client_id TEXT');
          this.ctx.storage.sql.exec('ALTER TABLE mcp_connections ADD COLUMN secret_hash TEXT');
          this.ctx.storage.sql.exec("UPDATE mcp_connections SET kind = CASE WHEN oauth_json IS NULL THEN 'token' ELSE 'oauth' END");
          this.ctx.storage.sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS mcp_connections_client_id ON mcp_connections(client_id)');
        });
      }
      // How it works with GitSpace (`mcp-way.ts`): the JSON of an McpWay, null for a connection from before.
      if (!this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(mcp_connections)').toArray().some(column => column.name === 'way_json')) {
        this.ctx.storage.sql.exec('ALTER TABLE mcp_connections ADD COLUMN way_json TEXT');
      }
      // Google Antigravity and Gemini CLI sign-ins were removed (Google suspends accounts using them from other tools):
      // their stored credentials, sign-ins in progress and account records are deleted.
      const removedProviders = JSON.stringify(['google-antigravity', 'google-gemini-cli']);
      const tables = new Set(this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map(row => row.name));
      this.ctx.storage.transactionSync(() => {
        if (tables.has('inference_credentials')) {
          const removed = this.ctx.storage.sql.exec<{ row_id: number; profile_id: string }>('DELETE FROM inference_credentials WHERE provider IN (SELECT value FROM json_each(?)) RETURNING rowid AS row_id, profile_id', removedProviders).toArray();
          for (const { row_id: rowId, profile_id: profileId } of removed) {
            if (tables.has('cloud_account_health')) this.ctx.storage.sql.exec('DELETE FROM cloud_account_health WHERE profile_id = ? AND credential_id = ?', profileId, String(rowId));
            if (tables.has('credential_models')) this.ctx.storage.sql.exec('DELETE FROM credential_models WHERE profile_id = ? AND credential_id = ?', profileId, String(rowId));
            this.ctx.storage.sql.exec('INSERT INTO retired_credential_rowid(id, row_id) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET row_id = MAX(row_id, excluded.row_id)', rowId);
          }
          for (const profileId of new Set(removed.map(row => row.profile_id))) this.credentialsChanged(profileId);
        }
        this.ctx.storage.sql.exec('DELETE FROM oauth_credentials WHERE provider IN (SELECT value FROM json_each(?))', removedProviders);
        this.ctx.storage.sql.exec('DELETE FROM provider_secrets WHERE provider IN (SELECT value FROM json_each(?))', removedProviders);
        if (tables.has('cloud_provider_logins')) this.ctx.storage.sql.exec('DELETE FROM cloud_provider_logins WHERE provider IN (SELECT value FROM json_each(?))', removedProviders);
      });
      // The alarm warns about the legacy API clients at 23 days and revokes them at 30 (`advanceApiClientCutover`).
      await this.alarmBy(this.apiClientCutoverDue());
    });
  }

  /**
   * Service tokens. Keeps the workspace URLs of the workspace's services whose routes set `tokens: true` (replacing the
   * workspace's earlier ones) and gives each such service a signing key; the keys of services no longer listed go.
   * Answers each listed service's issuer and public keys.
   */
  async registerServiceTokenUrls(workspaceId: string, urls: readonly { hostname: string; service: string; port: string }[]): Promise<Record<string, { issuer: string; keys: ManagedKey[] }>> {
    const listed = urls.toSorted((left, right) => left.hostname.localeCompare(right.hostname));
    const stored = this.ctx.storage.sql.exec<{ hostname: string; service: string; port: string }>('SELECT hostname, service, port FROM service_token_urls WHERE workspace_id = ? ORDER BY hostname', workspaceId).toArray();
    const services = [...new Set(listed.map(url => url.service))];
    if (JSON.stringify(stored.map(row => [row.hostname, row.service, row.port])) !== JSON.stringify(listed.map(url => [url.hostname, url.service, url.port]))) {
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec('DELETE FROM service_token_urls WHERE workspace_id = ?', workspaceId);
        for (const url of listed) {
          this.ctx.storage.sql.exec('INSERT INTO service_token_urls(hostname, workspace_id, service, port) VALUES (?, ?, ?, ?) ON CONFLICT(hostname) DO UPDATE SET workspace_id = excluded.workspace_id, service = excluded.service, port = excluded.port', url.hostname, workspaceId, url.service, url.port);
        }
        this.ctx.storage.sql.exec('DELETE FROM service_token_keys WHERE workspace_id = ? AND service NOT IN (SELECT value FROM json_each(?))', workspaceId, JSON.stringify(services));
      });
    }
    const answered: Record<string, { issuer: string; keys: ManagedKey[] }> = {};
    for (const service of services) answered[service] = { issuer: this.serviceTokenKeys(workspaceId, service).issuer, keys: (await this.serviceTokenSigner(workspaceId, service, false)).keys };
    return answered;
  }

  /** A service's workspace URLs that admit tokens and the public keys whose tokens may still be live; changes nothing. */
  serviceTokenKeys(workspaceId: string, service: string): { issuer: string; urls: Array<{ hostname: string; port: string }>; keys: ManagedKey[] } {
    const urls = this.ctx.storage.sql.exec<{ hostname: string; port: string }>('SELECT hostname, port FROM service_token_urls WHERE workspace_id = ? AND service = ? ORDER BY port', workspaceId, service).toArray();
    if (!urls.length) throw new Error(`${service} has no workspace URL whose routes set "tokens": true; set tokens on its routes (Project settings › Environment › Signed callers, or with no saved Environment revision its ingress routes in .gitspace/services.json), approve them in Environment, and run machine/prepare (with a saved revision) or workspace/materialize`);
    const keys = this.ctx.storage.sql.exec<ServiceTokenKeyRow>('SELECT kid, public_jwk, created_at, signs_until, verifies_until FROM service_token_keys WHERE workspace_id = ? AND service = ? AND verifies_until > ? ORDER BY created_at DESC', workspaceId, service, new Date().toISOString()).toArray();
    // The issuer names the workspace and service under the account's URL.
    return { issuer: new URL(`/issuers/${encodeURIComponent(workspaceId)}/${service}`, this.env.ACCOUNT_URL).href, urls: urls.map(url => ({ hostname: url.hostname, port: url.port })), keys: keys.map(serviceTokenKey) };
  }

  /** Signs an access token for one of the service's workspace URLs (`port`, else its first) with its current key. */
  async signServiceToken(input: { workspaceId: string; service: string; port?: string; subject: string; ttlSeconds: number; jti: string }): Promise<SignedServiceToken> {
    const { urls, issuer } = this.serviceTokenKeys(input.workspaceId, input.service);
    const url = input.port === undefined ? urls[0] : urls.find(entry => entry.port === input.port);
    if (!url) throw new Error(`${input.service} port ${input.port} has no routes that set "tokens": true; its ports with token routes: ${urls.map(entry => entry.port).join(', ')}`);
    const signer = await this.serviceTokenSigner(input.workspaceId, input.service, false);
    const issuedAt = Math.floor(Date.now() / 1000);
    const expiresAt = issuedAt + Math.min(input.ttlSeconds, SERVICE_TOKEN_MAX_TTL_S);
    const token = await signManagedToken(signer.privateJwk, signer.kid, { issuer, audience: `https://${url.hostname}`, subject: input.subject, jti: input.jti, issuedAt, expiresAt });
    return { token, hostname: url.hostname, port: url.port, issuer, issuedAt: new Date(issuedAt * 1000).toISOString(), expiresAt: new Date(expiresAt * 1000).toISOString(), keys: signer.keys };
  }

  /** A new key signs from now; every earlier key of the service stops verifying at once, ending the tokens it signed. */
  async rotateServiceTokenKey(workspaceId: string, service: string): Promise<{ urls: Array<{ hostname: string; port: string }>; keys: ManagedKey[] }> {
    const { urls } = this.serviceTokenKeys(workspaceId, service);
    return { urls, keys: (await this.serviceTokenSigner(workspaceId, service, true)).keys };
  }

  /** An archived or deleted workspace's service URLs and keys go. */
  deleteServiceTokens(workspaceId: string): void {
    this.ctx.storage.sql.exec('DELETE FROM service_token_urls WHERE workspace_id = ?', workspaceId);
    this.ctx.storage.sql.exec('DELETE FROM service_token_keys WHERE workspace_id = ?', workspaceId);
  }

  /**
   * The service's current key, opened, with every key whose tokens may still be live. A key past its 7 days of signing
   * is followed by a new one and keeps verifying 8 hours more; `rotate` ends every earlier key now. Expired keys go.
   */
  private async serviceTokenSigner(workspaceId: string, service: string, rotate: boolean): Promise<{ kid: string; privateJwk: string; keys: ManagedKey[] }> {
    const config = this.config();
    if (!config) throw new Error('Vault is not configured');
    const now = Date.now();
    const at = new Date(now).toISOString();
    this.ctx.storage.sql.exec('DELETE FROM service_token_keys WHERE workspace_id = ? AND service = ? AND verifies_until <= ?', workspaceId, service, at);
    if (rotate) this.ctx.storage.sql.exec('UPDATE service_token_keys SET signs_until = MIN(signs_until, ?), verifies_until = ? WHERE workspace_id = ? AND service = ?', at, at, workspaceId, service);
    const context = (kid: string) => JSON.stringify(['service-token-key/v1', config.user_id, workspaceId, service, kid]);
    let current = this.ctx.storage.sql.exec<{ kid: string; sealed_private_key: string }>('SELECT kid, sealed_private_key FROM service_token_keys WHERE workspace_id = ? AND service = ? AND signs_until > ? ORDER BY created_at DESC LIMIT 1', workspaceId, service, at).toArray()[0];
    if (!current) {
      const created = await createManagedKey(now);
      const sealed = await sealVaultText(created.privateJwk, credentialProtocolBase64.decode(config.vault_key), context(created.key.kid));
      this.ctx.storage.sql.exec(
        'INSERT INTO service_token_keys(kid, workspace_id, service, sealed_private_key, public_jwk, created_at, signs_until, verifies_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        created.key.kid, workspaceId, service, sealed, JSON.stringify(created.key.jwk), created.key.createdAt, created.key.signsUntil, created.key.verifiesUntil,
      );
      current = { kid: created.key.kid, sealed_private_key: sealed };
    }
    const keys = this.ctx.storage.sql.exec<ServiceTokenKeyRow>('SELECT kid, public_jwk, created_at, signs_until, verifies_until FROM service_token_keys WHERE workspace_id = ? AND service = ? AND verifies_until > ? ORDER BY created_at DESC', workspaceId, service, at).toArray();
    return { kid: current.kid, privateJwk: await openVaultText(current.sealed_private_key, credentialProtocolBase64.decode(config.vault_key), context(current.kid)), keys: keys.map(serviceTokenKey) };
  }

  /** Local lifecycle hook; never calls a project authority and cannot deadlock registration. */
  ensureProjectInference(projectId: string): void {
    if (!projectId) throw new Error('Project identity is required');
    this.ctx.storage.transactionSync(() => {
      if (this.ctx.storage.sql.exec('SELECT project_id FROM inference_deleted_projects WHERE project_id = ?', projectId).toArray().length) return;
      this.ensureDefaultProfile();
      if (this.profiles.assignNew(projectId)) this.inferenceChanged();
    });
  }

  removeProjectInference(projectId: string): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('INSERT OR IGNORE INTO inference_deleted_projects(project_id) VALUES (?)', projectId);
      if (this.ctx.storage.sql.exec('DELETE FROM inference_assignments WHERE project_id = ?', projectId).rowsWritten) this.inferenceChanged();
    });
  }

  inferenceCutover(): boolean {
    const row = this.ctx.storage.sql.exec<{ version: number; settings_generation: number | null }>('SELECT version, settings_generation FROM inference_migration WHERE id = 1').one();
    return row.version === 1 || row.settings_generation !== null;
  }

  private legacyCredentialConflict(): boolean {
    return this.inferenceCutover()
      && this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'oauth_credentials'").toArray().length > 0
      && this.ctx.storage.sql.exec('SELECT id FROM oauth_credentials LIMIT 1').toArray().length > 0;
  }

  private ensureDefaultProfile(): void {
    const now = new Date().toISOString();
    const profile: InferenceProfile = { version: 1, id: DEFAULT_INFERENCE_PROFILE_ID, name: 'Default', revision: 0, settings: {}, createdAt: now, updatedAt: now };
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO inference_profiles(profile_id, profile_json, credential_generation) VALUES (?, ?, ?)',
      profile.id, JSON.stringify(profile), this.ctx.storage.sql.exec<{ generation: number }>('SELECT generation FROM credential_snapshot WHERE id = 1').one().generation);
  }

  /** Retryable two-authority migration; no public state is returned before both halves agree. */
  async ensureInference(): Promise<InferenceState> {
    if (this.legacyCredentialConflict()) throw new Error('Legacy credentials were written after inference cutover; protected forward repair is required');
    if (this.ctx.storage.sql.exec<{ version: number }>('SELECT version FROM inference_migration WHERE id = 1').one().version === 1) return this.inferenceState();
    if (this.inferenceMigration) return this.inferenceMigration;
    this.inferenceMigration = this.migrateInference();
    try { return await this.inferenceMigration; } finally { this.inferenceMigration = null; }
  }

  private async migrateInference(): Promise<InferenceState> {
    const config = this.config();
    if (!config) throw new Error('The team’s credential vault is unavailable');
    const settings = accountObject(this.env.USER_SETTINGS, config.user_id);
    const prepared = await settings.prepareInferenceMigration();
    const projects = await accountObject(this.env.USER_PROJECTS, config.user_id).list();
    this.ctx.storage.transactionSync(() => {
      const scoped = this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'inference_credentials'").toArray().length > 0;
      if (!scoped) {
        // Renaming preserves rowids, encrypted AAD and every existing refresh lease.
        this.ctx.storage.sql.exec('ALTER TABLE oauth_credentials RENAME TO inference_credentials');
        this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS credentials_profile ON inference_credentials(profile_id, provider, state)');
      } else if (this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'oauth_credentials'").toArray().length
        && this.ctx.storage.sql.exec('SELECT id FROM oauth_credentials LIMIT 1').toArray().length) {
        throw new Error('Legacy credentials were written after inference cutover; protected forward repair is required');
      }
      this.ensureDefaultProfile();
      const migration = this.ctx.storage.sql.exec<{ settings_generation: number | null }>('SELECT settings_generation FROM inference_migration WHERE id = 1').one();
      if (migration.settings_generation === null) {
        const profile = this.requireInferenceProfile(DEFAULT_INFERENCE_PROFILE_ID);
        profile.settings = prepared.settings;
        this.ctx.storage.sql.exec('UPDATE inference_profiles SET profile_json = ? WHERE profile_id = ?', JSON.stringify(profile), profile.id);
        this.ctx.storage.sql.exec('UPDATE inference_migration SET settings_generation = ? WHERE id = 1', prepared.generation);
      } else if (migration.settings_generation !== prepared.generation) throw new Error('Inference migration settings changed; forward repair is required');
      for (const project of projects) if (project.lifecycle !== 'deleting') this.ensureProjectInference(project.id);
    });
    await settings.finishInferenceMigration(prepared.generation);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('UPDATE inference_migration SET version = 1 WHERE id = 1');
      this.profiles.reconcile(Object.keys(prepared.settings).length === 0);
      this.inferenceChanged();
    });
    return this.inferenceState();
  }

  private inferenceState(): InferenceState {
    return {
      version: 1,
      revision: this.ctx.storage.sql.exec<{ revision: number }>('SELECT revision FROM inference_migration WHERE id = 1').one().revision,
      // A profile this release could not read is left out, not the reason nothing opens.
      profiles: this.ctx.storage.sql.exec<InferenceProfileRow>('SELECT * FROM inference_profiles WHERE deleted_at IS NULL AND hidden_since IS NULL ORDER BY rowid').toArray().flatMap(row => inferenceProfileSchema.safeParse(JSON.parse(row.profile_json)).data ?? []),
      assignments: this.ctx.storage.sql.exec<{ project_id: string; profile_id: string; revision: number }>('SELECT project_id, profile_id, revision FROM inference_assignments ORDER BY project_id').toArray()
        .map(row => ({ projectId: row.project_id, profileId: row.profile_id, revision: row.revision })),
    };
  }

  /** A profile as releases before the four providers read it. */
  private requireInferenceProfile(profileId: string): InferenceProfile {
    const row = this.ctx.storage.sql.exec<InferenceProfileRow>('SELECT * FROM inference_profiles WHERE profile_id = ? AND deleted_at IS NULL AND hidden_since IS NULL', profileId).toArray()[0];
    if (!row) throw new Error('Inference profile is unavailable');
    return inferenceProfileSchema.parse(JSON.parse(row.profile_json));
  }

  /** The profile whose settings describe a credential store's providers: the profile itself, or for a person's own
   * credentials (`personal:<principalId>`), which are no profile, the default one with every profile's model servers. */
  private credentialProfile(profileId: string): InferenceProfile {
    if (personalCredentialsOwner(profileId) === null) return this.requireInferenceProfile(profileId);
    const defined = z.object({ providers: z.object({ models: z.record(z.string(), runtimeSettingValueSchema).optional() }).optional() });
    const models = Object.fromEntries(this.inferenceState().profiles.flatMap(({ settings }) => Object.entries(defined.parse(applyInferenceSettings({}, settings)).providers?.models ?? {})));
    return { ...this.requireInferenceProfile(this.profiles.defaultProfileId()), settings: { providers: { models } } };
  }

  private inferenceChanged(): void {
    this.ctx.storage.sql.exec('UPDATE inference_migration SET revision = revision + 1 WHERE id = 1');
    if (this.ctx.storage.sql.exec<{ version: number }>('SELECT version FROM inference_migration WHERE id = 1').one().version === 1) {
      this.inferenceChanges.mark('inference');
      this.ctx.waitUntil(Promise.resolve().then(() => this.inferenceChanges.wake()));
    }
    const config = this.config();
    if (config) {
      const revision = this.ctx.storage.sql.exec<{ revision: number }>('SELECT revision FROM inference_migration WHERE id = 1').one().revision;
      this.ctx.waitUntil(accountObject(this.env.USER_SETTINGS, config.user_id).inferenceChanged(revision));
    }
  }

  // `inference.create`, `update`, `delete` and `assign` take and answer the form of the releases before the four providers.
  async createInferenceProfile(input: z.infer<typeof inferenceCreateInputSchema>): Promise<InferenceState> {
    const { name, sourceProfileId } = inferenceCreateInputSchema.parse(input);
    await this.ensureInference();
    this.profiles.copy(name, sourceProfileId);
    return this.inferenceState();
  }
  async updateInferenceProfile(input: z.infer<typeof inferenceUpdateInputSchema>): Promise<InferenceWriteResult> {
    const validated = inferenceUpdateInputSchema.safeParse(input);
    if (!validated.success) throw new Error('Inference settings are invalid; keep credentials in the profile provider vault');
    await this.ensureInference();
    const written = this.profiles.saveFormer(validated.data);
    return written.status === 'conflict' ? written : { status: 'ok', value: this.inferenceState() };
  }
  async deleteInferenceProfile(input: z.infer<typeof inferenceDeleteInputSchema>): Promise<InferenceWriteResult> {
    const { profileId, expectedRevision } = inferenceDeleteInputSchema.parse(input);
    await this.ensureInference();
    const written = this.profiles.remove(profileId, expectedRevision);
    return written.status === 'conflict' ? written : { status: 'ok', value: this.inferenceState() };
  }
  async assignInferenceProfile(input: z.infer<typeof inferenceAssignInputSchema>): Promise<InferenceWriteResult> {
    const written = await this.setProjectProfile(inferenceAssignInputSchema.parse(input));
    return written.status === 'conflict' ? written : { status: 'ok', value: this.inferenceState() };
  }

  async teamInference(): Promise<TeamInference> {
    await this.ensureInference();
    return this.profiles.team();
  }
  async createProfile(input: unknown): Promise<{ profileId: string; team: TeamInference }> {
    await this.ensureInference();
    const profileId = this.profiles.create(input);
    return { profileId, team: this.profiles.team() };
  }
  async saveProfile(input: unknown): Promise<ProfileWrite<TeamInference>> {
    await this.ensureInference();
    const written = this.profiles.save(input);
    return written.status === 'conflict' ? written : { status: 'ok', value: this.profiles.team() };
  }
  async setDefaultProfile(input: unknown): Promise<TeamInference> {
    await this.ensureInference();
    this.profiles.setDefault(input);
    this.syncSlackAssistantModel();
    return this.profiles.team();
  }
  async setProjectProfile(input: { projectId: string; profileId: string | null; expectedRevision: number }): Promise<ProfileWrite<TeamInference>> {
    await this.ensureInference();
    await this.requireInferenceProject(input.projectId);
    const written = this.profiles.setProject(input);
    return written.status === 'conflict' ? written : { status: 'ok', value: this.profiles.team() };
  }
  /** Renames or deletes a profile's role; `projects` use the profile, so their automations may name it. */
  async changeProfileRole(input: unknown): Promise<ProfileWrite<{ team: TeamInference; projects: string[] }>> {
    await this.ensureInference();
    const written = this.profiles.changeRole(input);
    return written.status === 'conflict' ? written : { status: 'ok', value: { team: this.profiles.team(), projects: written.value } };
  }
  personModels(principalId: string): PersonModel[] { return this.profiles.personModels(principalId); }
  setPersonModel(principalId: string, input: unknown): PersonModel[] { return this.profiles.setPersonModel(principalId, input); }

  /** What the GitSpace assistant answers with: a profile (null: the default) and a model in it (null: its Main). */
  async setAssistantInference(input: unknown): Promise<TeamInference> {
    await this.ensureInference();
    const { profileId, model, then } = assistantInferenceInputSchema.parse(input);
    this.profiles.setAssistant(profileId, model, model === null ? [] : then);
    this.syncSlackAssistantModel();
    return this.profiles.team();
  }
  /** The assistant's model as the Slack app's row keeps it for a former release: by the company's name, and only while
   * the assistant answers from the first profile, the one it uses there. */
  private formerAssistantModel(): string | null {
    const { profileId, model } = this.profiles.team().assistant;
    return model === null || (profileId ?? this.profiles.defaultProfileId()) !== DEFAULT_INFERENCE_PROFILE_ID ? null : model.replace(/^[^/]+/u, companyProvider);
  }
  private syncSlackAssistantModel(): void {
    if (this.slack.state().app) this.slack.setAssistantModel({ model: this.formerAssistantModel() });
  }
  /** Takes the assistant's model a former release, or a tab of one, chose on the Slack page. */
  private takeSlackAssistantModel(): void {
    if (!this.slack.state().app) return;
    const model = this.slack.assistantModel();
    if (model === this.formerAssistantModel()) return;
    const [own, ...then] = model === null ? [] : this.profiles.namedModel(model);
    this.profiles.setAssistant(this.profiles.team().assistant.profileId, own ?? null, then);
  }

  private async requireInferenceProject(projectId: string): Promise<void> {
    const config = this.config();
    if (!config) throw new Error('The team’s credential vault is unavailable');
    const authority = await requireConfigurationProject(this.env, config.user_id, projectId);
    const project = await authority.getProject();
    if (!project || project.id !== projectId || project.lifecycle === 'deleting') throw new Error('Project is unavailable');
  }


  bootstrap(input: { userId: string; rootPublicKey: string; vaultKey: string }): CredentialVaultResult<{ userId: string }> {
    let rootPublicKey: Uint8Array;
    let vaultKey: Uint8Array;
    try {
      rootPublicKey = credentialProtocolBase64.decode(input.rootPublicKey);
      vaultKey = credentialProtocolBase64.decode(input.vaultKey);
    } catch {
      return publicError('INVALID_BOOTSTRAP', 'Vault bootstrap input is invalid');
    }
    if (!input.userId || rootPublicKey.byteLength !== 32 || vaultKey.byteLength !== 32) {
      return publicError('INVALID_BOOTSTRAP', 'Vault bootstrap input is invalid');
    }
    const existing = this.ctx.storage.sql.exec<{ user_id: string }>('SELECT user_id FROM vault_config WHERE id = 1').toArray()[0];
    if (existing) {
      return existing.user_id === input.userId
        ? { status: 'ok', value: { userId: existing.user_id } }
        : publicError('VAULT_ALREADY_BOOTSTRAPPED', 'Vault belongs to another user');
    }
    this.ctx.storage.sql.exec(
      'INSERT INTO vault_config(id, user_id, root_public_key, vault_key, created_at) VALUES (1, ?, ?, ?, ?)',
      input.userId,
      input.rootPublicKey,
      input.vaultKey,
      new Date().toISOString(),
    );
    this.deviceCredentialsChanged();
    this.seedOwnerPrincipal();
    return { status: 'ok', value: { userId: input.userId } };
  }

  /** The account owner is the first principal, an Owner; vaults created before the `principals` table, or before
   * account roles, gain the row or the role on next open. */
  private seedOwnerPrincipal(): void {
    const config = this.config();
    if (!config) return;
    const { sql } = this.ctx.storage;
    const inserted = sql.exec("INSERT OR IGNORE INTO principals(principal_id, kind, display_name, created_at, account_role) VALUES (?, 'person', NULL, ?, 'owner')", config.user_id, Date.now()).rowsWritten;
    const backfilled = sql.exec("UPDATE principals SET account_role = 'owner' WHERE principal_id = ? AND account_role IS NULL", config.user_id).rowsWritten;
    if (inserted || backfilled) this.deviceCredentialsChanged();
  }

  /** `joinPending`: the principal joined, through an invitation or with GitHub, and their projects and onboarding are not
   * applied yet. `sponsor`: a bot's sponsor, null while it is blocked. */
  private principalRecords(): PrincipalRecord[] {
    return this.ctx.storage.sql.exec<PrincipalRow & { join_pending: number; sponsor_principal: string | null }>(`
      SELECT p.principal_id, p.kind, p.display_name, p.created_at, p.account_role, p.status, p.sponsor_principal,
        EXISTS (SELECT 1 FROM team_invites t JOIN browser_invitations b ON b.invite_id = t.invite_id
          WHERE b.principal_id = p.principal_id AND b.status = 'redeemed' AND t.memberships_applied = 0)
        OR EXISTS (SELECT 1 FROM github_joiners g WHERE g.principal_id = p.principal_id AND g.applied = 0) AS join_pending
      FROM principals p
    `).toArray().map((row) => ({
      principalId: row.principal_id,
      kind: z.enum(['person', 'bot', 'system']).parse(row.kind),
      displayName: row.display_name,
      createdAt: row.created_at,
      ...(isAccountRole(row.account_role) ? { accountRole: row.account_role } : {}),
      ...(row.status === null ? {} : { status: z.enum(['invited', 'active', 'removed']).parse(row.status) }),
      ...(row.join_pending ? { joinPending: true } : {}),
      ...(row.kind === 'bot' ? { sponsor: row.sponsor_principal } : {}),
    }));
  }

  /** The account role of an active principal; null for one that is invited, removed or unknown. */
  private activeRole(principalId: string): AccountRole | null {
    const row = this.ctx.storage.sql.exec<PrincipalRow>('SELECT principal_id, kind, display_name, created_at, account_role, status FROM principals WHERE principal_id = ?', principalId).toArray()[0];
    if (!row || (row.status !== null && row.status !== 'active')) return null;
    return isAccountRole(row.account_role) ? row.account_role : 'owner';
  }

  /** The people and bots of the account, oldest first, with their active passkeys and last passkey use, and a bot's
   * handle, description and sponsor. */
  teamPeople(): PersonView[] {
    return this.personRows(null);
  }

  private personRows(principalId: string | null): PersonView[] {
    const config = this.config();
    if (!config) return [];
    const rows = this.ctx.storage.sql.exec<PrincipalRow & { email: string | null; passkeys: number; last_use: number | null; handle: string | null; description: string | null; sponsor_principal: string | null; sponsor_name: string | null; former_sponsor: string | null; former_name: string | null; blocked_at: number | null; blocked_reason: string | null; github_login: string | null; github_organization: string | null; github_joined_at: number | null; proven_login: string | null }>(`
      SELECT p.principal_id, p.kind, p.display_name, p.created_at, p.account_role, p.status, p.email, p.handle, p.description, p.sponsor_principal,
        COALESCE(s.display_name, s.email, s.principal_id) AS sponsor_name, p.former_sponsor, COALESCE(f.display_name, f.email, f.principal_id) AS former_name, p.blocked_at, p.blocked_reason,
        g.login AS github_login, g.organization_login AS github_organization, g.joined_at AS github_joined_at,
        COALESCE((SELECT a.login FROM github_proven_accounts a WHERE a.principal_id = p.principal_id ORDER BY a.proven_at DESC LIMIT 1), (SELECT t.login FROM github_person_tokens t WHERE t.principal_id = p.principal_id ORDER BY t.kind LIMIT 1)) AS proven_login,
        (SELECT COUNT(*) FROM passkeys k WHERE COALESCE(k.principal_id, ?) = p.principal_id AND k.revoked_at IS NULL) AS passkeys,
        (SELECT MAX(k.last_used_at) FROM passkeys k WHERE COALESCE(k.principal_id, ?) = p.principal_id) AS last_use
      FROM principals p LEFT JOIN principals s ON s.principal_id = p.sponsor_principal LEFT JOIN principals f ON f.principal_id = p.former_sponsor
        LEFT JOIN github_joiners g ON g.principal_id = p.principal_id
      WHERE p.kind IN ('person', 'bot') AND (? IS NULL OR p.principal_id = ?) ORDER BY p.created_at, p.principal_id
    `, config.user_id, config.user_id, principalId, principalId).toArray();
    return rows.map((row) => {
      const kind = z.enum(['person', 'bot']).parse(row.kind);
      return {
        principalId: row.principal_id, kind, displayName: row.display_name, email: row.email,
        accountRole: isAccountRole(row.account_role) ? row.account_role : 'owner',
        status: row.status === null ? 'active' : z.enum(['invited', 'active', 'removed']).parse(row.status),
        createdAt: new Date(row.created_at).toISOString(), passkeys: row.passkeys, lastPasskeyUse: row.last_use === null ? null : new Date(row.last_use).toISOString(),
        bot: kind === 'person' ? null : {
          handle: row.handle ?? '', description: row.description ?? '',
          sponsor: row.sponsor_principal === null ? null : { principalId: row.sponsor_principal, name: row.sponsor_name ?? row.sponsor_principal },
          blocked: row.blocked_at === null || row.former_sponsor === null ? null : {
            formerSponsor: { principalId: row.former_sponsor, name: row.former_name ?? row.former_sponsor }, reason: z.enum(['left', 'lost Admin']).parse(row.blocked_reason),
            at: new Date(row.blocked_at).toISOString(), expiresAt: new Date(row.blocked_at + BLOCKED_SIGNIN_TTL_MS).toISOString(),
          },
        },
        ...(row.github_login === null || row.github_organization === null || row.github_joined_at === null ? {} : { github: { login: row.github_login, organization: row.github_organization, joinedAt: new Date(row.github_joined_at).toISOString() } }),
        ...(row.proven_login === null ? {} : { provenGithub: row.proven_login }),
      };
    });
  }

  /** The bot `principalId` as `personRows` reads it. */
  private botView(principalId: string): CredentialVaultResult<PersonView> {
    const [bot] = this.personRows(principalId);
    return bot ? { status: 'ok', value: bot } : publicError('PRINCIPAL_NOT_FOUND', 'No such bot is on this team');
  }

  /** Why `sponsorId` can't sponsor a bot (`sponsorRefusal`), or null; someone removed or unknown is not on the account. */
  private sponsorCandidateRefusal(sponsorId: string): string | null {
    const row = this.ctx.storage.sql.exec<PrincipalRow & { email: string | null }>('SELECT principal_id, kind, display_name, created_at, account_role, status, email FROM principals WHERE principal_id = ?', sponsorId).toArray()[0];
    if (!row || row.status === 'removed') return 'The sponsor isn’t on this team';
    return sponsorRefusal({
      name: row.display_name ?? row.email ?? row.principal_id, kind: z.enum(['person', 'bot', 'system']).parse(row.kind),
      accountRole: isAccountRole(row.account_role) ? row.account_role : 'owner', status: row.status === 'invited' ? 'invited' : 'active',
    });
  }

  /** Tells `sponsorId` that `actor` made them the sponsor of `bot`, unless they did it themself. */
  private noticeSponsor(sponsorId: string, actor: string, bot: { principalId: string; name: string; handle: string }): void {
    if (sponsorId === actor) return;
    this.ctx.storage.sql.exec("INSERT INTO principal_notices(principal_id, at, kind, actor_principal, detail_json) VALUES (?, ?, 'bot.sponsored', ?, ?)", sponsorId, Date.now(), actor, JSON.stringify({ bot }));
  }

  /**
   * Creates a bot as `actor` (TEAMS-DESIGN §10), who manages bots (`account.bots`): a principal of kind `bot` with
   * account role Member, active from the start, named `name`, with `handle` (`botHandleRefusal`, unique among every
   * principal's) and `sponsorId`, an active Owner or Admin (`sponsorRefusal`). The row, its `bot.create` audit row
   * (naming `projects`, which the caller adds next, and `confirmation`, the step-up the RPC layer spent and the client
   * it came through) and a `bot.sponsored` notice for a sponsor other than the actor are written in one transaction.
   * `principalId`: chosen by the caller, which seeded the bot's Git identity under it first.
   */
  createBot(input: { principalId: string; name: string; handle: string; description: string; sponsorId: string; projects: readonly InviteProject[]; actor: string; confirmation: Pick<AuditChange, 'confirmedWith' | 'via' | 'viaDevice'> | null }): CredentialVaultResult<PersonView> {
    const { sql } = this.ctx.storage;
    const name = input.name.trim();
    const result = this.ctx.storage.transactionSync((): CredentialVaultResult<null> => {
      const forbidden = whyAccount(this.activeRole(input.actor), 'account.bots');
      if (forbidden) return publicError('ACCOUNT_ROLE_FORBIDDEN', forbidden);
      if (!name) return publicError('BOT_REFUSED', 'Give it a name');
      const taken = sql.exec<{ handle: string }>('SELECT handle FROM principals WHERE handle IS NOT NULL').toArray().map((row) => row.handle);
      const refusal = botHandleRefusal(input.handle, taken) ?? this.sponsorCandidateRefusal(input.sponsorId);
      if (refusal) return publicError('BOT_REFUSED', refusal);
      sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status, handle, description, sponsor_principal) VALUES (?, 'bot', ?, ?, 'member', 'active', ?, ?, ?)",
        input.principalId, name, Date.now(), input.handle, input.description.trim(), input.sponsorId);
      this.audit({ actor: input.actor, action: 'bot.create', subject: input.principalId, detail: { handle: input.handle, sponsor: input.sponsorId, projects: input.projects.map((project) => `${project.projectId}:${project.roleId}`) }, ...input.confirmation });
      this.noticeSponsor(input.sponsorId, input.actor, { principalId: input.principalId, name, handle: input.handle });
      return { status: 'ok', value: null };
    });
    if (result.status === 'error') return result;
    this.deviceCredentialsChanged();
    this.needsYouChanged();
    return this.botView(input.principalId);
  }

  /** The active bot `principalId`'s row, when `actor` may manage it (`account.bots`, as `whyManageBot` reads it). */
  private managedBot(principalId: string, actor: string): CredentialVaultResult<{ name: string; handle: string; sponsor: string | null }> {
    const forbidden = whyAccount(this.activeRole(actor), 'account.bots');
    if (forbidden) return publicError('ACCOUNT_ROLE_FORBIDDEN', forbidden);
    const row = this.ctx.storage.sql.exec<{ display_name: string | null; handle: string | null; sponsor_principal: string | null }>("SELECT display_name, handle, sponsor_principal FROM principals WHERE principal_id = ? AND kind = 'bot' AND status = 'active'", principalId).toArray()[0];
    if (!row) return publicError('PRINCIPAL_NOT_FOUND', 'No such bot is on this team');
    return { status: 'ok', value: { name: row.display_name ?? '', handle: row.handle ?? '', sponsor: row.sponsor_principal } };
  }

  /** Renames the bot `principalId` or changes what it is for, as `actor`, who manages it; audited `bot.update`. */
  updateBot(input: { principalId: string; name: string; description: string; actor: string }): CredentialVaultResult<PersonView> {
    const name = input.name.trim();
    const result = this.ctx.storage.transactionSync((): CredentialVaultResult<null> => {
      const bot = this.managedBot(input.principalId, input.actor);
      if (bot.status === 'error') return bot;
      if (!name) return publicError('BOT_REFUSED', 'Give it a name');
      this.ctx.storage.sql.exec('UPDATE principals SET display_name = ?, description = ? WHERE principal_id = ?', name, input.description.trim(), input.principalId);
      this.audit({ actor: input.actor, action: 'bot.update', subject: input.principalId, detail: { from: bot.value.name, name } });
      return { status: 'ok', value: null };
    });
    if (result.status === 'error') return result;
    this.deviceCredentialsChanged();
    return this.botView(input.principalId);
  }

  /** Names the person `principalId` in the people directory as their settings profile names them, copied once per change
   * by `settings.get` and `settings.update`; a blank name clears it. A bot's name is its own (`updateBot`), so a bot's
   * row is left alone. */
  setPersonName(principalId: string, name: string): void {
    const named = name.trim() || null;
    const written = this.ctx.storage.sql.exec("UPDATE principals SET display_name = ? WHERE principal_id = ? AND kind = 'person' AND display_name IS NOT ?", named, principalId, named).rowsWritten;
    if (written) this.deviceCredentialsChanged();
  }

  /** Makes `sponsorId`, an active Owner or Admin, the sponsor of the bot `principalId`, as `actor`, who manages it; audited
   * `bot.reassign` (from the former sponsor, null when it had none), and the new sponsor gets a notice unless they did
   * it. Naming its sponsor changes nothing. A blocked bot is taken over: it is unblocked, and its Needs-you row
   * resolves; once its sign-ins expired the audit row says so (`expired`). */
  reassignBot(input: { principalId: string; sponsorId: string; actor: string }): CredentialVaultResult<PersonView> {
    const result = this.ctx.storage.transactionSync((): CredentialVaultResult<null> => {
      const bot = this.managedBot(input.principalId, input.actor);
      if (bot.status === 'error') return bot;
      if (bot.value.sponsor === input.sponsorId) return { status: 'ok', value: null };
      const refusal = this.sponsorCandidateRefusal(input.sponsorId);
      if (refusal) return publicError('BOT_REFUSED', refusal);
      const blockedAt = this.ctx.storage.sql.exec<{ blocked_at: number | null }>('SELECT blocked_at FROM principals WHERE principal_id = ?', input.principalId).one().blocked_at;
      this.ctx.storage.sql.exec('UPDATE principals SET sponsor_principal = ?, former_sponsor = NULL, blocked_at = NULL, blocked_reason = NULL WHERE principal_id = ?', input.sponsorId, input.principalId);
      const expired = blockedAt !== null && botSignInStage(blockedAt, Date.now()) === 'expired';
      this.audit({ actor: input.actor, action: 'bot.reassign', subject: input.principalId, detail: { from: bot.value.sponsor, to: input.sponsorId, ...(expired ? { signIns: 'expired' } : {}) } });
      this.noticeSponsor(input.sponsorId, input.actor, { principalId: input.principalId, name: bot.value.name, handle: bot.value.handle });
      if (blockedAt !== null) this.resolveAttention({ subjectKey: `bot:${input.principalId}`, by: input.actor, resolution: 'taken over' });
      return { status: 'ok', value: null };
    });
    if (result.status === 'error') return result;
    this.deviceCredentialsChanged();
    this.needsYouChanged();
    return this.botView(input.principalId);
  }

  /** Changes a principal's account role as `actor`; see `changePrincipal`. */
  setPrincipalAccountRole(input: { principalId: string; accountRole: AccountRole; actor: TeamActor; handBotsTo?: Readonly<Record<string, string>> }): CredentialVaultResult<PersonView> {
    const changed = this.changePrincipal(input.principalId, input.accountRole, input.actor, input.handBotsTo ?? {});
    if (changed.status === 'error') return changed;
    const [person] = this.personRows(input.principalId);
    return person ? { status: 'ok', value: person } : publicError('PRINCIPAL_NOT_FOUND', 'No such person is on this team');
  }

  /** Removes a principal as `actor` (`changePrincipal`; null: they left `organization` on GitHub): their requests are
   * refused, their passkeys revoked and their pending browser invitations cancelled in the same transaction, with a
   * record of the leaving; then each device grant acting as them is revoked as a removal, so the team machines they
   * paired and the browsers of people who joined on their invitations keep working (`issuerVouching`). The row stays, so
   * history keeps their name. A bot's sign-ins act as the bot, so they stay. The accounts on GitHub they signed in with,
   * and `github`, whom the actor says they are there, can't join again. The caller does the other steps (`leaveTeam`);
   * should it stop, the alarm does. */
  async removePrincipal(input: { principalId: string; actor: TeamActor | null; handBotsTo?: Readonly<Record<string, string>>; organization?: string | null; stopAgents?: boolean; github?: { login: string; id: number | null } | null }): Promise<CredentialVaultResult<{ principalId: string; revokedDevices: number; revokedPasskeys: number }>> {
    const { principalId } = input;
    if (input.actor !== null) await this.proveGitHubAccounts(principalId);
    const changed = this.changePrincipal(principalId, 'removed', input.actor, input.handBotsTo ?? {}, { organization: input.organization ?? null, stopAgents: input.stopAgents ?? true, github: input.github ?? null });
    if (changed.status === 'error') return changed;
    const signedOut = await this.signOutLeaver(principalId);
    const leaving = this.leavings.find({ principalId, projectId: null });
    if (leaving) this.leavings.record(leaving, 'signed-out', signedOut.items, signedOut.failed === 0);
    return { status: 'ok', value: { principalId, revokedDevices: signedOut.items.length, revokedPasskeys: changed.value.revokedPasskeys } };
  }

  /**
   * One account-role change or removal, decided and written in one transaction, so two changes cannot each leave the
   * other Owner last: the actor's role (read here) must allow it (`whyChangeAccountRole`), the last active Owner stays,
   * a promotion or any Owner's change spends the actor's step-up, and the change is audited. Setting the role a person
   * already holds changes nothing. A removal also records the leaving (`leavings`), with the steps `leaving.ts` does next.
   * `actor` null: the person left `leaving.organization` on GitHub and GitSpace removes them; never an Owner.
   */
  private changePrincipal(principalId: string, next: AccountRole | 'removed', actor: TeamActor | null, handBotsTo: Readonly<Record<string, string>>, leaving?: { organization: string | null; stopAgents: boolean; github: { login: string; id: number | null } | null }): CredentialVaultResult<{ revokedPasskeys: number }> {
    const config = this.config();
    if (!config) return publicError('VAULT_UNCONFIGURED', 'Vault is not configured');
    const { sql } = this.ctx.storage;
    const by = actor?.principalId ?? SYSTEM_ACTOR;
    let blocked = 0;
    let begun = false;
    const result = this.ctx.storage.transactionSync((): CredentialVaultResult<{ revokedPasskeys: number }> => {
      const row = sql.exec<PrincipalRow>('SELECT principal_id, kind, display_name, created_at, account_role, status FROM principals WHERE principal_id = ?', principalId).toArray()[0];
      if (!row || row.status === 'removed') return publicError('PRINCIPAL_NOT_FOUND', 'No such person is on this team');
      const current = isAccountRole(row.account_role) ? row.account_role : 'owner';
      if (actor === null) {
        if (current === 'owner') return publicError('OWNER_STAYS', `${row.display_name ?? principalId} is an Owner: only an Owner removes them`);
      } else {
        const actorRole = this.activeRole(actor.principalId);
        if (!actorRole) return publicError('ACCOUNT_ROLE_FORBIDDEN', 'Not on this team');
        const forbidden = whyChangeAccountRole({ actor: actorRole, current, next });
        if (forbidden) return publicError('ACCOUNT_ROLE_FORBIDDEN', forbidden);
      }
      const botRole = row.kind === 'bot' && next !== 'removed' ? botAccountRoleRefusal(next) : null;
      if (botRole) return publicError('ACCOUNT_ROLE_FORBIDDEN', botRole);
      if (next === current) return { status: 'ok', value: { revokedPasskeys: 0 } };
      // Only an active principal counts toward the account's Owners, so only its change can remove the last one.
      if (row.status === null || row.status === 'active') {
        const activeOwners = sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM principals WHERE COALESCE(account_role, 'owner') = 'owner' AND COALESCE(status, 'active') = 'active'").one().count;
        const refusal = lastOwnerRefusal({ activeOwners, current, next });
        if (refusal) return publicError('LAST_OWNER', refusal);
      }
      const reason = sponsorLapse(next);
      const bots = reason ? this.sponsoredBots(principalId, handBotsTo) : null;
      if (bots?.status === 'error') return bots;
      let confirmedWith: string | null = null;
      if (actor !== null && accountChangeNeedsStepUp({ current, next })) {
        if (actor.confirmedWith) confirmedWith = actor.confirmedWith;
        else {
          const stepped = this.passkeys.consumeStepUp({
            deviceId: actor.deviceId, proof: actor.stepUp,
            action: next === 'removed' ? { purpose: 'team.person.remove', targets: [principalId] } : { purpose: 'team.account-role.set', targets: [principalId, next] },
          });
          if (stepped.status === 'error') return stepped;
          confirmedWith = stepUpConfirmation(stepped.value);
        }
      }
      let passkeys: PasskeyView[] = [];
      let logins: string[] = [];
      let identify = false;
      if (next === 'removed') {
        sql.exec("UPDATE principals SET status = 'removed' WHERE principal_id = ?", principalId);
        passkeys = this.passkeys.activeFor(config.user_id, principalId);
        sql.exec('UPDATE passkeys SET revoked_at = ?, ended_by_principal = ? WHERE COALESCE(principal_id, ?) = ? AND revoked_at IS NULL', Date.now(), by, config.user_id, principalId);
        // Somebody a person removes can't join with GitHub again; somebody who left their organization can, once back in it.
        if (actor !== null) identify = this.githubJoin.keepOut(principalId, by, leaving?.github ?? null);
        logins = [...new Set(sql.exec<{ login: string }>('DELETE FROM github_person_tokens WHERE principal_id = ? RETURNING login', principalId).toArray().map((token) => token.login))];
        this.profiles.forgetPerson(principalId);
        sql.exec("UPDATE browser_invitations SET status = 'cancelled' WHERE principal_id = ? AND status = 'pending'", principalId);
      } else {
        sql.exec('UPDATE principals SET account_role = ?, role_since = ? WHERE principal_id = ?', next, Date.now(), principalId);
      }
      if (current === 'owner') this.cancelSignInLinks('created_by', principalId);
      if (actor === null) this.audit({ actor: by, action: 'github.leave', subject: principalId, detail: { from: current, organization: leaving?.organization ?? '' } });
      else this.audit({ actor: by, action: next === 'removed' ? 'person.remove' : 'person.role', subject: principalId, detail: { from: current, to: next }, confirmedWith, via: actor.via ?? null, viaDevice: actor.viaDevice ?? null });
      if (reason && bots) blocked = this.lapseSponsor(principalId, reason, bots.value, by);
      // Someone invited who never came leaves nothing.
      if (next === 'removed' && (row.status === null || row.status === 'active')) {
        this.leavings.begin({
          principalId, projectId: null, actor: actor === null ? null : by, organization: leaving?.organization ?? null,
          unfinished: LEFT_STEPS.filter((step) => step !== 'bots' && step !== 'github' && (step !== 'kept-out' || identify) && (step !== 'agents' || leaving?.stopAgents !== false)),
          ended: {
            'signed-out': passkeys.map((passkey) => ({ key: passkey.credentialId, name: passkey.label, projectId: null })),
            bots: (bots?.value ?? []).map((bot) => ({ key: bot.principalId, name: bot.name, projectId: null })),
            github: logins.map((login) => ({ key: login, name: login, projectId: null })),
          },
        }, Date.now());
        begun = true;
      }
      return { status: 'ok', value: { revokedPasskeys: passkeys.length } };
    });
    if (result.status === 'ok') this.deviceCredentialsChanged();
    if (blocked > 0) this.ctx.waitUntil(this.scheduleAlarm(Date.now() + BLOCKED_WARNING_MS));
    if (begun) this.ctx.waitUntil(this.scheduleAlarm(Date.now() + LEAVING_LEASE_MS));
    return result;
  }

  /** Signs somebody who left out everywhere: each device grant acting as them is revoked as a removal. Answers the
   * devices signed out, and how many still stand; calling it again tries those. */
  async signOutLeaver(principalId: string): Promise<{ items: LeftItem[]; failed: number }> {
    const verifier = this.verifier();
    const live = () => this.listDeviceGrants().filter((record) => record.revokedAt === null && verifier.authorPrincipal(record.binding.deviceId) === principalId);
    const devices = live();
    for (const record of devices) {
      try { await this.revokeDeviceGrant(record.binding.deviceId, undefined, true); }
      catch (error) { console.error(JSON.stringify({ event: 'leaver_sign_out_failed', principalId, deviceId: record.binding.deviceId, message: error instanceof Error ? error.message : String(error) })); }
    }
    const standing = new Set(live().map((record) => record.binding.deviceId));
    return {
      items: devices.filter((record) => !standing.has(record.binding.deviceId)).map((record) => ({ key: record.binding.deviceId, name: record.binding.label, projectId: null })),
      failed: standing.size,
    };
  }

  /** Somebody (`actor`; null: GitHub) takes `principalId` out of a project: what is to end there (`leaving.ts`). */
  beginProjectLeaving(input: { principalId: string; projectId: string; actor: string | null }): Leaving | null {
    this.ctx.storage.transactionSync(() => this.leavings.begin({ ...input, organization: null, unfinished: ['handles', 'automations', 'agents', 'shares'], ended: {} }, Date.now()));
    this.ctx.waitUntil(this.scheduleAlarm(Date.now() + LEAVING_LEASE_MS));
    return this.leavings.find(input);
  }
  leavingOf(key: LeavingKey): Leaving | null { return this.leavings.find(key); }
  /** Everyone whose leaving of the team is recorded, and the unfinished leavings no worker is at, which are the caller's
   * to finish now (`finishLeavings`). */
  claimLeavings(): { recorded: string[]; unfinished: Leaving[] } {
    return { recorded: this.leavings.team().map((leaving) => leaving.principalId), unfinished: this.leavings.claim(Date.now(), 'any') };
  }
  recordLeft(input: { leaving: LeavingKey & { leftAt: number }; what: LeftStep; items: LeftItem[]; done: boolean }): void {
    this.leavings.record(input.leaving, input.what, input.items, input.done);
  }
  async settleLeaving(leaving: LeavingKey & { leftAt: number }): Promise<void> {
    this.leavings.settle(leaving, Date.now());
    await this.scheduleAlarm(this.leavings.nextAt());
    this.needsYouChanged();
  }
  dropLeaving(leaving: LeavingKey & { leftAt: number }): void { this.leavings.drop(leaving); }
  /** Everyone who left the team, the latest first, with what ended. */
  teamLeavings(): TeamLeaving[] { return this.leavings.team(); }

  /** The active bots `sponsorId` sponsors, each with the Owner or Admin `handBotsTo` names for it, or `block`; refused
   * when a named heir can't sponsor (`sponsorRefusal`) or is `sponsorId`. Read before anything is written. */
  private sponsoredBots(sponsorId: string, handBotsTo: Readonly<Record<string, string>>): CredentialVaultResult<Array<{ principalId: string; name: string; handle: string; to: string }>> {
    const bots = this.ctx.storage.sql.exec<{ principal_id: string; display_name: string | null; handle: string | null }>("SELECT principal_id, display_name, handle FROM principals WHERE kind = 'bot' AND status = 'active' AND sponsor_principal = ? ORDER BY created_at, principal_id", sponsorId).toArray()
      .map((row) => ({ principalId: row.principal_id, name: row.display_name ?? row.principal_id, handle: row.handle ?? '', to: handBotsTo[row.principal_id] ?? 'block' }));
    for (const bot of bots) {
      if (bot.to === 'block') continue;
      const refusal = bot.to === sponsorId ? 'its sponsor is the one changing' : this.sponsorCandidateRefusal(bot.to);
      if (refusal) return publicError('BOT_REFUSED', `${bot.name} can’t go to ${bot.to}: ${refusal}`);
    }
    return { status: 'ok', value: bots };
  }

  /** Hands each of `bots` (`sponsoredBots`) to its heir (`bot.reassign`, and a notice), or blocks it (`bot.block`): its
   * sponsor cleared, `sponsorId`, the time and `reason` kept, so its sign-ins are kept and refused, and a Needs-you row
   * raised for the Owners and Admins. In the caller's transaction; answers how many were blocked. */
  private lapseSponsor(sponsorId: string, reason: BotBlockReason, bots: ReadonlyArray<{ principalId: string; name: string; handle: string; to: string }>, actor: string): number {
    const { sql } = this.ctx.storage;
    const now = Date.now();
    let blocked = 0;
    for (const bot of bots) {
      if (bot.to !== 'block') {
        sql.exec('UPDATE principals SET sponsor_principal = ? WHERE principal_id = ?', bot.to, bot.principalId);
        this.audit({ actor, action: 'bot.reassign', subject: bot.principalId, detail: { from: sponsorId, to: bot.to } });
        this.noticeSponsor(bot.to, actor, { principalId: bot.principalId, name: bot.name, handle: bot.handle });
        continue;
      }
      sql.exec('UPDATE principals SET sponsor_principal = NULL, former_sponsor = ?, blocked_at = ?, blocked_reason = ? WHERE principal_id = ?', sponsorId, now, reason, bot.principalId);
      this.audit({ actor, action: 'bot.block', subject: bot.principalId, detail: { from: sponsorId, reason } });
      this.raiseBotAttention({ principalId: bot.principalId, name: bot.name, formerSponsor: sponsorId, reason, blockedAt: now, stage: 'blocked' });
      blocked++;
    }
    return blocked;
  }

  /** Opens or updates the Needs-you row of the blocked bot `bot`, for the Owners and Admins. */
  private raiseBotAttention(bot: BotAttention): void {
    this.upsertAttention({ kind: 'bot', projectId: null, subjectKey: `bot:${bot.principalId}`, detail: botAttentionSchema.parse(bot), audience: { staff: true, leadsOf: null, principals: [] } });
  }

  /**
   * Moves each blocked bot to its stage (`botSignInStage`), once: from 23 days its Needs-you row warns that its sign-ins
   * expire; at 30 days they are revoked and its row says they expired. A bot stays blocked, and can still be taken
   * over. Answers when the next bot changes stage, Infinity when none will.
   */
  private async advanceBlockedBots(): Promise<number> {
    const now = Date.now();
    const rows = this.ctx.storage.sql.exec<{ principal_id: string; display_name: string | null; former_sponsor: string | null; blocked_at: number; blocked_reason: string | null; detail_json: string | null }>(`
      SELECT p.principal_id, p.display_name, p.former_sponsor, p.blocked_at, p.blocked_reason, a.detail_json
      FROM principals p LEFT JOIN attention a ON a.subject_key = 'bot:' || p.principal_id AND a.resolved_at IS NULL
      WHERE p.kind = 'bot' AND p.status = 'active' AND p.sponsor_principal IS NULL AND p.blocked_at IS NOT NULL
    `).toArray();
    let next = Infinity;
    for (const row of rows) {
      const stage = botSignInStage(row.blocked_at, now);
      const shown = row.detail_json === null ? null : botAttentionSchema.parse(JSON.parse(row.detail_json)).stage;
      if (stage === 'expired' && shown !== 'expired') await this.expireBotSignIns(row.principal_id);
      if (stage !== shown) {
        this.raiseBotAttention({
          principalId: row.principal_id, name: row.display_name ?? row.principal_id, formerSponsor: row.former_sponsor ?? '',
          reason: z.enum(['left', 'lost Admin']).parse(row.blocked_reason), blockedAt: row.blocked_at, stage: stage === 'active' ? 'blocked' : stage,
        });
      }
      if (stage !== 'expired') next = Math.min(next, row.blocked_at + (stage === 'expiring' ? BLOCKED_SIGNIN_TTL_MS : BLOCKED_WARNING_MS));
    }
    return next;
  }

  /** Revokes every sign-in of the bot `principalId` (its MCP clients and client secrets) and the tokens they hold. */
  private async expireBotSignIns(principalId: string): Promise<void> {
    const devices = this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql.exec<{ id: string; device_id: string }>('SELECT id, device_id FROM mcp_connections WHERE principal_id = ?', principalId).toArray();
      for (const row of rows) {
        this.recordDeviceRevocation(row.device_id);
        this.ctx.storage.sql.exec('DELETE FROM mcp_oauth_tokens WHERE connection_id = ?', row.id);
        this.ctx.storage.sql.exec('DELETE FROM mcp_connections WHERE id = ?', row.id);
      }
      if (rows.length) this.advanceMcpAccessRevision();
      return rows.map((row) => row.device_id);
    });
    for (const deviceId of devices) await this.env.RELAY.getByName(this.env.RELAY_NAME).serviceRevokeDevice(deviceId);
  }

  /** When this account first ran the release that stopped minting API clients (`api_client_cutover`). */
  private apiClientCutoverAt(): number {
    return this.ctx.storage.sql.exec<{ started_at: number }>('SELECT started_at FROM api_client_cutover WHERE id = 1').one().started_at;
  }

  /** The device ids of the legacy API clients left, oldest first: client grants not revoked that no MCP connection
   * holds. A person's MCP clients and a bot's sign-ins are connections; browsers and machines are not clients. */
  private legacyApiClientIds(): string[] {
    return this.ctx.storage.sql.exec<{ device_id: string }>(
      "SELECT device_id FROM device_grants g WHERE kind = 'client' AND revoked_at IS NULL AND NOT EXISTS (SELECT 1 FROM mcp_connections c WHERE c.device_id = g.device_id) ORDER BY updated_at, device_id",
    ).toArray().map((row) => row.device_id);
  }

  /** The legacy API clients left (`legacyApiClientIds`), each with its label and the person it acts as. */
  private legacyApiClients(): LegacyApiClient[] {
    const ids = this.legacyApiClientIds();
    if (!ids.length) return [];
    const verifier = this.verifier();
    return ids.flatMap((deviceId) => {
      const record = this.deviceGrant(deviceId);
      return record ? [{ deviceId, label: record.binding.label, principalId: verifier.authorPrincipal(deviceId) }] : [];
    });
  }

  /** The legacy API clients left and when they are revoked (TEAMS-DESIGN §10): Settings lists them by it. */
  apiClientCutover(): { revokesAt: number; clients: LegacyApiClient[] } {
    return { revokesAt: this.apiClientCutoverAt() + API_CLIENT_CUTOVER_MS, clients: this.legacyApiClients() };
  }

  /** When the alarm next moves the legacy API clients on (`advanceApiClientCutover`): 23 days after the cutover began
   * to warn, then 30 days after it to revoke them; Infinity when none is left. */
  private apiClientCutoverDue(): number {
    if (!this.legacyApiClientIds().length) return Infinity;
    const warned = this.ctx.storage.sql.exec('SELECT 1 FROM attention WHERE subject_key = ? AND resolved_at IS NULL', API_CLIENTS_ATTENTION).toArray().length > 0;
    return this.apiClientCutoverAt() + (warned ? API_CLIENT_CUTOVER_MS : BLOCKED_WARNING_MS);
  }

  /**
   * Moves the legacy API clients on (`apiClientCutoverStage`): from 23 days after the cutover began, one Needs-you row
   * tells the Owners and Admins which are left and when they go; at 30 days each is revoked as GitSpace, audited and
   * noticed to its person, which resolves the row (`revokeDeviceGrant`). Answers when to look again, Infinity when none
   * is left.
   */
  private async advanceApiClientCutover(): Promise<number> {
    const clients = this.legacyApiClients();
    if (!clients.length) return Infinity;
    const cutoverAt = this.apiClientCutoverAt();
    const stage = apiClientCutoverStage(cutoverAt, Date.now());
    if (stage === 'revoked') {
      for (const client of clients) {
        const revoked = await this.revokeDeviceGrant(client.deviceId);
        if (revoked.status === 'ok') this.recordCredentialRevocation({ principalId: client.principalId, kind: 'device', id: client.deviceId, label: client.label, actor: SYSTEM_ACTOR, confirmedWith: null, reason: 'api-clients-ended' });
      }
      return Infinity;
    }
    const open = this.ctx.storage.sql.exec('SELECT 1 FROM attention WHERE subject_key = ? AND resolved_at IS NULL', API_CLIENTS_ATTENTION).toArray().length > 0;
    if (stage === 'expiring' && !open) {
      this.upsertAttention({ kind: 'api-clients', projectId: null, subjectKey: API_CLIENTS_ATTENTION, detail: { revokesAt: cutoverAt + API_CLIENT_CUTOVER_MS }, audience: { staff: true, leadsOf: null, principals: [] } });
    }
    return this.apiClientCutoverDue();
  }

  /** Writes `change` to the outbox, in the caller's transaction when there is one, and forwards it to the audit log
   * once that transaction has committed. A bot actor's row names its sponsor at the time. */
  private audit(change: AuditChange): void {
    const sponsor = change.sponsor ?? this.ctx.storage.sql.exec<{ sponsor_principal: string | null }>("SELECT sponsor_principal FROM principals WHERE principal_id = ? AND kind = 'bot'", change.actor).toArray()[0]?.sponsor_principal ?? null;
    const context = { via: change.via ?? null, viaDevice: change.viaDevice ?? null, projectId: change.projectId ?? null, workspaceId: change.workspaceId ?? null, confirmedWith: change.confirmedWith ?? null, sponsor };
    this.ctx.storage.sql.exec('INSERT INTO account_audit(at, actor_principal, kind, subject_principal, detail_json, context_json) VALUES (?, ?, ?, ?, ?, ?)',
      Date.now(), change.actor, change.action, change.subject, JSON.stringify(change.detail), JSON.stringify(context));
    // A microtask runs after the synchronous transaction that wrote the row.
    this.ctx.waitUntil(Promise.resolve().then(() => this.forwardAudit()));
  }

  /** Records a change made in another object (project members and roles, in the project index), after it, and a
   * secure-input use (`auditSiteCredential`). */
  appendAccountAudit(change: AuditChange): void {
    this.audit(change);
  }

  /**
   * Sends the outbox's unforwarded rows to the audit log as `vault:<id>` and marks them forwarded; the log keeps one
   * row per id, so a row sent twice (a lost reply, two forwards racing) is stored once. When the log cannot be reached
   * the alarm tries again. Forwarded rows older than `AUDIT_OUTBOX_KEEP_MS` are deleted.
   */
  async forwardAudit(): Promise<void> {
    const config = this.config();
    if (!config) return;
    try {
      for (;;) {
        const rows = this.ctx.storage.sql.exec<AccountAuditRow>('SELECT id, at, actor_principal, kind, subject_principal, detail_json, context_json FROM account_audit WHERE forwarded_at IS NULL ORDER BY id LIMIT ?', AUDIT_FORWARD_BATCH).toArray();
        if (rows.length === 0) break;
        const entries = rows.flatMap((row): AuditEntry[] => {
          if (!isAuditAction(row.kind)) return [];
          const context = AUDIT_CONTEXT.parse(row.context_json === null ? {} : JSON.parse(row.context_json));
          return [auditEntry(`vault:${row.id}`, row.at, { ...context, actor: row.actor_principal, action: row.kind, subject: row.subject_principal, detail: AuditDetailSchema.parse(JSON.parse(row.detail_json)) })];
        });
        await accountObject(this.env.AUDIT_LOG, config.user_id).append(entries);
        this.ctx.storage.sql.exec('UPDATE account_audit SET forwarded_at = ? WHERE id IN (SELECT value FROM json_each(?))', Date.now(), JSON.stringify(rows.map((row) => row.id)));
        if (rows.length < AUDIT_FORWARD_BATCH) break;
      }
      this.ctx.storage.sql.exec('DELETE FROM account_audit WHERE forwarded_at IS NOT NULL AND forwarded_at < ?', Date.now() - AUDIT_OUTBOX_KEEP_MS);
    } catch (error) {
      console.error(JSON.stringify({ event: 'audit_forward_failed', message: error instanceof Error ? error.message : String(error) }));
      await this.scheduleAlarm(Date.now() + AUDIT_FORWARD_RETRY_MS);
    }
  }

  /** What `principalId` connected that the vault holds: their active device grants other than MCP clients, their
   * active passkeys, and their MCP connections whose client grant is active. `askingDeviceId` is marked current.
   * `signInLink`: with why a sign-in link for them has to wait (`signInLinkWait`). */
  personConnections(principalId: string, askingDeviceId: string, signInLink = false): Omit<PersonConnections, 'pluginSignIns'> {
    const config = this.config();
    if (!config) throw new Error('Vault is not configured');
    const { sql } = this.ctx.storage;
    const verifier = this.verifier();
    const theirs = (deviceId: string) => this.currentDeviceGrant(deviceId) !== null && verifier.authorPrincipal(deviceId) === principalId;
    const iso = (at: number | null) => at === null ? null : new Date(at).toISOString();
    const connections = sql.exec<{ id: string; label: string; device_id: string; created_at: string; oauth_json: string | null }>('SELECT id, label, device_id, created_at, oauth_json FROM mcp_connections ORDER BY created_at, id').toArray();
    const clients = new Set(connections.map((row) => row.device_id));
    const used = new Map(sql.exec<{ device_id: string; last_used_at: number }>('SELECT device_id, last_used_at FROM device_use').toArray().map((row) => [row.device_id, row.last_used_at]));
    return {
      devices: this.listDeviceGrants().filter((record) => !clients.has(record.binding.deviceId) && theirs(record.binding.deviceId)).map((record) => ({
        deviceId: record.binding.deviceId, kind: record.invite.invite.kind, label: record.binding.label, boundAt: new Date(record.binding.boundAt).toISOString(),
        lastUsed: iso(used.get(record.binding.deviceId) ?? null), current: record.binding.deviceId === askingDeviceId,
      })),
      passkeys: this.passkeys.activeFor(config.user_id, principalId).map((passkey) => ({ credentialId: passkey.credentialId, label: passkey.label, createdAt: new Date(passkey.createdAt).toISOString(), lastUsedAt: iso(passkey.lastUsedAt) })),
      mcpClients: connections.filter((row) => theirs(row.device_id)).flatMap((row) => {
        const record = this.deviceGrant(row.device_id);
        return record ? [{ connectionId: row.id, label: row.label, capabilities: [...record.invite.invite.capabilities], projectIds: sliceProjectIds(record.invite.invite.scope)?.slice() ?? null, createdAt: row.created_at, expiresAt: iso(deviceGrantExpiresAt(record)), oauth: row.oauth_json !== null }] : [];
      }),
      ...(signInLink ? { signInLinkWait: this.signInLinkWait(principalId) } : {}),
    };
  }

  /** Which of `connectionIds` (plugin connections) hold an OAuth sign-in. */
  mcpSignedIn(connectionIds: readonly string[]): string[] {
    return connectionIds.filter((connectionId) => this.mcpOAuthRow(connectionId) !== undefined);
  }

  /**
   * Revokes one device grant, passkey or MCP connection of `principalId` as `actor`, decided and written in one
   * transaction: the actor's role (read here) must allow it (`whyRevokeCredential`), the thing must be the person's,
   * the device asking is never revoked, a device or passkey spends the actor's `team.credential.revoke` step-up, and
   * the revocation is audited and noticed (`recordCredentialRevocation`). A device's sessions, and machines paired
   * through it, end as `revokeDeviceGrant` ends them; an MCP connection's client grant is revoked with it.
   */
  async revokePrincipalCredential(input: { principalId: string; kind: Exclude<PersonCredentialKind, 'plugin'>; id: string; actor: TeamActor }): Promise<CredentialVaultResult<{ revokedAt: number }>> {
    const config = this.config();
    if (!config) return publicError('VAULT_UNCONFIGURED', 'Vault is not configured');
    const { sql } = this.ctx.storage;
    const notFound = publicError('CREDENTIAL_NOT_FOUND', `No such ${input.kind === 'mcp-client' ? 'MCP client' : input.kind} is connected for this person`);
    const verifier = this.verifier();
    const theirs = (deviceId: string) => this.deviceGrant(deviceId)?.revokedAt === null && verifier.authorPrincipal(deviceId) === input.principalId;
    const decided = this.ctx.storage.transactionSync((): CredentialVaultResult<{ revokedAt: number; deviceId: string | null }> => {
      const refusal = this.credentialRevokeRefusal(input.actor.principalId, input.principalId);
      if (refusal) return publicError('ACCOUNT_ROLE_FORBIDDEN', refusal);
      let confirmedWith: string | null = null;
      if (credentialRevokeNeedsStepUp(input.kind)) {
        if (input.actor.confirmedWith) confirmedWith = input.actor.confirmedWith;
        else {
          const stepped = this.passkeys.consumeStepUp({ deviceId: input.actor.deviceId, proof: input.actor.stepUp, action: { purpose: 'team.credential.revoke', targets: [input.principalId, input.kind, input.id] } });
          if (stepped.status === 'error') return stepped;
          confirmedWith = stepUpConfirmation(stepped.value);
        }
      }
      const revokedAt = Date.now();
      if (input.kind === 'passkey') {
        const label = this.passkeys.revokeFor(config.user_id, input.principalId, input.id, input.actor.principalId);
        if (label === null) return notFound;
        this.recordCredentialRevocation({ ...input, actor: input.actor.principalId, label, confirmedWith, via: input.actor.via ?? null, viaDevice: input.actor.viaDevice ?? null });
        return { status: 'ok', value: { revokedAt, deviceId: null } };
      }
      if (input.kind === 'device') {
        if (input.id === input.actor.deviceId) return publicError('CURRENT_DEVICE', 'This is the browser you’re using: sign out here instead');
        const record = this.deviceGrant(input.id);
        if (!record || !theirs(input.id) || sql.exec('SELECT 1 FROM mcp_connections WHERE device_id = ?', input.id).toArray().length) return notFound;
        this.recordCredentialRevocation({ ...input, actor: input.actor.principalId, label: record.binding.label, confirmedWith, via: input.actor.via ?? null, viaDevice: input.actor.viaDevice ?? null });
        return { status: 'ok', value: { revokedAt, deviceId: input.id } };
      }
      const row = sql.exec<{ label: string; device_id: string }>('SELECT label, device_id FROM mcp_connections WHERE id = ?', input.id).toArray()[0];
      if (!row || !theirs(row.device_id)) return notFound;
      this.recordDeviceRevocation(row.device_id);
      sql.exec('DELETE FROM mcp_connections WHERE id = ?', input.id);
      sql.exec('DELETE FROM mcp_oauth_tokens WHERE connection_id = ?', input.id);
      this.advanceMcpAccessRevision();
      this.recordCredentialRevocation({ ...input, actor: input.actor.principalId, label: row.label, confirmedWith });
      return { status: 'ok', value: { revokedAt, deviceId: row.device_id } };
    });
    if (decided.status === 'error') return decided;
    // A device is revoked here, with nothing awaited since the decision, so `revokeDeviceGrant` still finds the machines
    // paired through it.
    if (input.kind === 'device' && decided.value.deviceId) {
      const revoked = await this.revokeDeviceGrant(decided.value.deviceId);
      if (revoked.status === 'error') return revoked;
    } else if (decided.value.deviceId) await this.env.RELAY.getByName(this.env.RELAY_NAME).serviceRevokeDevice(decided.value.deviceId);
    return { status: 'ok', value: { revokedAt: decided.value.revokedAt } };
  }

  /** Why `actor` can't revoke what `principalId` connected (`whyRevokeCredential`), with both read here; null when they may. */
  credentialRevokeRefusal(actor: string, principalId: string): string | null {
    const actorRole = this.activeRole(actor);
    if (!actorRole) return 'Not on this team';
    const targetRole = this.activeRole(principalId);
    if (!targetRole) return 'No such person is on this team';
    return whyRevokeCredential({ actor: actorRole, target: targetRole, own: actor === principalId });
  }

  /**
   * Cuts off what a lost device of `principalId`'s held, as `actor`, decided and written in one transaction: the actor's
   * role must allow it (`whyRevokeCredential`), the browser asking is never cut off, every browser, passkey and MCP
   * client of `cut` must be the person's, and one `team.device.lost` step-up names all of it. Each is revoked, audited
   * and noticed as `revokePrincipalCredential` does one, beside a `device.lost` row counting everything in `cut`; the
   * caller has checked its machines and Chromes, and ends those next.
   */
  async cutOffCredentials(input: { principalId: string; cut: CutOff; actor: TeamActor }): Promise<CredentialVaultResult<{ passkeysLeft: number }>> {
    const config = this.config();
    if (!config) return publicError('VAULT_UNCONFIGURED', 'Vault is not configured');
    const { principalId, cut, actor } = input;
    const { sql } = this.ctx.storage;
    const verifier = this.verifier(), paired = this.pairedMachines();
    const decided = this.ctx.storage.transactionSync((): CredentialVaultResult<string[]> => {
      const refusal = this.credentialRevokeRefusal(actor.principalId, principalId);
      if (refusal) return publicError('ACCOUNT_ROLE_FORBIDDEN', refusal);
      const count = CUT_OFF_KINDS.reduce((sum, kind) => sum + new Set(cut[kind]).size, 0);
      if (count === 0) return publicError('NOTHING_TO_CUT_OFF', 'Name what the device held');
      const theirs = (deviceId: string) => this.deviceGrant(deviceId)?.revokedAt === null && verifier.authorPrincipal(deviceId) === principalId;
      const missing = (what: string) => publicError('CREDENTIAL_NOT_FOUND', `No such ${what} is connected for this person: nothing was cut off`);
      const clients: { id: string; label: string; deviceId: string }[] = [];
      for (const id of new Set(cut.mcpClients)) {
        const row = sql.exec<{ label: string; device_id: string }>('SELECT label, device_id FROM mcp_connections WHERE id = ?', id).toArray()[0];
        if (!row || !theirs(row.device_id)) return missing('MCP client');
        clients.push({ id, label: row.label, deviceId: row.device_id });
      }
      const devices: { id: string; label: string }[] = [];
      for (const id of new Set(cut.devices)) {
        const record = this.deviceGrant(id);
        if (!record || !theirs(id) || sql.exec('SELECT 1 FROM mcp_connections WHERE device_id = ?', id).toArray().length) return missing('device');
        devices.push({ id, label: record.binding.label });
      }
      if (devices.some((device) => device.id === actor.deviceId) || clients.some((client) => client.deviceId === actor.deviceId)) return publicError('CURRENT_DEVICE', 'This is the browser you’re using: it is never cut off. Sign out of it here instead');
      const held = new Map(this.passkeys.activeFor(config.user_id, principalId).map((passkey) => [passkey.credentialId, passkey.label]));
      if (cut.passkeys.some((id) => !held.has(id))) return missing('passkey');
      let confirmedWith = actor.confirmedWith ?? null;
      if (confirmedWith === null) {
        const stepped = this.passkeys.consumeStepUp({ deviceId: actor.deviceId, action: { purpose: 'team.device.lost', targets: [principalId, cutOffDigest(cut)] }, proof: actor.stepUp });
        if (stepped.status === 'error') return stepped;
        confirmedWith = stepUpConfirmation(stepped.value);
      }
      const by = { actor: actor.principalId, confirmedWith, via: actor.via ?? null, viaDevice: actor.viaDevice ?? null };
      this.audit({ ...by, action: 'device.lost', subject: principalId, detail: { count: String(count) } });
      for (const id of new Set(cut.passkeys)) {
        const label = this.passkeys.revokeFor(config.user_id, principalId, id, actor.principalId);
        if (label !== null) this.recordCredentialRevocation({ ...by, principalId, kind: 'passkey', id, label });
      }
      for (const client of clients) {
        this.recordDeviceRevocation(client.deviceId);
        sql.exec('DELETE FROM mcp_connections WHERE id = ?', client.id);
        sql.exec('DELETE FROM mcp_oauth_tokens WHERE connection_id = ?', client.id);
        this.recordCredentialRevocation({ ...by, principalId, kind: 'mcp-client', id: client.id, label: client.label });
      }
      if (clients.length > 0) this.advanceMcpAccessRevision();
      for (const device of devices) {
        this.recordDeviceRevocation(device.id);
        this.recordCredentialRevocation({ ...by, principalId, kind: 'device', id: device.id, label: device.label });
      }
      return { status: 'ok', value: [...devices.map((device) => device.id), ...clients.map((client) => client.deviceId)] };
    });
    if (decided.status === 'error') return decided;
    // They are refused from here on; the relay also checks its open sessions against the registry (`deviceCredentialsChanged`).
    await this.endRevokedDevices(decided.value, paired, actor.principalId).catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'cut_off_sessions_failed', principalId, message: error instanceof Error ? error.message : String(error) }));
    });
    return { status: 'ok', value: { passkeysLeft: this.passkeys.activeFor(config.user_id, principalId).length } };
  }

  /** Disconnects apps over MCP, as `actor`: their own, or with `everyone` those of all the people on the team, and with
   * `bots` every sign-in of its bots. Each is revoked, audited and noticed as one is (`revokePrincipalCredential`). The
   * apps of somebody whose things `actor` may not revoke stay, and `kept` has whose. */
  async disconnectApps(input: { actor: TeamActor; everyone: boolean; bots: boolean }): Promise<{ apps: number; kept: string[] }> {
    const { actor, everyone, bots } = input, { sql } = this.ctx.storage, paired = this.pairedMachines();
    const by = { actor: actor.principalId, confirmedWith: actor.confirmedWith ?? null, via: actor.via ?? null, viaDevice: actor.viaDevice ?? null };
    const ended = this.ctx.storage.transactionSync(() => {
      const kept = new Set<string>(), devices: string[] = [];
      const apps = sql.exec<{ id: string; label: string; device_id: string; principal_id: string; kind: string; principal_kind: string | null }>(`
        SELECT c.id, c.label, c.device_id, c.principal_id, c.kind, p.kind AS principal_kind FROM mcp_connections c LEFT JOIN principals p ON p.principal_id = c.principal_id`).toArray();
      for (const app of apps) {
        const bot = app.principal_kind === 'bot', own = app.principal_id === actor.principalId;
        if (!own && (!everyone || (bot && !bots))) continue;
        // Somebody who is on the team no longer has nothing to keep.
        if (!bot && this.activeRole(app.principal_id) !== null && this.credentialRevokeRefusal(actor.principalId, app.principal_id) !== null) { kept.add(app.principal_id); continue; }
        this.recordDeviceRevocation(app.device_id);
        sql.exec('DELETE FROM mcp_connections WHERE id = ?', app.id);
        sql.exec('DELETE FROM mcp_oauth_tokens WHERE connection_id = ?', app.id);
        if (bot) this.audit({ ...by, action: 'bot.signin.revoke', subject: app.principal_id, detail: { connectionId: app.id, deviceId: app.device_id, label: app.label, kind: app.kind } });
        else this.recordCredentialRevocation({ ...by, principalId: app.principal_id, kind: 'mcp-client', id: app.id, label: app.label });
        devices.push(app.device_id);
      }
      if (devices.length > 0) this.advanceMcpAccessRevision();
      return { devices, kept: [...kept] };
    });
    // They are refused from here on; what the relay still has open for them ends next.
    await this.endRevokedDevices(ended.devices, paired, actor.principalId).catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'disconnect_apps_sessions_failed', message: error instanceof Error ? error.message : String(error) }));
    });
    return { apps: ended.devices.length, kept: ended.kept };
  }

  /** Audits a revocation of what `principalId` connected and leaves them a notice. A plugin sign-in, revoked in the
   * person's connection store, is recorded after it. `reason`: a legacy API client revoked at the cutover's end. */
  recordCredentialRevocation(input: { principalId: string; kind: PersonCredentialKind; id: string; label: string; actor: string; confirmedWith: string | null; via?: string | null; viaDevice?: string | null; reason?: 'api-clients-ended' }): void {
    const at = Date.now();
    const detail = { kind: input.kind, id: input.id, label: input.label };
    this.audit({ actor: input.actor, action: 'credential.revoke', subject: input.principalId, detail: input.reason ? { ...detail, reason: input.reason } : detail, confirmedWith: input.confirmedWith, via: input.via ?? null, viaDevice: input.viaDevice ?? null });
    this.ctx.storage.sql.exec("INSERT INTO principal_notices(principal_id, at, kind, actor_principal, detail_json) VALUES (?, ?, 'credential.revoked', ?, ?)", input.principalId, at, input.actor, JSON.stringify(detail));
    this.needsYouChanged();
  }

  /** Tells `principalId` their machine profile proposal `name` was declined by `actor`, and why. */
  leaveProfileDeclinedNotice(input: { principalId: string; actor: string; name: string; reason: string }): void {
    this.ctx.storage.sql.exec("INSERT INTO principal_notices(principal_id, at, kind, actor_principal, detail_json) VALUES (?, ?, 'machine-profile.declined', ?, ?)",
      input.principalId, Date.now(), input.actor, JSON.stringify(profileDeclinedNoticeDetailSchema.parse({ profile: { name: input.name, reason: input.reason } })));
    this.needsYouChanged();
  }

  /** Tells each active Owner and Admin, once, that the release giving each paired Chrome an owner unpaired the
   * `count` Chromes paired before it, so their people pair them again (TEAMS-DESIGN §7). A vault that names no Owner or
   * Admin tells the account's first Owner. */
  leaveChromesUnpairedNotice(count: number): void {
    const staff = this.teamPeople().filter((person) => person.kind === 'person' && person.status === 'active' && (person.accountRole === 'owner' || person.accountRole === 'admin')).map((person) => person.principalId);
    const owner = this.config()?.user_id;
    const to = staff.length > 0 ? staff : owner === undefined ? [] : [owner];
    const detail = JSON.stringify(chromesUnpairedNoticeDetailSchema.parse({ count }));
    for (const principalId of to) this.ctx.storage.sql.exec("INSERT INTO principal_notices(principal_id, at, kind, actor_principal, detail_json) VALUES (?, ?, 'chromes.unpaired', ?, ?)", principalId, Date.now(), SYSTEM_ACTOR, detail);
    this.needsYouChanged();
  }

  /** Audits `actor` unpairing a paired Chrome (`chrome.unpair`, subject its owner, null for a team Chrome) and, when
   * the actor is not its owner (an Owner or Admin unpairing someone's Chrome), leaves the owner a `chrome.unpaired`
   * notice naming the actor and the Chrome, both in one transaction (TEAMS-DESIGN §5, §7). The relay calls it before
   * it forgets the pairing (`AccountBrowserRelay.unpair`). */
  recordChromeUnpaired(input: { actor: string; owner: string | null; name: string; pairingId: string }): void {
    this.ctx.storage.transactionSync(() => {
      this.audit({ actor: input.actor, action: 'chrome.unpair', subject: input.owner, detail: { name: input.name, pairingId: input.pairingId } });
      if (input.owner !== null && input.owner !== input.actor) {
        this.ctx.storage.sql.exec("INSERT INTO principal_notices(principal_id, at, kind, actor_principal, detail_json) VALUES (?, ?, 'chrome.unpaired', ?, ?)", input.owner, Date.now(), input.actor, JSON.stringify(chromeUnpairedNoticeDetailSchema.parse({ name: input.name })));
      }
    });
    if (input.owner !== null && input.owner !== input.actor) this.needsYouChanged();
  }

  /** Leaves `to` a notice about setting up, from `actor`: a reminder, or to each active Owner and Admin that somebody
   * asks for a provider account for the team. */
  leaveOnboardingNotice(input: { kind: 'onboarding.reminded'; to: string; actor: string } | { kind: 'inference.asked'; actor: string }): void {
    const to = input.kind === 'onboarding.reminded' ? [input.to] : this.teamPeople().filter((person) => person.kind === 'person' && person.status === 'active' && person.accountRole !== 'member').map((person) => person.principalId);
    for (const principalId of to) this.ctx.storage.sql.exec("INSERT INTO principal_notices(principal_id, at, kind, actor_principal, detail_json) VALUES (?, ?, ?, ?, '{}')", principalId, Date.now(), input.kind, input.actor);
    this.needsYouChanged();
  }

  /** Leaves each of `to` a handle notice from `actor`. */
  leaveHandleNotices(input: { to: readonly string[]; actor: string; notice: HandleNotice }): void {
    const at = Date.now();
    const { kind, ...detail } = handleNoticeDetailSchema.parse(input.notice);
    for (const principalId of input.to) {
      this.ctx.storage.sql.exec('INSERT INTO principal_notices(principal_id, at, kind, actor_principal, detail_json) VALUES (?, ?, ?, ?, ?)', principalId, at, kind, input.actor, JSON.stringify(detail));
    }
    this.needsYouChanged();
  }

  /** Tells every Owner, and `principalId` themself for when they are in, that `actor` made a sign-in link for them, or that
   * it signed `browser` in. Runs in the caller's transaction. */
  private leaveSignInLinkNotices(actor: string, principalId: string, browser: string | null): void {
    const [person] = this.personRows(principalId);
    const detail = JSON.stringify(signInLinkNoticeDetailSchema.parse({ person: { principalId, name: person?.displayName ?? person?.email ?? principalId }, browser }));
    for (const reader of new Set([...this.activeOwners(), principalId])) {
      this.ctx.storage.sql.exec('INSERT INTO principal_notices(principal_id, at, kind, actor_principal, detail_json) VALUES (?, ?, ?, ?, ?)', reader, Date.now(), browser === null ? 'sign-in-link.made' : 'sign-in-link.used', actor, detail);
    }
    this.needsYouChanged();
  }

  /** `principalId`'s notices, newest first, or only those not cleared; the actor is named by display name, else email,
   * else id, and GitSpace's own changes (`SYSTEM_ACTOR`) as GitSpace. Those about sign-in links only with `signInLinks`,
   * those about setting up only with `onboarding`:
   * a page of an earlier release can't read a list with a kind it doesn't know. */
  principalNotices(principalId: string, only: 'all' | 'uncleared' = 'all', signInLinks = false, onboarding = false): PrincipalNotice[] {
    return this.ctx.storage.sql.exec<{ id: number; at: number; kind: string; detail_json: string; actor: string }>(`
      SELECT n.id, n.at, n.kind, n.detail_json, CASE WHEN n.actor_principal = ? THEN 'GitSpace' ELSE COALESCE(p.display_name, p.email, n.actor_principal) END AS actor
      FROM principal_notices n LEFT JOIN principals p ON p.principal_id = n.actor_principal
      WHERE n.principal_id = ? AND (? = 'all' OR n.cleared_at IS NULL) AND (? = 1 OR n.kind NOT IN ('sign-in-link.made', 'sign-in-link.used'))
        AND (? = 1 OR n.kind NOT IN ('onboarding.reminded', 'inference.asked')) ORDER BY n.id DESC LIMIT 100
    `, SYSTEM_ACTOR, principalId, only, signInLinks ? 1 : 0, onboarding ? 1 : 0).toArray().map((row): PrincipalNotice => {
      const base = { id: row.id, at: new Date(row.at).toISOString(), actor: row.actor };
      const detail: unknown = JSON.parse(row.detail_json);
      if (row.kind === 'onboarding.reminded' || row.kind === 'inference.asked') return { ...base, kind: row.kind };
      if (row.kind === 'credential.revoked') {
        const credential = credentialNoticeDetailSchema.parse(detail);
        return { ...base, kind: 'credential.revoked', credential: { kind: credential.kind, label: credential.label } };
      }
      if (row.kind === 'provider.signin-refused') return { ...base, kind: 'provider.signin-refused', account: signInNoticeDetailSchema.parse(detail) };
      if (row.kind === 'bot.sponsored') return { ...base, kind: 'bot.sponsored', ...botNoticeDetailSchema.parse(detail) };
      if (row.kind === 'machine-profile.declined') return { ...base, kind: 'machine-profile.declined', ...profileDeclinedNoticeDetailSchema.parse(detail) };
      if (row.kind === 'chromes.unpaired') return { ...base, kind: 'chromes.unpaired', ...chromesUnpairedNoticeDetailSchema.parse(detail) };
      if (row.kind === 'chrome.unpaired') return { ...base, kind: 'chrome.unpaired', ...chromeUnpairedNoticeDetailSchema.parse(detail) };
      if (row.kind === 'sign-in-link.made' || row.kind === 'sign-in-link.used') {
        const { person, browser } = signInLinkNoticeDetailSchema.parse(detail);
        const link = { ...base, person, yours: person.principalId === principalId };
        return browser === null ? { ...link, kind: 'sign-in-link.made' } : { ...link, kind: 'sign-in-link.used', browser };
      }
      return { ...base, ...handleNoticeDetailSchema.parse({ ...z.object({}).loose().parse(detail), kind: row.kind }) };
    });
  }

  /** Clears `principalId`'s own notices among `ids`; answers how many were not cleared before. */
  clearNotices(principalId: string, ids: readonly number[]): number {
    if (ids.length === 0) return 0;
    const cleared = this.ctx.storage.sql.exec(`UPDATE principal_notices SET cleared_at = ? WHERE principal_id = ? AND cleared_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`, Date.now(), principalId, ...ids).rowsWritten;
    if (cleared > 0) this.needsYouChanged();
    return cleared;
  }

  /** Opens the Needs-you row of `subjectKey`, or updates an open one (its detail, its audience, one more raise); a
   * resolved row opens again from one. A row that opens is posted to the Slack channels of its project that take
   * failed runs. */
  raiseAttention(input: { kind: 'automation'; projectId: string; subjectKey: string; automation: AutomationAttention; audience: AttentionAudience }): void {
    const opens = this.upsertAttention({ kind: input.kind, projectId: input.projectId, subjectKey: input.subjectKey, detail: automationAttentionSchema.parse(input.automation), audience: input.audience });
    if (opens) {
      this.ctx.waitUntil(this.slack.post({ kind: 'failed', projectId: input.projectId, automation: input.automation.name }).catch((error: unknown) => {
        console.error(JSON.stringify({ event: 'slack_post_failed', kind: 'failed', projectId: input.projectId, message: error instanceof Error ? error.message : String(error) }));
      }));
    }
  }

  /** Opens the row of project `projectId`'s Environment proposal `environment.n` (`environment:<project>:<n>`), for the
   * project's Leads and the Owners and Admins. */
  raiseEnvironmentProposal(input: { projectId: string; environment: EnvironmentAttention }): void {
    this.upsertAttention({
      kind: 'environment', projectId: input.projectId, subjectKey: `environment:${input.projectId}:${input.environment.n}`,
      detail: environmentAttentionSchema.parse(input.environment), audience: { staff: true, leadsOf: input.projectId, principals: [] },
    });
  }

  /** Resolves every open Environment proposal row of `projectId`, as `by`; how many closed. */
  resolveEnvironmentProposals(input: { projectId: string; by: string; resolution: string }): number {
    const resolved = this.ctx.storage.sql.exec("UPDATE attention SET resolved_at = ?, resolved_by = ?, resolution = ? WHERE kind = 'environment' AND project_id = ? AND resolved_at IS NULL", Date.now(), input.by, input.resolution, input.projectId).rowsWritten;
    if (resolved > 0) this.needsYouChanged();
    return resolved;
  }

  /** Opens or updates the row of script version `script.n` in project `projectId` (`script:<id>@<n>`); `forwardedTo`:
   * those it was forwarded to, who see it whatever they could decide. */
  raiseScriptApproval(input: { projectId: string; script: ScriptAttention; forwardedTo: readonly string[] }): void {
    this.upsertAttention({
      kind: 'script', projectId: input.projectId, subjectKey: `script:${input.script.scriptId}@${input.script.n}`,
      detail: scriptAttentionSchema.parse(input.script), audience: { staff: false, leadsOf: null, principals: [...input.forwardedTo] },
    });
  }

  /** Resolves the open rows of script `scriptId`'s versions not in `pending`, as `by`; the versions whose rows closed. */
  resolveScriptApprovals(input: { scriptId: string; pending: readonly number[]; by: string; resolution: string }): number[] {
    const prefix = `script:${input.scriptId}@`;
    const open = this.ctx.storage.sql.exec<{ subject_key: string }>("SELECT subject_key FROM attention WHERE kind = 'script' AND resolved_at IS NULL AND substr(subject_key, 1, ?) = ?", prefix.length, prefix).toArray()
      .filter((row) => !input.pending.some((n) => row.subject_key === `${prefix}${n}`));
    const closed: number[] = [];
    for (const row of open) {
      if (this.ctx.storage.sql.exec('UPDATE attention SET resolved_at = ?, resolved_by = ?, resolution = ? WHERE subject_key = ? AND resolved_at IS NULL', Date.now(), input.by, input.resolution, row.subject_key).rowsWritten > 0) closed.push(Number(row.subject_key.slice(prefix.length)));
    }
    if (closed.length > 0) this.needsYouChanged();
    return closed;
  }

  /** Opens the row of machine profile proposal `proposal.proposalId`, for the Owners and Admins. */
  raiseProfileProposal(proposal: ProfileProposalAttention): void {
    this.upsertAttention({ kind: 'machine-profile', projectId: null, subjectKey: `machine-profile:${proposal.proposalId}`, detail: profileProposalAttentionSchema.parse(proposal), audience: { staff: true, leadsOf: null, principals: [] } });
  }

  /** Opens the row asking `owner` to decide version `n` (`hash`) of profile `profileId` on their machine `machineId`
  * (`profile-machine:<machine>:<profile>`, Q-F2), for them only. A row already open for the same version stays as it
  * is, so repeated placements ask once. */
  raiseProfileMachine(input: ProfileMachineAttention & { owner: string }): void {
    const { owner, ...detail } = input;
    const subjectKey = `profile-machine:${input.machineId}:${input.profileId}`;
    const open = this.ctx.storage.sql.exec<{ detail_json: string }>('SELECT detail_json FROM attention WHERE subject_key = ? AND resolved_at IS NULL', subjectKey).toArray()[0];
    if (open && profileMachineAttentionSchema.parse(JSON.parse(open.detail_json)).hash === input.hash) return;
    this.upsertAttention({ kind: 'profile-machine', projectId: null, subjectKey, detail: profileMachineAttentionSchema.parse(detail), audience: { staff: false, leadsOf: null, principals: [owner] } });
  }

  /** Resolves the open `profile-machine` rows of `machineId` (every profile) or of `profileId` (every machine), as `by`. */
  resolveProfileMachineRows(input: { machineId?: string; profileId?: string; by: string; resolution: string }): void {
    const rows = this.ctx.storage.sql.exec<{ subject_key: string; detail_json: string }>("SELECT subject_key, detail_json FROM attention WHERE kind = 'profile-machine' AND resolved_at IS NULL").toArray();
    for (const row of rows) {
      const detail = profileMachineAttentionSchema.parse(JSON.parse(row.detail_json));
      if ((input.machineId === undefined || detail.machineId === input.machineId) && (input.profileId === undefined || detail.profileId === input.profileId)) {
        this.resolveAttention({ subjectKey: row.subject_key, by: input.by, resolution: input.resolution });
      }
    }
  }

  /** Opens the row of a run's prompt (`script-prompt:<run>:<step>`) in project `projectId`, for `recipients` only. */
  raiseScriptPrompt(input: { projectId: string; prompt: ScriptPromptAttention; recipients: readonly string[] }): void {
    this.upsertAttention({
      kind: 'script-prompt', projectId: input.projectId, subjectKey: `script-prompt:${input.prompt.runId}:${input.prompt.step}`,
      detail: scriptPromptAttentionSchema.parse(input.prompt), audience: { staff: false, leadsOf: null, principals: [...input.recipients] },
    });
  }

  /** Opens the row of a bot's sponsor request (`sponsor:<request>`) in project `projectId`, for the sponsor only. */
  raiseBotSecret(input: { projectId: string; sponsor: string; botSecret: BotSecretAttention }): void {
    this.upsertAttention({
      kind: 'bot-secret', projectId: input.projectId, subjectKey: `sponsor:${input.botSecret.requestId}`,
      detail: botSecretAttentionSchema.parse(input.botSecret), audience: { staff: false, leadsOf: null, principals: [input.sponsor] },
    });
  }

  // Sign-ins wanted in workspaces (`sign-ins.ts`), each a row for its person alone.
  /** Asks `detail.principalId`; why it may not be asked, else null. */
  signInAsk(input: { projectId: string; detail: SignInAttention }): string | null {
    const admitted = this.signIns.admit(input.detail);
    if ('refused' in admitted) return admitted.refused;
    this.upsertAttention({ kind: 'sign-in', projectId: input.projectId, ...admitted, audience: { staff: false, leadsOf: null, principals: [input.detail.principalId] } });
    return null;
  }
  signIn(id: string): SignInRecord | null { return this.signIns.get(id); }
  /** Whether `principalId` signed in on the page `command` opened: they opened it, and its answer reached the program. */
  signedInBy(command: SignInAsking, principalId: string): boolean {
    const last = this.signIns.of(command);
    return last !== null && last.detail.principalId === principalId && last.detail.opened && (last.end === 'sent' || last.state === 'taken');
  }
  signInOpened(id: string): void { this.signIns.opened(id); this.needsYouChanged(); }
  signInTake(id: string, by: string): boolean {
    const taken = this.signIns.take(id, by);
    if (taken) this.needsYouChanged();
    return taken;
  }
  signInPutBack(id: string): void { this.signIns.putBack(id); this.needsYouChanged(); }
  signInEnd(id: string, by: string, end: SignInEnd): boolean {
    const ended = this.signIns.end(id, by, end);
    if (ended) this.needsYouChanged();
    return ended;
  }
  /** `command` ended: its open sign-in ends with it. That sign-in, as it went; null when it wanted none. An
   * answer on its way when its command ends was the last thing the command waited for. A page that doesn't answer the
   * command (`gh pr view --web`) is wanted after it too, so its card stays until it is opened or its ten minutes pass. */
  signInCommandEnded(command: SignInAsking): SignInRecord | null {
    const last = this.signIns.of(command);
    if (last?.state === 'taken') return { ...last, end: 'sent' };
    if (last?.state === 'open' && last.detail.link.way.kind === 'none' && !last.detail.opened) return last;
    if (last && last.state !== 'ended') this.signInEnd(last.detail.id, SYSTEM_ACTOR, 'ended');
    return last;
  }

  /** Opens the row of `subjectKey`, or updates an open one; true when it opened. */
  private upsertAttention(input: { kind: AttentionRecord['kind']; projectId: string | null; subjectKey: string; detail: AutomationAttention | BotAttention | z.infer<typeof apiClientsAttentionSchema> | z.infer<typeof slackUpdateAttentionSchema> | EnvironmentAttention | ScriptAttention | ProfileProposalAttention | ProfileMachineAttention | ScriptPromptAttention | BotSecretAttention | SignInAttention; audience: AttentionAudience }): boolean {
    const now = Date.now();
    const opens = this.ctx.storage.sql.exec('SELECT 1 FROM attention WHERE subject_key = ? AND resolved_at IS NULL', input.subjectKey).toArray().length === 0;
    this.ctx.storage.sql.exec(`
      INSERT INTO attention(id, kind, project_id, subject_key, detail_json, audience_json, raised, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(subject_key) DO UPDATE SET kind = excluded.kind, project_id = excluded.project_id, detail_json = excluded.detail_json,
        audience_json = excluded.audience_json, updated_at = excluded.updated_at,
        raised = CASE WHEN resolved_at IS NULL THEN raised + 1 ELSE 1 END,
        created_at = CASE WHEN resolved_at IS NULL THEN created_at ELSE excluded.created_at END,
        resolved_at = NULL, resolved_by = NULL, resolution = NULL
    `, crypto.randomUUID(), input.kind, input.projectId, input.subjectKey, JSON.stringify(input.detail), JSON.stringify(attentionAudienceSchema.parse(input.audience)), now, now);
    this.needsYouChanged();
    return opens;
  }

  /** Resolves the open row of `subjectKey`, when there is one, as `by` (`resolution` says how); true when one closed. */
  resolveAttention(input: { subjectKey: string; by: string; resolution: string }): boolean {
    const resolved = this.ctx.storage.sql.exec('UPDATE attention SET resolved_at = ?, resolved_by = ?, resolution = ? WHERE subject_key = ? AND resolved_at IS NULL', Date.now(), input.by, input.resolution, input.subjectKey).rowsWritten > 0;
    if (resolved) this.needsYouChanged();
    return resolved;
  }

  /** Every open Needs-you row, oldest first, with who it is for; the caller filters by the reader. The legacy API
   * clients' row names the ones left now. */
  openAttention(): AttentionRecord[] {
    return this.ctx.storage.sql.exec<{ id: string; kind: string; project_id: string | null; subject_key: string; detail_json: string; audience_json: string; raised: number; created_at: number; updated_at: number }>(
      "SELECT id, kind, project_id, subject_key, detail_json, audience_json, raised, created_at, updated_at FROM attention WHERE resolved_at IS NULL AND kind IN ('automation', 'bot', 'api-clients', 'slack-update', 'environment', 'script', 'machine-profile', 'profile-machine', 'script-prompt', 'bot-secret', 'sign-in') ORDER BY created_at, id",
    ).toArray().map((row): AttentionRecord => {
      const base = { id: row.id, subjectKey: row.subject_key, since: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(), count: row.raised, audience: attentionAudienceSchema.parse(JSON.parse(row.audience_json)) };
      const detail: unknown = JSON.parse(row.detail_json);
      if (row.kind === 'api-clients') return { ...base, kind: 'api-clients', apiClients: { ...apiClientsAttentionSchema.parse(detail), clients: this.legacyApiClients() } };
      if (row.kind === 'slack-update') return { ...base, kind: 'slack-update', slackUpdate: slackUpdateAttentionSchema.parse(detail) };
      if (row.kind === 'environment') return { ...base, kind: 'environment', projectId: row.project_id ?? '', environment: environmentAttentionSchema.parse(detail) };
      if (row.kind === 'script') return { ...base, kind: 'script', projectId: row.project_id ?? '', script: scriptAttentionSchema.parse(detail) };
      if (row.kind === 'machine-profile') return { ...base, kind: 'machine-profile', proposal: profileProposalAttentionSchema.parse(detail) };
      if (row.kind === 'profile-machine') return { ...base, kind: 'profile-machine', profileMachine: profileMachineAttentionSchema.parse(detail) };
      if (row.kind === 'script-prompt') return { ...base, kind: 'script-prompt', projectId: row.project_id ?? '', scriptPrompt: scriptPromptAttentionSchema.parse(detail) };
      if (row.kind === 'bot-secret') return { ...base, kind: 'bot-secret', projectId: row.project_id ?? '', botSecret: botSecretAttentionSchema.parse(detail) };
      if (row.kind === 'sign-in') return { ...base, kind: 'sign-in', projectId: row.project_id ?? '', signIn: SignInAttentionSchema.parse(detail) };
      return row.kind === 'bot' ? { ...base, kind: 'bot', bot: botAttentionSchema.parse(detail) } : { ...base, kind: 'automation', projectId: row.project_id ?? '', automation: automationAttentionSchema.parse(detail) };
    });
  }

  /** Tells the account's open tabs to read Needs you again. */
  private needsYouChanged(): void {
    this.ctx.waitUntil(notifyBrowsers(this.env, [{ ...accountLiveKey('needs-you'), version: Date.now() }]));
  }

  /** Records that `deviceId`'s tab opened the account directory socket at `at`. The project index calls it at most
   * every five minutes per device (TEAMS-DESIGN question 22). */
  recordDeviceUse(deviceId: string, at: number): void {
    this.ctx.storage.sql.exec('INSERT INTO device_use(device_id, last_used_at) VALUES (?, ?) ON CONFLICT(device_id) DO UPDATE SET last_used_at = MAX(last_used_at, excluded.last_used_at)', deviceId, at);
  }

  /** When a device of each principal last opened the account directory socket. */
  principalsLastSeen(): Record<string, number> {
    const verifier = this.verifier();
    const seen: Record<string, number> = {};
    for (const row of this.ctx.storage.sql.exec<{ device_id: string; last_used_at: number }>('SELECT device_id, last_used_at FROM device_use').toArray()) {
      const principalId = verifier.authorPrincipal(row.device_id);
      seen[principalId] = Math.max(seen[principalId] ?? 0, row.last_used_at);
    }
    return seen;
  }

  allowedDomains(): AllowedDomain[] {
    return this.ctx.storage.sql.exec<{ domain: string; added_by: string; added_at: string }>('SELECT domain, added_by, added_at FROM allowed_domains ORDER BY domain').toArray()
      .map((row) => ({ domain: row.domain, addedBy: row.added_by, addedAt: row.added_at }));
  }

  /** Allows invitations to `domain` (an address's part after the @, any case), unless `allowedDomainRefusal` refuses it. */
  addAllowedDomain(input: { domain: string; actor: string }): CredentialVaultResult<AllowedDomain> {
    const domain = input.domain.trim().toLowerCase().replace(/^@/u, '');
    return this.ctx.storage.transactionSync((): CredentialVaultResult<AllowedDomain> => {
      const refusal = allowedDomainRefusal(domain, this.allowedDomains().map((entry) => entry.domain));
      if (refusal) return publicError('DOMAIN_REFUSED', refusal);
      const added = { domain, addedBy: input.actor, addedAt: new Date().toISOString() };
      this.ctx.storage.sql.exec('INSERT INTO allowed_domains(domain, added_by, added_at) VALUES (?, ?, ?)', added.domain, added.addedBy, added.addedAt);
      this.audit({ actor: input.actor, action: 'domain.add', subject: null, detail: { domain } });
      return { status: 'ok', value: added };
    });
  }

  /** Stops allowing invitations to `domain` and revokes its pending invitations (`closeTeamInvites`). The last domain
   * stays while any invitation is pending: none could be resent. */
  removeAllowedDomain(input: { domain: string; actor: string }): CredentialVaultResult<{ domain: string; revokedInvites: number }> {
    const domain = input.domain.trim().toLowerCase().replace(/^@/u, '');
    const result = this.ctx.storage.transactionSync((): CredentialVaultResult<{ domain: string; revokedInvites: number }> => {
      const domains = this.allowedDomains().map((entry) => entry.domain);
      if (!domains.includes(domain)) return publicError('DOMAIN_NOT_FOUND', `${allowedEntryLabel(domain)} is not on the allowed list`);
      const pending = this.teamInviteRows(null).filter((row) => row.status === 'pending');
      if (domains.length === 1 && pending.length > 0) {
        return publicError('LAST_DOMAIN', `${allowedEntryLabel(domain)} is the last allowed entry and ${pending.length === 1 ? '1 invitation is' : `${pending.length} invitations are`} pending: revoke ${pending.length === 1 ? 'it' : 'them'} first`);
      }
      const revoked = pending.filter((row) => domain.includes('@') ? row.email === domain : row.email.endsWith(`@${domain}`));
      this.ctx.storage.sql.exec('DELETE FROM allowed_domains WHERE domain = ?', domain);
      this.closeTeamInvites(revoked);
      this.audit({ actor: input.actor, action: 'domain.remove', subject: null, detail: { domain, revokedInvites: revoked.map((row) => row.invite_id) } });
      return { status: 'ok', value: { domain, revokedInvites: revoked.length } };
    });
    if (result.status === 'ok' && result.value.revokedInvites > 0) this.deviceCredentialsChanged();
    return result;
  }

  /**
   * Registers a team invitation (TEAMS-DESIGN §1): `invite`, a link the actor's browser signed (`teamInviteLinkRefusal`),
   * admits a browser as the person `email` names, as `accountRole`, who joins `projects` once they redeem it. The
   * actor's role allows it (an Owner invitation needs an Owner), the address is at an allowed domain and belongs to no
   * one active or holding a pending invitation, and a `team.invite.create` step-up names the link. An address whose
   * person was removed, or whose invitations all lapsed, brings back that same principal; any other gets a new one.
   * The principal, the browser invitation carrying it and the team invitation are written in one transaction.
   */
  createTeamInvite(input: { invite: SignedDeviceInvite; inviteSignerDeviceId?: string; email: string; accountRole: AccountRole; projects: readonly InviteProject[]; workspace?: { projectId: string; workspaceId: string }; actor: TeamActor }): CredentialVaultResult<TeamInvite> {
    const now = Date.now();
    const email = input.email.trim().toLowerCase();
    const { inviteId } = input.invite.invite;
    const signerDeviceId = input.inviteSignerDeviceId ?? input.actor.deviceId;
    const { sql } = this.ctx.storage;
    const result = this.ctx.storage.transactionSync((): CredentialVaultResult<null> => {
      const forbidden = whyAccount(this.activeRole(input.actor.principalId), input.accountRole === 'owner' ? 'account.owners' : 'account.team');
      if (forbidden) return publicError('ACCOUNT_ROLE_FORBIDDEN', forbidden);
      const refusal = inviteEmailRefusal(email, this.allowedDomains().map((entry) => entry.domain));
      if (refusal) return publicError('INVITE_EMAIL_REFUSED', refusal);
      const invalid = this.teamInviteLinkRefusal(input.invite, signerDeviceId, now);
      if (invalid) return invalid;
      // Expires lapsed links first, so a lapsed invitation holds no address.
      this.teamInviteRows(null);
      const holders = sql.exec<{ principal_id: string; status: string | null; pending: number }>(`
        SELECT p.principal_id, p.status, EXISTS (SELECT 1 FROM team_invites t JOIN browser_invitations b ON b.invite_id = t.invite_id
          WHERE b.principal_id = p.principal_id AND b.status = 'pending') AS pending
        FROM principals p WHERE p.email = ? ORDER BY p.created_at
      `, email).toArray();
      if (holders.some((row) => row.status === null || row.status === 'active')) return publicError('INVITE_EMAIL_TAKEN', `${email} is already on the team`);
      if (holders.some((row) => row.pending)) return publicError('INVITE_EMAIL_TAKEN', `${email} already has a pending invitation: resend it instead`);
      let confirmedWith: string;
      if (input.actor.confirmedWith) confirmedWith = input.actor.confirmedWith;
      else {
        const stepped = this.passkeys.consumeStepUp({ deviceId: input.actor.deviceId, action: { purpose: 'team.invite.create', targets: [inviteId] }, proof: input.actor.stepUp });
        if (stepped.status === 'error') return stepped;
        confirmedWith = stepUpConfirmation(stepped.value);
      }
      const returning = holders[0]?.principal_id;
      const principalId = returning ?? `p-${crypto.randomUUID()}`;
      if (returning) {
        // Their earlier invitations that were never accepted have dead links: this one replaces them.
        sql.exec("DELETE FROM team_invites WHERE invite_id IN (SELECT invite_id FROM browser_invitations WHERE principal_id = ? AND status <> 'redeemed')", principalId);
        sql.exec("UPDATE principals SET account_role = ?, status = 'invited' WHERE principal_id = ?", input.accountRole, principalId);
      } else {
        sql.exec("INSERT INTO principals(principal_id, kind, display_name, created_at, account_role, status, email) VALUES (?, 'person', NULL, ?, ?, 'invited', ?)", principalId, now, input.accountRole, email);
      }
      sql.exec("INSERT INTO browser_invitations(invite_id, creator_device_id, invite_payload, expires_at, status, principal_id) VALUES (?, ?, ?, ?, 'pending', ?)",
        inviteId, signerDeviceId, credentialProtocolBase64.encode(deviceInvitePayload(input.invite.invite)), input.invite.invite.expiresAt, principalId);
      sql.exec('INSERT INTO team_invites(invite_id, email, account_role, projects_json, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        inviteId, email, input.accountRole, JSON.stringify(input.projects), input.actor.principalId, now);
      sql.exec('DELETE FROM invited_workspaces WHERE principal_id = ?', principalId);
      if (input.workspace) sql.exec('INSERT INTO invited_workspaces(principal_id, project_id, workspace_id) VALUES (?, ?, ?)', principalId, input.workspace.projectId, input.workspace.workspaceId);
      this.audit({ actor: input.actor.principalId, action: 'invite.create', subject: principalId, detail: { inviteId, email, accountRole: input.accountRole, projects: input.projects.map((project) => `${project.projectId}:${project.roleId}`) }, confirmedWith, via: input.actor.via ?? null, viaDevice: input.actor.viaDevice ?? null });
      return { status: 'ok', value: null };
    });
    if (result.status === 'error') return result;
    this.deviceCredentialsChanged();
    return this.teamInvite(inviteId);
  }

  /** A new link for a pending or expired invitation, checked as `createTeamInvite` checks one: the old link is
   * cancelled, and the invitation moves to the new link's id, sent now by the actor. */
  resendTeamInvite(input: { inviteId: string; invite: SignedDeviceInvite; inviteSignerDeviceId?: string; actor: TeamActor }): CredentialVaultResult<TeamInvite> {
    const now = Date.now();
    const next = input.invite.invite.inviteId;
    const signerDeviceId = input.inviteSignerDeviceId ?? input.actor.deviceId;
    const { sql } = this.ctx.storage;
    const result = this.ctx.storage.transactionSync((): CredentialVaultResult<null> => {
      const row = this.openTeamInvite(input.inviteId, input.actor);
      if (row.status === 'error') return row;
      const refusal = inviteEmailRefusal(row.value.email, this.allowedDomains().map((entry) => entry.domain));
      if (refusal) return publicError('INVITE_EMAIL_REFUSED', refusal);
      const invalid = this.teamInviteLinkRefusal(input.invite, signerDeviceId, now);
      if (invalid) return invalid;
      let confirmedWith: string;
      if (input.actor.confirmedWith) confirmedWith = input.actor.confirmedWith;
      else {
        const stepped = this.passkeys.consumeStepUp({ deviceId: input.actor.deviceId, action: { purpose: 'team.invite.create', targets: [next] }, proof: input.actor.stepUp });
        if (stepped.status === 'error') return stepped;
        confirmedWith = stepUpConfirmation(stepped.value);
      }
      sql.exec("UPDATE browser_invitations SET status = 'cancelled' WHERE invite_id = ? AND status = 'pending'", input.inviteId);
      sql.exec("INSERT INTO browser_invitations(invite_id, creator_device_id, invite_payload, expires_at, status, principal_id) VALUES (?, ?, ?, ?, 'pending', ?)",
        next, signerDeviceId, credentialProtocolBase64.encode(deviceInvitePayload(input.invite.invite)), input.invite.invite.expiresAt, row.value.principal_id);
      sql.exec('UPDATE team_invites SET invite_id = ?, created_by = ?, created_at = ? WHERE invite_id = ?', next, input.actor.principalId, now, input.inviteId);
      this.audit({ actor: input.actor.principalId, action: 'invite.resend', subject: row.value.principal_id, detail: { from: input.inviteId, to: next }, confirmedWith, via: input.actor.via ?? null, viaDevice: input.actor.viaDevice ?? null });
      return { status: 'ok', value: null };
    });
    if (result.status === 'error') return result;
    this.needsYouChanged();
    return this.teamInvite(next);
  }

  /** Revokes a pending or expired invitation (`closeTeamInvites`). */
  revokeTeamInvite(input: { inviteId: string; actor: TeamActor }): CredentialVaultResult<TeamInvite> {
    const result = this.ctx.storage.transactionSync((): CredentialVaultResult<null> => {
      const row = this.openTeamInvite(input.inviteId, input.actor);
      if (row.status === 'error') return row;
      this.closeTeamInvites([row.value]);
      this.audit({ actor: input.actor.principalId, action: 'invite.revoke', subject: row.value.principal_id, detail: { inviteId: input.inviteId } });
      return { status: 'ok', value: null };
    });
    if (result.status === 'error') return result;
    this.deviceCredentialsChanged();
    this.needsYouChanged();
    return this.teamInvite(input.inviteId);
  }

  /** A pending or expired invitation the actor may resend or revoke: an Owner invitation needs an Owner. */
  private openTeamInvite(inviteId: string, actor: TeamActor): CredentialVaultResult<TeamInviteRow> {
    const row = this.teamInviteRows(inviteId)[0];
    if (!row) return publicError('TEAM_INVITE_NOT_FOUND', 'No such invitation');
    const forbidden = whyAccount(this.activeRole(actor.principalId), row.account_role === 'owner' ? 'account.owners' : 'account.team');
    if (forbidden) return publicError('ACCOUNT_ROLE_FORBIDDEN', forbidden);
    if (row.status !== 'pending' && row.status !== 'expired') return publicError('TEAM_INVITE_CLOSED', `This invitation was already ${TEAM_INVITE_STATUS[row.status]}`);
    return { status: 'ok', value: row };
  }

  /** Cancels invitations' links; the people they were for, never having joined, leave the team (a later invitation to
   * the address brings each back). */
  private closeTeamInvites(rows: readonly TeamInviteRow[]): void {
    for (const row of rows) {
      this.ctx.storage.sql.exec("UPDATE browser_invitations SET status = 'cancelled' WHERE invite_id = ? AND status IN ('pending', 'expired')", row.invite_id);
      this.ctx.storage.sql.exec("UPDATE principals SET status = 'removed' WHERE principal_id = ? AND status = 'invited'", row.principal_id);
    }
  }

  /** The active Owners. */
  private activeOwners(): string[] {
    return this.ctx.storage.sql.exec<{ principal_id: string }>("SELECT principal_id FROM principals WHERE kind = 'person' AND COALESCE(account_role, 'owner') = 'owner' AND COALESCE(status, 'active') = 'active' ORDER BY created_at, principal_id").toArray().map((row) => row.principal_id);
  }

  /**
   * Why a sign-in link for `principalId` has to wait: somebody else ended their last passkey less than
   * `SIGN_IN_LINK_WAIT_MS` ago. Until then no one person both ends somebody's last passkey and makes the link that signs
   * in as them: the link takes one of `owners`, confirming with their own passkey, or the recovery key. `owners` leaves
   * out whoever ended the passkey, and is empty unless both sides have had their team role for that long, since somebody
   * given it now is no second person yet. Null when nothing waits: they have a passkey, never had one, or ended it themself.
   */
  private signInLinkWait(principalId: string): SignInLinkWait | null {
    const config = this.config();
    const ended = config ? this.passkeys.lastEnded(config.user_id, principalId) : null;
    const now = Date.now();
    if (ended === null || ended.by === principalId || ended.at + SIGN_IN_LINK_WAIT_MS <= now) return null;
    const name = (id: string): string => this.ctx.storage.sql.exec<{ name: string }>('SELECT COALESCE(display_name, email, principal_id) AS name FROM principals WHERE principal_id = ?', id).toArray()[0]?.name ?? id;
    const settled = (id: string): boolean => this.ctx.storage.sql.exec('SELECT 1 FROM principals WHERE principal_id = ? AND COALESCE(role_since, 0) <= ?', id, now - SIGN_IN_LINK_WAIT_MS).toArray().length > 0;
    const owners = ended.by !== null && settled(ended.by) ? this.activeOwners().filter((id) => id !== ended.by && id !== principalId && settled(id)) : [];
    return {
      until: new Date(ended.at + SIGN_IN_LINK_WAIT_MS).toISOString(),
      endedBy: ended.by === null ? null : { principalId: ended.by, name: ended.by === SYSTEM_ACTOR ? 'GitSpace' : name(ended.by) },
      owners: owners.map((id) => ({ principalId: id, name: name(id) })),
    };
  }

  /**
   * Registers a sign-in link: `invite`, a link the actor's browser signed, signs `principalId` in on one browser, once,
   * within a day, so a person with no passkey left can add one. Only an Owner makes one, for an active person who has no
   * passkey and is not themself, and it spends the `team.sign-in-link.create` step-up naming both. While it has to wait
   * (`signInLinkWait`), only another Owner's passkey or the recovery key makes one. Every Owner and the person are told. A
   * link made for them before ends, and so does this one when they add a passkey or leave (`cancelSignInLinks`).
   */
  createSignInLink(input: { principalId: string; invite: SignedDeviceInvite; actor: TeamActor }): CredentialVaultResult<{ expiresAt: string }> {
    const config = this.config();
    if (!config) return publicError('VAULT_UNCONFIGURED', 'Vault is not configured');
    const { principalId, actor } = input, { invite } = input.invite;
    const { sql } = this.ctx.storage;
    return this.ctx.storage.transactionSync((): CredentialVaultResult<{ expiresAt: string }> => {
      if (this.activeRole(actor.principalId) !== 'owner') return publicError('ACCOUNT_ROLE_FORBIDDEN', 'Only an Owner makes a sign-in link');
      const [person] = this.personRows(principalId);
      if (!person || person.status !== 'active') return publicError('PRINCIPAL_NOT_FOUND', 'No such person is on this team');
      const name = person.displayName ?? person.email ?? principalId;
      if (person.kind === 'bot') return publicError('SIGN_IN_LINK_REFUSED', `${name} is a bot: it signs in with its own client, not with a link`);
      if (principalId === actor.principalId) return publicError('SIGN_IN_LINK_REFUSED', 'You’re signed in: add a passkey for yourself instead');
      if (person.passkeys > 0) return publicError('SIGN_IN_LINK_REFUSED', `${name} has a passkey: they sign in with it`);
      if (!invite.canDelegate || !invite.capabilities.includes('devices.manage')) return publicError('INVALID_DEVICE_INVITE', 'A sign-in link must let its browser add a passkey: sign it delegating, with devices.manage');
      const invalid = this.delegatedInviteRefusal(input.invite, actor.deviceId, { ttlMs: SIGN_IN_LINK_TTL_MS, lifetime: 'one day', signIns: 2 }, Date.now());
      if (invalid) return invalid;
      let confirmedWith = actor.confirmedWith ?? null;
      if (confirmedWith === null) {
        const stepped = this.passkeys.consumeStepUp({ deviceId: actor.deviceId, action: { purpose: 'team.sign-in-link.create', targets: [principalId, invite.inviteId] }, proof: actor.stepUp });
        if (stepped.status === 'error') return stepped;
        confirmedWith = stepUpConfirmation(stepped.value);
      }
      const wait = this.signInLinkWait(principalId);
      if (wait !== null && confirmedWith !== 'root' && !wait.owners.some((owner) => owner.principalId === actor.principalId)) {
        const ended = wait.endedBy === null ? `${name}’s last passkey was ended` : wait.endedBy.principalId === actor.principalId ? `You ended ${name}’s last passkey` : `${wait.endedBy.name} ended ${name}’s last passkey`;
        const others = wait.owners.map((owner) => owner.name).join(' or ');
        return publicError('SIGN_IN_LINK_WAITS', `${ended}: you can make them a sign-in link from ${wait.until.slice(0, 16).replace('T', ' ')} UTC. Until then ${others ? `${others}, another Owner, can make it, or you ` : 'you '}confirm it with the recovery key`);
      }
      this.cancelSignInLinks('principal_id', principalId);
      sql.exec("INSERT INTO browser_invitations(invite_id, creator_device_id, invite_payload, expires_at, status, principal_id) VALUES (?, ?, ?, ?, 'pending', ?)",
        invite.inviteId, actor.deviceId, credentialProtocolBase64.encode(deviceInvitePayload(invite)), invite.expiresAt, principalId);
      sql.exec('INSERT INTO sign_in_links(invite_id, principal_id, created_by, created_at) VALUES (?, ?, ?, ?)', invite.inviteId, principalId, actor.principalId, Date.now());
      this.audit({ actor: actor.principalId, action: 'sign-in-link.create', subject: principalId, detail: { inviteId: invite.inviteId }, confirmedWith, via: actor.via ?? null, viaDevice: actor.viaDevice ?? null });
      this.leaveSignInLinkNotices(actor.principalId, principalId, null);
      return { status: 'ok', value: { expiresAt: new Date(invite.expiresAt).toISOString() } };
    });
  }

  /** Ends the unused sign-in links for a person (`principal_id`), or those an Owner made (`created_by`). */
  private cancelSignInLinks(whose: 'principal_id' | 'created_by', principalId: string): void {
    this.ctx.storage.sql.exec(`UPDATE browser_invitations SET status = 'cancelled' WHERE status = 'pending' AND invite_id IN (SELECT invite_id FROM sign_in_links WHERE ${whose} = ?)`, principalId);
  }

  /** Every team invitation, newest first. */
  teamInvites(): TeamInvite[] {
    return this.teamInviteRows(null).map(teamInviteView);
  }

  private teamInvite(inviteId: string): CredentialVaultResult<TeamInvite> {
    const row = this.teamInviteRows(inviteId)[0];
    return row ? { status: 'ok', value: teamInviteView(row) } : publicError('TEAM_INVITE_NOT_FOUND', 'No such invitation');
  }

  /** One team invitation, or all newest first, each with its link's status, after marking lapsed links expired. */
  private teamInviteRows(inviteId: string | null): TeamInviteRow[] {
    const { sql } = this.ctx.storage;
    sql.exec("UPDATE browser_invitations SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?", Date.now());
    return sql.exec<TeamInviteRow>(`
      SELECT t.invite_id, b.principal_id, t.email, t.account_role, t.projects_json, b.status, t.created_by, t.created_at, b.expires_at
      FROM team_invites t JOIN browser_invitations b ON b.invite_id = t.invite_id
      WHERE ? IS NULL OR t.invite_id = ? ORDER BY t.created_at DESC, t.invite_id
    `, inviteId, inviteId).toArray();
  }

  /**
   * Why `signed` cannot be a team invitation's link (null when it can): as a browser invitation link (map §4), issued
   * by the actor's delegating browser `deviceId` for this account, account-wide, within the browser's authority and
   * never registered before; delegating with `devices.manage`, so the browser it admits can enroll the person's
   * passkey; and living at most `TEAM_INVITE_TTL_MS`.
   */
  private teamInviteLinkRefusal(signed: SignedDeviceInvite, deviceId: string, now: number): CredentialVaultResult<never> | null {
    const invite = signed.invite;
    if (!invite.canDelegate || !invite.capabilities.includes('devices.manage')) return publicError('INVALID_DEVICE_INVITE', 'A team invitation must let its browser enroll a passkey: sign it delegating, with devices.manage');
    return this.delegatedInviteRefusal(signed, deviceId, { ttlMs: TEAM_INVITE_TTL_MS, lifetime: 'seven days', signIns: 2 }, now);
  }

  /** Accepted invitations whose projects and onboarding are not applied yet: one invitation's, or one person's. */
  teamJoinsDue(select: { inviteId: string } | { principalId: string }): TeamJoin[] {
    const inviteId = 'inviteId' in select ? select.inviteId : null;
    const principalId = 'principalId' in select ? select.principalId : null;
    return this.ctx.storage.sql.exec<{ invite_id: string; principal_id: string; created_by: string; projects_json: string }>(`
      SELECT t.invite_id, b.principal_id, t.created_by, t.projects_json FROM team_invites t JOIN browser_invitations b ON b.invite_id = t.invite_id
      WHERE b.status = 'redeemed' AND t.memberships_applied = 0 AND (? IS NULL OR t.invite_id = ?) AND (? IS NULL OR b.principal_id = ?)
    `, inviteId, inviteId, principalId, principalId).toArray().map((row) => ({
      inviteId: row.invite_id, principalId: row.principal_id, createdBy: row.created_by, projects: INVITE_PROJECTS.parse(JSON.parse(row.projects_json)),
      workspace: this.ctx.storage.sql.exec<{ projectId: string; workspaceId: string }>('SELECT project_id AS projectId, workspace_id AS workspaceId FROM invited_workspaces WHERE principal_id = ?', row.principal_id).toArray()[0] ?? null,
    }));
  }

  /** Marks an invitation's join applied and audits each project it put its person in (`applied`), once: false when it
   * was already applied. Its sender is the audit's actor. */
  completeTeamJoin(input: { inviteId: string; applied: InviteProject[] }): boolean {
    return this.ctx.storage.transactionSync(() => {
      const join = this.teamJoinsDue({ inviteId: input.inviteId })[0];
      if (!join) return false;
      this.ctx.storage.sql.exec('UPDATE team_invites SET memberships_applied = 1 WHERE invite_id = ?', input.inviteId);
      for (const project of input.applied) {
        this.audit({ actor: join.createdBy, action: 'project.member.add', subject: join.principalId, detail: { projectId: project.projectId, roleId: project.roleId, inviteId: input.inviteId } });
      }
      return true;
    });
  }

  /** `GET /v1/team-invites/<id>`, unauthenticated: what the join page shows. A client (`client`, its address) makes
   * at most `INVITE_LOOKUPS_PER_WINDOW` lookups a minute; the count lives in this object's memory. */
  teamInvitePreview(input: { inviteId: string; client: string }): CredentialVaultResult<TeamInvitePreview> {
    const now = Date.now();
    for (const [client, window] of this.inviteLookups) if (window.startedAt + INVITE_LOOKUP_WINDOW_MS <= now) this.inviteLookups.delete(client);
    const window = this.inviteLookups.get(input.client) ?? { startedAt: now, count: 0 };
    if (window.count >= INVITE_LOOKUPS_PER_WINDOW) return publicError('RATE_LIMITED', 'Too many invitation lookups; try again in a minute', window.startedAt + INVITE_LOOKUP_WINDOW_MS - now);
    this.inviteLookups.set(input.client, { startedAt: window.startedAt, count: window.count + 1 });
    const row = this.teamInviteRows(input.inviteId)[0];
    if (!row) return publicError('TEAM_INVITE_NOT_FOUND', 'No such invitation');
    const inviter = this.ctx.storage.sql.exec<{ display_name: string | null; email: string | null }>('SELECT display_name, email FROM principals WHERE principal_id = ?', row.created_by).toArray()[0];
    const { email, accountRole, status, expiresAt } = teamInviteView(row);
    return { status: 'ok', value: { email, accountRole, inviter: { principalId: row.created_by, name: inviter?.display_name ?? inviter?.email ?? null }, status, expiresAt } };
  }

  /** The one read per-request authentication makes: each isolate caches it (`device-authority.ts`). */
  deviceRegistrySnapshot(): DeviceRegistrySnapshot | null {
    const config = this.config();
    if (!config) return null;
    const machines = this.ctx.storage.sql.exec<MachineRow>(
      'SELECT machine_id, signing_public_key, exchange_public_key, capabilities_json, generation, grant_json, registered_at FROM credential_devices',
    ).toArray().flatMap((row) => machineCredential(row) ?? []);
    const devicePrincipals = this.ctx.storage.sql.exec<{ device_id: string; principal_id: string }>('SELECT device_id, principal_id FROM device_principal')
      .toArray().map((row) => ({ deviceId: row.device_id, principalId: row.principal_id }));
    return { userId: config.user_id, rootPublicKey: config.root_public_key, machines, devices: this.listDeviceGrants(), principals: this.principalRecords(), devicePrincipals };
  }

  /** The same checks the worker runs on its snapshot, over this vault's current rows. */
  private verifier(): DeviceVerifier {
    const config = this.config();
    return new DeviceVerifier(config ? {
      userId: config.user_id,
      rootPublicKey: config.root_public_key,
      principals: this.principalRecords(),
      machine: (machineId) => {
        const row = this.ctx.storage.sql.exec<MachineRow>(
          'SELECT machine_id, signing_public_key, exchange_public_key, capabilities_json, generation, grant_json, registered_at FROM credential_devices WHERE machine_id = ?', machineId,
        ).toArray()[0];
        return row ? machineCredential(row) : null;
      },
      device: (deviceId) => this.deviceGrant(deviceId),
      devicePrincipal: (deviceId) => this.ctx.storage.sql.exec<{ principal_id: string }>('SELECT principal_id FROM device_principal WHERE device_id = ?', deviceId).toArray()[0]?.principal_id ?? null,
    } : null);
  }

  registerDevice(input: SignedCredentialAuthorityGrant): CredentialVaultResult<{ machineId: string; generation: number }> {
    const config = this.config();
    if (!config) return publicError('VAULT_UNCONFIGURED', 'Vault is not configured');
    let grant;
    try {
      grant = verifyCredentialAuthorityGrant(input, credentialProtocolBase64.decode(config.root_public_key), Date.now(), (deviceId) => this.deviceGrant(deviceId));
      if (!grant || grant.userId !== config.user_id) return publicError('INVALID_DEVICE_GRANT', 'Device grant is invalid');
      if (credentialProtocolBase64.decode(grant.signingPublicKey).byteLength !== 32 || credentialProtocolBase64.decode(grant.exchangePublicKey).byteLength !== 32) {
        return publicError('INVALID_DEVICE_GRANT', 'Device grant keys are invalid');
      }
    } catch {
      return publicError('INVALID_DEVICE_GRANT', 'Device grant is invalid');
    }
    const current = this.ctx.storage.sql.exec<{ generation: number }>(
      'SELECT generation FROM credential_devices WHERE machine_id = ?',
      grant.machineId,
    ).toArray()[0];
    if (current && current.generation >= grant.generation) {
      return publicError('STALE_DEVICE_GRANT', 'Device grant generation is stale');
    }
    this.ctx.storage.sql.exec(`
      INSERT INTO credential_devices(machine_id, signing_public_key, exchange_public_key, capabilities_json, generation, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(machine_id) DO UPDATE SET
        signing_public_key = excluded.signing_public_key,
        exchange_public_key = excluded.exchange_public_key,
        capabilities_json = excluded.capabilities_json,
        generation = excluded.generation,
        updated_at = excluded.updated_at
    `, grant.machineId, grant.signingPublicKey, grant.exchangePublicKey, JSON.stringify(grant.capabilities), grant.generation, new Date().toISOString());
    this.ctx.storage.sql.exec('UPDATE credential_devices SET grant_json = ?, registered_at = ? WHERE machine_id = ?', JSON.stringify(input), Date.now(), grant.machineId);
    this.deviceCredentialsChanged();
    return { status: 'ok', value: { machineId: grant.machineId, generation: grant.generation } };
  }
  registerManagedDevice(input: {
    userId: string;
    machineId: string;
    signingPublicKey: string;
    exchangePublicKey: string;
    capabilities: Array<'storage.access' | 'space.control' | 'credential.access'>;
  }): CredentialVaultResult<{ machineId: string; generation: number }> {
    const config = this.config();
    if (!config || input.userId !== config.user_id || !input.machineId || input.capabilities.length === 0) {
      return publicError('INVALID_MANAGED_DEVICE', 'Managed device input is invalid');
    }
    try {
      if (credentialProtocolBase64.decode(input.signingPublicKey).byteLength !== 32 || credentialProtocolBase64.decode(input.exchangePublicKey).byteLength !== 32) {
        return publicError('INVALID_MANAGED_DEVICE', 'Managed device keys are invalid');
      }
    } catch {
      return publicError('INVALID_MANAGED_DEVICE', 'Managed device keys are invalid');
    }
    const current = this.ctx.storage.sql.exec<{ generation: number }>('SELECT generation FROM credential_devices WHERE machine_id = ?', input.machineId).toArray()[0];
    const generation = (current?.generation ?? 0) + 1;
    this.ctx.storage.sql.exec(`
      INSERT INTO credential_devices(machine_id, signing_public_key, exchange_public_key, capabilities_json, generation, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(machine_id) DO UPDATE SET signing_public_key = excluded.signing_public_key,
        exchange_public_key = excluded.exchange_public_key, capabilities_json = excluded.capabilities_json,
        generation = excluded.generation, updated_at = excluded.updated_at
    `, input.machineId, input.signingPublicKey, input.exchangePublicKey, JSON.stringify(input.capabilities), generation, new Date().toISOString());
    this.ctx.storage.sql.exec('UPDATE credential_devices SET grant_json = NULL, registered_at = NULL WHERE machine_id = ?', input.machineId);
    this.deviceCredentialsChanged();
    return { status: 'ok', value: { machineId: input.machineId, generation } };
  }
  /** Passkeys, step-up and passkey sign-in (`passkeys.ts`). */
  private readonly passkeys = new PasskeyVault({
    storage: this.ctx.storage,
    accountUrl: this.env.ACCOUNT_URL,
    config: () => this.config(),
    deviceGrant: (deviceId) => this.deviceGrant(deviceId),
    currentDevice: (deviceId) => this.currentDeviceGrant(deviceId),
    authorizeBrowser: (input) => this.authorizeBrowserRequest(input),
    devicePrincipal: (deviceId) => this.verifier().authorPrincipal(deviceId),
    admitDevice: (input) => this.admitDevice(input),
    audit: (change) => this.audit(change),
    passkeyAdded: (principalId) => this.cancelSignInLinks('principal_id', principalId),
  });
  /** People leaving the team or a project (`leaving-records.ts`), whose steps `leaving.ts` does. */
  private readonly leavings = new LeavingRecords({ storage: this.ctx.storage, audit: (change) => this.audit(change) });
  /** Joining with GitHub (`github-joiners.ts`). */
  private readonly githubJoin = new GitHubJoinVault({
    storage: this.ctx.storage,
    accountUrl: this.env.ACCOUNT_URL,
    config: () => this.config(),
    deviceGrant: (deviceId) => this.deviceGrant(deviceId),
    addPasskey: (input) => this.passkeys.add(input),
    activeRole: (principalId) => this.activeRole(principalId),
    audit: (change) => this.audit(change),
  });

  githubJoinRules(): JoinRule[] { return this.githubJoin.rules(); }
  githubJoiners(): Joiner[] { return this.githubJoin.joiners(); }

  /** Who joined with GitHub and uses browser `deviceId`; null for anybody else's. */
  githubJoinerOn(deviceId: string): string | null {
    return this.ctx.storage.sql.exec<{ principal_id: string }>('SELECT d.principal_id FROM device_principal d JOIN github_joiners j ON j.principal_id = d.principal_id WHERE d.device_id = ?', deviceId).toArray()[0]?.principal_id ?? null;
  }
  /** Lets an organization's members join, or stops it; the open browsers may let in who waits then. */
  setGitHubJoin(input: { organizationId: number; organization: string; on: boolean; writers: boolean; signed: string | null; actor: TeamActor }): CredentialVaultResult<JoinRule[]> {
    const set = this.githubJoin.set(input);
    if (set.status === 'ok') this.joinsChanged();
    return set;
  }
  keepGitHubJoiners(organizationId: number, organization: string, by: string): void { this.githubJoin.keep(organizationId, organization, by); }
  githubOrganizationRenamed(organizationId: number, organization: string): void { this.githubJoin.renamed(organizationId, organization); }
  githubJoinerFollowed(principalId: string, now: { login: string; organizationId: number; organization: string }): void { this.githubJoin.followed(principalId, now); }
  recordGitHubRole(principalId: string, change: RoleChange, actor: string): void { this.githubJoin.recordRole(principalId, change, actor); }
  teamNews(reader: string): JoinNewsCopy[] { return this.githubJoin.news(reader); }

  /** Lets in somebody who asked to join (`GitHubJoinVault.admit`). */
  admitGitHubJoiner(input: Admission): CredentialVaultResult<{ principalId: string }> {
    const admitted = this.githubJoin.admit(input);
    if (admitted.status === 'ok') {
      this.deviceCredentialsChanged();
      this.joinsChanged();
    }
    return admitted;
  }
  githubJoinApplied(principalId: string, projects: readonly NewsProject[]): void {
    if (!this.githubJoin.applied(principalId, projects)) return;
    this.deviceCredentialsChanged();
    this.needsYouChanged();
  }
  tellTeam(news: JoinNews): void {
    this.githubJoin.tell(news);
    this.needsYouChanged();
  }
  clearTeamNews(reader: string, ids: readonly number[]): number {
    const cleared = this.githubJoin.clearNews(reader, ids);
    if (cleared > 0) this.needsYouChanged();
    return cleared;
  }
  /** Whether each of `accounts` is on the team, was removed, or may join. */
  async githubJoinStandings(accounts: readonly { id: number; login: string }[]): Promise<JoinStanding[]> {
    await this.proveGitHubAccounts(null);
    return accounts.map((account) => this.githubJoin.standing(account));
  }
  /** Asks GitHub whose the sign-ins are that GitSpace kept before it kept the account's number, with each one's own token:
   * of `principalId`, or of everybody. One GitHub does not answer for stays known by its login. */
  private async proveGitHubAccounts(principalId: string | null): Promise<void> {
    for (const person of new Set(this.githubJoin.unproven(principalId).map((entry) => entry.principalId))) {
      for (const token of await this.openGitHubPersonTokens(person, null)) {
        await githubRequest('/user', { token: token.token, schema: GitHubAccountSchema }).then((account) => {
          this.githubJoin.prove(person, account);
          // A kept sign-in names its account as it is called now.
          this.ctx.storage.sql.exec('UPDATE github_person_tokens SET login = ? WHERE principal_id = ? AND kind = ?', account.login, person, token.kind);
        }).catch((error: unknown) => console.error(JSON.stringify({ event: 'github_account_unproven', principalId: person, message: error instanceof Error ? error.message : String(error) })));
      }
    }
  }
  /** Keeps that somebody asks to join, and tells the open browsers, of which an Owner's or Admin's signs for them. */
  askGitHubJoin(input: { identity: GitHubIdentity; organizationId: number; challenge: string; ask: JoinAsk }): CredentialVaultResult<{ requestId: string }> {
    const asked = this.githubJoin.ask(input);
    if (asked.status === 'ok') {
      this.joinsChanged();
      this.ctx.waitUntil(this.scheduleAlarm(this.githubJoin.nextTell()));
    }
    return asked;
  }
  githubJoinAsked(requestId: string): AskedState | null { return this.githubJoin.asked(requestId); }
  githubJoinRequests(): { open: boolean; held: boolean; requests: JoinRequest[]; proof: string } { return this.githubJoin.requests(); }
  githubJoinBlocked(): { unconfirmed: { organizationId: number; organization: string; by: string; since: string }[]; unnumbered: KeptOut[] } { return this.githubJoin.blocked(); }
  githubJoinShown(): Pick<JoinState, 'waiting' | 'keptOut'> { return this.githubJoin.shown(); }
  endGitHubJoin(requestId: string, answer: Extract<JoinAnswer, { status: 'refused' }>): void {
    this.githubJoin.end(requestId, answer);
    this.joinsChanged();
  }
  private joinsChanged(): void {
    const version = Date.now();
    this.ctx.waitUntil(notifyBrowsers(this.env, [{ ...accountLiveKey('joins'), version }, { ...accountLiveKey('needs-you'), version }]));
  }
  /** Tells the Owners and Admins of whoever waits long for one of their browsers: in Needs you, and in the Slack direct
   * messages of those who linked themselves there, since GitSpace may not be open anywhere. */
  private tellJoinsWaiting(): void {
    const waiting = this.githubJoin.tellWaiting(Date.now());
    if (waiting.length === 0) return;
    this.joinsChanged();
    const team = this.slack.teamId();
    const readers = team === null ? [] : this.ctx.storage.sql.exec<{ slack_user_id: string; principal_id: string }>('SELECT slack_user_id, principal_id FROM slack_links WHERE team_id = ?', team).toArray()
      .filter((link) => { const role = this.activeRole(link.principal_id); return role === 'owner' || role === 'admin'; });
    const { unconfirmed, unnumbered } = this.githubJoin.blocked();
    const next = unconfirmed.length + unnumbered.length > 0 ? 'Needs you in GitSpace says what keeps them out' : 'They are in as soon as you open GitSpace';
    for (const { name, login, organization } of waiting) {
      // The name is whatever they chose on GitHub.
      for (const reader of readers) this.ctx.waitUntil(this.slack.notify(reader.slack_user_id, `${escaped(name)} (${escaped(login)} on GitHub) waits to join from @${escaped(organization)}. ${next}: ${this.env.ACCOUNT_URL}`)
        .catch((error: unknown) => console.error(JSON.stringify({ event: 'slack_join_notice_failed', message: error instanceof Error ? error.message : String(error) }))));
    }
  }
  /** The logins GitHub still has to say the number of, for keeping out somebody who was removed; and what it said. */
  githubToIdentify(principalId: string): string[] { return this.githubJoin.toIdentify(principalId); }
  githubIdentified(principalId: string, login: string, id: number | null): void {
    this.githubJoin.identified(principalId, login, id);
    this.joinsChanged();
  }
  letGitHubBack(input: { principalId: string; login: string; actor: TeamActor }): CredentialVaultResult<null> {
    const back = this.githubJoin.letBack(input);
    if (back.status === 'ok') this.joinsChanged();
    return back;
  }
  settleGitHubKeptOut(input: { principalId: string; login: string; correct: { id: number; login: string } | null; actor: TeamActor }): CredentialVaultResult<null> {
    const settled = this.githubJoin.settle(input);
    if (settled.status === 'ok') this.joinsChanged();
    return settled;
  }
  /** Who signed in with GitHub, for joining: their account's number, login and shown name. The token is dropped. */
  async githubIdentity(clientId: string, code: string, redirectUri: string): Promise<GitHubIdentity> {
    const answer = await this.githubUserGrant({ client_id: clientId, code, redirect_uri: redirectUri }, 'GitHub did not accept this sign-in');
    return githubRequest('/user', { token: answer.access_token, schema: GitHubAccountSchema.extend({ name: z.string().nullable().default(null) }) });
  }

  /** `POST /v1/passkeys/<operation>`: list, challenge, register and revoke, from a signed-in account-wide browser. */
  passkeyRequest(input: { operation: PasskeyOperation; header: string | null; stepUp: string | null; target: string; body: Uint8Array; accountName: string }) {
    return this.passkeys.request(input);
  }

  /** The step-up check for actions served outside this object (secure input, `PROCEDURE_STEP_UP` calls). OAuth consent
   * spends its step-up inside the vault, in the transaction that records the grant. */
  consumeStepUp(input: { deviceId: string; action: StepUpAction; proof: string | null }) {
    return this.passkeys.consumeStepUp(input);
  }

  /** Pending confirmations of client step-up calls (`pending-confirmations.ts`). */
  private readonly confirmations = new ConfirmationVault({
    storage: this.ctx.storage,
    accountUrl: this.env.ACCOUNT_URL,
    consumeStepUp: (input) => this.passkeys.consumeStepUp(input),
  });

  askConfirmation(call: ConfirmationCall) {
    return this.confirmations.ask(call, Date.now());
  }

  confirmationView(id: string, principalId: string) {
    return this.confirmations.read(id, principalId, Date.now());
  }

  confirmConfirmation(input: { id: string; deviceId: string; principalId: string; proof: string | null; hasInvite?: boolean }) {
    return this.confirmations.confirm(input, Date.now());
  }

  settleConfirmation(id: string, result: { ok: boolean; outcome: string | null; answer: ConfirmationAnswer }) {
    return this.confirmations.settle(id, result, Date.now());
  }

  cancelConfirmation(id: string, principalId: string) {
    return this.confirmations.cancel(id, principalId, Date.now());
  }

  /** Tells the Slack user a confirmation the assistant asked for them (`slackDeviceId`) how its confirmed run ended: in
   * the Slack thread it was asked for in, else in their direct messages with the bot; nothing for a confirmation
   * another client asked for, or one still running. */
  async slackConfirmationSettled(id: string): Promise<void> {
    const settled = this.confirmations.settled(id, Date.now());
    const user = settled === null ? null : slackDeviceUser(settled.viaDevice);
    if (settled === null || user === null) return;
    const { view } = settled;
    if (view.state !== 'done' && view.state !== 'failed') return;
    await this.slack.confirmationSettled(id, user.slackUserId, view.state === 'done' ? `Done: ${escaped(view.change)}.` : `${escaped(view.change)} failed: ${escaped(view.outcome ?? 'The change failed')}`);
  }

  passkeySignInOptions(input: unknown) {
    return this.passkeys.signInOptions(passkeySignInOptionsRequestSchema.parse(input));
  }

  passkeySignIn(input: unknown) {
    return this.passkeys.signIn(passkeySignInRequestSchema.parse(input));
  }

  rootPublicKey(): string | null {
    return this.config()?.root_public_key ?? null;
  }
  /** Root-signed account operations (bootstrap, enrollment, recovery, revocation) are rare and stay here. */
  authorizeRoot(header: string | null, target: string): CredentialVaultResult<{ authorized: true }> {
    const config = this.config();
    if (!config) return publicError('VAULT_UNCONFIGURED', 'Vault is not configured');
    const verified = verifyRelayAuthorization({
      header,
      signingPublicKey: config.root_public_key,
      target,
      maxSkewMs: SIGNED_REQUEST_MAX_AGE_MS,
    });
    if (verified.status === 'ok') return { status: 'ok', value: { authorized: true } };
    return verified.error.expired ? publicError(SIGNED_REQUEST_EXPIRED_CODE, SIGNED_REQUEST_EXPIRED_MESSAGE) : publicError('ROOT_UNAUTHORIZED', verified.error.message);
  }

  /** Browser-only account management this vault still owns: invitations, pairing and MCP setup. */
  private authorizeBrowserRequest(input: { header: string | null; target: string; body: Uint8Array; capabilities: DeviceCapability[] }): CredentialVaultResult<{ deviceId: string; principalId: string }> {
    const authorized = this.verifier().authorizeRequest({ ...input, method: 'POST', browserOnly: true, accountScope: true }, Date.now());
    return authorized.status === 'ok' ? { status: 'ok', value: { deviceId: authorized.value.device.deviceId, principalId: authorized.value.principalId } } : { status: 'error', error: authorized.error };
  }

  /** Current tenant-local authority, including issuer revocation and expiration. */
  private currentDeviceGrant(deviceId: string): VerifiedDevice | null {
    const config = this.config();
    if (!config || config.user_id !== this.env.ACCOUNT_ID || config.root_public_key !== this.env.AUTH_PUBLIC_KEY) return null;
    return this.verifier().device(deviceId, Date.now());
  }
  private mcpAccessRevision(): number {
    return this.ctx.storage.sql.exec<{ revision: number }>('SELECT revision FROM mcp_access_revision WHERE id = 1').toArray()[0]?.revision ?? 0;
  }

  private advanceMcpAccessRevision(): void {
    this.ctx.storage.sql.exec('INSERT INTO mcp_access_revision(id, revision) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET revision = revision + 1');
  }

  /** Fills `principal_id` on connections from before it: their client device's author, or the first Owner (the
   * account id), who held every connection then, when no registry names the device. */
  private fillMcpConnectionPrincipals(): void {
    const rows = this.ctx.storage.sql.exec<{ id: string; device_id: string }>('SELECT id, device_id FROM mcp_connections WHERE principal_id IS NULL').toArray();
    if (!rows.length) return;
    const verifier = this.verifier();
    for (const row of rows) {
      const author = verifier.authorPrincipal(row.device_id);
      this.ctx.storage.sql.exec('UPDATE mcp_connections SET principal_id = ? WHERE id = ?', author === row.device_id ? this.env.ACCOUNT_ID : author, row.id);
    }
  }

  /** `principalId`'s own connections (a bot's, for those who manage it): Owners and Admins revoke others' through
   * People (`revokePrincipalCredential`). */
  private mcpAccessView(principalId: string): McpAccessView {
    const rows = this.ctx.storage.sql.exec<{ id: string; label: string; device_id: string; created_at: string; updated_at: string; oauth_json: string | null; kind: McpConnectionKind; client_id: string | null }>(
      'SELECT id, label, device_id, created_at, updated_at, oauth_json, kind, client_id FROM mcp_connections WHERE principal_id = ? ORDER BY created_at, id', principalId,
    ).toArray();
    return {
      revision: this.mcpAccessRevision(), endpoint: new URL('/mcp', this.env.ACCOUNT_URL).href,
      connections: rows.map(row => {
        const record = this.deviceGrant(row.device_id);
        return {
          connectionId: row.id, label: row.label, kind: row.kind, clientId: row.client_id, active: !!this.currentDeviceGrant(row.device_id), deviceId: row.device_id,
          scope: record?.invite.invite.scope ?? null, capabilities: record?.invite.invite.capabilities ?? [],
          expiresAt: record ? deviceGrantExpiresAt(record) : null, createdAt: row.created_at, updatedAt: row.updated_at,
          oauth: mcpConnectionViewSchema.shape.oauth.parse(row.oauth_json === null ? null : JSON.parse(row.oauth_json)), way: this.mcpWay(row.device_id),
        };
      }),
    };
  }

  /** The names of the apps connected as `principalId` that work now. */
  mcpClientNames(principalId: string): string[] {
    return this.mcpAccessView(principalId).connections.filter(({ active }) => active).map(({ label }) => label);
  }

  private async mcpTokenHash(token: string): Promise<string> {
    return credentialProtocolBase64.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))));
  }

  /** An MCP client device: its key is made here, bound to `invite`, and kept only sealed in the vault, as an API key. */
  private async mintMcpClient(invite: SignedDeviceInvite, label: string, vaultKey: string): Promise<{ binding: DeviceBinding; sealedKey: string }> {
    const privateKey = ed25519.utils.randomSecretKey();
    const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(),
      signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(privateKey)),
      label, boundAt: Date.now(), signingPrivateKey: privateKey });
    const key = encodeApiKey({ version: 2, userId: invite.invite.userId, deviceId: binding.deviceId,
      signingPrivateKey: credentialProtocolBase64.encode(privateKey),
      rpcUrl: new URL('/rpc', this.env.ACCOUNT_URL).href, enrollUrl: new URL('/v1/devices/enroll', this.env.ACCOUNT_URL).href });
    return { binding, sealedKey: await sealVaultText(key, credentialProtocolBase64.decode(vaultKey), `mcp:${binding.deviceId}`) };
  }

  /** Enrolls a minted MCP client, its invitation already checked (`mcpClientInviteRefusal`): a `principal`-issued one
   * (a bot's client) is admitted for `principalId`, the bot it must name; a browser's as that browser's person. */
  private enrollMcpClient(invite: SignedDeviceInvite, binding: DeviceBinding, principalId: string): CredentialVaultResult<{ deviceId: string; expiresAt: number | null }> {
    return this.admitDevice({ invite, binding, principalId: invite.issuer.kind === 'principal' ? principalId : null });
  }

  /** Enrolls a minted MCP client and records its connection: a bearer's hash for a token connection, the client for an
   * OAuth one, the client id and secret hash for a client secret. Advances the revision. Run inside a transaction. */
  private recordMcpConnection(input: McpConnectionRecord): CredentialVaultResult<{ connectionId: string }> {
    const enrolled = this.enrollMcpClient(input.invite, input.binding, input.principalId);
    if (enrolled.status === 'error') return enrolled;
    const connectionId = crypto.randomUUID();
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec('INSERT INTO mcp_connections(id, label, device_id, sealed_key, token_hash, created_at, updated_at, oauth_json, principal_id, kind, client_id, secret_hash, way_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      connectionId, input.label, input.binding.deviceId, input.sealedKey, input.tokenHash, now, now, input.oauth, input.principalId, input.kind, input.clientId, input.secretHash, input.way === null ? null : JSON.stringify(input.way));
    this.advanceMcpAccessRevision();
    return { status: 'ok', value: { connectionId } };
  }

  /** The most `principalId` may grant an MCP client, from their account role here and their project roles in the
   * index; null for a principal who is not active. `holder`: a bot's name, which the refusals then name. */
  private async mcpSliceCeiling(principalId: string, holder?: string): Promise<SliceCeiling | null> {
    const accountRole = this.activeRole(principalId);
    const config = this.config();
    if (!accountRole || !config) return null;
    return accountObject(this.env.USER_PROJECTS, config.user_id).sliceCeiling({ principalId, accountRole }, holder);
  }

  /** The bot `botId` when `actor` may connect a client as it now: they manage it (`account.bots`) and it has a sponsor
   * (a blocked bot's sign-ins are refused, `botSignInRefusal`). */
  private botSignInTarget(actor: string, botId: string): CredentialVaultResult<{ name: string }> {
    const bot = this.managedBot(botId, actor);
    if (bot.status === 'error') return bot;
    const blocked = bot.value.sponsor === null ? botSignInRefusal({ name: bot.value.name, sponsor: null }) : null;
    return blocked ? publicError('BOT_BLOCKED', blocked) : { status: 'ok', value: { name: bot.value.name } };
  }

  /** The active, sponsored bots `viewer` manages, each with the most it may grant a client; none for someone who
   * manages no bot. The consent page's "Connect as". */
  private async consentBots(viewer: string): Promise<Array<{ principalId: string; name: string; handle: string; ceiling: SliceCeiling }>> {
    if (whyAccount(this.activeRole(viewer), 'account.bots') !== null) return [];
    const rows = this.ctx.storage.sql.exec<{ principal_id: string; display_name: string | null; handle: string | null }>(
      "SELECT principal_id, display_name, handle FROM principals WHERE kind = 'bot' AND status = 'active' AND sponsor_principal IS NOT NULL ORDER BY display_name, principal_id",
    ).toArray();
    const bots: Array<{ principalId: string; name: string; handle: string; ceiling: SliceCeiling }> = [];
    for (const row of rows) {
      const name = row.display_name ?? row.principal_id;
      const ceiling = await this.mcpSliceCeiling(row.principal_id, name);
      if (ceiling) bots.push({ principalId: row.principal_id, name, handle: row.handle ?? '', ceiling });
    }
    return bots;
  }

  /** Why `invite` cannot make or reissue one of `owner`'s MCP clients, or null: it must be a non-delegating client
   * invitation from the asking browser, within the owner's ceiling. For a bot (`bot`, its name) the invitation is
   * `principal`-issued, naming the bot, with the asking browser as its signer. */
  private async mcpClientInviteRefusal(invite: SignedDeviceInvite, browserDeviceId: string, owner: string, bot: string | null): Promise<McpAccessResult | null> {
    const issuer = this.currentDeviceGrant(browserDeviceId);
    const signedHere = bot === null
      ? invite.issuer.kind === 'device' && invite.issuer.deviceId === issuer?.deviceId
      : invite.issuer.kind === 'principal' && invite.issuer.principalId === owner && invite.issuer.signer.deviceId === issuer?.deviceId;
    if (!issuer?.canDelegate || !signedHere || invite.invite.userId !== this.env.ACCOUNT_ID || invite.invite.kind !== 'client' || invite.invite.canDelegate) {
      return publicError('RPC_FORBIDDEN', bot === null ? 'MCP requires a non-delegating client invitation from this browser' : `A client for ${bot} needs a non-delegating client invitation naming it, signed by this browser`);
    }
    const ceiling = await this.mcpSliceCeiling(owner, bot ?? undefined);
    const refused = ceiling ? mcpGrantRefusal(invite.invite, ceiling) : 'Only an active person can grant an MCP client';
    return refused ? publicError('MCP_SLICE_REFUSED', refused) : null;
  }

  /** Browser-only setup; no signing material is ever returned to the caller. Every change advances one revision, and is
   * refused when the browser read an older one. Creating a connection with a powerful permission spends an
   * `mcp-token.create` step-up naming its invitation; rotating keeps the connection's grant, so it needs none. Editing a
   * slice (`regrant`) reissues the client device under the same connection and revokes the old one; a slice that widens
   * spends an `mcp-client.slice` step-up naming the new invitation, one that narrows needs none (Q-M4).
   *
   * With `principalId` naming a bot the caller manages (TEAMS-DESIGN §10), it reads and changes that bot's sign-ins.
   * `create` then makes a client secret (`kind: 'client-secret'`, a client id and a secret shown once). Creating,
   * widening or rotating a client secret spends a `bot.client-secret` step-up naming the bot; narrowing or revoking
   * needs none (Q-B8). A blocked bot's sign-ins are listed and revoked, never made, edited or rotated. */
  async mcpAccessRequest(input: { operation: McpAccessOperation; header: string | null; stepUp: string | null; target: string; body: Uint8Array }): Promise<McpAccessResult> {
    const raw: unknown = JSON.parse(new TextDecoder().decode(input.body));
    const parsed = input.operation === 'create' ? mcpAccessCreateRequestSchema.safeParse(raw) : input.operation === 'status' ? mcpAccessStatusRequestSchema.safeParse(raw)
      : input.operation === 'regrant' ? mcpAccessRegrantRequestSchema.safeParse(raw) : mcpAccessConnectionRequestSchema.safeParse(raw);
    const config = this.config();
    if (!parsed.success || !config || parsed.data.userId !== config.user_id || config.user_id !== this.env.ACCOUNT_ID || config.root_public_key !== this.env.AUTH_PUBLIC_KEY) {
      return publicError('INVALID_MCP_ACCESS', 'MCP setup belongs to another team or is invalid');
    }
    const authorized = this.authorizeBrowserRequest({ ...input, capabilities: ['devices.manage'] });
    if (authorized.status === 'error') return authorized;
    this.fillMcpConnectionPrincipals();
    const actor = authorized.value.principalId;
    const owner = parsed.data.principalId ?? actor;
    let bot: { name: string; blocked: string | null } | null = null;
    if (owner !== actor) {
      const managed = this.managedBot(owner, actor);
      if (managed.status === 'error') return managed;
      bot = { name: managed.value.name, blocked: managed.value.sponsor === null ? botSignInRefusal({ name: managed.value.name, sponsor: null }) : null };
    }
    const botName = bot?.name ?? null;
    if (input.operation === 'status') {
      const ceiling = await this.mcpSliceCeiling(owner, botName ?? undefined);
      return { status: 'ok', value: { ...this.mcpAccessView(owner), ...(ceiling ? { ceiling } : {}) } };
    }
    // The body passed its operation's schema above; each branch reads it typed.
    const create = input.operation === 'create' ? mcpAccessCreateRequestSchema.parse(raw) : null;
    const regrant = input.operation === 'regrant' ? mcpAccessRegrantRequestSchema.parse(raw) : null;
    const change = create ? null : regrant ?? mcpAccessConnectionRequestSchema.parse(raw);
    const revision = this.mcpAccessRevision();
    const conflict = publicError('MCP_ACCESS_CONFLICT', 'MCP access changed; reload before trying again');
    if (revision !== (create ?? change)?.expectedRevision) return conflict;
    const newToken = () => credentialProtocolBase64.encode(crypto.getRandomValues(new Uint8Array(32))).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
    const blocked = bot?.blocked ? publicError('BOT_BLOCKED', bot.blocked) : null;
    if (create) {
      const { invite, label } = create;
      if (bot && create.kind !== 'client-secret') return publicError('MCP_BOT_CLIENT', `A client connects as ${bot.name} from its own consent page; Settings makes ${bot.name} a client secret`);
      if (!bot && create.kind === 'client-secret') return publicError('MCP_BOT_CLIENT', 'A client secret belongs to a bot: make it on the bot’s sign-ins');
      if (blocked) return blocked;
      const refused = await this.mcpClientInviteRefusal(invite, authorized.value.deviceId, owner, botName);
      if (refused) return refused;
      const { binding, sealedKey } = await this.mintMcpClient(invite, label, config.vault_key);
      const token = bot ? `gscs_${newToken()}` : newToken();
      const tokenHash = await this.mcpTokenHash(token);
      const clientId = bot ? `gsc_${crypto.randomUUID()}` : null;
      // Crypto yields: revalidate authority and revision immediately before the synchronous transaction.
      const revalidated = this.authorizeBrowserRequest({ ...input, capabilities: ['devices.manage'] });
      if (revalidated.status === 'error') return revalidated;
      if (this.mcpAccessRevision() !== revision) return conflict;
      return this.ctx.storage.transactionSync((): McpAccessResult => {
        let confirmedWith: string | null = null;
        if (bot || invite.invite.capabilities.some(capability => MCP_STEP_UP_CAPABILITIES[capability])) {
          const action: StepUpAction = bot ? { purpose: 'bot.client-secret', targets: [owner, invite.invite.inviteId] } : { purpose: 'mcp-token.create', targets: [invite.invite.inviteId] };
          const stepped = this.passkeys.consumeStepUp({ deviceId: authorized.value.deviceId, action, proof: input.stepUp });
          if (stepped.status === 'error') return stepped;
          confirmedWith = stepUpConfirmation(stepped.value);
        }
        const recorded = this.recordMcpConnection({
          invite, binding, sealedKey, label, kind: bot ? 'client-secret' : 'token', tokenHash: bot ? null : tokenHash, oauth: null,
          clientId, secretHash: bot ? tokenHash : null, principalId: owner, way: create.way ?? null,
        });
        if (recorded.status === 'error') return recorded;
        const detail = { connectionId: recorded.value.connectionId, deviceId: binding.deviceId, label, capabilities: [...invite.invite.capabilities] };
        this.audit(bot
          ? { actor, action: 'bot.client-secret.create', subject: owner, detail: { ...detail, clientId, projectIds: sliceProjectIds(invite.invite.scope) }, confirmedWith }
          : { actor, action: 'mcp-token.create', subject: actor, detail, confirmedWith });
        return { status: 'ok', value: { ...this.mcpAccessView(owner), token, connectionId: recorded.value.connectionId } };
      });
    }
    if (!change) return publicError('INVALID_MCP_ACCESS', 'MCP access request is invalid');
    const row = this.ctx.storage.sql.exec<{ id: string; label: string; device_id: string; oauth_json: string | null; kind: McpConnectionKind }>('SELECT id, label, device_id, oauth_json, kind FROM mcp_connections WHERE id = ? AND principal_id = ?', change.connectionId, owner).toArray()[0];
    // Another person's connection reads as missing: Owners and Admins revoke it through People.
    if (!row) return publicError('MCP_NOT_FOUND', 'That MCP connection no longer exists; reload');
    const clientSecret = row.kind === 'client-secret';
    if (regrant) {
      if (blocked) return blocked;
      const current = this.deviceGrant(row.device_id);
      if (!current || !this.currentDeviceGrant(row.device_id)) return publicError('MCP_NOT_ACTIVE', 'This connection\'s grant was revoked or expired: remove it and add a new connection');
      const { invite } = regrant;
      const refused = await this.mcpClientInviteRefusal(invite, authorized.value.deviceId, owner, botName);
      if (refused) return refused;
      const grant = invite.invite;
      // The new grant's expiry counts from when the browser signed it, so the request's own latency is no widening.
      const widened = sliceWidens(
        { scope: current.invite.invite.scope, capabilities: current.invite.invite.capabilities, expiresAt: deviceGrantExpiresAt(current) },
        { scope: grant.scope, capabilities: grant.capabilities, expiresAt: grant.grantTtlMs === null ? null : grant.issuedAt + grant.grantTtlMs },
      );
      const { binding, sealedKey } = await this.mintMcpClient(invite, row.label, config.vault_key);
      const oauth = row.oauth_json === null ? null : await this.mcpAuthorization();
      const revalidated = this.authorizeBrowserRequest({ ...input, capabilities: ['devices.manage'] });
      if (revalidated.status === 'error') return revalidated;
      if (this.mcpAccessRevision() !== revision) return conflict;
      const result = this.ctx.storage.transactionSync((): McpAccessResult => {
        let confirmedWith: string | null = null;
        if (widened) {
          const action: StepUpAction = clientSecret ? { purpose: 'bot.client-secret', targets: [owner, grant.inviteId] } : { purpose: 'mcp-client.slice', targets: [grant.inviteId] };
          const stepped = this.passkeys.consumeStepUp({ deviceId: authorized.value.deviceId, action, proof: input.stepUp });
          if (stepped.status === 'error') return stepped;
          confirmedWith = stepUpConfirmation(stepped.value);
        }
        const enrolled = this.enrollMcpClient(invite, binding, owner);
        if (enrolled.status === 'error') return enrolled;
        this.ctx.storage.sql.exec('UPDATE mcp_connections SET device_id = ?, sealed_key = ?, updated_at = ?, way_json = COALESCE(?, way_json) WHERE id = ?', binding.deviceId, sealedKey, new Date().toISOString(), regrant.way === undefined ? null : JSON.stringify(regrant.way), row.id);
        this.recordDeviceRevocation(row.device_id);
        oauth?.rebind(row.id, deviceGrantExpiresAt({ invite, binding }));
        // A client secret's access tokens act as the connection's current device, so the next one carries this slice;
        // none outlives the new grant.
        const expiresAt = deviceGrantExpiresAt({ invite, binding });
        if (clientSecret && expiresAt !== null) this.ctx.storage.sql.exec("UPDATE mcp_oauth_tokens SET expires_at = MIN(expires_at, ?) WHERE connection_id = ? AND kind = 'access'", expiresAt, row.id);
        this.advanceMcpAccessRevision();
        this.audit({
          actor, action: clientSecret ? 'bot.client-secret.slice' : 'mcp-client.slice', subject: owner, confirmedWith,
          detail: { connectionId: row.id, deviceId: binding.deviceId, previousDeviceId: row.device_id, label: row.label, change: widened ? 'widen' : 'narrow', projectIds: sliceProjectIds(grant.scope), capabilities: [...grant.capabilities] },
        });
        return { status: 'ok', value: this.mcpAccessView(owner) };
      });
      if (result.status === 'ok') await this.env.RELAY.getByName(this.env.RELAY_NAME).serviceRevokeDevice(row.device_id);
      return result;
    }
    if (input.operation === 'rotate') {
      if (row.kind === 'oauth') return publicError('MCP_OAUTH_CONNECTION', 'This connection signs in with OAuth and has no token to rotate: remove it, then connect the client again');
      if (blocked) return blocked;
      if (!this.currentDeviceGrant(row.device_id)) return publicError('MCP_NOT_ACTIVE', 'This connection\'s grant was revoked or expired: disable it and add a new connection');
      const token = clientSecret ? `gscs_${newToken()}` : newToken();
      const tokenHash = await this.mcpTokenHash(token);
      const revalidated = this.authorizeBrowserRequest({ ...input, capabilities: ['devices.manage'] });
      if (revalidated.status === 'error') return revalidated;
      if (this.mcpAccessRevision() !== revision) return conflict;
      return this.ctx.storage.transactionSync((): McpAccessResult => {
        if (clientSecret) {
          // The old secret, and the access tokens it was exchanged for, stop working now.
          const stepped = this.passkeys.consumeStepUp({ deviceId: authorized.value.deviceId, action: { purpose: 'bot.client-secret', targets: [owner, row.id] }, proof: input.stepUp });
          if (stepped.status === 'error') return stepped;
          this.ctx.storage.sql.exec('UPDATE mcp_connections SET secret_hash = ?, updated_at = ? WHERE id = ?', tokenHash, new Date().toISOString(), row.id);
          this.ctx.storage.sql.exec('DELETE FROM mcp_oauth_tokens WHERE connection_id = ?', row.id);
          this.audit({ actor, action: 'bot.client-secret.rotate', subject: owner, detail: { connectionId: row.id, label: row.label }, confirmedWith: stepUpConfirmation(stepped.value) });
        } else {
          this.ctx.storage.sql.exec('UPDATE mcp_connections SET token_hash = ?, updated_at = ? WHERE id = ?', tokenHash, new Date().toISOString(), row.id);
        }
        this.advanceMcpAccessRevision();
        return { status: 'ok', value: { ...this.mcpAccessView(owner), token, connectionId: row.id } };
      });
    }
    const result = this.ctx.storage.transactionSync((): McpAccessResult => {
      this.recordDeviceRevocation(row.device_id);
      this.ctx.storage.sql.exec('DELETE FROM mcp_connections WHERE id = ?', row.id);
      this.ctx.storage.sql.exec('DELETE FROM mcp_oauth_tokens WHERE connection_id = ?', row.id);
      this.advanceMcpAccessRevision();
      if (bot) this.audit({ actor, action: 'bot.signin.revoke', subject: owner, detail: { connectionId: row.id, deviceId: row.device_id, label: row.label, kind: row.kind } });
      return { status: 'ok', value: this.mcpAccessView(owner) };
    });
    if (result.status === 'ok') await this.env.RELAY.getByName(this.env.RELAY_NAME).serviceRevokeDevice(row.device_id);
    return result;
  }

  /** Internal DO RPC only. Authenticate the bearer before decrypting signing material: a token connection's own bearer,
   * or an unexpired OAuth access token of a connection. Tokens are looked up by their SHA-256: they are 256 random bits,
   * so the lookup's timing reveals nothing that helps guess one. */
  async resolveMcpAccess(token: string): Promise<{ key: string; device: VerifiedDevice; way: McpWay | null } | null> {
    const oauth = MCP_OAUTH_ACCESS_TOKEN.test(token);
    if (!oauth && !/^[A-Za-z0-9_-]{43}$/u.test(token)) return null;
    const hash = await this.mcpTokenHash(token);
    const connection = () => (oauth
      ? this.ctx.storage.sql.exec<{ id: string; device_id: string; sealed_key: string }>("SELECT c.id, c.device_id, c.sealed_key FROM mcp_oauth_tokens t JOIN mcp_connections c ON c.id = t.connection_id WHERE t.token_hash = ? AND t.kind = 'access' AND t.expires_at > ?", hash, Date.now())
      : this.ctx.storage.sql.exec<{ id: string; device_id: string; sealed_key: string }>('SELECT id, device_id, sealed_key FROM mcp_connections WHERE token_hash = ?', hash)).toArray()[0];
    const row = connection();
    const config = this.config();
    if (!row || !config || !this.currentDeviceGrant(row.device_id)) return null;
    const key = await openVaultText(row.sealed_key, credentialProtocolBase64.decode(config.vault_key), `mcp:${row.device_id}`);
    // The connection may have been rotated, revoked or removed while its key was opened.
    const device = this.currentDeviceGrant(row.device_id);
    if (connection()?.id !== row.id || !device || device.kind !== 'client') return null;
    return { key, device, way: this.mcpWay(device.deviceId) };
  }

  /** How the connection behind `deviceId` works with GitSpace; null for one from before there was a choice, and for a
   * device that is no MCP connection's. */
  mcpWay(deviceId: string): McpWay | null {
    const kept = this.ctx.storage.sql.exec<{ way_json: string | null }>('SELECT way_json FROM mcp_connections WHERE device_id = ?', deviceId).toArray()[0]?.way_json ?? null;
    return kept === null ? null : mcpWaySchema.parse(JSON.parse(kept));
  }

  /** OAuth for `/mcp` (`mcp-authorization.ts`), loaded on its first use. */
  private mcpAuthorizationServer: Promise<McpAuthorizationVault> | null = null;
  private mcpAuthorization(): Promise<McpAuthorizationVault> {
    this.mcpAuthorizationServer ??= import('./mcp-authorization.js').then(({ McpAuthorizationVault }) => new McpAuthorizationVault({
      storage: this.ctx.storage,
      accountUrl: this.env.ACCOUNT_URL,
      config: () => this.config(),
      currentDevice: (deviceId) => this.currentDeviceGrant(deviceId),
      authorizeBrowser: (input) => this.authorizeBrowserRequest(input),
      audit: (change) => this.audit(change),
      consumeStepUp: (input) => this.passkeys.consumeStepUp(input),
      mintClient: (invite, label, vaultKey) => this.mintMcpClient(invite, label, vaultKey),
      recordConnection: (input) => this.recordMcpConnection(input),
      revokeDevice: (deviceId) => { this.recordDeviceRevocation(deviceId); },
      sliceCeiling: (principalId, holder) => this.mcpSliceCeiling(principalId, holder),
      consentBots: (viewer) => this.consentBots(viewer),
      botSignInTarget: (actor, botId) => this.botSignInTarget(actor, botId),
    }));
    return this.mcpAuthorizationServer;
  }

  /** `POST /oauth/register`: Dynamic Client Registration (RFC 7591), the JSON body as sent. */
  async mcpOAuthRegister(body: string) {
    return (await this.mcpAuthorization()).register(body);
  }

  /** `GET /oauth/authorize`: records an authorization request for the consent page, or answers why not. */
  async mcpOAuthAuthorize(query: Record<string, string>) {
    return (await this.mcpAuthorization()).authorize(query);
  }

  /** `POST /v1/mcp-oauth/consent/(view|decide)` from a signed-in account-wide browser. */
  async mcpOAuthConsent(input: { operation: 'view' | 'decide'; header: string | null; stepUp: string | null; target: string; body: Uint8Array }) {
    return (await this.mcpAuthorization()).consent(input);
  }

  /** `POST /oauth/token`: the form fields and the `Authorization` header (client secret, Basic). */
  async mcpOAuthToken(form: Record<string, string>, authorization: string | null) {
    return (await this.mcpAuthorization()).token(form, authorization);
  }

  browserInvitationRequest(input: { operation: string; header: string | null; stepUp: string | null; target: string; body: Uint8Array }): CredentialVaultResult<BrowserInvitationValue> {
    const config = this.config();
    if (!config || input.body.byteLength > REQUEST_MAX_BYTES) return publicError('INVALID_BROWSER_INVITATION', 'Browser invitation request is invalid');
    const body = JSON.parse(new TextDecoder().decode(input.body));
    const parsed = input.operation === 'create' ? browserInvitationCreateSchema.parse(body) : browserInvitationReferenceSchema.parse(body);
    if (parsed.userId !== config.user_id) return publicError('INVALID_BROWSER_INVITATION', 'Browser invitation belongs to another team');
    const authorized = this.authorizeBrowserRequest({ ...input, capabilities: ['devices.manage'] });
    if (authorized.status === 'error') return authorized;
    if (!this.deviceGrant(authorized.value.deviceId)?.invite.invite.canDelegate) return publicError('RPC_FORBIDDEN', 'Browser may not delegate access');
    const now = Date.now();
    if ('invite' in parsed) {
      const invite = parsed.invite.invite;
      const invalid = this.delegatedInviteRefusal(parsed.invite, authorized.value.deviceId, { ttlMs: BROWSER_INVITATION_TTL_MS, lifetime: 'five minutes', signIns: 1 }, now);
      if (invalid) return invalid;
      // A stolen browser session alone cannot mint another full-access browser: registering the link takes a step-up.
      return this.ctx.storage.transactionSync((): CredentialVaultResult<BrowserInvitationValue> => {
        const stepped = this.passkeys.consumeStepUp({ deviceId: authorized.value.deviceId, action: { purpose: 'browser-invitation.create', targets: [invite.inviteId] }, proof: input.stepUp });
        if (stepped.status === 'error') return stepped;
        this.ctx.storage.sql.exec(
          "INSERT INTO browser_invitations(invite_id, creator_device_id, invite_payload, expires_at, status, principal_id) VALUES (?, ?, ?, ?, 'pending', ?)",
          invite.inviteId, authorized.value.deviceId, credentialProtocolBase64.encode(deviceInvitePayload(invite)), invite.expiresAt, authorized.value.principalId,
        );
        this.audit({ actor: authorized.value.principalId, action: 'browser-invite.create', subject: authorized.value.principalId, detail: { inviteId: invite.inviteId }, confirmedWith: stepUpConfirmation(stepped.value) });
        return { status: 'ok', value: { inviteId: invite.inviteId, expiresAt: invite.expiresAt, status: 'pending', deviceId: null } };
      });
    }
    const invitation = this.browserInvitation(parsed.inviteId, now);
    if (!invitation) return publicError('BROWSER_INVITATION_UNAVAILABLE', 'Browser invitation is unavailable');
    if (input.operation === 'cancel' && invitation.status === 'pending') {
      this.ctx.storage.sql.exec("UPDATE browser_invitations SET status = 'cancelled' WHERE invite_id = ? AND status = 'pending'", invitation.invite_id);
      invitation.status = 'cancelled';
    }
    return { status: 'ok', value: { inviteId: invitation.invite_id, expiresAt: invitation.expires_at, status: invitation.status, deviceId: invitation.device_id } };
  }

  /**
   * Why `signed` cannot be registered as a browser invitation link of the delegating browser `deviceId` (null when it
   * can): it must be that browser's account-wide browser invite for this account, within the browser's capabilities and
   * grant lifetime, living at most `limit.ttlMs` (`limit.lifetime` names it), and never registered or redeemed before.
   * `limit.signIns` more browsers in a line must verify after this one: the one it lets in, and for another person the
   * one their passkey signs in next.
   */
  private delegatedInviteRefusal(signed: SignedDeviceInvite, deviceId: string, limit: { ttlMs: number; lifetime: string; signIns: 1 | 2 }, now: number): CredentialVaultResult<never> | null {
    const config = this.config();
    if (!config) return publicError('VAULT_UNCONFIGURED', 'Vault is not configured');
    const issuer = this.deviceGrant(deviceId);
    if (!issuer?.invite.invite.canDelegate || issuer.invite.invite.kind !== 'browser') return publicError('RPC_FORBIDDEN', 'Browser may not delegate access');
    const invite = signed.invite;
    if (signed.issuer.kind !== 'device' || signed.issuer.deviceId !== deviceId
      || invite.userId !== config.user_id || invite.kind !== 'browser' || invite.scope.kind !== 'user') {
      return publicError('INVALID_DEVICE_INVITE', 'Browser invitation must belong to this team and issuing browser');
    }
    if (delegationDepth(issuer, (id) => this.deviceGrant(id)) + limit.signIns > MAX_DELEGATION_DEPTH) {
      return publicError('SIGN_IN_LINE_FULL', `At most ${MAX_DELEGATION_DEPTH} browsers can be signed in one from another, and this one is ${limit.signIns === 1 ? 'the last, so the link could sign no browser in' : 'too near the end, so a passkey added from the link could never sign in'}. Make it in a browser you signed in earlier, or sign in again with an older passkey or the recovery key and make it there`);
    }
    const parent = verifyDeviceGrantRecord(issuer, credentialProtocolBase64.decode(config.root_public_key), now, (id) => this.deviceGrant(id), 1);
    if (!parent || !verifyDeviceInvite(signed, parent.signingPublicKey)
      || !invite.capabilities.every((capability) => parent.capabilities.includes(capability))) {
      return publicError('INVALID_DEVICE_INVITE', 'Browser invitation is invalid or exceeds its issuer authority');
    }
    if (invite.expiresAt <= now) return publicError('DEVICE_INVITE_EXPIRED', 'Browser invitation has expired');
    if (invite.issuedAt > now + ENROLLMENT_CLOCK_SKEW_MS || invite.expiresAt <= invite.issuedAt
      || invite.expiresAt - invite.issuedAt > limit.ttlMs || invite.expiresAt > now + limit.ttlMs) {
      return publicError('INVALID_DEVICE_INVITE', `Browser invitation lifetime must not exceed ${limit.lifetime}`);
    }
    let ancestor: DeviceGrantRecord | null = issuer;
    let authorityExpiresAt = Infinity;
    while (ancestor) {
      authorityExpiresAt = Math.min(authorityExpiresAt, deviceGrantExpiresAt(ancestor) ?? Infinity);
      ancestor = ancestor.invite.issuer.kind === 'device' ? this.deviceGrant(ancestor.invite.issuer.deviceId) : null;
    }
    if (authorityExpiresAt !== Infinity && (invite.grantTtlMs === null || invite.expiresAt + invite.grantTtlMs > authorityExpiresAt)) {
      return publicError('INVALID_DEVICE_INVITE', 'Browser access may not outlive its issuer authority');
    }
    if (this.ctx.storage.sql.exec('SELECT device_id FROM device_grants WHERE invite_id = ?', invite.inviteId).toArray().length
      || this.browserInvitation(invite.inviteId, now)) {
      return publicError('DEVICE_INVITE_EXISTS', 'Browser invitation was already registered or redeemed');
    }
    return null;
  }

  private browserInvitation(inviteId: string, now: number): BrowserInvitationRow | null {
    this.ctx.storage.sql.exec("UPDATE browser_invitations SET status = 'expired' WHERE invite_id = ? AND status = 'pending' AND expires_at <= ?", inviteId, now);
    return this.ctx.storage.sql.exec<BrowserInvitationRow>('SELECT * FROM browser_invitations WHERE invite_id = ?', inviteId).toArray()[0] ?? null;
  }

  /** No lock: every transition is a conditional write made with no await between its read and write, and a poll that
   * waits on the settings and fleet objects re-reads the pairing before it marks it enrolled. */
  async machinePairingRequest(input: { operation: string; header: string | null; target: string; body: Uint8Array; apiUrl: string }): Promise<CredentialVaultResult<MachinePairingValue>> {
    const config = this.config();
    if (!config || input.body.byteLength > REQUEST_MAX_BYTES) return publicError('INVALID_PAIRING', 'Pairing request is invalid');
    const body = JSON.parse(new TextDecoder().decode(input.body)) as Record<string, unknown>;
    if (body.userId !== config.user_id) return publicError('INVALID_PAIRING', 'Pairing belongs to another team');
    const browserOperation = ['create', 'inspect', 'approve', 'cancel'].includes(input.operation);
    let browserDeviceId: string | undefined;
    let browserPrincipal: string | undefined;
    if (browserOperation) {
      const authorized = this.authorizeBrowserRequest({ ...input, capabilities: PAIRING_CAPABILITIES });
      if (authorized.status === 'error') return authorized;
      browserDeviceId = authorized.value.deviceId;
      browserPrincipal = authorized.value.principalId;
    }
    const now = Date.now();
    if (input.operation === 'create') {
      const issuer = this.deviceGrant(browserDeviceId!)!;
      if (!issuer.invite.invite.canDelegate) return publicError('PAIRING_FORBIDDEN', 'Browser may not delegate machine access');
      // "Mine" pairs the browser's person's own machine; a team machine (also what a request naming neither pairs) is
      // Owners' and Admins'.
      const owner = body.owner === 'mine' ? browserPrincipal! : null;
      const forbidden = owner === null ? whyAccount(this.activeRole(browserPrincipal!), 'account.resources') : null;
      if (forbidden !== null) return publicError('PAIRING_FORBIDDEN', `${forbidden}: Owners and Admins pair team machines`);
      const pairingId = crypto.randomUUID();
      const token = credentialProtocolBase64.encode(crypto.getRandomValues(new Uint8Array(32))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
      const tokenHash = credentialProtocolBase64.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))));
      // The limit check and the insert run with no await between them.
      this.ctx.storage.sql.exec('DELETE FROM machine_pairings WHERE expires_at <= ?', now);
      const count = this.ctx.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM machine_pairings WHERE creator_device_id = ? AND state != 'cancelled'", browserDeviceId!).one().count;
      if (count >= 5) return publicError('PAIRING_LIMIT', 'Too many active pairing sessions');
      const expiresAt = now + MACHINE_PAIRING_TTL_MS;
      this.ctx.storage.sql.exec("INSERT INTO machine_pairings(pairing_id, creator_device_id, token_hash, expires_at, state, owner_principal) VALUES (?, ?, ?, ?, 'created', ?)", pairingId, browserDeviceId!, tokenHash, expiresAt, owner);
      return { status: 'ok', value: { pairingId, token, expiresAt } };
    }
    const pairingId = z.uuid().parse(body.pairingId);
    const row = this.ctx.storage.sql.exec<PairingRow>('SELECT * FROM machine_pairings WHERE pairing_id = ?', pairingId).toArray()[0];
    if (!row || row.expires_at <= now || row.state === 'cancelled') return publicError('PAIRING_UNAVAILABLE', 'Pairing is expired, cancelled or unavailable');
    let machine = row.machine_json ? pairingMachineSchema.parse(JSON.parse(row.machine_json)) : null;
    if (!browserOperation) {
      const header = input.header ? decodeSignedRpcHeader(input.header) : null;
      const claimant = input.operation === 'claim' ? pairingMachineSchema.parse({
        machineId: body.machineId, label: body.label, signingPublicKey: body.signingPublicKey, exchangePublicKey: body.exchangePublicKey,
      }) : machine;
      if (!claimant || !header || header.deviceId !== pairingId) return publicError('PAIRING_UNAUTHORIZED', 'Machine proof is missing');
      let signingPublicKey: Uint8Array;
      try {
        signingPublicKey = credentialProtocolBase64.decode(claimant.signingPublicKey);
        if (signingPublicKey.byteLength !== 32 || credentialProtocolBase64.decode(claimant.exchangePublicKey).byteLength !== 32) throw new Error('Invalid keys');
      } catch {
        return publicError('PAIRING_UNAUTHORIZED', 'Machine keys are invalid');
      }
      if (!verifyRpcSignature(header, { method: 'POST', path: input.target, body: input.body }, signingPublicKey)) return publicError('PAIRING_UNAUTHORIZED', 'Machine proof does not match request');
      if (Math.abs(now - header.timestamp) > SIGNED_REQUEST_MAX_AGE_MS) return publicError(SIGNED_REQUEST_EXPIRED_CODE, SIGNED_REQUEST_EXPIRED_MESSAGE);
      if (input.operation === 'claim') {
        if (machine && row.state !== 'created' && claimant.machineId === machine.machineId && claimant.label === machine.label
          && claimant.signingPublicKey === machine.signingPublicKey && claimant.exchangePublicKey === machine.exchangePublicKey) {
          return { status: 'ok', value: { pairingId, state: row.state } };
        }
        if (row.state !== 'created' || typeof body.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(body.token)) return publicError('PAIRING_USED', 'Pairing token has already been claimed');
        const tokenHash = credentialProtocolBase64.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.token))));
        if (tokenHash !== row.token_hash) return publicError('PAIRING_UNAUTHORIZED', 'Pairing token is invalid');
        if (this.ctx.storage.sql.exec('SELECT machine_id FROM credential_devices WHERE machine_id = ?', claimant.machineId).toArray().length) return publicError('MACHINE_EXISTS', 'Choose a new machine identity');
        const changed = this.ctx.storage.sql.exec("UPDATE machine_pairings SET state = 'claimed', machine_json = ?, token_hash = '' WHERE pairing_id = ? AND state = 'created' AND expires_at > ?", JSON.stringify(claimant), pairingId, Date.now()).rowsWritten;
        return changed === 1 ? { status: 'ok', value: { pairingId, state: 'claimed' } } : publicError('PAIRING_USED', 'Pairing token is expired or already claimed');
      }
    }
    const issuerChain: DeviceGrantRecord[] = [];
    let issuerId: string | null = row.creator_device_id;
    while (issuerId && issuerChain.length < MAX_DELEGATION_DEPTH) {
      const issuer = this.deviceGrant(issuerId);
      if (!issuer || issuerChain.some((record) => record.binding.deviceId === issuerId)) return publicError('PAIRING_FORBIDDEN', 'Browser issuer chain is unavailable');
      issuerChain.push(issuer);
      // A passkey-certified browser's proof needs the browser that enrolled its passkey; its expiry then also bounds the
      // machine grant, which is stricter than verification requires.
      issuerId = deviceGrantDependency(issuer);
    }
    if (issuerId) return publicError('PAIRING_FORBIDDEN', 'Browser issuer chain is too deep');
    const expiresAt = Math.min(row.expires_at + 365 * 24 * 60 * 60_000, ...issuerChain.map((record) => deviceGrantExpiresAt(record) ?? Infinity));
    const grant: CredentialAuthorityGrant | null = machine ? {
      version: 1, userId: config.user_id, machineId: machine.machineId,
      signingPublicKey: machine.signingPublicKey, exchangePublicKey: machine.exchangePublicKey,
      capabilities: ['storage.access', 'space.control', 'credential.access'],
      generation: 1, issuerDeviceId: row.creator_device_id, expiresAt,
    } : null;
    if (input.operation === 'inspect') return { status: 'ok', value: { pairingId, state: row.state, expiresAt: row.expires_at, machine, grant, issuerChain } };
    if (input.operation === 'cancel') {
      if (row.state === 'enrolled') return publicError('PAIRING_USED', 'Machine is enrolled; revoke it from the fleet');
      if (machine && row.state === 'approved') this.removeManagedDevice(machine.machineId);
      this.ctx.storage.sql.exec("UPDATE machine_pairings SET state = 'cancelled', token_hash = '' WHERE pairing_id = ?", pairingId);
      return { status: 'ok', value: { pairingId, state: 'cancelled' } };
    }
    if (input.operation === 'approve') {
      if (row.state !== 'claimed' || !grant) return publicError('PAIRING_NOT_CLAIMED', 'Pairing must be claimed before approval');
      const signed = signedCredentialAuthorityGrantSchema.parse(body.grant);
      if (credentialProtocolBase64.encode(credentialAuthorityGrantPayload(signed.grant)) !== credentialProtocolBase64.encode(credentialAuthorityGrantPayload(grant))) return publicError('PAIRING_GRANT_MISMATCH', 'Approval does not match the claimed machine');
      return this.ctx.storage.transactionSync(() => {
        const registered = this.registerDevice(signed);
        if (registered.status === 'error') return registered;
        this.ctx.storage.sql.exec("UPDATE machine_pairings SET state = 'approved', grant_json = ? WHERE pairing_id = ? AND state = 'claimed'", JSON.stringify(signed), pairingId);
        return { status: 'ok', value: { pairingId, state: 'approved' } };
      });
    }
    if (input.operation !== 'poll' || !machine) return publicError('INVALID_PAIRING', 'Unknown pairing operation');
    if (row.state === 'claimed') return { status: 'ok', value: { state: 'pending' } };
    if ((row.state !== 'approved' && row.state !== 'enrolled') || !row.grant_json) return publicError('PAIRING_UNAVAILABLE', 'Pairing is not approved');
    const signed = signedCredentialAuthorityGrantSchema.parse(JSON.parse(row.grant_json));
    const authorized = this.verifier().authorizeRelayGrant(signed, 'space.control', Date.now());
    if (authorized.status === 'error') return { status: 'error', error: authorized.error };
    const handle = (await accountObject(this.env.ACCOUNT_STATE, 'account').get(config.user_id))?.handle;
    if (!handle) return publicError('ACCOUNT_UNPROVISIONED', 'This team is not provisioned');
    const relayUrl = relayUrlOf(domainsFromSettings(this.env), handle);
    if (row.state === 'approved') await accountObject(this.env.FLEET_CATALOG, config.user_id).putMachine({
      id: machine.machineId, label: machine.label, state: 'offline', rpcEndpoint: `${relayUrl}/tunnel/${encodeURIComponent(machine.machineId)}/rpc`,
      kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: signed.grant.generation, operationId: null, error: null,
      ...(row.owner_principal === null ? {} : { owner: row.owner_principal }),
    });
    // Retrieval is retryable for the same proof-bound grant until the original
    // short expiry; a lost HTTP response never strands a newly enrolled CLI.
    // The pairing may have been cancelled while this poll waited on the settings and fleet objects.
    const latest = this.ctx.storage.sql.exec<PairingRow>('SELECT * FROM machine_pairings WHERE pairing_id = ?', pairingId).toArray()[0];
    if (!latest || latest.expires_at <= Date.now()) return publicError('PAIRING_UNAVAILABLE', 'Pairing has expired');
    if (latest.state !== 'approved' && latest.state !== 'enrolled') return publicError('PAIRING_UNAVAILABLE', 'Pairing was cancelled; start a new pairing from the browser');
    this.ctx.storage.sql.exec("UPDATE machine_pairings SET state = 'enrolled' WHERE pairing_id = ? AND state = 'approved'", pairingId);
    return { status: 'ok', value: {
      state: 'enrolled', userId: config.user_id, handle, accountUrl: accountUrl(domainsFromSettings(this.env), handle), relayUrl,
      apiUrl: input.apiUrl, rootPublicKey: config.root_public_key, machineId: machine.machineId, grant: signed,
    } };
  }
  removeManagedDevice(machineId: string): void {
    this.ctx.storage.sql.exec("UPDATE credential_devices SET capabilities_json = '[]', updated_at = ? WHERE machine_id = ?", new Date().toISOString(), machineId);
    this.deviceCredentialsChanged();
  }

  /**
   * Redeem a signed invite with a device binding. Delegated browser invites
   * must also be pending in this vault. Passkey-signed invites enroll only
   * through passkey sign-in (`passkeySignIn`), which checks the passkey is
   * still enrolled and that this vault issued the invite. A browser no longer
   * mints API clients (TEAMS-DESIGN §10): its `client` invites enroll only as
   * an MCP client or a bot's sign-in (`enrollMcpClient`).
   */
  enrollDevice(input: { invite: SignedDeviceInvite; binding: DeviceBinding }): CredentialVaultResult<{ deviceId: string; expiresAt: number | null }> {
    if (input.invite.issuer.kind === 'passkey') return publicError('PASSKEY_SIGN_IN_REQUIRED', 'Passkey invites enroll through passkey sign-in');
    if (input.invite.issuer.kind === 'device' && input.invite.invite.kind === 'client') return publicError('API_CLIENTS_ENDED', API_CLIENTS_ENDED);
    return this.admitDevice({ ...input, principalId: null });
  }

  /** Records a verified device grant. First bind wins; registering the device and consuming its browser invitation
   * commit together. The vault never signs anything here; it records what the issuer and device signed. `principalId`
   * is the principal a passkey-signed invite acts for, or the bot a `principal`-issued invite names; a browser
   * invitation names its own. A device admitted for a principal other than the owner gets its `device_principal` row.
   * A `principal`-issued invite (a bot's client, TEAMS-DESIGN §10) is admitted only for that bot, active and sponsored,
   * and only when its signer is a current browser of someone who manages bots (`account.bots`) now. */
  private admitDevice(input: { invite: SignedDeviceInvite; binding: DeviceBinding; principalId: string | null }): CredentialVaultResult<{ deviceId: string; expiresAt: number | null }> {
    const config = this.config();
    if (!config) return publicError('VAULT_UNCONFIGURED', 'Vault is not configured');
    const invite = input.invite.invite;
    const now = Date.now();
    if (invite.userId !== config.user_id) return publicError('INVALID_DEVICE_INVITE', 'Device invite is invalid');
    if (invite.expiresAt <= now) return publicError('DEVICE_INVITE_EXPIRED', 'Device invite has expired');
    if (!verifyDeviceBinding(input.binding) || input.binding.inviteId !== invite.inviteId) return publicError('INVALID_DEVICE_BINDING', 'Device binding is invalid');
    if (Math.abs(input.binding.boundAt - now) > ENROLLMENT_CLOCK_SKEW_MS) return publicError('INVALID_DEVICE_BINDING', 'Device binding clock is out of range');
    const record: DeviceGrantRecord = { invite: input.invite, binding: input.binding, generation: 1, revokedAt: null };
    // The whole chain is checked here exactly as machines check it later: root
    // signature, or a delegating issuer that is itself valid and holds what it hands out.
    const rootPublicKey = credentialProtocolBase64.decode(config.root_public_key);
    // A device revoked by its person's removal vouches only for what it issued before then (`issuerVouching`), never
    // for a device enrolling now, whatever binding time that device claims.
    if (input.invite.issuer.kind === 'device' && this.deviceGrant(input.invite.issuer.deviceId)?.revokedAt !== null) return publicError('INVALID_DEVICE_INVITE', 'Device invite is invalid or its issuer cannot delegate it');
    if (input.invite.issuer.kind === 'principal') {
      const { principalId, signer } = input.invite.issuer;
      const bot = this.ctx.storage.sql.exec<{ sponsor_principal: string | null }>("SELECT sponsor_principal FROM principals WHERE principal_id = ? AND kind = 'bot' AND status = 'active'", principalId).toArray()[0];
      const signerRecord = this.deviceGrant(signer.deviceId);
      if (principalId !== input.principalId || !bot?.sponsor_principal || !signerRecord || signerRecord.revokedAt !== null
        || whyAccount(this.activeRole(this.verifier().authorPrincipal(signer.deviceId)), 'account.bots') !== null) {
        return publicError('INVALID_DEVICE_INVITE', 'A bot’s client must be signed by a current browser of an Owner or Admin, for an active bot with a sponsor');
      }
    }
    if (!verifyDeviceGrantRecord(record, rootPublicKey, now, (deviceId) => this.deviceGrant(deviceId))) return publicError('INVALID_DEVICE_INVITE', 'Device invite is invalid or its issuer cannot delegate it');
    const invitation = this.browserInvitation(invite.inviteId, now);
    if (invite.kind === 'browser' && input.invite.issuer.kind === 'device' && !invitation) {
      return publicError('BROWSER_INVITATION_UNREGISTERED', 'Browser invitation is not registered');
    }
    if (invitation) {
      if (input.invite.issuer.kind !== 'device' || invitation.creator_device_id !== input.invite.issuer.deviceId
        || invitation.invite_payload !== credentialProtocolBase64.encode(deviceInvitePayload(invite))) {
        return publicError('INVALID_DEVICE_INVITE', 'Browser invitation does not match its registration');
      }
      if (invitation.status === 'cancelled') return publicError('DEVICE_INVITE_CANCELLED', 'Browser invitation was cancelled');
      if (invitation.status === 'expired') return publicError('DEVICE_INVITE_EXPIRED', 'Browser invitation has expired');
      if (invitation.status === 'redeemed') return publicError('DEVICE_INVITE_USED', 'Browser invitation was already redeemed');
    }
    try {
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          'INSERT INTO device_grants(device_id, invite_id, kind, record_json, generation, revoked_at, updated_at) VALUES (?, ?, ?, ?, 1, NULL, ?)',
          input.binding.deviceId, invite.inviteId, invite.kind, JSON.stringify(record), new Date(now).toISOString(),
        );
        if (invitation) this.ctx.storage.sql.exec("UPDATE browser_invitations SET status = 'redeemed', device_id = ? WHERE invite_id = ? AND status = 'pending'", input.binding.deviceId, invite.inviteId);
        const principalId = (invitation ? invitation.principal_id : input.principalId) ?? config.user_id;
        if (principalId !== config.user_id) this.ctx.storage.sql.exec('INSERT INTO device_principal(device_id, principal_id) VALUES (?, ?)', input.binding.deviceId, principalId);
        // Only a team invitation admits an invited principal: redeeming it makes them a person of the account.
        this.ctx.storage.sql.exec("UPDATE principals SET status = 'active', role_since = ? WHERE principal_id = ? AND status = 'invited'", now, principalId);
        if (invitation) {
          // A browser that joins by a sign-in link is the act of the Owner who made it.
          const maker = this.ctx.storage.sql.exec<{ created_by: string }>('SELECT created_by FROM sign_in_links WHERE invite_id = ?', invite.inviteId).toArray()[0]?.created_by ?? null;
          this.audit({ actor: maker ?? principalId, action: 'device.join', subject: principalId, detail: { inviteId: invite.inviteId, deviceId: input.binding.deviceId, label: input.binding.label, ...(maker === null ? {} : { signInLink: invite.inviteId }) } });
          if (maker !== null) this.leaveSignInLinkNotices(maker, principalId, input.binding.label);
        }
      });
    } catch {
      return publicError('DEVICE_INVITE_USED', 'Device invite was already redeemed');
    }
    this.deviceCredentialsChanged();
    return { status: 'ok', value: { deviceId: input.binding.deviceId, expiresAt: deviceGrantExpiresAt(record) } };
  }
  private deviceGrant(deviceId: string): DeviceGrantRecord | null {
    const row = this.ctx.storage.sql.exec<{ record_json: string; generation: number; revoked_at: number | null; revoked_by_removal: number | null }>(
      'SELECT record_json, generation, revoked_at, revoked_by_removal FROM device_grants WHERE device_id = ?', deviceId,
    ).toArray()[0];
    return row ? { ...(JSON.parse(row.record_json) as DeviceGrantRecord), generation: row.generation, revokedAt: row.revoked_at, ...(row.revoked_by_removal ? { revokedByRemoval: true } : {}) } : null;
  }
  listDeviceGrants(): DeviceGrantRecord[] {
    return this.ctx.storage.sql.exec<{ record_json: string; generation: number; revoked_at: number | null; revoked_by_removal: number | null }>(
      'SELECT record_json, generation, revoked_at, revoked_by_removal FROM device_grants ORDER BY updated_at',
    ).toArray().map((row) => ({ ...(JSON.parse(row.record_json) as DeviceGrantRecord), generation: row.generation, revokedAt: row.revoked_at, ...(row.revoked_by_removal ? { revokedByRemoval: true } : {}) }));
  }
  /** Revokes `deviceId`'s grant. `actor`: the principal who asked, audited as `device.revoke` when the grant was live;
   * absent when the caller audits the revocation itself (a removal, a credential revoke). `removal`: its person was
   * removed, so it still vouches for what it issued to others before now (`issuerVouching`); any other revocation ends
   * every grant issued through it. */
  async revokeDeviceGrant(deviceId: string, actor?: string, removal = false): Promise<CredentialVaultResult<{ deviceId: string; revokedAt: number }>> {
    // Machines paired through this browser lose their credential with it, unless a removal revokes it
    // (`issuerVouching`): detach them like any revoked machine.
    const paired = this.pairedMachines();
    const result = this.ctx.storage.transactionSync(() => {
      const before = this.deviceGrant(deviceId);
      const holder = this.verifier().authorPrincipal(deviceId);
      const revoked = this.recordDeviceRevocation(deviceId, removal);
      if (revoked.status === 'ok' && actor !== undefined && before?.revokedAt === null) {
        this.audit({ actor, action: 'device.revoke', subject: holder, detail: { deviceId, label: before.binding.label } });
      }
      return revoked;
    });
    if (result.status === 'error') return result;
    await this.endRevokedDevices([deviceId], paired, actor ?? SYSTEM_ACTOR);
    return result;
  }
  /** The machines paired through a browser whose credential is valid now. */
  private pairedMachines(): string[] {
    const verifier = this.verifier(), now = Date.now();
    return this.ctx.storage.sql.exec<{ machine_id: string }>('SELECT machine_id FROM credential_devices WHERE grant_json IS NOT NULL').toArray()
      .map((row) => row.machine_id).filter((machineId) => verifier.machine(machineId, now) !== null);
  }
  /** After `by` revoked `deviceIds`: their live service sessions end, and of `paired`, the machines whose credential was
   * valid before, those that lost it with them are detached. */
  private async endRevokedDevices(deviceIds: readonly string[], paired: readonly string[], by: string): Promise<void> {
    const relay = this.env.RELAY.getByName(this.env.RELAY_NAME);
    const ended = await Promise.allSettled(deviceIds.map((deviceId) => relay.serviceRevokeDevice(deviceId)));
    for (const machineId of paired) {
      if (this.verifier().machine(machineId, Date.now())) continue;
      // The revocation stands either way: the catalog's sweep of every workspace releases what this left.
      await releaseMachineAttachments(this.env, this.env.ACCOUNT_ID, machineId, 'machine-revoked').catch(async (error: unknown) => {
        console.error(JSON.stringify({ event: 'revoked_machine_release_failed', machineId, message: error instanceof Error ? error.message : String(error) }));
        await accountObject(this.env.FLEET_CATALOG, this.env.ACCOUNT_ID).sweepLostMachine(machineId, 'machine-revoked');
      });
    }
    // The legacy API clients' Needs-you row goes with the last of them.
    if (!this.legacyApiClientIds().length) this.resolveAttention({ subjectKey: API_CLIENTS_ATTENTION, by, resolution: 'none left' });
    for (const outcome of ended) if (outcome.status === 'rejected') throw outcome.reason;
  }
  private recordDeviceRevocation(deviceId: string, removal = false): CredentialVaultResult<{ deviceId: string; revokedAt: number }> {
    const revokedAt = Date.now();
    const row = this.ctx.storage.sql.exec<{ revoked_at: number | null }>('SELECT revoked_at FROM device_grants WHERE device_id = ?', deviceId).toArray()[0];
    if (!row) return publicError('DEVICE_NOT_FOUND', 'Device is not enrolled');
    if (row.revoked_at !== null) return { status: 'ok', value: { deviceId, revokedAt: row.revoked_at } };
    this.ctx.storage.sql.exec(
      'UPDATE device_grants SET revoked_at = ?, revoked_by_removal = ?, generation = generation + 1, updated_at = ? WHERE device_id = ?',
      revokedAt, removal ? 1 : null, new Date(revokedAt).toISOString(), deviceId,
    );
    this.deviceCredentialsChanged();
    return { status: 'ok', value: { deviceId, revokedAt } };
  }

  providerSecretMetadata(provider: 'composio'): { configured: boolean; revision: number; updatedAt: string | null } {
    const row = this.providerSecretRow(provider);
    return { configured: row !== undefined, revision: row?.revision ?? 0, updatedAt: row?.updated_at ?? null };
  }

  async putProviderSecret(provider: 'composio', value: string): Promise<{ configured: true; revision: number; updatedAt: string }> {
    const config = this.config();
    const normalized = value.trim();
    if (!config || normalized.length < 16 || normalized.length > 8_192) throw new Error('Provider credential is invalid');
    const revision = (this.providerSecretRow(provider)?.revision ?? 0) + 1;
    const updatedAt = new Date().toISOString();
    const sealed = await sealVaultText(normalized, credentialProtocolBase64.decode(config.vault_key), `provider:${provider}\n${revision}`);
    this.ctx.storage.sql.exec(`
      INSERT INTO provider_secrets(provider, sealed_json, revision, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(provider) DO UPDATE SET sealed_json=excluded.sealed_json,revision=excluded.revision,updated_at=excluded.updated_at
    `, provider, sealed, revision, updatedAt);
    return { configured: true, revision, updatedAt };
  }

  async getProviderSecret(provider: 'composio'): Promise<string | null> {
    const config = this.config();
    const row = this.providerSecretRow(provider);
    if (!config || !row) return null;
    return openVaultText(row.sealed_json, credentialProtocolBase64.decode(config.vault_key), `provider:${provider}\n${row.revision}`);
  }

  deleteProviderSecret(provider: 'composio'): { deleted: boolean } {
    return { deleted: this.ctx.storage.sql.exec('DELETE FROM provider_secrets WHERE provider = ?', provider).rowsWritten === 1 };
  }

  /** Secure input (`secure-input.ts`): records a request a workspace's agent made. Requests that ended more than a
   * day ago are dropped. */
  secureInputRecord(record: Omit<SecureInputRecord, 'state'>): void {
    this.ctx.storage.sql.exec('DELETE FROM secure_input_requests WHERE expires_at < ?', Date.now() - 86_400_000);
    this.ctx.storage.sql.exec(
      'INSERT INTO secure_input_requests(id, project_id, workspace_id, conversation_id, question_id, record_json, expires_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      record.id, record.projectId, record.workspaceId, record.conversationId, record.questionId, JSON.stringify(record.request), Date.parse(record.request.expiresAt), 'open',
    );
  }

  /** A run's prompt request (`script-prompts.ts`), kept beside the secure-input requests with the same expiry and single
   * use; its question is `script-prompt:<run>:<step>` and it has no conversation. */
  scriptPromptRecord(record: Omit<ScriptPromptInputRecord, 'state'>): void {
    this.ctx.storage.sql.exec('DELETE FROM secure_input_requests WHERE expires_at < ?', Date.now() - 86_400_000);
    this.ctx.storage.sql.exec(
      "INSERT INTO secure_input_requests(id, project_id, workspace_id, conversation_id, question_id, record_json, expires_at, state) VALUES (?, ?, ?, '', ?, ?, ?, 'open')",
      record.id, record.projectId, record.workspaceId, `script-prompt:${record.prompt.runId}:${record.prompt.step}`, JSON.stringify(record.prompt), Date.parse(record.prompt.expiresAt),
    );
  }

  /** A secure-input request by its id, or null (also for a run's prompt request, `scriptPromptRequest`). */
  secureInputRequest(id: string): SecureInputRecord | null {
    const row = this.ctx.storage.sql.exec<{ project_id: string; workspace_id: string; conversation_id: string; question_id: string; record_json: string; state: string }>(
      'SELECT project_id, workspace_id, conversation_id, question_id, record_json, state FROM secure_input_requests WHERE id = ?', id,
    ).toArray()[0];
    if (!row || row.question_id.startsWith('script-prompt:')) return null;
    return { id, projectId: row.project_id, workspaceId: row.workspace_id, conversationId: row.conversation_id, questionId: row.question_id, request: RuntimeSecureInputQuestionSchema.parse(JSON.parse(row.record_json)), state: row.state === 'used' ? 'used' : 'open' };
  }

  /** A run's prompt request by its id, or null. */
  scriptPromptRequest(id: string): ScriptPromptInputRecord | null {
    const row = this.ctx.storage.sql.exec<{ project_id: string; workspace_id: string; question_id: string; record_json: string; state: string }>(
      'SELECT project_id, workspace_id, question_id, record_json, state FROM secure_input_requests WHERE id = ?', id,
    ).toArray()[0];
    if (!row?.question_id.startsWith('script-prompt:')) return null;
    return { id, projectId: row.project_id, workspaceId: row.workspace_id, prompt: RuntimeScriptPromptRequestSchema.parse(JSON.parse(row.record_json)), state: row.state === 'used' ? 'used' : 'open' };
  }

  /** Takes request `id` (a secure-input or prompt request) for its one answer: while open and unexpired at `now` it
   * becomes used, by `deviceId`; otherwise why it takes none. Single use: a second claim is refused. */
  secureInputClaim(id: string, deviceId: string, now = Date.now()): { claimed: true } | { refused: 'unknown' | 'expired' | 'used' } {
    const row = this.ctx.storage.sql.exec<{ state: string }>('SELECT state FROM secure_input_requests WHERE id = ?', id).toArray()[0];
    if (!row) return { refused: 'unknown' };
    const taken = this.ctx.storage.sql.exec("UPDATE secure_input_requests SET state = 'used', device_id = ?, used_at = ? WHERE id = ? AND state = 'open' AND expires_at > ?", deviceId, new Date(now).toISOString(), id, now).rowsWritten === 1;
    if (taken) return { claimed: true };
    return { refused: row.state === 'used' ? 'used' : 'expired' };
  }

  // Saved site logins live in the account's secrets (`ProjectSecretsDO`) as the owner's own secrets; `site_credentials`
  // is a read-only rollback copy for one release. These three keep a worker of the previous release working through
  // the deploy, reading and writing the account owner's logins there.

  /** The account owner's saved logins for `origin` and `kind`, newest first. */
  async siteCredentials(origin: string, kind: string): Promise<{ credentialId: string; savedAt: string }[]> {
    const config = this.config();
    if (!config) return [];
    return acrossRelease(() => accountObject(this.env.PROJECT_SECRETS, config.user_id).siteLogins(config.user_id, origin, kind));
  }

  /** Saves a value typed on the secure-input page as the account owner's login for `origin` and `kind`, audited. */
  async saveSiteCredential(input: { origin: string; kind: string; value: string; deviceId: string; principalId: string; requestId: string; projectId: string; workspaceId: string; confirmedWith: string | null }): Promise<string> {
    const config = this.config();
    if (!config) throw new Error('This team has no credential vault');
    const id = await acrossRelease(() => accountObject(this.env.PROJECT_SECRETS, config.user_id).saveSiteLogin({ owner: config.user_id, origin: input.origin, kind: input.kind, value: input.value }));
    this.auditSiteCredential({ event: 'saved', origin: input.origin, requestId: input.requestId, credentialId: id, deviceId: input.deviceId, principalId: input.principalId, projectId: input.projectId, workspaceId: input.workspaceId, confirmedWith: input.confirmedWith, detail: null });
    return id;
  }

  /** The account owner's saved login, only for the `origin` and `kind` it was saved for; null otherwise. */
  async openSiteCredential(credentialId: string, origin: string, kind: string): Promise<string | null> {
    const config = this.config();
    if (!config) return null;
    return acrossRelease(() => accountObject(this.env.PROJECT_SECRETS, config.user_id).openSiteLogin({ owner: config.user_id, credentialId, origin, kind }));
  }

  /** Every login saved in `site_credentials` with its value, for the account's secrets to take in once
   * (`ProjectSecretsDO.moveToSecrets`). */
  async siteCredentialsToMove(): Promise<{ id: string; origin: string; kind: string; value: string; createdAt: string }[]> {
    const config = this.config();
    if (!config) return [];
    const key = credentialProtocolBase64.decode(config.vault_key);
    const rows = this.ctx.storage.sql.exec<{ id: string; owner: string; origin: string; kind: string; sealed_value: string; created_at: string }>('SELECT id, owner, origin, kind, sealed_value, created_at FROM site_credentials ORDER BY created_at, id').toArray();
    return Promise.all(rows.map(async (row) => ({
      id: row.id, origin: row.origin, kind: row.kind, createdAt: row.created_at,
      value: await openVaultText(row.sealed_value, key, JSON.stringify(['site-credential/v1', row.id, row.owner, row.origin, row.kind])),
    })));
  }

  /** Every secure fill, refusal, decline and save, by request, origin, device, principal and workspace; never the value.
   * A fill or a save also writes a `site-credential.use` row to the account's audit log, best effort (Q-A6): a row that
   * cannot be written is logged and the fill or save stands. */
  auditSiteCredential(entry: { event: 'filled' | 'refused' | 'declined' | 'saved'; origin: string; requestId: string; credentialId: string | null; deviceId: string; principalId: string; projectId: string; workspaceId: string; confirmedWith: string | null; detail: string | null }): void {
    this.ctx.storage.sql.exec('INSERT INTO site_credential_audit(at, event, origin, request_id, credential_id, device_id, principal_id, project_id, workspace_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      new Date().toISOString(), entry.event, entry.origin, entry.requestId, entry.credentialId, entry.deviceId, entry.principalId, entry.projectId, entry.workspaceId, entry.detail);
    if (entry.event !== 'filled' && entry.event !== 'saved') return;
    try {
      this.appendAccountAudit({
        actor: entry.principalId, action: 'site-credential.use', subject: null, viaDevice: entry.deviceId, projectId: entry.projectId, workspaceId: entry.workspaceId, confirmedWith: entry.confirmedWith,
        detail: { event: entry.event, origin: entry.origin, requestId: entry.requestId, credentialId: entry.credentialId },
      });
    } catch (error) {
      console.error(JSON.stringify({ event: 'audit_append_failed', action: 'site-credential.use', requestId: entry.requestId, message: error instanceof Error ? error.message : String(error) }));
    }
  }

  /** The newest audit entries, for the account's own review and tests. `principalId` is null on rows written before it was recorded. */
  siteCredentialAudit(limit = 100): { at: string; event: string; origin: string; requestId: string; credentialId: string | null; deviceId: string; principalId: string | null; projectId: string; workspaceId: string; detail: string | null }[] {
    return this.ctx.storage.sql.exec<{ at: string; event: string; origin: string; request_id: string; credential_id: string | null; device_id: string; principal_id: string | null; project_id: string; workspace_id: string; detail: string | null }>(
      'SELECT at, event, origin, request_id, credential_id, device_id, principal_id, project_id, workspace_id, detail FROM site_credential_audit ORDER BY id DESC LIMIT ?', limit,
    ).toArray().map(row => ({ at: row.at, event: row.event, origin: row.origin, requestId: row.request_id, credentialId: row.credential_id, deviceId: row.device_id, principalId: row.principal_id, projectId: row.project_id, workspaceId: row.workspace_id, detail: row.detail }));
  }

  /** One custom MCP connection's OAuth state (client registration, tokens, discovery) as JSON, sealed per revision. */
  async getMcpOAuth(connectionId: string): Promise<string | null> {
    const config = this.config();
    const row = this.mcpOAuthRow(connectionId);
    if (!config || !row) return null;
    return openVaultText(row.sealed_json, credentialProtocolBase64.decode(config.vault_key), `mcp-oauth:${connectionId}\n${row.revision}`);
  }

  async putMcpOAuth(connectionId: string, json: string): Promise<void> {
    const config = this.config();
    if (!config) throw new Error('This team has no credential vault');
    const revision = (this.mcpOAuthRow(connectionId)?.revision ?? 0) + 1;
    const sealed = await sealVaultText(json, credentialProtocolBase64.decode(config.vault_key), `mcp-oauth:${connectionId}\n${revision}`);
    this.ctx.storage.sql.exec(`
      INSERT INTO mcp_oauth(connection_id, sealed_json, revision, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(connection_id) DO UPDATE SET sealed_json=excluded.sealed_json,revision=excluded.revision,updated_at=excluded.updated_at
    `, connectionId, sealed, revision, new Date().toISOString());
  }

  /** Forgets the connection's OAuth state and any sign-in in progress for it. */
  deleteMcpOAuth(connectionId: string): void {
    this.ctx.storage.sql.exec('DELETE FROM mcp_oauth WHERE connection_id = ?', connectionId);
    this.ctx.storage.sql.exec('DELETE FROM mcp_oauth_pending WHERE connection_id = ?', connectionId);
  }

  /** Records the `state` of a sign-in the browser was sent to; it replaces the connection's earlier one. */
  beginMcpOAuth(connectionId: string, state: string, expiresAt: number): void {
    this.ctx.storage.sql.exec('DELETE FROM mcp_oauth_pending WHERE connection_id = ? OR expires_at < ?', connectionId, Date.now());
    this.ctx.storage.sql.exec('INSERT INTO mcp_oauth_pending(state, connection_id, expires_at) VALUES (?, ?, ?)', state, connectionId, expiresAt);
  }

  /** The connection a callback's `state` belongs to, once; null when it is unknown or expired. */
  consumeMcpOAuth(state: string): string | null {
    const row = this.ctx.storage.sql.exec<{ connection_id: string; expires_at: number }>('SELECT connection_id, expires_at FROM mcp_oauth_pending WHERE state = ?', state).toArray()[0];
    this.ctx.storage.sql.exec('DELETE FROM mcp_oauth_pending WHERE state = ?', state);
    return row && row.expires_at > Date.now() ? row.connection_id : null;
  }

  /** The Slack app's state; an install made before GitSpace stored its scopes reads them first (a Slack refusal is
   * logged, and the state says the scopes are not read). */
  async slackState() {
    if (this.slack.state().app?.installation?.scopes === null) {
      await this.slack.readInstall().catch((error: unknown) => console.error(JSON.stringify({ event: 'slack_scopes_unread', message: error instanceof Error ? error.message : String(error) })));
    }
    return this.slack.state();
  }
  setSlackCredentials(principalId: string, input: unknown) { return this.slack.setCredentials(principalId, input); }
  startSlackInstall(principalId: string) { return this.slack.startInstall(principalId); }
  completeSlackInstall(code: string, state: string) { return this.slack.completeInstall(code, state); }
  disconnectSlack() { return this.slack.disconnect(); }
  setSlackChannel(principalId: string, input: unknown) { return this.slack.setChannel(principalId, input); }
  removeSlackChannel(channelId: string) { return this.slack.removeChannel(channelId); }
  setSlackAssistantView(principalId: string, input: unknown) { return this.slack.setAssistantView(principalId, input); }
  setSlackAssistantModel(input: unknown) {
    this.slack.setAssistantModel(input);
    this.takeSlackAssistantModel();
    this.syncSlackAssistantModel();
    return this.slack.state();
  }
  /** Posts to the Slack channels subscribed to the post's project and kind; how many took it. */
  slackPost(post: SlackPost) { return this.slack.post(post); }
  slackUpdateChannels(projectId: string) { return this.slack.updateChannels(projectId); }
  slackPostUpdate(input: { projectId: string; workspaceId: string | null; workspaceName: string; text: string; channel?: string; threadTs?: string }) { return this.slack.postUpdate(input); }
  /** Whether a delivery to `/slack/events` carries the app's signature, sent within five minutes. */
  verifySlackEvent(body: Uint8Array<ArrayBuffer>, timestamp: string, signature: string) { return this.slack.verifyEvent(body, timestamp, signature); }
  /** Who a Slack user who mentioned the bot is in GitSpace, or the one-time link to offer them. */
  slackAsker(teamId: string, slackUserId: string) { return this.slack.asker(teamId, slackUserId); }
  /** The active person who linked Slack user `slackUserId` to themselves, with their account role; null for an email match. */
  slackLinkedPerson(teamId: string, slackUserId: string) { return this.slack.linkedPerson(teamId, slackUserId); }
  slackReply(input: { channel: string; user: string; threadTs: string | null; text: string; blocks: readonly unknown[] | null }) { return this.slack.reply(input); }
  /** Posts a message everyone in the conversation sees (a direct message's answer); its timestamp. */
  slackSay(input: { channel: string; threadTs: string | null; text: string; blocks: readonly unknown[] | null }) { return this.slack.say(input); }
  /** Sends `user` `text` in their direct messages with the Slack bot. */
  slackNotify(user: string, text: string) { return this.slack.notify(user, text); }
  /** The install's team, bot user and whether it holds the assistant's scopes; null for another team. */
  slackInstall(teamId: string) { return this.slack.install(teamId); }
  /** Takes a delivery: false when its event or its message was already taken. */
  slackClaim(eventId: string, channel: string, ts: string) { return this.slack.claim(eventId, channel, ts); }
  /** The conversation a message was sent in, read from Slack for its answer and not stored. */
  slackConversation(input: { channel: string; threadTs: string | null; ts: string; includeCurrent?: boolean }) { return this.slack.conversation(input); }
  slackLinkOfferUrl(teamId: string, slackUserId: string) { return this.slack.linkOfferUrl(teamId, slackUserId); }
  slackShare(input: { channel: string; threadTs: string; slackUserId: string; text: string }) { return this.slack.share(input); }
  slackReact(input: { channel: string; timestamp: string; name: string; remove?: boolean }) { return this.slack.react(input); }
  slackRememberConfirmation(input: { confirmationId: string; channel: string; threadTs: string; slackUserId: string; ephemeral: boolean; expiresAt: number }) { this.slack.rememberConfirmation(input); }
  /** Sets an assistant thread's status, suggested prompts or title in Slack's Agents & AI Apps surface. */
  slackAssistantThread(method: 'setStatus' | 'setSuggestedPrompts' | 'setTitle', input: { channel: string; threadTs: string; fields: Readonly<Record<string, string>> }) { return this.slack.assistantThread(method, input); }
  /** The projects whose updates a Slack channel receives (the assistant's channel default). */
  slackChannelProjects(channelId: string) { return this.slack.channelProjects(channelId); }
  slackTeamId() { return this.slack.teamId(); }
  slackSubscribeThread(input: { channelId: string; threadTs: string; projectId: string; workspaceIds?: readonly string[]; prNumbers?: readonly number[] }) { this.slack.subscribeThread(input); }
  slackNotifyThreadMilestone(milestone: import('./slack-app.js').SlackThreadMilestone) { return this.slack.notifyThreadMilestone(milestone); }
  async slackQueueChannelActivity(input: { teamId: string; channel: string; threadTs: string; ts: string; user: string; settleMs?: number; maxWaitMs?: number }) {
    const result = this.slack.queueChannelActivity(input);
    if (result.settleAt !== null) await this.scheduleAlarm(result.settleAt);
    return result;
  }
  slackDuePulseThreads(now = Date.now()) { return this.slack.duePulseThreads(now); }
  slackRecordPulseOutcome(input: { channelId: string; threadTs: string; checkedTs: string; postedHash?: string | null; now?: number }) { this.slack.recordPulseOutcome(input); }
  slackLinkedUserInfo(teamId: string, slackUserId: string) { return this.slack.linkedUserInfo(teamId, slackUserId); }
  slackLinkOffer(token: string) { return this.slack.linkOffer(token); }
  confirmSlackLink(principalId: string, token: string) { return this.slack.confirmLink(principalId, token); }
  slackLinks(principalId: string) { return this.slack.links(principalId); }
  unlinkSlack(principalId: string, slackUserId: string) { return this.slack.unlink(principalId, slackUserId); }
  /** The App's secrets from its manifest conversion, sealed; the private key never leaves the vault. */
  async putGitHubApp(input: GitHubAppSecrets): Promise<void> {
    await importGitHubAppPrivateKey(input.privateKey);
    if (!input.webhookSecret || !input.clientSecret) throw new Error('GitHub sent incomplete App credentials');
    await this.storeGitHubApp(input, this.githubAppRow()?.revision ?? 0);
  }

  /** A ten-minute App JWT signed with the stored key; callers exchange it with GitHub, never the key itself. */
  async githubAppJwt(): Promise<string> {
    const secrets = await this.openGitHubApp();
    return signGitHubAppJwt(await importGitHubAppPrivateKey(secrets.privateKey), secrets.appId);
  }

  /** False without an App, so a tenant that never created one accepts no deliveries. */
  async verifyGitHubWebhook(body: Uint8Array<ArrayBuffer>, signature: string): Promise<boolean> {
    if (!this.githubAppRow()) return false;
    return verifyGitHubSignature((await this.openGitHubApp()).webhookSecret, body, signature);
  }

  /** One grant at GitHub's OAuth token endpoint with the App's client secret: a user-authorization `code` or a
   * `refresh_token`. `refused` is the error when GitHub answers without a token. */
  private async githubUserGrant(grant: Readonly<Record<string, string>>, refused: string): Promise<z.infer<typeof githubUserGrantSchema>> {
    const secrets = await this.openGitHubApp();
    const response = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST', signal: AbortSignal.timeout(10_000),
      headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'GitSpace' },
      body: JSON.stringify({ ...grant, client_secret: secrets.clientSecret }),
    });
    const answer = githubUserGrantSchema.safeParse(await response.json().catch(() => null));
    if (!response.ok || !answer.success) throw new Error(refused);
    return answer.data;
  }

  /** Exchanges a reader's GitHub App user-authorization code for their token, sealed with their login and expiry into
   * the cookie that carries it. The vault keeps nothing. The sealing context binds the cookie to this App. */
  async sealGitHubReader(clientId: string, code: string, redirectUri: string): Promise<{ sealed: string; expiresAt: number }> {
    const config = this.config();
    if (!config) throw new Error('This team has no credential vault');
    const answer = await this.githubUserGrant({ client_id: clientId, code, redirect_uri: redirectUri }, 'GitHub did not accept this sign-in. Open the shared link again.');
    const user = await githubRequest('/user', { token: answer.access_token, schema: z.object({ login: z.string().min(1) }) });
    const expiresAt = Date.now() + Math.min(answer.expires_in ?? GITHUB_READER_SECONDS, GITHUB_READER_SECONDS) * 1000;
    const session = JSON.stringify({ token: answer.access_token, login: user.login, expiresAt });
    const appId = this.githubAppRow()?.app_id;
    if (appId === undefined) throw new Error('This team has no GitHub App');
    return { sealed: await sealVaultText(session, credentialProtocolBase64.decode(config.vault_key), `github-reader:${appId}`), expiresAt };
  }

  /** Exchanges a person's GitHub App user-authorization code for their App user token and keeps it as theirs, with its
   * refresh token when the App expires user tokens. Returns the GitHub login it signs in as. */
  async connectGitHubPerson(principalId: string, clientId: string, code: string, redirectUri: string): Promise<{ login: string }> {
    const answer = await this.githubUserGrant({ client_id: clientId, code, redirect_uri: redirectUri }, 'GitHub did not accept this sign-in. Connect GitHub again.');
    const user = await githubRequest('/user', { token: answer.access_token, schema: GitHubAccountSchema });
    await this.storeGitHubPersonToken(principalId, 'app-user', user.login, answer);
    this.githubJoin.prove(principalId, user);
    return { login: user.login };
  }

  /** Keeps a fine-grained personal access token as the person's once GitHub names its login. */
  async setGitHubPersonToken(principalId: string, token: string): Promise<{ login: string }> {
    const value = token.trim();
    if (!value.startsWith('github_pat_')) throw new Error('A fine-grained personal access token starts with github_pat_');
    const user = await githubRequest('/user', { token: value, schema: GitHubAccountSchema }).catch((error: unknown) => {
      throw error instanceof GitHubApiError && error.status === 401 ? new Error('GitHub did not accept this token') : error;
    });
    await this.storeGitHubPersonToken(principalId, 'fine-grained', user.login, { access_token: value });
    this.githubJoin.prove(principalId, user);
    return { login: user.login };
  }

  /** Forgets one of the person's tokens; GitHub keeps the authorization until they revoke it there. */
  removeGitHubPersonToken(principalId: string, kind: GitHubPersonTokenKind): void {
    this.ctx.storage.sql.exec('DELETE FROM github_person_tokens WHERE principal_id = ? AND kind = ?', principalId, kind);
  }

  /** The person's tokens, never their values: App user token first. */
  githubPersonTokens(principalId: string): GitHubPersonTokenView[] {
    return this.githubPersonRows(principalId).map(row => ({
      kind: row.kind, login: row.login, expiresAt: row.expires_at === null ? null : new Date(row.expires_at).toISOString(), connectedAt: new Date(row.created_at).toISOString(),
    }));
  }
  /** Whose each GitHub login is, by the tokens people connected. */
  githubLogins(): { principalId: string; login: string }[] {
    return this.ctx.storage.sql.exec<{ principal_id: string; login: string }>('SELECT DISTINCT principal_id, login FROM github_person_tokens').toArray().map((row) => ({ principalId: row.principal_id, login: row.login }));
  }

  /** The person's usable tokens, App user token first. An App user token close to expiry is refreshed first with the
   * App's `clientId` (once per person at a time); one that is expired and cannot be refreshed is left out. */
  async openGitHubPersonTokens(principalId: string, clientId: string | null): Promise<GitHubPersonToken[]> {
    const config = this.config();
    if (!config) return [];
    const vaultKey = credentialProtocolBase64.decode(config.vault_key);
    const opened = await Promise.all(this.githubPersonRows(principalId).map(async (row): Promise<GitHubPersonToken | null> => {
      const secret = githubPersonSecretSchema.parse(JSON.parse(await openVaultText(row.sealed_json, vaultKey, githubPersonContext(principalId, row.kind, row.revision))));
      if (row.expires_at === null || row.expires_at - Date.now() > GITHUB_PERSON_REFRESH_MARGIN_MS) return { kind: row.kind, login: row.login, token: secret.token, expiresAt: row.expires_at };
      if (secret.refreshToken === null || clientId === null || (row.refresh_expires_at !== null && row.refresh_expires_at <= Date.now())) return null;
      const refreshToken = secret.refreshToken;
      let refreshing = this.githubPersonRefreshes.get(principalId);
      if (!refreshing) {
        refreshing = (async () => {
          const answer = await this.githubUserGrant({ client_id: clientId, grant_type: 'refresh_token', refresh_token: refreshToken }, 'GitHub did not refresh this sign-in');
          const expiresAt = await this.storeGitHubPersonToken(principalId, 'app-user', row.login, answer);
          return { kind: 'app-user' as const, login: row.login, token: answer.access_token, expiresAt };
        })().finally(() => this.githubPersonRefreshes.delete(principalId));
        this.githubPersonRefreshes.set(principalId, refreshing);
      }
      return refreshing.catch((error: unknown) => {
        console.error(JSON.stringify({ event: 'github_person_refresh_failed', principalId, message: error instanceof Error ? error.message : String(error) }));
        return null;
      });
    }));
    return opened.filter(token => token !== null);
  }

  private githubPersonRows(principalId: string): GitHubPersonTokenRow[] {
    return this.ctx.storage.sql.exec<GitHubPersonTokenRow>('SELECT * FROM github_person_tokens WHERE principal_id = ? ORDER BY kind', principalId).toArray();
  }

  /** Seals a person's token (and refresh token) under its next revision; returns when the token expires, or null. */
  private async storeGitHubPersonToken(principalId: string, kind: GitHubPersonTokenKind, login: string, grant: z.infer<typeof githubUserGrantSchema>): Promise<number | null> {
    const config = this.config();
    if (!config) throw new Error('This team has no credential vault');
    const now = Date.now();
    const revision = (this.githubPersonRows(principalId).find(row => row.kind === kind)?.revision ?? 0) + 1;
    const secret = { token: grant.access_token, refreshToken: grant.refresh_token ?? null } satisfies z.infer<typeof githubPersonSecretSchema>;
    const sealed = await sealVaultText(JSON.stringify(secret), credentialProtocolBase64.decode(config.vault_key), githubPersonContext(principalId, kind, revision));
    const expiresAt = grant.expires_in === undefined ? null : now + grant.expires_in * 1000;
    this.ctx.storage.sql.exec(`
      INSERT INTO github_person_tokens(principal_id, kind, login, sealed_json, revision, expires_at, refresh_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(principal_id, kind) DO UPDATE SET login=excluded.login, sealed_json=excluded.sealed_json, revision=excluded.revision,
        expires_at=excluded.expires_at, refresh_expires_at=excluded.refresh_expires_at
    `, principalId, kind, login, sealed, revision, expiresAt, grant.refresh_token_expires_in === undefined ? null : now + grant.refresh_token_expires_in * 1000, now);
    return expiresAt;
  }

  /** The reader a cookie names, or null when it is malformed, sealed for another App, or expired. */
  async openGitHubReader(sealed: string): Promise<{ token: string; login: string } | null> {
    const config = this.config();
    const row = this.githubAppRow();
    if (!config || !row) return null;
    try {
      const opened = await openVaultText(sealed, credentialProtocolBase64.decode(config.vault_key), `github-reader:${row.app_id}`);
      const session = githubReaderSessionSchema.parse(JSON.parse(opened));
      return session.expiresAt > Date.now() ? { token: session.token, login: session.login } : null;
    } catch {
      return null;
    }
  }

  /** Switches to a key generated on GitHub only once GitHub accepts a JWT it signed and names this same App. */
  async rotateGitHubAppKey(privateKey: string): Promise<void> {
    const revision = this.githubAppRow()?.revision ?? 0;
    const current = await this.openGitHubApp();
    const token = await signGitHubAppJwt(await importGitHubAppPrivateKey(privateKey), current.appId);
    const app = await githubRequest('/app', { token, schema: z.object({ id: z.number() }) }).catch((error: unknown) => {
      throw new Error(`GitHub did not accept this private key, so the current key stays. ${error instanceof Error ? error.message : String(error)}`);
    });
    if (app.id !== current.appId) throw new Error('This private key belongs to a different GitHub App, so the current key stays');
    await this.storeGitHubApp({ ...current, privateKey }, revision);
  }

  /** Forgets the App's keys and the sign-ins people made through it (`people`), which GitHub is asked to end first. A
   * sign-in GitHub doesn't end is forgotten all the same: the App's deletion ends it. */
  async removeGitHubApp(clientId: string): Promise<{ people: number }> {
    const rows = this.ctx.storage.sql.exec<GitHubPersonTokenRow>("SELECT * FROM github_person_tokens WHERE kind = 'app-user'").toArray();
    // With its keys already gone, nothing here can ask GitHub.
    const app = rows.length === 0 ? null : await this.openGitHubApp().catch(() => null), config = this.config();
    if (app !== null && config) {
      const vaultKey = credentialProtocolBase64.decode(config.vault_key);
      const ended = await Promise.allSettled(rows.map(async (row) => {
        const { token } = githubPersonSecretSchema.parse(JSON.parse(await openVaultText(row.sealed_json, vaultKey, githubPersonContext(row.principal_id, row.kind, row.revision))));
        await endGitHubAuthorization(clientId, app.clientSecret, token);
      }));
      const failed = ended.filter(({ status }) => status === 'rejected').length;
      if (failed > 0) console.warn(JSON.stringify({ event: 'github_sign_ins_not_ended', failed }));
    }
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM github_person_tokens WHERE kind = 'app-user'");
      this.ctx.storage.sql.exec('DELETE FROM github_app_secrets');
    });
    return { people: rows.length };
  }

  private githubAppRow(): GitHubAppSecretRow | undefined {
    return this.ctx.storage.sql.exec<GitHubAppSecretRow>(
      'SELECT app_id, sealed_private_key, sealed_webhook_secret, sealed_client_secret, revision FROM github_app_secrets WHERE id = 1',
    ).toArray()[0];
  }

  private async openGitHubApp(): Promise<GitHubAppSecrets> {
    const config = this.config();
    const row = this.githubAppRow();
    if (!config || !row) throw new Error('This team has no GitHub App');
    const vaultKey = credentialProtocolBase64.decode(config.vault_key);
    const [privateKey, webhookSecret, clientSecret] = await Promise.all([
      openVaultText(row.sealed_private_key, vaultKey, githubSecretContext(row.app_id, 'private-key', row.revision)),
      openVaultText(row.sealed_webhook_secret, vaultKey, githubSecretContext(row.app_id, 'webhook-secret', row.revision)),
      openVaultText(row.sealed_client_secret, vaultKey, githubSecretContext(row.app_id, 'client-secret', row.revision)),
    ]);
    return { appId: row.app_id, privateKey, webhookSecret, clientSecret };
  }

  /** Seals all three under the next revision; the write happens only if no other write landed while sealing. */
  private async storeGitHubApp(secrets: GitHubAppSecrets, expectedRevision: number): Promise<void> {
    const config = this.config();
    if (!config) throw new Error('Vault is not configured');
    const revision = expectedRevision + 1;
    const vaultKey = credentialProtocolBase64.decode(config.vault_key);
    const [privateKey, webhookSecret, clientSecret] = await Promise.all([
      sealVaultText(secrets.privateKey.trim(), vaultKey, githubSecretContext(secrets.appId, 'private-key', revision)),
      sealVaultText(secrets.webhookSecret, vaultKey, githubSecretContext(secrets.appId, 'webhook-secret', revision)),
      sealVaultText(secrets.clientSecret, vaultKey, githubSecretContext(secrets.appId, 'client-secret', revision)),
    ]);
    if ((this.githubAppRow()?.revision ?? 0) !== expectedRevision) throw new Error('The GitHub App credentials changed meanwhile; try again');
    this.ctx.storage.sql.exec(`
      INSERT INTO github_app_secrets(id, app_id, sealed_private_key, sealed_webhook_secret, sealed_client_secret, revision, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET app_id=excluded.app_id, sealed_private_key=excluded.sealed_private_key, sealed_webhook_secret=excluded.sealed_webhook_secret,
        sealed_client_secret=excluded.sealed_client_secret, revision=excluded.revision, updated_at=excluded.updated_at
    `, secrets.appId, privateKey, webhookSecret, clientSecret, revision, new Date().toISOString());
  }

  async putCredential(input: { id: string; credential: StoredOAuthCredential }): Promise<CredentialVaultResult<{ id: string; revision: number }>> {
    if (this.inferenceCutover()) return publicError('INFERENCE_SCOPE_REQUIRED', 'Use profile-scoped credential management');
    if (!this.config() || !input.id || !credentialUploadSchema.safeParse({ provider: input.credential.provider, credential: { ...input.credential, type: 'oauth' } }).success) {
      return publicError('INVALID_CREDENTIAL', 'Credential input is invalid');
    }
    return this.ctx.blockConcurrencyWhile(async () => {
      const revision = await this.storeCredential(input.id, input.credential);
      return { status: 'ok' as const, value: { id: input.id, revision } };
    });
  }

  private async storeCredential(id: string, credential: StoredVaultCredential, profileId = DEFAULT_INFERENCE_PROFILE_ID): Promise<number> {
    const config = this.config();
    if (!config) throw new Error('Vault is not configured');
    const scoped = this.inferenceCutover();
    const table = scoped ? 'inference_credentials' : 'oauth_credentials';
    const revision = (this.credential(id, profileId)?.revision ?? 0) + 1;
    const sealed = await sealVaultCredential(credential, credentialProtocolBase64.decode(config.vault_key), id, revision);
    if (scoped) this.ensureCloudAccountHealth();
    this.ctx.storage.transactionSync(() => {
      if (scoped !== this.inferenceCutover()) throw new Error('Credential scope migrated; retry through profile management');
      this.ctx.storage.sql.exec(`
        INSERT INTO ${table}(rowid, id, provider, sealed_json, revision, expires_at, state, updated_at, profile_id, account_json, owner_principal)
        VALUES ((SELECT MAX(row_id) + 1 FROM (SELECT MAX(rowid) AS row_id FROM ${table} UNION ALL SELECT row_id FROM retired_credential_rowid)), ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          provider = excluded.provider, sealed_json = excluded.sealed_json, revision = excluded.revision,
          expires_at = excluded.expires_at, state = 'active', updated_at = excluded.updated_at, account_json = excluded.account_json
          WHERE ${table}.profile_id = excluded.profile_id
      `, id, credential.provider, sealed, revision, credential.type === 'api_key' ? 0 : credential.expires, new Date().toISOString(), profileId, JSON.stringify(credentialAccount(credential)), personalCredentialsOwner(profileId));
      // A new sign-in (or key) for the account ends a refusal of its old one.
      if (scoped) this.ctx.storage.sql.exec('UPDATE cloud_account_health SET signin_reason = NULL WHERE profile_id = ? AND credential_id = (SELECT CAST(rowid AS TEXT) FROM inference_credentials WHERE id = ?)', profileId, id);
      this.credentialsChanged(profileId);
    });
    return revision;
  }


  /** Internal DO RPC; the caller must authorize workspace scope before obtaining a capability. */
  async sealRuntimeGrant(secret: string, scope: { projectId: string; workspaceId: string; attachmentId: string; generation: number }): Promise<string> {
    const config = this.config();
    if (!config) throw new Error('Vault is not configured');
    return sealVaultText(secret, credentialProtocolBase64.decode(config.vault_key), JSON.stringify(['runtime-grant/v1', config.user_id, scope.projectId, scope.workspaceId, scope.attachmentId, scope.generation]));
  }

  async openRuntimeGrant(ciphertext: string, scope: { projectId: string; workspaceId: string; attachmentId: string; generation: number }): Promise<string> {
    const config = this.config();
    if (!config) throw new Error('Vault is not configured');
    return openVaultText(ciphertext, credentialProtocolBase64.decode(config.vault_key), JSON.stringify(['runtime-grant/v1', config.user_id, scope.projectId, scope.workspaceId, scope.attachmentId, scope.generation]));
  }

  /** What says for whom inference doesn't run, in one call and without the models the providers have: the team's
   * profiles with the accounts in each, `principalId`'s own accounts and the models they chose. `names`: each company's
   * provider as `providers.*` names it. */
  async inferenceAccounts(principalId: string): Promise<InferenceAccounts> {
    const team = await this.teamInference();
    const [own, ...views] = await Promise.all([personalCredentialsId(principalId), ...team.profiles.map(({ id }) => id)].map((id) => this.cloudProviders(id)));
    return {
      team, accounts: Object.fromEntries(team.profiles.map(({ id }, at) => [id, accountsIn(views[at] ?? [])])), own: accountsIn(own ?? []), choices: this.personModels(principalId),
      names: Object.fromEntries(views.flat().map(({ credentialProvider, name }) => [credentialProvider, name])),
    };
  }

  /** Passive runtime reads never initialize profiles, unseal credentials, or read providers. */
  cloudInferenceCatalog(projectId: string, people: readonly string[] = [], viewer: string | null = null): CloudInferenceCatalog | null {
    if (!this.config() || this.ctx.storage.sql.exec<{ version: number }>('SELECT version FROM inference_migration WHERE id = 1').one().version !== 1) return null;
    const assignment = this.ctx.storage.sql.exec<{ profile_id: string; revision: number }>('SELECT profile_id, revision FROM inference_assignments WHERE project_id = ?', projectId).toArray()[0];
    if (!assignment) return null;
    const row = this.ctx.storage.sql.exec<InferenceProfileRow>('SELECT * FROM inference_profiles WHERE profile_id = ? AND deleted_at IS NULL AND hidden_since IS NULL AND four_provider_json IS NOT NULL', assignment.profile_id).toArray()[0];
    if (!row) return null;
    const profile = inferenceProfileSchema.parse(JSON.parse(row.profile_json));
    // The profile's last built catalog and each account's stored list and health, read only where they were recorded:
    // a passive read creates no table.
    const recorded = new Set(this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('cloud_account_health', 'credential_models', 'profile_catalogs', 'principals')").toArray().map(table => table.name));
    const stored = recorded.has('profile_catalogs') ? this.ctx.storage.sql.exec<{ rows_json: string }>('SELECT rows_json FROM profile_catalogs WHERE profile_id = ?', assignment.profile_id).toArray()[0] : undefined;
    const now = Date.now();
    const readStoreAccounts = (store: string, owner?: string): CredentialAccount[] => {
      const rows = this.ctx.storage.sql.exec<{ row_id: number; provider: string; revision: number; expires_at: number }>("SELECT rowid AS row_id, provider, revision, expires_at FROM inference_credentials WHERE profile_id = ? AND state = 'active' ORDER BY rowid", store).toArray();
      const listed = recorded.has('credential_models') ? this.storedAccountModels(store) : new Map<string, AccountModel[]>();
      return rows.map(account => {
        // `SELECT *`: a passive read never migrates, so the table may predate a column.
        const { usage, out, signIn } = recorded.has('cloud_account_health') ? accountHealth(this.ctx.storage.sql.exec<AccountHealthRow>('SELECT * FROM cloud_account_health WHERE profile_id = ? AND credential_id = ?', store, String(account.row_id)).toArray()[0], now) : { usage: undefined, out: null, signIn: null };
        const models = listed.get(String(account.row_id))?.map(model => model.id);
        return {
          id: String(account.row_id), provider: account.provider, revision: account.revision,
          type: account.expires_at === 0 ? 'api_key' : 'oauth',
          expiresAt: account.expires_at === 0 ? null : account.expires_at, identity: null,
          ...(owner === undefined ? {} : { owner }),
          ...(out ? { cooldownUntil: out.until } : {}), ...(usage ? { usage } : {}), ...(models ? { models } : {}), ...(signIn ? { signIn } : {}),
        };
      });
    };
    const accounts = readStoreAccounts(assignment.profile_id);
    const kinds = people.length && recorded.has('principals') ? personalKinds(profile.settings) ?? [] : [];
    if (kinds.length) {
      for (const owner of new Set(people)) {
        const activeMember = this.ctx.storage.sql.exec<{ principal_id: string }>("SELECT principal_id FROM principals WHERE principal_id = ? AND COALESCE(status, 'active') = 'active'", owner).toArray()[0];
        if (!activeMember) continue;
        for (const account of readStoreAccounts(personalCredentialsId(owner), owner)) {
          if (kinds.includes(`${account.provider}:${account.type === 'oauth' ? 'subscription' : 'api_key'}`)) accounts.push(account);
        }
      }
    }
    return {
      profile,
      form: this.profiles.form(profile.id),
      choices: viewer === null ? {} : this.profiles.choicesIn(viewer, projectId, profile.id),
      assignmentRevision: assignment.revision,
      catalogJson: stored?.rows_json ?? null,
      accounts,
    };
  }

  /** A project's profile (or `profileId`'s): `form` is what it holds, `choices` the models `principalId` chose for its
   * roles, and `profile` the same as a workspace still running a former release reads it. */
  async resolveCloudInference(projectId: string, profileId?: string, principalId: string | null = null) {
    await this.ensureInference();
    if (!this.config()) throw new Error('Vault is not configured');
    const assignment = this.ctx.storage.sql.exec<{ profile_id: string; revision: number }>('SELECT profile_id, revision FROM inference_assignments WHERE project_id = ?', projectId).toArray()[0];
    const id = profileId ?? assignment?.profile_id;
    if (id === undefined) throw new Error('Project inference assignment is unavailable');
    const profile = this.requireInferenceProfile(id);
    this.assertProfileAccess(id);
    return { projectId, assignmentRevision: assignment?.revision ?? null, profile, form: this.profiles.form(id), choices: principalId === null ? {} : this.profiles.choicesIn(principalId, projectId, id) };
  }

  /** The profile's active accounts, `provider`'s only when named, each under its company's name; then the own accounts
   * of `people` (TEAMS-DESIGN §7) of the kinds that pay in the profile (`providers.personal`, which the profile store
   * writes for one that says none), each with its owner, what the owner's accounts spent today, and the owner's name for its label. A person who
   * is not an active member of the team brings none. */
  async cloudCredentialAccounts(profileId: string, provider?: string, people: readonly string[] = []): Promise<CredentialAccount[]> {
    await this.ensureInference();
    this.assertProfileAccess(profileId);
    const config = this.config();
    if (!config) throw new Error('Vault is not configured');
    this.ensureCloudAccountHealth();
    const now = Date.now();
    const vaultKey = credentialProtocolBase64.decode(config.vault_key);
    const accounts = async (store: string) => {
      const listed = this.storedAccountModels(store);
      const rows = this.ctx.storage.sql.exec<ProfileCredentialRow>("SELECT rowid AS row_id, id, provider, sealed_json, revision, expires_at, state, updated_at FROM inference_credentials WHERE profile_id = ? AND state = 'active' ORDER BY rowid", store).toArray();
      return Promise.all(rows.filter(row => provider === undefined || row.provider === provider).map(async row => {
        const credential = await openVaultCredential(row, vaultKey);
        const { usage, out, signIn } = accountHealth(this.ctx.storage.sql.exec<AccountHealthRow>('SELECT credential_id, cooldown_until, cooldown_reason, report_json, signin_reason FROM cloud_account_health WHERE profile_id = ? AND credential_id = ?', store, String(row.row_id)).toArray()[0], now);
        const models = listed.get(String(row.row_id))?.map(model => model.id);
        return { id: String(row.row_id), provider: row.provider, type: credential.type === 'api_key' ? 'api_key' as const : 'oauth' as const, revision: row.revision, expiresAt: credential.type === 'api_key' ? null : credential.expires, identity: credentialIdentity(credential), label: accountLabel(String(row.row_id), credentialAccount(credential)), ...(out ? { cooldownUntil: out.until } : {}), ...(usage ? { usage } : {}), ...(models ? { models } : {}), ...(signIn ? { signIn } : {}) };
      }));
    };
    const result: CredentialAccount[] = await accounts(profileId);
    const kinds = personalCredentialsOwner(profileId) === null ? personalKinds(this.requireInferenceProfile(profileId).settings) ?? [] : [];
    if (kinds.length) {
      this.#credentialSpendTable();
      const today = new Date(now).toISOString().slice(0, 10);
      for (const owner of new Set(people)) {
        const member = this.ctx.storage.sql.exec<{ name: string }>("SELECT COALESCE(display_name, email, principal_id) AS name FROM principals WHERE principal_id = ? AND COALESCE(status, 'active') = 'active'", owner).toArray()[0];
        if (!member) continue;
        const used = this.ctx.storage.sql.exec<{ spent: number; tokens: number }>(`SELECT COALESCE(SUM(cost_usd), 0) AS spent, COALESCE(SUM(input + output), 0) AS tokens FROM (${CREDENTIAL_SPEND_ROWS}) WHERE day = ? AND owner_principal = ?`, today, owner).one();
        for (const account of await accounts(personalCredentialsId(owner))) {
          if (kinds.includes(`${account.provider}:${account.type === 'oauth' ? 'subscription' : 'api_key'}`)) { const provider = connectionProvider(account.provider, account.type); result.push({ ...account, owner, spentToday: used.spent, tokensToday: used.tokens, label: `${member.name}’s ${MODEL_PROVIDER_NAMES[provider] ?? provider} account` }); }
        }
      }
    }
    this.assertProfileAccess(profileId);
    return result;
  }

  /** An account's credential, refreshed when it is about to expire. A person's own account (`personal:<owner>`) resolves
   * only while its owner is one of `people`, the workspace's actor and handle holders. */
  async cloudResolveCredential(input: { profileId: string; credentialId: string; forceRefresh?: boolean; people?: readonly string[] }): Promise<ResolvedCredential> {
    await this.ensureInference();
    this.assertProfileAccess(input.profileId);
    const owner = personalCredentialsOwner(input.profileId);
    if (owner !== null && !input.people?.includes(owner)) throw new Error('Credential is unavailable');
    const config = this.config();
    const rowId = Number(input.credentialId);
    if (!config || !Number.isSafeInteger(rowId) || rowId <= 0) throw new Error('Credential is unavailable');
    let row = this.ctx.storage.sql.exec<ProfileCredentialRow>("SELECT rowid AS row_id, id, provider, sealed_json, revision, expires_at, state, updated_at FROM inference_credentials WHERE profile_id = ? AND rowid = ? AND state = 'active'", input.profileId, rowId).toArray()[0];
    if (!row) throw new Error('Credential is unavailable');
    let credential = await openVaultCredential(row, credentialProtocolBase64.decode(config.vault_key));
    if (credential.type !== 'api_key' && (input.forceRefresh || credential.expires <= Date.now() + ACCESS_REFRESH_SKEW_MS)) {
      await this.refreshProfileCredential(input.profileId, rowId);
      const refreshed = this.ctx.storage.sql.exec<ProfileCredentialRow>("SELECT rowid AS row_id, id, provider, sealed_json, revision, expires_at, state, updated_at FROM inference_credentials WHERE profile_id = ? AND rowid = ? AND state = 'active'", input.profileId, rowId).toArray()[0];
      if (!refreshed) throw new Error('Credential was revoked during refresh');
      row = refreshed;
      credential = await openVaultCredential(row, credentialProtocolBase64.decode(config.vault_key));
    }
    this.assertProfileAccess(input.profileId);
    const current = this.credential(row.id, input.profileId);
    if (!current || current.state !== 'active' || current.revision !== row.revision) throw new Error('Credential changed during resolution');
    // Pi's providers derive request auth themselves (e.g. GitHub Copilot's per-account endpoint, Kimi's headers).
    const auth = credential.type !== 'api_key' && isUpstreamOAuthProvider(credential.provider) ? await upstreamRequestAuth(credential.provider, credential) : null;
    // A GitSpace credits row holds a marker, not a key: it resolves to the platform's current gateway while offered.
    if (credential.provider === GITSPACE_PROVIDER) {
      const offer = await this.creditsOffer();
      if (!offer) throw new Error(creditRefusalSentence({ kind: 'not-offered' }));
      return { id: input.credentialId, provider: credential.provider, revision: row.revision, credential: { type: 'api_key', key: JSON.stringify(offer) } };
    }
    const headers = auth?.headers ? Object.fromEntries(Object.entries(auth.headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : null;
    return { id: input.credentialId, provider: credential.provider, revision: row.revision, credential: credential.type === 'api_key'
      ? { type: 'api_key', key: credential.key }
      : { type: 'oauth', access: auth?.apiKey ?? credential.access, expires: credential.expires, ...(credential.accountId ? { accountId: credential.accountId } : {}), ...(credential.email ? { email: credential.email } : {}), ...(credential.orgId ? { orgId: credential.orgId } : {}), ...(auth?.baseUrl ? { baseUrl: auth.baseUrl } : {}), ...(headers ? { headers } : {}) } };
  }

  async cloudProviders(profileId: string): Promise<ProviderView[]> {
    await this.ensureInference();
    this.assertProfileAccess(profileId);
    const config = this.config();
    if (!config) throw new Error('Vault is not configured');
    this.ensureCloudAccountHealth();
    const health = new Map(this.ctx.storage.sql.exec<AccountHealthRow>('SELECT credential_id, cooldown_until, cooldown_reason, report_json, signin_reason FROM cloud_account_health WHERE profile_id = ?', profileId).toArray().map(row => [row.credential_id, row]));
    const now = Date.now();
    const rows = this.ctx.storage.sql.exec<ProfileCredentialRow & { account_json: string | null }>('SELECT rowid AS row_id, id, provider, sealed_json, revision, expires_at, state, updated_at, account_json FROM inference_credentials WHERE profile_id = ? ORDER BY rowid', profileId).toArray();
    const accounts = await Promise.all(rows.map(async row => {
      let account = row.account_json === null ? null : SignedInAccountSchema.parse(JSON.parse(row.account_json));
      // A credential stored before accounts were recorded, or recorded without a name, is opened to record its account.
      if (!account || (account.type === 'oauth' && account.email === null && account.identity === null)) {
        account = credentialAccount(await openVaultCredential(row, credentialProtocolBase64.decode(config.vault_key)));
        this.ctx.storage.sql.exec('UPDATE inference_credentials SET account_json = ? WHERE rowid = ? AND revision = ?', JSON.stringify(account), row.row_id, row.revision);
      }
      return { id: String(row.row_id), provider: row.provider, ...account, disabled: row.state !== 'active' };
    }));
    // GitSpace credits are listed in a team profile while the platform offers them or the profile has their account.
    const offer = personalCredentialsOwner(profileId) === null ? await this.creditsOffer() : null;
    this.assertProfileAccess(profileId);
    const descriptors = describeCloudProviders(this.credentialProfile(profileId).settings);
    const providers = new Set<string>([...descriptors.map(provider => provider.id), ...(offer ? [GITSPACE_PROVIDER] : []), ...accounts.map(account => account.provider)]);
    return [...providers].map(provider => {
      const owned = accounts.filter(account => account.provider === provider);
      const active = owned.filter(account => !account.disabled);
      const descriptor = descriptors.find(item => item.id === provider);
      const oauth = descriptor?.supportsOAuth ?? false;
      return { id: provider, credentialProvider: descriptor?.credentialProvider ?? provider, name: descriptor?.name ?? (provider === GITSPACE_PROVIDER ? 'GitSpace' : provider), available: descriptor !== undefined || (provider === GITSPACE_PROVIDER && offer !== null), loginable: oauth || descriptor?.supportsApiKey === true,
        supportsOAuth: oauth, supportsApiKey: descriptor?.supportsApiKey ?? false,
        authKind: active.some(account => account.type === 'oauth') ? 'oauth' : active.length ? 'api_key' : 'none',
        hasAuth: active.length > 0, source: active.length ? 'Inference profile' : null, hasUsage: provider === 'anthropic' || provider === 'openai-codex',
        ...(provider === GITSPACE_PROVIDER ? { credits: { offered: offer !== null, reason: offer ? null : creditRefusalSentence({ kind: 'not-offered' }) } } : {}),
        accounts: owned.map(account => {
          const { out, signIn } = accountHealth(health.get(account.id), now);
          // A refused sign-in has no end time: the account is out until it is signed in again.
          return { id: account.id, type: account.type, label: accountLabel(account.id, account), email: account.email, disabled: account.disabled,
            outUntil: !signIn && out ? new Date(out.until).toISOString() : null, outReason: signIn ? `The provider refused its sign-in (${signIn})` : out?.reason ?? null };
        }) };
    });
  }

  /** The platform's GitSpace credits offer, as the account state last read it from `/state`. */
  private creditsOffer(): Promise<CreditsOffer | null> {
    return acrossRelease(() => accountObject(this.env.ACCOUNT_STATE, 'account').creditsOffer());
  }

  /** Adds the GitSpace credits account to a team profile, or re-enables its disabled one; an active one is kept. Its
   * sealed credential is a marker: the gateway is read from the offer each time it resolves. */
  async cloudEnableCredits(profileId: string): Promise<void> {
    await this.ensureInference();
    if (personalCredentialsOwner(profileId) !== null) throw new Error('GitSpace credits pay for the team, so they go in a team profile, not among your own connections.');
    this.credentialProfile(profileId);
    if (!await this.creditsOffer()) throw new Error(creditRefusalSentence({ kind: 'not-offered' }));
    const rows = this.ctx.storage.sql.exec<{ row_id: number; state: string }>('SELECT rowid AS row_id, state FROM inference_credentials WHERE profile_id = ? AND provider = ? ORDER BY rowid', profileId, GITSPACE_PROVIDER).toArray();
    if (rows.some(row => row.state === 'active')) return;
    const disabled = rows[0];
    if (disabled) await this.enableProviderAccount(profileId, GITSPACE_PROVIDER, String(disabled.row_id));
    else await this.putBrowserApiKey(profileId, GITSPACE_PROVIDER, 'gitspace-credits');
  }

  /** The `service_usage` table, after the moves older layouts need: the rows of the `ghost_usage` table it replaces
   * move in once, as `ghost`, their cached prompt tokens counted as input; rows recorded before usage named workspaces
   * move in once as the account's own. */
  #serviceUsageTable(): void {
    const sql = this.ctx.storage.sql;
    const create = 'CREATE TABLE IF NOT EXISTS service_usage(day TEXT NOT NULL, profile_id TEXT NOT NULL, service TEXT NOT NULL, model TEXT NOT NULL, workspace_id TEXT NOT NULL DEFAULT \'\', requests INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cost_usd REAL NOT NULL, PRIMARY KEY(day, profile_id, service, model, workspace_id))';
    const existing = sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'service_usage'").toArray()[0];
    if (existing && !existing.sql.includes('workspace_id')) this.ctx.storage.transactionSync(() => {
      sql.exec('ALTER TABLE service_usage RENAME TO service_usage_unattributed');
      sql.exec(create);
      sql.exec('INSERT INTO service_usage(day, profile_id, service, model, requests, input, output, cost_usd) SELECT day, profile_id, service, model, requests, input, output, cost_usd FROM service_usage_unattributed');
      sql.exec('DROP TABLE service_usage_unattributed');
    });
    else sql.exec(create);
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ghost_usage'").toArray().length) this.ctx.storage.transactionSync(() => {
      sql.exec(`INSERT INTO service_usage(day, profile_id, service, model, requests, input, output, cost_usd)
        SELECT day, profile_id, 'ghost', model, requests, input + cache_read + cache_write, output, cost_usd FROM ghost_usage`);
      sql.exec('DROP TABLE ghost_usage');
    });
  }

  /** A Service's spending joins the account's usage by UTC day, profile, service (`ghost`, `decision`, `assistant`), model and the
   * workspace whose agent spent it ('' for the account's own): tokens and cost, no text. */
  recordServiceUsage(raw: unknown): void {
    const usage = ServiceUsageSchema.parse(raw);
    this.#serviceUsageTable();
    this.ctx.storage.sql.exec(`INSERT INTO service_usage(day, profile_id, service, model, workspace_id, requests, input, output, cost_usd) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(day, profile_id, service, model, workspace_id) DO UPDATE SET requests=requests+excluded.requests, input=input+excluded.input, output=output+excluded.output, cost_usd=cost_usd+excluded.cost_usd`,
    new Date().toISOString().slice(0, 10), usage.profileId, usage.service, usage.model, usage.workspaceId ?? '', usage.requests, usage.input, usage.output, usage.costUsd);
  }

  /** One profile's Service usage over the last `days` UTC days (today included), newest day first: one row per day,
   * service, model and workspace ('' for the account's own). */
  serviceUsage(profileId: string, days: number): ServiceUsageRow[] {
    this.#serviceUsageTable();
    const since = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    return this.ctx.storage.sql.exec<{ day: string; service: string; model: string; workspace_id: string; requests: number; input: number; output: number; cost_usd: number }>(
      'SELECT day, service, model, workspace_id, requests, input, output, cost_usd FROM service_usage WHERE profile_id = ? AND day >= ? ORDER BY day DESC, service, cost_usd DESC, model, workspace_id', profileId, since,
    ).toArray().map(row => ({ day: row.day, service: ServiceUsageSchema.shape.service.parse(row.service), model: row.model, workspaceId: row.workspace_id, requests: row.requests, input: row.input, output: row.output, costUsd: row.cost_usd }));
  }

  /** What each account spent on model requests, by UTC day, account, model and the turn's starter and workspace
   * (TEAMS-DESIGN §7): `owner_principal` is the person whose own account it is, null for a profile's; `profile_id` the
   * profile the requests served; `actor_principal`, `project_id` and `workspace_id` are '' for a request outside a
   * workspace turn. `credential_spend` holds the rows written before attribution, read with no starter until the 90 days
   * `credentialSpend` reads have passed. */
  #credentialSpendTable(): void {
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS credential_spend(day TEXT NOT NULL, credential_id TEXT NOT NULL, owner_principal TEXT, profile_id TEXT NOT NULL, model TEXT NOT NULL, requests INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cost_usd REAL NOT NULL, PRIMARY KEY(day, credential_id, model))');
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS credential_spend_v2(day TEXT NOT NULL, credential_id TEXT NOT NULL, owner_principal TEXT, profile_id TEXT NOT NULL, model TEXT NOT NULL, actor_principal TEXT NOT NULL DEFAULT '', project_id TEXT NOT NULL DEFAULT '', workspace_id TEXT NOT NULL DEFAULT '', requests INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cost_usd REAL NOT NULL, PRIMARY KEY(day, credential_id, model, actor_principal, project_id, workspace_id))");
  }

  /** A successful model request's spending joins its account's day under its turn's starter and workspace: tokens and
   * cost, no text. */
  recordSpend(raw: unknown): void {
    const spend = CredentialSpendSchema.parse(raw);
    const row = this.ctx.storage.sql.exec<{ owner_principal: string | null }>('SELECT owner_principal FROM inference_credentials WHERE rowid = ?', Number(spend.credentialId)).toArray()[0];
    if (!row) return;
    this.#credentialSpendTable();
    this.ctx.storage.sql.exec(`INSERT INTO credential_spend_v2(day, credential_id, owner_principal, profile_id, model, actor_principal, project_id, workspace_id, requests, input, output, cost_usd) VALUES(?,?,?,?,?,?,?,?,1,?,?,?)
      ON CONFLICT(day, credential_id, model, actor_principal, project_id, workspace_id) DO UPDATE SET requests=requests+1, input=input+excluded.input, output=output+excluded.output, cost_usd=cost_usd+excluded.cost_usd`,
    new Date().toISOString().slice(0, 10), spend.credentialId, row.owner_principal, spend.profileId, spend.model, spend.attribution?.principalId ?? '', spend.attribution?.projectId ?? '', spend.attribution?.workspaceId ?? '', spend.input, spend.output, spend.costUsd);
  }

  /** What paid for one profile's model requests over the last `days` UTC days (today included), newest day first: one
   * row per day, payer (a person's own accounts, or null for the profile's), model, and the turn's starter (`system`
   * for a turn no one started), project and workspace, each null when not recorded. */
  credentialSpend(profileId: string, days: number): CredentialSpendRow[] {
    this.#credentialSpendTable();
    const since = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    return this.ctx.storage.sql.exec<{ day: string; owner_principal: string | null; model: string; actor_principal: string | null; project_id: string | null; workspace_id: string | null; requests: number; input: number; output: number; cost_usd: number }>(
      `SELECT day, owner_principal, model, actor_principal, project_id, workspace_id, SUM(requests) AS requests, SUM(input) AS input, SUM(output) AS output, SUM(cost_usd) AS cost_usd FROM (${CREDENTIAL_SPEND_ROWS})
      WHERE profile_id = ? AND day >= ? GROUP BY day, owner_principal, model, actor_principal, project_id, workspace_id ORDER BY day DESC, cost_usd DESC, model`,
      profileId, since,
    ).toArray().map(row => ({ day: row.day, principalId: row.owner_principal, model: row.model, actorId: row.actor_principal, projectId: row.project_id, workspaceId: row.workspace_id, requests: row.requests, input: row.input, output: row.output, costUsd: row.cost_usd }));
  }

  /** Each account's usage: a report or why its read failed. API keys report none, so they are not read. */
  async cloudUsage(profileId: string, providerId: string | null, refresh = false): Promise<ProviderUsage> {
    const accounts = (await this.cloudCredentialAccounts(profileId, providerId ?? undefined)).filter(account => account.type !== 'api_key');
    const generatedAt = new Date().toISOString();
    const reports: ProviderUsage['reports'][number][] = [];
    const errors: ProviderUsage['errors'][number][] = [];
    const config = this.config();
    if (!config) throw new Error('Vault is not configured');
    await Promise.all(accounts.map(async account => {
      const failed = (message: string): void => { errors.push({ credentialId: account.id, provider: account.provider, account: account.identity, message }); };
      const cached = this.ctx.storage.sql.exec<{ observed_at: number; report_json: string | null; error: string | null }>('SELECT observed_at, report_json, error FROM cloud_account_health WHERE profile_id = ? AND credential_id = ?', profileId, account.id).toArray()[0];
      if (!refresh && cached && Date.now() - cached.observed_at < 60_000) {
        if (cached.report_json) reports.push({ ...providerUsageReportSchema.parse(JSON.parse(cached.report_json)), credentialId: account.id });
        if (cached.error) failed(cached.error);
        return;
      }
      try {
        const row = this.ctx.storage.sql.exec<ProfileCredentialRow>("SELECT rowid AS row_id, id, provider, sealed_json, revision, expires_at, state, updated_at FROM inference_credentials WHERE profile_id = ? AND rowid = ? AND state = 'active'", profileId, Number(account.id)).toArray()[0];
        if (!row) throw new Error('The account is no longer active.');
        const credential = await openVaultCredential(row, credentialProtocolBase64.decode(config.vault_key));
        if (credential.type === 'api_key') return;
        const report = await collectUsage(credential);
        this.assertProfileAccess(profileId);
        if (this.credential(row.id, profileId)?.state !== 'active') return;
        // A read that answers with no used-up shared window proves the account serves again: its pause (a refused request's
        // cooldown, which can run to the reset the provider named, up to a week) ends now rather than at that time.
        const observation = usageObservation(report);
        const available = observation !== undefined && observation.exhausted === undefined;
        this.ctx.storage.sql.exec(`INSERT INTO cloud_account_health(profile_id, credential_id, cooldown_until, observed_at, report_json, error) VALUES (?, ?, 0, ?, ?, NULL) ON CONFLICT(profile_id, credential_id) DO UPDATE SET observed_at = excluded.observed_at, report_json = excluded.report_json, error = NULL,
          cooldown_until = CASE WHEN ? THEN 0 ELSE cooldown_until END, cooldown_reason = CASE WHEN ? THEN NULL ELSE cooldown_reason END`, profileId, account.id, Date.now(), JSON.stringify(report), available ? 1 : 0, available ? 1 : 0);
        reports.push({ ...report, credentialId: account.id });
      } catch (error) {
        // Which way the provider's usage read failed, as a sentence the account's row shows; inference is unaffected.
        const message = !(error instanceof ProviderUsageError) ? error instanceof Error ? error.message : String(error)
          : error.kind === 'rejected' ? `The provider refused the usage read (HTTP ${error.status ?? '?'}${error.reason ? `, ${error.reason}` : ''}).${error.reason?.includes('needs scope') ? ' Sign in again to grant it.' : ''}`
          : error.kind === 'network' ? 'The usage read did not reach the provider.'
          : error.kind === 'unsupported' ? 'The provider does not report usage for this account.'
          : 'The provider answered the usage read with something unexpected.';
        this.ctx.storage.sql.exec('INSERT INTO cloud_account_health(profile_id, credential_id, cooldown_until, observed_at, report_json, error) VALUES (?, ?, 0, ?, NULL, ?) ON CONFLICT(profile_id, credential_id) DO UPDATE SET observed_at = excluded.observed_at, report_json = NULL, error = excluded.error', profileId, account.id, Date.now(), message);
        failed(message);
      }
    }));
    this.assertProfileAccess(profileId);
    return { generatedAt, reports, errors };
  }

  private cloudAccountHealthReady = false;
  private ensureCloudAccountHealth(): void {
    if (this.cloudAccountHealthReady) return;
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS cloud_account_health(profile_id TEXT NOT NULL, credential_id TEXT NOT NULL, cooldown_until INTEGER NOT NULL DEFAULT 0, observed_at INTEGER NOT NULL DEFAULT 0, report_json TEXT, error TEXT, cooldown_reason TEXT, signin_reason TEXT, PRIMARY KEY(profile_id, credential_id))');
    // Health recorded before a cooldown kept its reason, or before a refused sign-in was kept.
    const columns = new Set(this.ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(cloud_account_health)').toArray().map(column => column.name));
    if (!columns.has('cooldown_reason')) this.ctx.storage.sql.exec('ALTER TABLE cloud_account_health ADD COLUMN cooldown_reason TEXT');
    if (!columns.has('signin_reason')) this.ctx.storage.sql.exec('ALTER TABLE cloud_account_health ADD COLUMN signin_reason TEXT');
    this.cloudAccountHealthReady = true;
  }

  /** The provider refused the account's sign-in, as `reason` says: inference skips it until it is signed in again or a
   * token refresh succeeds. When it newly refuses a person's own account, that person is told, and no one else (Q-P8). */
  private refuseSignIn(profileId: string, credentialId: string, reason: string): void {
    this.ensureCloudAccountHealth();
    const owner = personalCredentialsOwner(profileId);
    const refused = this.ctx.storage.sql.exec<{ signin_reason: string | null }>('SELECT signin_reason FROM cloud_account_health WHERE profile_id = ? AND credential_id = ?', profileId, credentialId).toArray()[0]?.signin_reason;
    this.ctx.storage.sql.exec('INSERT INTO cloud_account_health(profile_id, credential_id, signin_reason) VALUES (?, ?, ?) ON CONFLICT(profile_id, credential_id) DO UPDATE SET signin_reason = excluded.signin_reason', profileId, credentialId, reason.slice(0, 200) || 'refused');
    if (refused) return;
    this.needsYouChanged();
    if (owner === null) return;
    const account = this.ctx.storage.sql.exec<{ provider: string; account_json: string | null }>('SELECT provider, account_json FROM inference_credentials WHERE profile_id = ? AND rowid = ?', profileId, Number(credentialId)).toArray()[0];
    if (!account) return;
    const detail = { provider: account.provider, label: accountLabel(credentialId, account.account_json ? SignedInAccountSchema.parse(JSON.parse(account.account_json)) : null) };
    this.ctx.storage.sql.exec("INSERT INTO principal_notices(principal_id, at, kind, actor_principal, detail_json) VALUES (?, ?, 'provider.signin-refused', ?, ?)", owner, Date.now(), SYSTEM_ACTOR, JSON.stringify(detail));
  }

  /** Takes an account out until the provider's reset when it named one, up to a week (a used-up weekly window), else
   * for a short backoff; a used-up usage window keeps it out longer. A refused sign-in (`signIn`) keeps it out until it
   * is signed in again (`until` Infinity). Answers its label and when it is usable again. */
  async cloudCredentialFailure(input: AccountFailure): Promise<{ label: string; until: number }> {
    await this.ensureInference();
    this.assertProfileAccess(input.profileId);
    this.ensureCloudAccountHealth();
    const now = Date.now();
    const account = this.ctx.storage.sql.exec<{ account_json: string | null }>('SELECT account_json FROM inference_credentials WHERE profile_id = ? AND rowid = ?', input.profileId, Number(input.credentialId)).toArray()[0]?.account_json;
    const label = accountLabel(input.credentialId, account ? SignedInAccountSchema.parse(JSON.parse(account)) : null);
    if (input.kind === 'signIn') {
      this.refuseSignIn(input.profileId, input.credentialId, input.reason);
      return { label, until: Number.POSITIVE_INFINITY };
    }
    const until = input.until === undefined ? now + (input.kind === 'rotate' ? 60_000 : 5_000) : Math.max(now + 1_000, Math.min(input.until, now + 7 * 24 * 3_600_000));
    const reason = input.reason.slice(0, 500) || (input.kind === 'rotate' ? 'The provider refused this account' : 'The provider rejected its sign-in');
    this.ctx.storage.sql.exec(`INSERT INTO cloud_account_health(profile_id, credential_id, cooldown_until, cooldown_reason) VALUES (?, ?, ?, ?) ON CONFLICT(profile_id, credential_id) DO UPDATE SET
      cooldown_reason = CASE WHEN excluded.cooldown_until >= cooldown_until THEN excluded.cooldown_reason ELSE cooldown_reason END, cooldown_until = MAX(cooldown_until, excluded.cooldown_until)`, input.profileId, input.credentialId, until, reason);
    const { out } = accountHealth(this.ctx.storage.sql.exec<AccountHealthRow>('SELECT credential_id, cooldown_until, cooldown_reason, report_json FROM cloud_account_health WHERE profile_id = ? AND credential_id = ?', input.profileId, input.credentialId).toArray()[0], now);
    return { label, until: out?.until ?? until };
  }

  async cloudSetApiKey(input: { profileId: string; providerId: string; key: string }): Promise<void> {
    await this.ensureInference();
    this.assertProfileAccess(input.profileId);
    const descriptor = describeCloudProviders(this.credentialProfile(input.profileId).settings).find(provider => provider.id === input.providerId);
    if (!descriptor?.supportsApiKey) throw new Error('This provider does not accept API-key credentials');
    await this.putBrowserApiKey(input.profileId, descriptor.credentialProvider, input.key);
  }

  /** The profile's chat, image and decision models for pickers: those its accounts offer, each with when it is
   * unavailable and why. GitSpace's Workers AI rows (`workers-ai/<model>`) are listed only when the AI binding offers
   * the model, or while it has answered no listing. */
  async cloudModels(profileId: string) {
    const catalog = await this.profileCatalog(profileId);
    const accounts = (await this.cloudCredentialAccounts(profileId)).map(connectionAccount);
    const { settings } = this.profiles.form(profileId);
    const offer = await aiOffers.models(this.env.AI);
    const now = Date.now();
    return { models: offeredChatModels(listCloudModels(settings, catalog, accounts, now), offer), imageModels: listCloudModelsOfType('image', settings, catalog, accounts, now), decisionModels: listCloudModelsOfType('classifier', settings, catalog, accounts, now) };
  }

  /** Every provider a profile may allow, with its models (`inference.models`): those of `profileId`'s accounts as it
   * last read them, with the model servers it defines; the default profile's when null. GitSpace's own only while the
   * platform offers credits. */
  async modelProviders(profileId: string | null): Promise<ModelProvider[]> {
    await this.ensureInference();
    this.ensureCredentialModels();
    const id = profileId ?? this.profiles.defaultProfileId(), { settings } = this.profiles.form(id);
    const stored = this.ctx.storage.sql.exec<{ rows_json: string }>('SELECT rows_json FROM profile_catalogs WHERE profile_id = ?', id).toArray()[0];
    const credits = await this.creditsOffer().catch(() => null), offer = await aiOffers.models(this.env.AI);
    return describeModelProviders(settings, stored ? ProfileCatalogSchema.parse(JSON.parse(stored.rows_json)) : {}).filter(provider => !provider.connect.credits || credits !== null)
      .map(provider => { const kept = new Set(offeredChatModels(provider.models.map(model => ({ provider: provider.id, id: model.id })), offer).map(model => model.id)); return { ...provider, models: provider.models.filter(model => kept.has(model.id)) }; });
  }

  /** pi.dev's published rows, by provider shard, shared by every profile of the account (pi keeps their 4-hour TTL). */
  private readonly publishedRows = createDurableModelsStore({
    read: name => this.ctx.storage.get<unknown>(`vault-catalog:${name}`),
    write: (name, value) => this.ctx.storage.put(`vault-catalog:${name}`, value),
    delete: async name => { await this.ctx.storage.delete(`vault-catalog:${name}`); },
  });
  private readonly catalogBuilds = new Map<string, Promise<ProfileCatalog>>();

  /** A profile's source models by provider (`ProfileCatalog`) as JSON, for every provider it has an account for, people's
   * own that pay in it included: pi-ai's rows, pi.dev's published rows over them, and the models its accounts list that
   * neither has. `refresh` reads pi.dev and the accounts' lists past their caches. */
  async cloudProfileCatalog(profileId: string, refresh = false): Promise<string> {
    return JSON.stringify(await this.profileCatalog(profileId, refresh));
  }

  /** One build runs per profile at a time; callers share it. */
  private profileCatalog(profileId: string, refresh = false): Promise<ProfileCatalog> {
    const running = this.catalogBuilds.get(profileId);
    if (running && !refresh) return running;
    const build = this.buildProfileCatalog(profileId, refresh).finally(() => { if (this.catalogBuilds.get(profileId) === build) this.catalogBuilds.delete(profileId); });
    this.catalogBuilds.set(profileId, build);
    return build;
  }

  private async buildProfileCatalog(profileId: string, refresh: boolean): Promise<ProfileCatalog> {
    const accounts = (await this.cloudCredentialAccounts(profileId)).map(({ id, provider }) => ({ store: profileId, id, provider }));
    // Of the kinds the profile lets, people's own accounts pay too: a provider only they are connected to needs its models.
    const kinds = personalCredentialsOwner(profileId) === null ? personalKinds(this.requireInferenceProfile(profileId).settings) ?? [] : [];
    if (kinds.length) {
      const own = this.ctx.storage.sql.exec<{ profile_id: string; row_id: number; provider: string; expires_at: number }>("SELECT c.profile_id, c.rowid AS row_id, c.provider, c.expires_at FROM inference_credentials c JOIN principals p ON c.profile_id = ? || p.principal_id WHERE c.state = 'active' AND COALESCE(p.status, 'active') = 'active' ORDER BY c.rowid", personalCredentialsId(''));
      for (const row of own) if (kinds.includes(`${row.provider}:${row.expires_at === 0 ? 'api_key' : 'subscription'}`)) accounts.push({ store: row.profile_id, id: String(row.row_id), provider: row.provider });
    }
    await Promise.all(accounts.filter(account => ACCOUNT_MODEL_PROVIDERS[account.provider] === true).map(account => this.readAccountModels(account.store, account.id, refresh)));
    const enabled = [...new Set(accounts.map(account => account.provider))];
    const sources = publishedProviderSource().filter(provider => enabled.includes(provider.id));
    const registry = createModels({ authContext: noAmbientAuth, modelsStore: this.publishedRows });
    for (const provider of sources) registry.setProvider({ ...provider, auth: { apiKey: { name: 'Public catalog', resolve: async () => ({ auth: { apiKey: 'catalog-only' }, source: 'Public catalog' }) } } });
    // A failed publication read leaves a provider on pi-ai's pinned rows (and pi.dev's last stored ones).
    await registry.refresh({ allowNetwork: true, force: refresh, providers: enabled });
    const listed = new Map([...new Set(accounts.map(account => account.store))].flatMap(store => [...this.storedAccountModels(store)]));
    const catalog: Record<string, AnyModel[]> = {};
    for (const provider of sources) {
      const rows = provider.getAllModels?.() ?? provider.getModels();
      const own = accounts.filter(account => account.provider === provider.id).flatMap(account => listed.get(account.id) ?? []);
      catalog[provider.id] = own.length ? withListedModels(rows, own) : [...rows];
    }
    this.assertProfileAccess(profileId);
    this.ctx.storage.sql.exec('INSERT INTO profile_catalogs(profile_id, built_at, rows_json) VALUES (?, ?, ?) ON CONFLICT(profile_id) DO UPDATE SET built_at = excluded.built_at, rows_json = excluded.rows_json', profileId, Date.now(), JSON.stringify(catalog));
    return catalog;
  }

  /** Reads an account's own model list when its stored one is older than 6 hours (5 minutes after a failed read), or
   * on `refresh`. A failed read keeps the last list and records why. */
  private async readAccountModels(profileId: string, credentialId: string, refresh: boolean): Promise<void> {
    // Reading the list refreshes the login (its token rotates).
    if (isAsleep(this.env)) return;
    const now = Date.now();
    const cached = this.ctx.storage.sql.exec<{ observed_at: number; error: string | null }>('SELECT observed_at, error FROM credential_models WHERE profile_id = ? AND credential_id = ?', profileId, credentialId).toArray()[0];
    if (!refresh && cached && now - cached.observed_at < (cached.error === null ? ACCOUNT_MODELS_TTL_MS : ACCOUNT_MODELS_RETRY_MS)) return;
    try {
      const owner = personalCredentialsOwner(profileId);
      const resolved = await this.cloudResolveCredential({ profileId, credentialId, ...(owner === null ? {} : { people: [owner] }) });
      const models = await listAccountModels(resolved.credential.type === 'api_key' ? { provider: resolved.provider, type: 'api_key', key: resolved.credential.key } : { provider: resolved.provider, type: 'oauth', access: resolved.credential.access });
      this.ctx.storage.sql.exec('INSERT INTO credential_models(profile_id, credential_id, observed_at, models_json, error) VALUES (?, ?, ?, ?, NULL) ON CONFLICT(profile_id, credential_id) DO UPDATE SET observed_at = excluded.observed_at, models_json = excluded.models_json, error = NULL', profileId, credentialId, Date.now(), JSON.stringify(models));
    } catch (error) {
      const message = error instanceof ProviderRefreshError ? `The provider refused the model list (HTTP ${error.status ?? '?'}${error.reason ? `, ${error.reason}` : ''})` : error instanceof Error ? error.message : String(error);
      this.ctx.storage.sql.exec('INSERT INTO credential_models(profile_id, credential_id, observed_at, models_json, error) VALUES (?, ?, ?, NULL, ?) ON CONFLICT(profile_id, credential_id) DO UPDATE SET observed_at = excluded.observed_at, error = excluded.error', profileId, credentialId, Date.now(), message.slice(0, 500));
    }
  }

  /** Each account's last read model list, by credential id; an account never read, or whose reads all failed, has none. */
  private storedAccountModels(profileId: string): Map<string, AccountModel[]> {
    this.ensureCredentialModels();
    return new Map(this.ctx.storage.sql.exec<{ credential_id: string; models_json: string | null }>('SELECT credential_id, models_json FROM credential_models WHERE profile_id = ? AND models_json IS NOT NULL', profileId).toArray()
      .map(row => [row.credential_id, z.array(accountModelSchema).parse(JSON.parse(row.models_json ?? '[]'))]));
  }

  private credentialModelsReady = false;
  private ensureCredentialModels(): void {
    if (this.credentialModelsReady) return;
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS credential_models(profile_id TEXT NOT NULL, credential_id TEXT NOT NULL, observed_at INTEGER NOT NULL, models_json TEXT, error TEXT, PRIMARY KEY(profile_id, credential_id))');
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS profile_catalogs(profile_id TEXT PRIMARY KEY, built_at INTEGER NOT NULL, rows_json TEXT NOT NULL)');
    this.credentialModelsReady = true;
  }

  private ensureCloudLoginStorage(): void {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS cloud_provider_logins (flow_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, provider TEXT NOT NULL, revision INTEGER NOT NULL, sealed_state TEXT NOT NULL, events_json TEXT NOT NULL, status TEXT NOT NULL, expires_at INTEGER NOT NULL)");
  }

  /** Brings the vault's alarm forward to `at` (at least a second away); a sooner alarm stays. */
  private async scheduleAlarm(at: number): Promise<void> {
    await this.ctx.blockConcurrencyWhile(() => this.alarmBy(at));
  }

  /** `scheduleAlarm` for a caller already blocking concurrency; Infinity sets nothing. */
  private async alarmBy(at: number): Promise<void> {
    if (at === Infinity) return;
    const current = await this.ctx.storage.getAlarm();
    const next = Math.max(Date.now() + 1_000, at);
    if (current === null || next < current) await this.ctx.storage.setAlarm(next);
  }

  private scheduleLoginState(state: LoginState): Promise<void> {
    return this.scheduleAlarm(Math.min(Date.parse(state.expiresAt), 'nextPollAt' in state ? Date.parse(state.nextPollAt) : Infinity));
  }

  /** Forwards the audit outbox, moves blocked bots and the legacy API clients on, tries the unfinished steps of people's
   * leavings again, advances provider logins, and sets the next alarm while any has work left. */
  async alarm(): Promise<void> {
    await this.forwardAudit();
    const bots = await this.advanceBlockedBots();
    const apiClients = await this.advanceApiClientCutover();
    const duePulse = this.slack.duePulseThreads(Date.now());
    for (const item of duePulse) {
      this.ctx.waitUntil((async () => {
        const { processSlackPulse } = await import('./slack-pulse.js');
        await processSlackPulse(this.env, item);
      })().catch((error: unknown) => {
        console.error(JSON.stringify({ event: 'slack_pulse_failed', channel: item.channelId, threadTs: item.threadTs, message: error instanceof Error ? error.message : String(error) }));
      }));
    }
    // Claimed here, so the next alarm set below already counts each as being worked on.
    const leavings = this.leavings.claim(Date.now(), 'due');
    if (leavings.length > 0) this.ctx.waitUntil(finishLeavings(this.env, leavings));
    this.tellJoinsWaiting();
    this.ensureCloudLoginStorage();
    const rows = this.ctx.storage.sql.exec<CloudLoginRow>("SELECT * FROM cloud_provider_logins WHERE status != 'done'").toArray();
    if (rows.length) await this.ctx.storage.setAlarm(Date.now() + 30_000);
    for (const row of rows) {
      try {
        await this.advanceCloudLogin({ profileId: row.profile_id, flowId: row.flow_id });
      } catch {
        this.ctx.storage.sql.exec("UPDATE cloud_provider_logins SET status = 'done', sealed_state = '', events_json = json_insert(events_json, '$[#]', json(?)) WHERE flow_id = ? AND revision = ? AND status != 'done'", JSON.stringify({ type: 'done', ok: false, error: 'Authorization is no longer available; start a new login' }), row.flow_id, row.revision);
        this.loginChanged(row.flow_id);
      }
    }
    await this.ctx.blockConcurrencyWhile(async () => {
      const config = this.config();
      const pending = this.ctx.storage.sql.exec<CloudLoginRow>("SELECT * FROM cloud_provider_logins WHERE status != 'done'").toArray();
      let next = Math.min(bots, apiClients, this.leavings.nextAt(), this.githubJoin.nextTell());
      for (const row of pending) {
        if (row.status === 'busy') { next = Math.min(next, Date.now() + 30_000); continue; }
        if (isUpstreamOAuthProvider(row.provider)) { next = Math.min(next, Date.now() + 20_000, row.expires_at); continue; }
        if (!config) throw new Error('Vault is not configured');
        const state = loginStateSchema.parse(JSON.parse(await openVaultText(row.sealed_state, credentialProtocolBase64.decode(config.vault_key), JSON.stringify(['provider-login/v1', row.profile_id, row.flow_id, row.revision]))));
        next = Math.min(next, Date.parse(state.expiresAt), 'nextPollAt' in state ? Date.parse(state.nextPollAt) : Infinity);
      }
      const nextPulse = this.slack.nextPulseAlarm();
      if (nextPulse !== null) next = Math.min(next, nextPulse);
      if (this.ctx.storage.sql.exec('SELECT 1 FROM account_audit WHERE forwarded_at IS NULL LIMIT 1').toArray().length) next = Math.min(next, Date.now() + AUDIT_FORWARD_RETRY_MS);
      if (next === Infinity) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(Math.max(Date.now() + 1_000, next));
    });
  }

  private loginRow(profileId: string, flowId: string): CloudLoginRow {
    this.ensureCloudLoginStorage();
    this.assertProfileAccess(profileId);
    const row = this.ctx.storage.sql.exec<CloudLoginRow>('SELECT * FROM cloud_provider_logins WHERE flow_id = ? AND profile_id = ?', flowId, profileId).toArray()[0];
    if (!row) throw new Error('Login flow is unavailable');
    return row;
  }

  private async loginEventsForState(profileId: string, flowId: string, revision: number, state: LoginState): Promise<ProviderLoginEvent[]> {
    const view = publicLogin(state);
    switch (view.kind) {
      case 'code': return [{ type: 'auth', url: view.authorizationUrl, launchUrl: view.authorizationUrl, instructions: view.prompt }, { type: 'prompt', promptId: `${flowId}:${revision}`, message: view.prompt, placeholder: 'Paste the full authorization response' }];
      case 'device': return [{ type: 'auth', url: view.authorizationUrl, launchUrl: view.authorizationUrl, instructions: `Enter code ${view.userCode}` }];
      case 'cancelled': return [{ type: 'done', ok: false, error: 'Login cancelled' }];
      case 'complete': {
        const provider = (await this.cloudProviders(profileId)).find(provider => provider.id === view.provider);
        if (!provider) throw new Error('Authorized provider is unavailable');
        return [{ type: 'done', ok: true, provider }];
      }
    }
  }

  /** OpenAI identifies each installation ("agent host") by a stable UUID; one per GitSpace account. */
  private async agentHostId(): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`gitspace-agent-host/v1\n${this.env.ACCOUNT_ID}`)));
    digest[6] = (digest[6]! & 0x0f) | 0x40;
    digest[8] = (digest[8]! & 0x3f) | 0x80;
    const hex = Array.from(digest.subarray(0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  /** The OAuth account a "Sign in again" names by its `providers.list` id: its signed-in identity and its label. Null
   * when the profile has no such OAuth account of that provider. */
  private async namedLoginAccount(profileId: string, provider: string, accountId: string): Promise<{ identity: string | null; label: string } | null> {
    const config = this.config();
    if (!config) throw new Error('Vault is not configured');
    const rowId = Number(accountId);
    if (!Number.isSafeInteger(rowId) || rowId <= 0) return null;
    const row = this.ctx.storage.sql.exec<ProfileCredentialRow>('SELECT rowid AS row_id, id, provider, sealed_json, revision, expires_at, state, updated_at FROM inference_credentials WHERE profile_id = ? AND provider = ? AND rowid = ?', profileId, provider, rowId).toArray()[0];
    if (!row) return null;
    const credential = await openVaultCredential(row, credentialProtocolBase64.decode(config.vault_key));
    if (credential.type === 'api_key') return null;
    return { identity: credentialIdentity(credential), label: accountLabel(String(row.row_id), credentialAccount(credential)) };
  }

  private async signInAgainOutcome(profileId: string, accountId: string, credential: StoredOAuthCredential): Promise<SignInAgainOutcome> {
    const named = await this.namedLoginAccount(profileId, credential.provider, accountId);
    if (!named) return { kind: 'gone' };
    const signedIn = credentialAccount(credential);
    if (signedIn.identity === null || signedIn.identity === named.identity) return { kind: 'store' };
    const { matches } = await this.accountsMatching(profileId, credential);
    return { kind: 'ask', held: { credential, signedInAs: signedIn.email ?? signedIn.identity, account: named.label }, connected: matches.length > 0 };
  }

  /** Stores a held credential the person confirmed, as any sign-in's, and gives the flow's last event: what was stored,
   * and that the named row was not signed in. */
  private async storeHeldSignIn(profileId: string, held: HeldSignIn): Promise<ProviderLoginEvent> {
    const stored = await this.uploadCredential(profileId, { provider: held.credential.provider, credential: { ...held.credential, type: 'oauth' } });
    const provider = (await this.cloudProviders(profileId)).find(candidate => candidate.id === held.credential.provider);
    if (!provider) return { type: 'done', ok: false, error: 'Authorized provider is unavailable' };
    return { type: 'done', ok: true, provider, message: `${stored === 'refreshed' ? `Refreshed ${held.signedInAs}` : `Added ${held.signedInAs} as a new account`}. ${held.account} was not signed in again.` };
  }

  private async startUpstreamLogin(profileId: string, provider: UpstreamOAuthProvider, accountId: string | undefined): Promise<{ flowId: string }> {
    // Pi's ChatGPT login listens on a fixed loopback port in this isolate until it returns, so a sign-in left unfinished
    // (a closed dialog, a reloaded tab) made every later one fail with "Port 1455 is in use". A new sign-in ends them first.
    const unfinished = [...this.upstreamLogins.values()].filter(login => login.provider === provider);
    for (const login of unfinished) login.abort.abort(new Error('A newer sign-in replaced this one'));
    await Promise.all(unfinished.map(login => login.settled));
    const flowId = crypto.randomUUID();
    const deviceId = await this.agentHostId();
    this.ensureCloudLoginStorage();
    this.assertProfileAccess(profileId);
    // Nothing secret persists for these flows: their state lives in this object's memory.
    this.ctx.storage.sql.exec("INSERT INTO cloud_provider_logins VALUES (?, ?, ?, 0, '', '[]', 'pending', ?)", flowId, profileId, provider, Date.now() + 15 * 60_000);
    const settled = Promise.withResolvers<void>();
    const running: UpstreamLogin = { provider, abort: new AbortController(), answer: null, confirm: null, settled: settled.promise };
    this.upstreamLogins.set(flowId, running);
    const append = (event: ProviderLoginEvent) => {
      this.ctx.storage.sql.exec("UPDATE cloud_provider_logins SET events_json = json_insert(events_json, '$[#]', json(?)) WHERE flow_id = ? AND status != 'done'", JSON.stringify(event), flowId);
      this.loginChanged(flowId);
    };
    const finish = (event: ProviderLoginEvent) => {
      this.ctx.storage.sql.exec("UPDATE cloud_provider_logins SET status = 'done', events_json = json_insert(events_json, '$[#]', json(?)) WHERE flow_id = ? AND status != 'done'", JSON.stringify(event), flowId);
      this.loginChanged(flowId);
    };
    void (async () => {
      try {
        const credential = await upstreamOAuth(provider).login({
          signal: running.abort.signal,
          notify: event => { const shown = upstreamLoginEvent(event); if (shown) append(shown); },
          prompt: prompt => {
            const { promise, resolve, reject } = Promise.withResolvers<string>();
            const cancel = () => reject(new Error('Login prompt was cancelled'));
            prompt.signal?.addEventListener('abort', cancel, { once: true });
            running.abort.signal.addEventListener('abort', cancel, { once: true });
            const revision = this.ctx.storage.sql.exec<{ revision: number }>("UPDATE cloud_provider_logins SET revision = revision + 1 WHERE flow_id = ? RETURNING revision", flowId).one().revision;
            const promptId = `${flowId}:${revision}`;
            running.answer = { promptId, resolve };
            append({ type: 'prompt', promptId, ...upstreamPromptText(prompt) });
            return promise;
          },
        }, { getDeviceId: () => deviceId });
        const stored = storedUpstreamCredential(provider, credential);
        const asked = await this.ctx.blockConcurrencyWhile(async () => {
          if (this.loginRow(profileId, flowId).status === 'done') return null;
          const outcome = accountId === undefined ? null : await this.signInAgainOutcome(profileId, accountId, stored);
          if (outcome?.kind === 'ask') return outcome;
          if (outcome?.kind === 'gone') { finish({ type: 'done', ok: false, error: ACCOUNT_NOT_CONNECTED }); return null; }
          await this.uploadCredential(profileId, { provider, credential: { ...stored, type: 'oauth' } });
          const view = (await this.cloudProviders(profileId)).find(candidate => candidate.id === provider);
          finish(view ? { type: 'done', ok: true, provider: view } : { type: 'done', ok: false, error: 'Authorized provider is unavailable' });
          return null;
        });
        if (!asked) return;
        // The held credential lives only in this task: an abort (Cancel, expiry, a newer sign-in) or a restart drops it.
        const answer = Promise.withResolvers<boolean>();
        running.abort.signal.throwIfAborted();
        running.abort.signal.addEventListener('abort', () => answer.reject(new Error('Login prompt was cancelled')), { once: true });
        const revision = this.ctx.storage.sql.exec<{ revision: number }>("UPDATE cloud_provider_logins SET revision = revision + 1 WHERE flow_id = ? RETURNING revision", flowId).one().revision;
        const promptId = `${flowId}:${revision}`;
        running.confirm = { promptId, resolve: answer.resolve };
        append({ type: 'confirm', promptId, signedInAs: asked.held.signedInAs, account: asked.held.account, connected: asked.connected });
        if (!await answer.promise) { finish({ type: 'done', ok: false, error: 'Login cancelled' }); return; }
        await this.ctx.blockConcurrencyWhile(async () => {
          if (this.loginRow(profileId, flowId).status !== 'done') finish(await this.storeHeldSignIn(profileId, asked.held));
        });
      } catch (error) {
        const reason = running.abort.signal.reason instanceof Error ? running.abort.signal.reason.message : null;
        finish({ type: 'done', ok: false, error: reason ?? `Sign-in failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 240)}` });
      } finally {
        this.upstreamLogins.delete(flowId);
        settled.resolve();
      }
    })();
    // Alarms keep this object resident while the in-memory flow waits on the provider.
    await this.scheduleAlarm(Date.now() + 20_000);
    return { flowId };
  }

  async cloudLoginStart(input: { profileId: string; providerId: string; accountId?: string }): Promise<{ flowId: string }> {
    await this.ensureInference();
    this.assertProfileAccess(input.profileId);
    const descriptor = describeCloudProviders(this.credentialProfile(input.profileId).settings).find(provider => provider.id === input.providerId);
    if (!descriptor?.supportsOAuth) throw new Error('This provider is unavailable for OAuth sign-in');
    if (input.accountId !== undefined && !await this.namedLoginAccount(input.profileId, descriptor.credentialProvider, input.accountId)) throw new Error(ACCOUNT_NOT_CONNECTED);
    if (isUpstreamOAuthProvider(input.providerId)) return this.startUpstreamLogin(input.profileId, input.providerId, input.accountId);
    const provider = gitspaceOAuthProviderSchema.parse(input.providerId);
    const transition = await beginLogin({ provider });
    this.assertProfileAccess(input.profileId);
    const flowId = crypto.randomUUID();
    const config = this.config();
    if (!config) throw new Error('Vault is not configured');
    const sealed = await sealVaultText(JSON.stringify({ ...transition.state, ...(input.accountId === undefined ? {} : { namedAccount: input.accountId }) }), credentialProtocolBase64.decode(config.vault_key), JSON.stringify(['provider-login/v1', input.profileId, flowId, 0]));
    const events = await this.loginEventsForState(input.profileId, flowId, 0, transition.state);
    this.ensureCloudLoginStorage();
    this.assertProfileAccess(input.profileId);
    this.ctx.storage.sql.exec("INSERT INTO cloud_provider_logins VALUES (?, ?, ?, 0, ?, ?, 'pending', ?)", flowId, input.profileId, provider, sealed, JSON.stringify(events), Date.parse(transition.state.expiresAt));
    await this.scheduleLoginState(transition.state);
    return { flowId };
  }

  /** A watching tab hears of every event the step appended. */
  private async advanceCloudLogin(input: { profileId: string; flowId: string }, response?: { promptId: string; value: string }): Promise<void> {
    const before = this.loginEventCount(input.flowId);
    try { await this.stepCloudLogin(input, response); }
    finally { if (this.loginEventCount(input.flowId) !== before) this.loginChanged(input.flowId); }
  }

  private async stepCloudLogin(input: { profileId: string; flowId: string }, response?: { promptId: string; value: string }): Promise<void> {
    const row = this.loginRow(input.profileId, input.flowId);
    if (row.status === 'done') return;
    if (isUpstreamOAuthProvider(row.provider)) {
      const running = this.upstreamLogins.get(row.flow_id);
      if (!running) {
        this.ctx.storage.sql.exec("UPDATE cloud_provider_logins SET status = 'done', events_json = json_insert(events_json, '$[#]', json(?)) WHERE flow_id = ? AND status != 'done'", JSON.stringify({ type: 'done', ok: false, error: 'Sign-in was interrupted; start again' }), row.flow_id);
        return;
      }
      if (row.expires_at <= Date.now()) { running.abort.abort(new Error('Login expired; start again')); return; }
      if (!response) return;
      if (running.confirm) {
        if (running.confirm.promptId !== response.promptId) throw new Error('Login prompt is no longer current');
        const confirmed = loginConfirmed(response.value);
        const { resolve } = running.confirm;
        running.confirm = null;
        resolve(confirmed);
        // The flow's task stores or drops the credential and ends the flow before the answer returns.
        await running.settled;
        return;
      }
      if (!running.answer || running.answer.promptId !== response.promptId) throw new Error('Login prompt is no longer current');
      const { resolve } = running.answer;
      running.answer = null;
      // Retire the answered prompt so the dialog stops offering it.
      this.ctx.storage.sql.exec("UPDATE cloud_provider_logins SET revision = revision + 1, events_json = json_insert(events_json, '$[#]', json(?)) WHERE flow_id = ?", JSON.stringify({ type: 'progress', message: 'Authorization response received' }), row.flow_id);
      resolve(loopbackCallback(response.value));
      return;
    }
    if (row.status === 'busy' && this.activeLoginAttempts.has(row.flow_id)) return;
    if (row.status === 'busy') {
      this.ctx.storage.sql.exec("UPDATE cloud_provider_logins SET status = 'done', sealed_state = '', events_json = json_insert(events_json, '$[#]', json(?)) WHERE flow_id = ? AND revision = ?", JSON.stringify({ type: 'done', ok: false, error: 'Authorization was interrupted; start a new login' }), row.flow_id, row.revision);
      return;
    }
    if (row.expires_at <= Date.now()) {
      this.ctx.storage.sql.exec("UPDATE cloud_provider_logins SET status = 'done', sealed_state = '', events_json = json_insert(events_json, '$[#]', json(?)) WHERE flow_id = ? AND revision = ?", JSON.stringify({ type: 'done', ok: false, error: 'Login expired; start again' }), row.flow_id, row.revision);
      return;
    }
    const config = this.config();
    if (!config) throw new Error('Vault is not configured');
    const vaultKey = credentialProtocolBase64.decode(config.vault_key);
    const opened: unknown = JSON.parse(await openVaultText(row.sealed_state, vaultKey, JSON.stringify(['provider-login/v1', row.profile_id, row.flow_id, row.revision])));
    const state = loginStateSchema.parse(opened);
    const { namedAccount, held } = signInAgainStateSchema.parse(opened);
    if (response && response.promptId !== `${row.flow_id}:${row.revision}`) throw new Error('Login prompt is no longer current');
    if (held) {
      if (!response) return;
      const confirmed = loginConfirmed(response.value);
      await this.ctx.blockConcurrencyWhile(async () => {
        const current = this.loginRow(row.profile_id, row.flow_id);
        if (current.status !== 'pending' || current.revision !== row.revision) return;
        const event: ProviderLoginEvent = confirmed ? await this.storeHeldSignIn(row.profile_id, held) : { type: 'done', ok: false, error: 'Login cancelled' };
        this.ctx.storage.sql.exec("UPDATE cloud_provider_logins SET status = 'done', revision = revision + 1, sealed_state = '', events_json = json_insert(events_json, '$[#]', json(?)) WHERE flow_id = ? AND revision = ? AND status = 'pending'", JSON.stringify(event), row.flow_id, row.revision);
      });
      return;
    }
    if (!response && (state.kind === 'code' || state.kind === 'complete' || state.kind === 'cancelled')) return;
    if (!response && 'nextPollAt' in state && Date.parse(state.nextPollAt) > Date.now()) return;
    const claimed = this.ctx.storage.sql.exec("UPDATE cloud_provider_logins SET status = 'busy', events_json = CASE WHEN ? THEN json_insert(events_json, '$[#]', json(?)) ELSE events_json END WHERE flow_id = ? AND revision = ? AND status = 'pending'", response ? 1 : 0, JSON.stringify({ type: 'progress', message: 'Authorization response received' }), row.flow_id, row.revision).rowsWritten;
    if (!claimed) return;
    this.activeLoginAttempts.add(row.flow_id);
    try {
      // Commit a recovery wakeup before any non-replayable provider exchange.
      await this.scheduleAlarm(Date.now() + 30_000);
      const transition = response ? await respondLogin(state, { code: response.value }) : await pollLogin(state);
      await this.ctx.blockConcurrencyWhile(async () => {
        const current = this.loginRow(row.profile_id, row.flow_id);
        if (current.status !== 'busy' || current.revision !== row.revision) return;
        const outcome = transition.kind === 'complete' && namedAccount !== undefined ? await this.signInAgainOutcome(row.profile_id, namedAccount, transition.credential) : null;
        if (outcome?.kind === 'gone') {
          this.ctx.storage.sql.exec("UPDATE cloud_provider_logins SET status = 'done', sealed_state = '', events_json = json_insert(events_json, '$[#]', json(?)) WHERE flow_id = ? AND revision = ? AND status = 'busy'", JSON.stringify({ type: 'done', ok: false, error: ACCOUNT_NOT_CONNECTED }), row.flow_id, row.revision);
          return;
        }
        const asked = outcome?.kind === 'ask' ? outcome : null;
        if (transition.kind === 'complete' && !asked) await this.uploadCredential(row.profile_id, { provider: transition.credential.provider, credential: { ...transition.credential, type: 'oauth' } });
        const revision = row.revision + 1;
        // A held credential is sealed with the state, never written to the events; the flow waits for the answer until it expires.
        const sealed = await sealVaultText(JSON.stringify({ ...transition.state, ...(namedAccount === undefined ? {} : { namedAccount }), ...(asked ? { held: asked.held } : {}) }), vaultKey, JSON.stringify(['provider-login/v1', row.profile_id, row.flow_id, revision]));
        const events: ProviderLoginEvent[] = asked
          ? [{ type: 'confirm', promptId: `${row.flow_id}:${revision}`, signedInAs: asked.held.signedInAs, account: asked.held.account, connected: asked.connected }]
          : await this.loginEventsForState(row.profile_id, row.flow_id, revision, transition.state);
        this.assertProfileAccess(row.profile_id);
        this.ctx.storage.sql.exec("UPDATE cloud_provider_logins SET revision = ?, sealed_state = ?, status = ?, events_json = json_insert(events_json, '$[#]', json(?)) WHERE flow_id = ? AND revision = ? AND status = 'busy'", revision, sealed, transition.kind === 'complete' && !asked ? 'done' : 'pending', JSON.stringify(events), row.flow_id, row.revision);
        if (asked) await this.alarmBy(Date.parse(transition.state.expiresAt));
      });
      if (transition.kind !== 'complete') await this.scheduleLoginState(transition.state);
    } catch {
      this.ctx.storage.sql.exec("UPDATE cloud_provider_logins SET status = 'done', events_json = json_insert(events_json, '$[#]', json(?)) WHERE flow_id = ? AND revision = ? AND status = 'busy'", JSON.stringify({ type: 'done', ok: false, error: 'Provider authorization failed; start a new login' }), row.flow_id, row.revision);
    } finally {
      this.activeLoginAttempts.delete(row.flow_id);
    }
  }

  async cloudLoginRespond(input: { profileId: string; flowId: string; promptId: string; value: string }): Promise<void> {
    await this.advanceCloudLogin(input, input);
  }

  cloudLoginCancel(input: { profileId: string; flowId: string }): void {
    const row = this.loginRow(input.profileId, input.flowId);
    if (row.status === 'done') return;
    this.ctx.storage.sql.exec("UPDATE cloud_provider_logins SET status = 'done', revision = revision + 1, sealed_state = '', events_json = json_insert(events_json, '$[#]', json(?)) WHERE flow_id = ?", JSON.stringify({ type: 'done', ok: false, error: 'Login cancelled' }), row.flow_id);
    this.loginChanged(row.flow_id);
    this.upstreamLogins.get(row.flow_id)?.abort.abort();
  }

  async cloudLoginEvents(input: { profileId: string; flowId: string; after?: number }): Promise<{ events: ProviderLoginEvent[]; done: boolean }> {
    await this.advanceCloudLogin(input);
    const row = this.loginRow(input.profileId, input.flowId);
    const stored = z.array(z.unknown()).parse(JSON.parse(row.events_json)).flat();
    const events = stored.map(value => {
      const decoded = ProviderLoginEventCodec.decode(value);
      if (!decoded.ok) throw new Error('Stored login event is malformed');
      if (decoded.value.type === 'prompt' && (row.status !== 'pending' || decoded.value.promptId !== `${row.flow_id}:${row.revision}`)) {
        return { type: 'progress' as const, message: 'Authorization response received' };
      }
      return decoded.value;
    });
    return { events: events.slice(input.after ?? 0), done: row.status === 'done' };
  }

  private loginEventCount(flowId: string): number {
    return this.ctx.storage.sql.exec<{ events: number }>('SELECT json_array_length(events_json) AS events FROM cloud_provider_logins WHERE flow_id = ?', flowId).toArray()[0]?.events ?? 0;
  }

  /** The flow gained events: a watching tab refetches them (`providers.login.events`). */
  private loginChanged(flowId: string): void {
    this.ctx.waitUntil(notifyBrowsers(this.env, [{ ...accountLiveKey(`provider-login:${flowId}`), version: this.loginEventCount(flowId) }]));
  }

  async putBrowserApiKey(profileId: string, provider: string, key: string): Promise<void> {
    await this.ensureInference();
    await this.ctx.blockConcurrencyWhile(() => this.uploadCredential(profileId, { provider, credential: { type: 'api_key', key } }));
  }

  /** Signing out a provider disables its active accounts; none is removed. */
  async logoutBrowserCredentials(profileId: string, provider: string): Promise<void> {
    await this.ensureInference();
    this.credentialProfile(profileId);
    const rows = this.ctx.storage.sql.exec<{ row_id: number }>("SELECT rowid AS row_id FROM inference_credentials WHERE profile_id = ? AND provider = ? AND state = 'active'", profileId, provider).toArray();
    this.ctx.storage.transactionSync(() => {
      for (const row of rows) this.disableCredentialRow(profileId, row.row_id);
    });
  }

  private providerAccount(profileId: string, provider: string, credentialId: string): { row_id: number; state: string; account_json: string | null } {
    const rowId = Number(credentialId);
    const row = Number.isSafeInteger(rowId) && rowId > 0
      ? this.ctx.storage.sql.exec<{ row_id: number; state: string; account_json: string | null }>('SELECT rowid AS row_id, state, account_json FROM inference_credentials WHERE profile_id = ? AND provider = ? AND rowid = ?', profileId, provider, rowId).toArray()[0]
      : undefined;
    if (!row) throw new Error('Account is unavailable');
    return row;
  }

  /** Inference stops using the account; its credential is kept for `enableProviderAccount`. */
  async disableProviderAccount(profileId: string, provider: string, credentialId: string): Promise<void> {
    await this.ensureInference();
    this.credentialProfile(profileId);
    this.ctx.storage.transactionSync(() => { this.disableCredentialRow(profileId, this.providerAccount(profileId, provider, credentialId).row_id); });
  }

  /** Inference may use a disabled account again, under the same id. As an upload would, it supersedes another active
   * account of the same signed-in identity, or another API key. A failure's cooldown ends; a used-up usage window
   * still holds until its reset. */
  async enableProviderAccount(profileId: string, provider: string, credentialId: string): Promise<void> {
    await this.ensureInference();
    this.credentialProfile(profileId);
    this.ensureCloudAccountHealth();
    this.ctx.storage.transactionSync(() => {
      const row = this.providerAccount(profileId, provider, credentialId);
      if (row.state === 'active') return;
      this.ctx.storage.sql.exec("UPDATE inference_credentials SET state = 'active', updated_at = ? WHERE profile_id = ? AND rowid = ?", new Date().toISOString(), profileId, row.row_id);
      this.ctx.storage.sql.exec('UPDATE cloud_account_health SET cooldown_until = 0, cooldown_reason = NULL WHERE profile_id = ? AND credential_id = ?', profileId, String(row.row_id));
      const account = row.account_json === null ? null : SignedInAccountSchema.parse(JSON.parse(row.account_json));
      const others = this.ctx.storage.sql.exec<{ row_id: number; account_json: string | null }>("SELECT rowid AS row_id, account_json FROM inference_credentials WHERE profile_id = ? AND provider = ? AND state = 'active' AND rowid != ?", profileId, provider, row.row_id).toArray();
      for (const other of others) {
        const current = other.account_json === null ? null : SignedInAccountSchema.parse(JSON.parse(other.account_json));
        if (account && current && (account.type === 'api_key' ? current.type === 'api_key' : account.identity !== null && current.identity === account.identity)) this.disableCredentialRow(profileId, other.row_id);
      }
      this.credentialsChanged(profileId);
    });
  }

  /** Deletes an account's credential for good; only its owner's explicit Remove does this. */
  async removeProviderAccount(profileId: string, provider: string, credentialId: string): Promise<void> {
    await this.ensureInference();
    this.credentialProfile(profileId);
    this.ensureCloudAccountHealth();
    this.ctx.storage.transactionSync(() => {
      const { row_id: rowId } = this.providerAccount(profileId, provider, credentialId);
      this.ctx.storage.sql.exec('DELETE FROM cloud_account_health WHERE profile_id = ? AND credential_id = ?', profileId, String(rowId));
      this.ensureCredentialModels();
      this.ctx.storage.sql.exec('DELETE FROM credential_models WHERE profile_id = ? AND credential_id = ?', profileId, String(rowId));
      this.deleteCredentialRow(profileId, rowId);
    });
  }
  private deleteCredentialRow(profileId: string, rowId: number): void {
    this.ctx.storage.sql.exec('DELETE FROM inference_credentials WHERE profile_id = ? AND rowid = ?', profileId, rowId);
    // Account ids are rowids: never hand a removed account's id to a later upload.
    this.ctx.storage.sql.exec('INSERT INTO retired_credential_rowid(id, row_id) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET row_id = MAX(row_id, excluded.row_id)', rowId);
    this.credentialsChanged(profileId);
  }

  /** Every stored copy of the team's keys and sign-ins at model providers, each with what it is a copy of (`id`) and what
   * tells that apart. A profile that was deleted keeps its copies, turned off: they are among these, without a name. */
  private async teamKeyCopies() {
    await this.ensureInference();
    const config = this.config();
    if (!config) throw new Error('Vault is not configured');
    const vaultKey = credentialProtocolBase64.decode(config.vault_key), names = new Map(this.profiles.team().profiles.map(({ id, name }) => [id, name]));
    const mac = await crypto.subtle.importKey('raw', ownedBuffer(vaultKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const rows = this.ctx.storage.sql.exec<ProfileCredentialRow & { profile_id: string }>(
      'SELECT rowid AS row_id, id, provider, sealed_json, revision, expires_at, state, updated_at, profile_id FROM inference_credentials WHERE provider != ? ORDER BY rowid', GITSPACE_PROVIDER,
    ).toArray().filter(({ profile_id }) => personalCredentialsOwner(profile_id) === null);
    return Promise.all(rows.map(async (row) => {
      const credential = await openVaultCredential(row, vaultKey), { type, identity, email } = credentialAccount(credential);
      const shown = credential.type === 'api_key' ? shownOfKey(credential.key) : { ending: null, account: email ?? identity };
      const what = `${row.provider}\n${type}\n${credential.type === 'api_key' ? credential.key : identity ?? row.id}`;
      const id = credentialProtocolBase64.encode(new Uint8Array(await crypto.subtle.sign('HMAC', mac, new TextEncoder().encode(what))));
      return { row, type, ...shown, id, profileName: names.get(row.profile_id) ?? null };
    }));
  }
  async teamKeys(): Promise<TeamKey[]> {
    const keys = new Map<string, TeamKey>();
    for (const { id, type, ending, account, profileName, row } of await this.teamKeyCopies()) {
      const place = { profileId: row.profile_id, profileName, on: row.state === 'active', changedAt: row.updated_at };
      const { places } = keys.get(id) ?? { places: [] };
      keys.set(id, { id, providerId: row.provider, type, ending, account, places: [...places, place] });
    }
    return [...keys.values()];
  }
  /** Writes `key` over every copy of a key, which stays on or off as it was. A deleted profile's copy is deleted: nothing
   * would use the new one. */
  async replaceTeamKey(id: string, key: string): Promise<TeamKey[]> {
    const value = key.trim(), copies = (await this.teamKeyCopies()).filter((copy) => copy.id === id);
    if (copies.length === 0) throw new Error('That key is no longer stored; reload');
    if (copies.some(({ type }) => type !== 'api_key')) throw new Error('That is a sign-in, not a key: sign in again instead');
    for (const { row, profileName } of copies) {
      if (profileName === null) { this.ctx.storage.transactionSync(() => { this.deleteCredentialRow(row.profile_id, row.row_id); }); continue; }
      await this.storeCredential(row.id, storedVaultCredentialSchema.parse({ ...credentialUploadSchema.parse({ provider: row.provider, credential: { type: 'api_key', key: value } }).credential, provider: row.provider }), row.profile_id);
      if (row.state !== 'active') this.disableCredentialRow(row.profile_id, row.row_id);
    }
    return this.teamKeys();
  }
  /** Deletes every copy of a key or sign-in for good. */
  async removeTeamKey(id: string): Promise<TeamKey[]> {
    const copies = (await this.teamKeyCopies()).filter((copy) => copy.id === id);
    if (copies.length === 0) throw new Error('That key is no longer stored; reload');
    this.ensureCloudAccountHealth();
    this.ensureCredentialModels();
    this.ctx.storage.transactionSync(() => {
      for (const { row } of copies) {
        this.ctx.storage.sql.exec('DELETE FROM cloud_account_health WHERE profile_id = ? AND credential_id = ?', row.profile_id, String(row.row_id));
        this.ctx.storage.sql.exec('DELETE FROM credential_models WHERE profile_id = ? AND credential_id = ?', row.profile_id, String(row.row_id));
        this.deleteCredentialRow(row.profile_id, row.row_id);
      }
    });
    return this.teamKeys();
  }

  /** Stores a credential as an account of its provider: over the active account it matches (`refreshed`), else as a new
   * one (`added`). */
  private async uploadCredential(profileId: string, input: unknown): Promise<'refreshed' | 'added'> {
      this.credentialProfile(profileId);
      const parsed = credentialUploadSchema.parse(input);
      const credential = storedVaultCredentialSchema.parse({ ...parsed.credential, provider: parsed.provider });
      const { existing, matches } = await this.accountsMatching(profileId, credential);
      const target = matches[0]?.row;
      // Retain row ids on an identity upsert, but never reuse a disabled row: a delayed
      // logout from another client must not disable a subsequently uploaded key.
      await this.storeCredential(target?.id ?? crypto.randomUUID(), credential, profileId);
      for (const { row } of existing) {
        if (row.id !== target?.id && matches.some((match) => match.row.id === row.id)) this.disableCredentialRow(profileId, row.row_id);
      }
      if (!target && personalCredentialsOwner(profileId) === null) this.profiles.allowConnected(profileId, credential.provider, credential.type === 'api_key' ? 'api_key' : 'oauth');
      return target ? 'refreshed' : 'added';
  }

  /** A profile's active accounts of a credential's provider (`existing`), and those storing the credential replaces
   * (`matches`): the same signed-in identity, the same refresh token when the provider names none, or for an API key the
   * API key. */
  private async accountsMatching(profileId: string, credential: StoredVaultCredential) {
      const config = this.config();
      if (!config) throw new Error('Vault is not configured');
      const rows = this.ctx.storage.sql.exec<ProfileCredentialRow>(
        "SELECT rowid AS row_id, id, provider, sealed_json, revision, expires_at, state, updated_at FROM inference_credentials WHERE profile_id = ? AND provider = ? AND state = 'active' ORDER BY rowid", profileId, credential.provider,
      ).toArray();
      const existing = await Promise.all(rows.map(async (row) => ({ row, credential: await openVaultCredential(row, credentialProtocolBase64.decode(config.vault_key)) })));
      const identity = credentialIdentity(credential);
      const matches = existing.filter(({ credential: current }) => credential.type === 'api_key'
        ? current.type === 'api_key'
        : current.type !== 'api_key' && (identity !== null ? credentialIdentity(current) === identity : current.refresh === credential.refresh));
      return { existing, matches };
  }


  private disableCredentialRow(profileId: string, rowId: number): boolean {
    if (!Number.isSafeInteger(rowId) || rowId <= 0) return false;
    return this.ctx.storage.transactionSync(() => {
      this.credentialProfile(profileId);
      const changed = this.ctx.storage.sql.exec("UPDATE inference_credentials SET state = 'disabled', updated_at = ? WHERE profile_id = ? AND rowid = ? AND state != 'disabled'", new Date().toISOString(), profileId, rowId).rowsWritten;
      if (changed === 0) return false;
      this.credentialsChanged(profileId);
      return true;
    });
  }


  private credentialsChanged(profileId = DEFAULT_INFERENCE_PROFILE_ID): void {
    this.ctx.storage.sql.exec('UPDATE inference_profiles SET credential_generation = MAX(credential_generation + 1, ?) WHERE profile_id = ?', Date.now(), profileId);
    if (profileId === DEFAULT_INFERENCE_PROFILE_ID) this.ctx.storage.sql.exec('UPDATE credential_snapshot SET generation = MAX(generation + 1, ?) WHERE id = 1', Date.now());
    this.needsYouChanged();
  }

  private assertProfileAccess(profileId: string): void {
    if (this.legacyCredentialConflict()) throw new Error('Legacy credentials were written after inference cutover; protected forward repair is required');
    this.credentialProfile(profileId);
  }
  /** One refresh per credential at a time: a caller arriving during a refresh shares its outcome instead of starting
   * another (OAuth refresh tokens rotate). A failure is reported to the caller; the next attempt refreshes again. */
  private singleFlight<T>(running: Map<string, Promise<T>>, key: string, run: () => Promise<T>): Promise<T> {
    const current = running.get(key);
    if (current) return current;
    const started = run().finally(() => running.delete(key));
    running.set(key, started);
    return started;
  }

  private refreshProfileCredential(profileId: string, rowId: number): Promise<void> {
    // The account still works elsewhere with this login: a refresh here would end it there.
    if (isAsleep(this.env)) return Promise.reject(new Error(ASLEEP));
    return this.singleFlight(this.profileRefreshes, `${profileId}:${rowId}`, async () => {
      this.assertProfileAccess(profileId);
      const config = this.config();
      if (!config || !Number.isSafeInteger(rowId) || rowId <= 0) throw new Error('Credential is unavailable');
      const row = this.ctx.storage.sql.exec<ProfileCredentialRow>(
        'SELECT rowid AS row_id, id, provider, sealed_json, revision, expires_at, state, updated_at FROM inference_credentials WHERE profile_id = ? AND rowid = ? AND state = ?',
        profileId, rowId, 'active',
      ).toArray()[0];
      if (!row) throw new Error('Credential is unavailable');
      const vaultKey = credentialProtocolBase64.decode(config.vault_key);
      const credential = await openVaultCredential(row, vaultKey);
      this.assertProfileAccess(profileId);
      if (credential.type === 'api_key') return;
      let refreshed: StoredOAuthCredential;
      try { refreshed = isUpstreamOAuthProvider(credential.provider) ? await refreshUpstreamCredential(credential.provider, credential) : await refreshCredential(credential); }
      catch (error) {
        // A provider that answered and refused the grant needs a new sign-in (an upstream refusal names no status); any
        // other failure may pass on retry. Only the status and the provider's error type are kept.
        if (error instanceof ProviderRefreshError && error.kind === 'rejected' && (error.status === undefined || SIGN_IN_REFUSALS[String(error.status)])) {
          this.refuseSignIn(profileId, String(rowId), error.status === undefined ? 'token refresh refused' : `HTTP ${error.status}${error.reason ? `, ${error.reason}` : ''}`);
        }
        throw error;
      }
      const revision = row.revision + 1;
      const sealed = await sealVaultCredential(refreshed, vaultKey, row.id, revision);
      const changed = this.ctx.storage.sql.exec(
        "UPDATE inference_credentials SET sealed_json = ?, revision = ?, expires_at = ?, updated_at = ?, account_json = ? WHERE profile_id = ? AND rowid = ? AND revision = ? AND state = 'active'",
        sealed, revision, refreshed.expires, new Date().toISOString(), JSON.stringify(credentialAccount(refreshed)), profileId, rowId, row.revision,
      ).rowsWritten;
      if (changed !== 1) throw new Error('Credential changed during refresh');
      this.credentialsChanged(profileId);
      this.ensureCloudAccountHealth();
      this.ctx.storage.sql.exec('UPDATE cloud_account_health SET signin_reason = NULL WHERE profile_id = ? AND credential_id = ?', profileId, String(rowId));
      this.assertProfileAccess(profileId);
    });
  }

  async getAccess(request: CredentialAccessRequest): Promise<CredentialVaultResult<{
    credentialId: string;
    provider: string;
    expiresAt: number;
    revision: number;
    envelope: Awaited<ReturnType<typeof sealCredentialForMachine>>;
  }>> {
    if (this.inferenceCutover()) return publicError('INFERENCE_SCOPE_REQUIRED', 'Upgrade to the profile-scoped credential broker');
    const config = this.config();
    if (!config) return publicError('VAULT_UNCONFIGURED', 'Vault is not configured');
    const parsed = credentialAccessRequestSchema.safeParse(request);
    if (!parsed.success || parsed.data.userId !== config.user_id) {
      return publicError('INVALID_REQUEST', 'Credential request is invalid');
    }
    const now = Date.now();
    const machine = this.verifier().machine(parsed.data.machineId, now);
    if (!machine || !verifyCredentialAccessRequest(parsed.data, credentialProtocolBase64.decode(machine.signingPublicKey))) {
      return publicError('DEVICE_UNAUTHORIZED', 'Device is not authorized');
    }
    if (!machine.capabilities.includes('credential.access')) return publicError('ACCESS_DENIED', 'Device cannot access credentials');
    if (Math.abs(now - parsed.data.timestamp) > SIGNED_REQUEST_MAX_AGE_MS) return publicError(SIGNED_REQUEST_EXPIRED_CODE, SIGNED_REQUEST_EXPIRED_MESSAGE);

    let row = this.credential(parsed.data.credentialId);
    if (!row || row.state !== 'active') return publicError('CREDENTIAL_NOT_FOUND', 'Credential is unavailable');
    const vaultKey = credentialProtocolBase64.decode(config.vault_key);
    const stored = await openVaultCredential(row, vaultKey);
    if (this.inferenceCutover()) return publicError('INFERENCE_SCOPE_REQUIRED', 'Upgrade to the profile-scoped credential broker');
    if (stored.type === 'api_key') return publicError('INVALID_CREDENTIAL_TYPE', 'Use the OMP broker snapshot for API keys');
    let credential: StoredVaultOAuthCredential = stored;
    if (Date.now() + ACCESS_REFRESH_SKEW_MS >= credential.expires) {
      const refreshRow = row;
      const expiring = credential;
      try {
        credential = await this.singleFlight(this.legacyRefreshes, refreshRow.id, async () => {
          const next = await refreshCredential(expiring);
          const nextRevision = refreshRow.revision + 1;
          const sealed = await sealVaultCredential(next, vaultKey, refreshRow.id, nextRevision);
          const table = this.inferenceCutover() ? 'inference_credentials' : 'oauth_credentials';
          const changed = this.ctx.storage.sql.exec(
            `UPDATE ${table} SET sealed_json = ?, revision = ?, expires_at = ?, updated_at = ?, account_json = ? WHERE profile_id = 'default' AND id = ? AND revision = ? AND state = 'active'`,
            sealed, nextRevision, next.expires, new Date().toISOString(), JSON.stringify(credentialAccount(next)), refreshRow.id, refreshRow.revision,
          ).rowsWritten;
          if (changed !== 1) throw new Error('Credential changed during refresh');
          this.credentialsChanged();
          return next;
        });
        row = this.credential(refreshRow.id)!;
      } catch (error) {
        if (error instanceof ProviderRefreshError) {
          return publicError(
            error.kind === 'rejected' ? 'REFRESH_REJECTED' : 'REFRESH_FAILED',
            error.kind === 'rejected' ? 'Provider rejected the refresh credential' : 'Provider refresh failed',
            error.kind === 'network' ? 1_000 : undefined,
          );
        }
        return publicError('REFRESH_FAILED', error instanceof Error ? error.message : 'Provider refresh failed', 1_000);
      }
    }

    const accessPayload = new TextEncoder().encode(JSON.stringify({
      credentialId: row.id,
      provider: credential.provider,
      access: credential.access,
      expiresAt: credential.expires,
      revision: row.revision,
    }));
    const context = `${config.user_id}\n${parsed.data.machineId}\n${row.id}\n${parsed.data.nonce}\n${row.revision}`;
    const envelope = await sealCredentialForMachine({
      plaintext: accessPayload,
      machineExchangePublicKey: credentialProtocolBase64.decode(machine.exchangePublicKey),
      context,
    });
    if (this.inferenceCutover()) return publicError('INFERENCE_SCOPE_REQUIRED', 'Upgrade to the profile-scoped credential broker');
    return { status: 'ok', value: { credentialId: row.id, provider: credential.provider, expiresAt: credential.expires, revision: row.revision, envelope } };
  }

  /** The 32-byte key one storage scope's objects are stored with (R2 encrypts them with it, SSE-C; `TenantStore`). Created
   * on first use, stored only wrapped under this vault's root wrap key and bound to its scope; every caller gets the
   * stored row's key. */
  async scopeKey(scope: string): Promise<Uint8Array> {
    if (!scope || scope.length > 256) throw new Error('Storage scope is invalid');
    if (!this.scopeKeyRow(scope)) {
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const sealed = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: new TextEncoder().encode(scope) },
        await this.scopeWrapKey(SCOPE_KEY_ROOT_VERSION),
        crypto.getRandomValues(new Uint8Array(32)),
      );
      const wrapped = new Uint8Array(nonce.byteLength + sealed.byteLength);
      wrapped.set(nonce);
      wrapped.set(new Uint8Array(sealed), nonce.byteLength);
      this.ctx.storage.sql.exec('INSERT OR IGNORE INTO scope_keys(scope, wrapped, root_version, created_at) VALUES (?, ?, ?, ?)', scope, wrapped.buffer, SCOPE_KEY_ROOT_VERSION, new Date().toISOString());
    }
    const row = this.scopeKeyRow(scope);
    if (!row) throw new Error('Storage scope key is unavailable');
    return this.openScopeKey(scope, row);
  }

  /** The key of a scope that has one, null for any other: it makes none, and a vault that moved still answers. */
  async storedScopeKey(scope: string): Promise<Uint8Array | null> {
    const row = this.unguardedStorage(() => this.scopeKeyRow(scope));
    return row ? this.openScopeKey(scope, row) : null;
  }

  private async openScopeKey(scope: string, row: { wrapped: ArrayBuffer; root_version: number }): Promise<Uint8Array> {
    const wrapped = new Uint8Array(row.wrapped);
    const key = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: wrapped.subarray(0, 12), additionalData: new TextEncoder().encode(scope) },
      await this.scopeWrapKey(row.root_version),
      wrapped.subarray(12),
    );
    return new Uint8Array(key);
  }

  /** Deleting a workspace or project forgets its scopes' keys: on R2, whatever their objects still hold is unreadable. */
  forgetScope(scope: string): void {
    this.ctx.storage.sql.exec('DELETE FROM scope_keys WHERE scope = ?', scope);
  }

  private scopeKeyRow(scope: string): { wrapped: ArrayBuffer; root_version: number } | undefined {
    return this.ctx.storage.sql.exec<{ wrapped: ArrayBuffer; root_version: number }>('SELECT wrapped, root_version FROM scope_keys WHERE scope = ?', scope).toArray()[0];
  }

  /** Root wrap keys never leave this object; rotating one is a new version and a rewrap of every row. */
  private async scopeWrapKey(version: number): Promise<CryptoKey> {
    const config = this.unguardedStorage(() => this.config());
    const label = SCOPE_KEY_ROOT_LABELS[version];
    if (!config || !label) throw new Error('The team’s credential vault is unavailable');
    const root = await crypto.subtle.importKey('raw', ownedBuffer(credentialProtocolBase64.decode(config.vault_key)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const material = await crypto.subtle.sign('HMAC', root, new TextEncoder().encode(label));
    return crypto.subtle.importKey('raw', material, 'AES-GCM', false, ['encrypt', 'decrypt']);
  }

  /** The tenant key every object was sealed under before storage moved to R2 SSE-C. Only the storage migration reads it;
   * it is deleted with the migration. */
  async legacyArtifactKey(userId: string): Promise<Uint8Array> {
    const config = this.config();
    if (!config || config.user_id !== userId) throw new Error('The team’s credential vault is unavailable');
    const key = await crypto.subtle.importKey('raw', ownedBuffer(credentialProtocolBase64.decode(config.vault_key)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`gitspace/artifact-encryption/v1\n${userId}`)));
  }

  private config(): { user_id: string; root_public_key: string; vault_key: string } | undefined {
    return this.ctx.storage.sql.exec<{ user_id: string; root_public_key: string; vault_key: string }>(
      'SELECT user_id, root_public_key, vault_key FROM vault_config WHERE id = 1',
    ).toArray()[0];
  }

  private credential(id: string, profileId = DEFAULT_INFERENCE_PROFILE_ID): CredentialRow | undefined {
    const table = this.inferenceCutover() ? 'inference_credentials' : 'oauth_credentials';
    return this.ctx.storage.sql.exec<CredentialRow>(
      `SELECT id, provider, sealed_json, revision, expires_at, state FROM ${table} WHERE id = ? AND profile_id = ?`,
      id, profileId,
    ).toArray()[0];
  }

  private providerSecretRow(provider: 'composio'): ProviderSecretRow | undefined {
    return this.ctx.storage.sql.exec<ProviderSecretRow>(
      'SELECT provider, sealed_json, revision, updated_at FROM provider_secrets WHERE provider = ?',
      provider,
    ).toArray()[0];
  }

  private mcpOAuthRow(connectionId: string): { sealed_json: string; revision: number } | undefined {
    return this.ctx.storage.sql.exec<{ sealed_json: string; revision: number }>('SELECT sealed_json, revision FROM mcp_oauth WHERE connection_id = ?', connectionId).toArray()[0];
  }

}

async function readBoundedJson(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > REQUEST_MAX_BYTES) throw new Error('request too large');
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > REQUEST_MAX_BYTES) throw new Error('request too large');
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

function credentialVault(env: Env, userId: string) {
  return accountObject(env.CREDENTIALS, userId);
}

function projectSecrets(env: Env, userId: string) {
  return accountObject(env.PROJECT_SECRETS, userId);
}

async function requireConfigurationProject(env: Env, userId: string, projectId: string) {
  const projects = accountObject(env.USER_PROJECTS, userId);
  if (!(await projects.list()).some(project => project.id === projectId)) throw new Error('Project does not belong to this team');
  return accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
}

async function requireSecretContext(env: Env, userId: string, projectId: string, workspaceId: unknown): Promise<string | null> {
  const authority = await requireConfigurationProject(env, userId, projectId);
  if (workspaceId === null) return null;
  if (typeof workspaceId !== 'string') throw new Error('Secret resolution requires an explicit session context');
  const workspace = (await authority.listWorkspaces()).find(workspace => workspace.id === workspaceId);
  if (!workspace || workspace.kind !== 'worktree') throw new Error('Secret workspace does not belong to this project');
  return workspaceId;
}


function userMcpConnections(env: Env, userId: string) {
  return principalObject(env.USER_MCP_CONNECTIONS, userId);
}

function composioStatePayload(principalId: string, state: string): ArrayBuffer {
  return new TextEncoder().encode(`${principalId}\n${state}`).buffer;
}

async function composioStateKey(env: Env, accountApiKey?: string | null): Promise<CryptoKey> {
  const secret = accountApiKey?.trim() || env.COMPOSIO_API_KEY?.trim();
  if (!secret) throw new Error('Composio is not configured');
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

export async function signComposioState(env: Env, principalId: string, state: string, accountApiKey?: string | null): Promise<string> {
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', await composioStateKey(env, accountApiKey), composioStatePayload(principalId, state)));
  return btoa(String.fromCharCode(...signature)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

async function verifyComposioState(env: Env, principalId: string, state: string, encodedSignature: string, accountApiKey?: string | null): Promise<boolean> {
  try {
    const padded = `${encodedSignature.replaceAll('-', '+').replaceAll('_', '/')}${'='.repeat((4 - encodedSignature.length % 4) % 4)}`;
    const signature = Uint8Array.from(atob(padded), (character) => character.charCodeAt(0)).buffer;
    return crypto.subtle.verify('HMAC', await composioStateKey(env, accountApiKey), signature, composioStatePayload(principalId, state));
  } catch {
    return false;
  }
}

function tenantReleases(env: Env, userId: string) {
  return accountObject(env.TENANT_RELEASES, userId);
}

/** What this script reports as its own version: the build stamp, or `dev` for unstamped builds. */
const WORKER_STAMP = { sha: WORKER_VERSION ?? null, version: WORKER_VERSION ?? 'dev' } as const;

/**
 * The published release this Worker was deployed with (`DEFAULT_ACCOUNT_RELEASE`), held by reference. A pin naming this
 * Worker's own commit is what runs: it becomes the default even over another, once per deployed release
 * (`adoptDeployed`), so a redeployed install shows its new release. A pin naming another commit is taken only by an
 * account with no default yet (`adoptDefault`). While the channel cannot answer, nothing changes and the account says
 * so where a default is needed.
 */
export async function ensureDefaultRelease(env: Env, userId: string): Promise<void> {
  const pin = env.DEFAULT_ACCOUNT_RELEASE;
  if (pin === undefined) return;
  const releases = tenantReleases(env, userId);
  // A pin is `<commit>:<manifest sha256>` (`releasePinSchema`).
  const deployed = WORKER_VERSION !== undefined && pin.startsWith(`${WORKER_VERSION}:`);
  if (deployed ? await releases.deployedRelease() === WORKER_VERSION : await releases.defaultRelease() !== null) return;
  try {
    const sha = await holdPublishedRelease(env, userId, { pin });
    await (deployed ? releases.adoptDeployed(sha) : releases.adoptDefault(sha));
  } catch (error) {
    console.error(JSON.stringify({ event: 'default_release_adoption_failed', pin, message: error instanceof Error ? error.message : String(error) }));
  }
}

/** A published release in the account, by reference: its natives mirrored, its files left in the channel. A commit the
 * account already holds a release of is that release; one held under its pin's hash for the frontend (staged before the
 * frontend tree hash) is staged again with it, keeping its status. */
async function holdPublishedRelease(env: Env, userId: string, reference: { tag: string } | { pin: string }): Promise<string> {
  const releases = tenantReleases(env, userId);
  const { manifest, source } = await publishedRelease(env, reference);
  if (await releases.hasRelease(manifest.commit)) {
    const held = await releases.publishedRelease(manifest.commit);
    if (held === null || held.frontendHash !== `sha256:${source.pin.slice(41)}`) return manifest.commit;
  }
  const input = publishedStageInput(manifest, source, await publishedFrontendTreeHash(env, manifest.frontend.files));
  if (input.artifacts.portable) await admitPortableRelease(env, userId, input.sha, input.artifacts.portable);
  await releases.stage(input, ACCOUNT_LAUNCHER);
  return input.sha;
}

/** What the account runs, read from cloud state; no machine is consulted. */
export async function readTenantDeployment(env: Env, userId: string): Promise<DeploymentStatus> {
  await ensureDefaultRelease(env, userId);
  return tenantReleases(env, userId).status(userId, await runningWorkerVersion(accountHost(env), userId));
}
/** Back to default: the account applies its default release to every target, with no machine; status reports it as
 * the latest launch. A direct install refuses it (`InstallManagedReleases`). */
export async function backToDefault(env: Env, userId: string): Promise<DeploymentStatus> {
  requireLaunchable(accountHost(env), ['worker', 'machine', 'frontend']);
  await tenantReleases(env, userId).backToDefault();
  return readTenantDeployment(env, userId);
}
/** Launches the published release `tag` by reference to every target, which makes it the default once its Worker runs.
 * A direct install refuses it (`InstallManagedReleases`). */
export async function launchPublishedRelease(env: Env, userId: string, tag: string): Promise<DeploymentStatus> {
  const targets: ReleaseTarget[] = ['worker', 'machine', 'frontend'];
  requireLaunchable(accountHost(env), targets);
  const sha = await holdPublishedRelease(env, userId, { tag });
  await tenantReleases(env, userId).startHeldLaunch(sha, targets);
  return readTenantDeployment(env, userId);
}
/** Launches a release the account already holds to `targets`, with no machine. A direct install refuses a Worker or
 * frontend target (`InstallManagedReleases`). */
export async function launchHeldRelease(env: Env, userId: string, sha: string, targets: readonly ReleaseTarget[]): Promise<DeploymentStatus> {
  requireLaunchable(accountHost(env), targets);
  await tenantReleases(env, userId).startHeldLaunch(sha, [...targets]);
  return readTenantDeployment(env, userId);
}
export async function discardTenantLaunch(env: Env, userId: string, launchId: string): Promise<DeploymentStatus> {
  await tenantReleases(env, userId).discardLaunch(launchId);
  return readTenantDeployment(env, userId);
}
/** Reads the head of the GitSpace project's base branch from the project's repository, as Check origin does, and keeps
 * it as the canonical head; status serves the kept head. */
export async function checkCanonicalHead(env: Env, userId: string): Promise<DeploymentStatus> {
  const listed = (await accountObject(env.USER_PROJECTS, userId).list()).find(project => project.role === GITSPACE_SOURCE_PROJECT_ROLE);
  if (!listed) throw new Error('This team has no GitSpace project');
  const commit = await refreshProjectRemote(env, userId, listed.id);
  const project = await accountObject(env.PROJECT_AUTHORITY, `${userId}:${listed.id}`).getProject();
  if (!project?.repositoryReference) throw new Error('The GitSpace project has no repository');
  if (commit === null) throw new Error(`${project.repositoryReference} has no ${project.baseBranch} branch`);
  await tenantReleases(env, userId).recordCanonicalHead({ repository: project.repositoryReference, branch: project.baseBranch, commit, checkedAt: new Date().toISOString() });
  return readTenantDeployment(env, userId);
}

/** Whether the machine cleans a checkout up there (`FleetCatalogDO.beginMachineCleanups`); a catalog on a release that
 * does not record it takes it to. */
async function machineCleaning(env: Env, machineId: string, projectId: string, workspaceId: string | null): Promise<boolean> {
  return onEitherRelease<boolean>(() => accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).machineCleaning(machineId, projectId, workspaceId), () => true);
}

/** Refuses a team machine a stage or launch of `sha` unless it is the release of a launch someone asked it for
 * (`FleetCatalogDO.claimMachineLaunch`); null when it may go on. */
async function launchRefusal(env: Env, machine: AdmittedMachine, request: SignedControlRequest, sha: string): Promise<Response | null> {
  if (machine.owner !== null || await onEitherRelease<boolean>(() => accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).claimMachineLaunch(machine.id, sha), () => true)) return null;
  return refuseMachine(env, machine, request, `${machine.label} was asked to launch another release than ${sha.slice(0, 12)}, and may launch only that one.`);
}

/** A Worker target must reach its account-owned platform script; an unavailable platform is a failed release. A direct
 * install refuses a Worker or frontend target (`InstallManagedReleases`) and launches to machines only. */
async function launchRelease(env: Env, userId: string, machineId: string, payload: Record<string, unknown>): Promise<LaunchResult> {
  const input = launchReleaseInputSchema.parse(payload);
  requireLaunchable(accountHost(env), input.targets);
  const releases = tenantReleases(env, userId);
  const launched = await releases.launch(input, machineId);
  if (!launched) throw new ReleaseNotFoundError(input.sha);
  if (!input.targets.includes('worker')) { await releases.finishLaunch(launched.record, input.targets); return launched; }
  const outcome = await deployReleaseWorker(env, userId, launched.record);
  const record = await releases.setWorkerStatus(input.sha, outcome) ?? launched.record;
  await releases.finishLaunch(record, input.targets);
  if (outcome.status !== 'applied') return { record, desired: (await releases.status(userId, { sha: null, version: null, startupTimeMs: null })).desired };
  await restartObjectsForRelease(env, userId, input.sha);
  // Its other targets were selected as the Worker went live.
  return { record, desired: { ...launched.desired, ...Object.fromEntries(input.targets.map((target) => [target, input.sha])) } };
}

const FRONTEND_CONTENT_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  webmanifest: 'application/manifest+json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  txt: 'text/plain; charset=utf-8',
  wasm: 'application/wasm',
};

/** The account frontend bundled with this Worker (`ASSETS`): local development, and an account with no release yet. */
async function bundledFrontendResponse(request: Request, env: Env, pathname: string): Promise<Response> {
  const assets = env.ASSETS;
  if (!assets) return new Response('Account frontend unavailable', { status: 503 });
  const asset = pathname.startsWith('/assets/') || pathname.startsWith('/fonts/')
    || (/\.[a-z0-9]+$/iu.test(pathname) && !/\.html?$/iu.test(pathname));
  let target = new URL(request.url);
  target.pathname = asset ? `/__account${pathname}` : '/__account/';
  for (let redirects = 0; redirects < 5; redirects += 1) {
    const response = await assets.fetch(new Request(target, { method: request.method, headers: request.headers, redirect: 'manual' }));
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) {
      // ASSETS has a global SPA fallback for the operator app. It is not an
      // account asset, and returning it as CSS/JS would hide a broken publication.
      if (asset && response.headers.get('content-type')?.includes('text/html')) {
        await response.body?.cancel();
        return new Response('Not found', { status: 404 });
      }
      return response;
    }
    await response.body?.cancel();
    const next = new URL(location, target);
    if (next.origin !== target.origin || (next.pathname !== '/__account' && !next.pathname.startsWith('/__account/'))) {
      return new Response('Account asset redirect is invalid', { status: 502 });
    }
    target = next;
  }
  return new Response('Account asset canonicalization did not resolve', { status: 502 });
}

function accountHandleForHostname(env: Pick<Env, 'ACCOUNT_DOMAIN' | 'SERVICE_DOMAIN'>, hostname: string): string | null {
  const handle = handleOfAccountHostname(domainsFromSettings(env), hostname);
  return handle !== null && /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/u.test(handle) && handle !== 'api' && handle !== 'www' ? handle : null;
}

/** How many former frontends still answer for their hashed files. */
const FORMER_FRONTENDS = 2;

/** Serves the frontend of the account's selected release, else its default's: from account storage, or for a published
 * release from the channel through the edge cache. A hashed file only a former one has is served from that one. An
 * account with neither gets the bundled frontend. */
async function releaseFrontendResponse(request: Request, env: Env, pathname: string): Promise<Response | null> {
  const handle = accountHandleForHostname(env, new URL(request.url).hostname);
  if (!handle) return null;
  const account = await accountObject(env.ACCOUNT_STATE, 'account').getByHandle(handle);
  if (!account) return new Response('Team not found', { status: 404 });
  const denied = accountAccessResponse(await activeAccount(env, account.userId));
  if (denied) return denied;
  const ownerId = account.userId;
  let frontend = await tenantReleases(env, ownerId).frontend();
  if (frontend === null) {
    await ensureDefaultRelease(env, ownerId);
    frontend = await tenantReleases(env, ownerId).frontend();
  }
  if (frontend === null) return bundledFrontendResponse(request, env, pathname);
  const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
  const parts = decodeURIComponent(pathname).split('/').filter(part => part !== '');
  if (parts.some(part => part === '.' || part === '..')) return new Response('Not found', { status: 404 });
  const requested = parts.length === 0 ? 'index.html' : parts.join('/');
  let path = requested;
  let object = await releaseFile(env, ownerId, `${frontend.keyPrefix}/${path}`, method);
  if (!object && (requested === 'favicon.png' || requested === 'favicon.ico')) return bundledFrontendResponse(request, env, pathname);
  if (!object && !/\.[a-z0-9]+$/iu.test(requested)) {
    path = 'index.html';
    object = await releaseFile(env, ownerId, `${frontend.keyPrefix}/${path}`, method);
  }
  let servedBy = frontend.sha, behind = 0;
  if (!object && path.startsWith('assets/')) {
    // A tab opened before the last release loads parts by that release's names, each named after its content.
    for (const [index, former] of (await onEitherRelease<FrontendRelease[]>(() => tenantReleases(env, ownerId).formerFrontends(FORMER_FRONTENDS), () => [])).entries()) {
      object = await releaseFile(env, ownerId, `${former.keyPrefix}/${path}`, method);
      if (!object) continue;
      servedBy = former.sha;
      behind = index + 1;
      break;
    }
  }
  if (!object) return new Response('Not found', { status: 404 });
  const dot = path.lastIndexOf('.');
  const headers = new Headers({
    'content-type': (dot === -1 ? undefined : FRONTEND_CONTENT_TYPES[path.slice(dot + 1).toLowerCase()]) ?? 'application/octet-stream',
    // The document names the hashed assets of whichever release runs now, so the browser revalidates it.
    'cache-control': path.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    etag: object.etag,
    [WORKER_VERSION_HEADER]: WORKER_STAMP.version,
    [FRONTEND_RELEASE_HEADER]: servedBy,
    [FRONTEND_RELEASES_BEHIND_HEADER]: String(behind),
  });
  if (object.size !== null) headers.set('content-length', String(object.size));
  return new Response(object.body, { headers });
}

interface SyncRequestDiagnostics {
  attemptId: string;
  route: 'control' | 'data';
  requestId?: string;
  operation?: SignedControlRequest['operation'];
  startedAt: string;
  started: number;
  cfRay?: string;
  stage: 'received' | 'parse' | 'validate' | 'authorize' | 'rollout' | 'processing' | 'r2.head' | 'r2.put' | 'r2.get';
  caughtError: boolean;
  /** Name and message of the error a route caught; never its request body or headers. */
  error?: { name: string; message: string };
}

const syncAttemptIdSchema = z.uuid();

function syncRequestDiagnostics(request: Request): SyncRequestDiagnostics | undefined {
  const attemptId = request.headers.get('x-gitspace-sync-attempt');
  if (!attemptId || attemptId.length !== 36 || !syncAttemptIdSchema.safeParse(attemptId).success) return;
  const pathname = new URL(request.url).pathname;
  const route = pathname === '/v1/control' ? 'control' : /^\/v1\/data\/(.+)$/u.test(pathname) ? 'data' : undefined;
  if (!route) return;
  const cfRay = request.headers.get('cf-ray');
  return {
    attemptId,
    route,
    startedAt: new Date().toISOString(),
    started: performance.now(),
    cfRay: cfRay && /^[a-f0-9]{16}(?:-[a-z]{3})?$/iu.test(cfRay) ? cfRay : undefined,
    stage: 'received',
    caughtError: false,
  };
}

function logSyncRequest(
  diagnostics: SyncRequestDiagnostics,
  outcome: 'received' | 'parsed' | 'response' | 'http_error' | 'caught_error' | 'exception',
  status?: number,
): void {
  try {
    console.info(JSON.stringify({
      event: 'artifact_sync_worker_request',
      attemptId: diagnostics.attemptId,
      route: diagnostics.route,
      requestId: diagnostics.requestId,
      operation: diagnostics.operation,
      startedAt: diagnostics.startedAt,
      elapsedMs: Math.max(0, performance.now() - diagnostics.started),
      stage: diagnostics.stage,
      outcome,
      status,
      cfRay: diagnostics.cfRay,
      error: diagnostics.error,
    }));
  } catch {
    // Diagnostics must not change request processing or response delivery.
  }
}

function recordSyncRequestParsed(diagnostics: SyncRequestDiagnostics | undefined, signed: SignedControlRequest): void {
  if (!diagnostics) return;
  diagnostics.requestId = signed.nonce;
  diagnostics.operation = signed.operation;
  diagnostics.stage = 'validate';
  logSyncRequest(diagnostics, 'parsed');
}


/** A data request the client must change before it can succeed: answered with `status` and `code`, never retried. */
class DataRequestError extends Error {
  override readonly name = 'DataRequestError';
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

function decodeSignedHeader(value: string | null): SignedControlRequest {
  if (!value || value.length > DATA_REQUEST_HEADER_MAX_BYTES) throw new DataRequestError(400, 'INVALID_SIGNED_REQUEST', 'Signed data request is missing or too large');
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  let decoded: unknown;
  try {
    decoded = JSON.parse(atob(base64));
  } catch {
    throw new DataRequestError(400, 'INVALID_SIGNED_REQUEST', 'Signed data request is not base64url-encoded JSON');
  }
  const parsed = signedControlRequestSchema.safeParse(decoded);
  if (!parsed.success) throw new DataRequestError(400, 'INVALID_SIGNED_REQUEST', 'Signed data request is malformed');
  return parsed.data;
}

/** The object key a `/v1/data/` path names, each segment URI-decoded. */
function dataKeyFromPath(encoded: string): string {
  try {
    return encoded.split('/').map(decodeURIComponent).join('/');
  } catch {
    throw new DataRequestError(400, 'INVALID_OBJECT_KEY', 'Application object key is not URI-encoded');
  }
}

function dataObjectKey(userId: string, key: unknown): string {
  if (typeof key !== 'string' || !key || key.startsWith('/') || key.includes('..') || key.length > 1_024) {
    throw new DataRequestError(400, 'INVALID_OBJECT_KEY', 'Application object key is invalid');
  }
  return `users/${userId}/${key}`;
}

/** The answer to a data request that threw. What the request carried decides a 4xx; any other failure (R2, Durable
 * Object RPC, network, internal) is 503 so the uploader retries it. */
function dataFailureResponse(error: unknown): Response {
  if (error instanceof DataRequestError) return dataError(error.status, error.code, error.message);
  return dataError(503, 'DATA_STORAGE_FAILED', 'Storing the object failed; try again');
}

const CAUGHT_ERROR_MESSAGE_MAX_CHARS = 512;

function caughtErrorSummary(error: unknown): { name: string; message: string } {
  if (error instanceof Error) return { name: error.name, message: error.message.slice(0, CAUGHT_ERROR_MESSAGE_MAX_CHARS) };
  return { name: typeof error, message: '' };
}

/** Which signed operations each method of the data endpoint carries. */
const DATA_OPERATIONS: Record<string, readonly string[]> = {
  HEAD: ['data.head'],
  GET: ['data.get'],
  PUT: ['data.put', 'data.multipart.part'],
  POST: ['data.multipart.create', 'data.multipart.complete'],
  DELETE: ['data.multipart.abort'],
};
/** Body uploads may arrive long after signing: edges buffer whole bodies before the Worker runs. */
const DATA_UPLOAD_OPERATIONS: Record<string, true> = { 'data.put': true, 'data.multipart.part': true };
const DATA_WRITE_OPERATIONS: Record<string, true> = {
  'data.put': true, 'data.multipart.create': true, 'data.multipart.part': true, 'data.multipart.complete': true, 'data.multipart.abort': true,
};

function dataError(status: number, code: string, message: string, details: Record<string, unknown> = {}): Response {
  return Response.json({ status: 'error', error: { code, message, ...details } }, { status });
}

/** An upload's body, when it has one whose Content-Length is its signed size, at most `maxBytes`. */
function dataUploadBody(request: Request, size: number, maxBytes: number): ReadableStream<Uint8Array> | Response {
  if (size > maxBytes) return dataError(413, 'OBJECT_TOO_LARGE', `Application object size ${size} bytes exceeds the maximum ${maxBytes} bytes`, { size, maxBytes });
  const contentLength = request.headers.get('content-length');
  const declared = contentLength === null ? null : Number(contentLength);
  if (!Number.isSafeInteger(declared) || declared !== size || !request.body) {
    return dataError(400, 'OBJECT_BODY_LENGTH_MISMATCH', `Application object body requires Content-Length matching the signed size of ${size} bytes and a request body`, {
      size, declaredSize: Number.isSafeInteger(declared) && declared !== null && declared >= 0 ? declared : null,
    });
  }
  return request.body;
}

async function dataObjectResponse(request: Request, env: Env, keyFromPath: string, diagnostics?: SyncRequestDiagnostics): Promise<Response> {
  const signed = decodeSignedHeader(request.headers.get('x-gitspace-control'));
  recordSyncRequestParsed(diagnostics, signed);
  if (!DATA_OPERATIONS[request.method]?.includes(signed.operation) || signed.payload.key !== keyFromPath) throw new DataRequestError(400, 'SIGNED_REQUEST_MISMATCH', 'Signed data request does not match the request');
  const objectKey = dataObjectKey(signed.userId, keyFromPath);
  if (diagnostics) diagnostics.stage = 'authorize';
  const authorized = await authorizeControl(env, signed, 'storage.access', DATA_UPLOAD_OPERATIONS[signed.operation] ? SIGNED_UPLOAD_MAX_AGE_MS : SIGNED_REQUEST_MAX_AGE_MS);
  if (authorized.status === 'error') return accountAccessResponse(authorized)!;
  const admitted = await admitMachine(env, signed);
  if (admitted.status === 'error') return machineRefusalResponse(admitted.error, signed.operation);
  const machine = admitted.value;
  if (diagnostics) diagnostics.stage = 'validate';
  if (keyFromPath.startsWith(CHANNEL_PREFIX)) return publishedDataObjectResponse(env, signed, keyFromPath);
  if (keyFromPath.startsWith('releases/') || /^(?:objects|natives)\/sha256\/[a-f0-9]{64}$/u.test(keyFromPath)) {
    return releaseDataObjectResponse(request, env, signed, keyFromPath, objectKey, diagnostics);
  }
  const namespace = tenantNamespace(keyFromPath);
  if (!namespace || signed.userId !== env.ACCOUNT_ID) {
    recordMachineRefusal(env, machine, signed, 'The object name is outside every storage namespace');
    return dataError(400, 'OBJECT_NAMESPACE_REFUSED', 'The object name is outside every storage namespace');
  }
  const denied = await dataScopeRefusal(env, machine, signed, namespace);
  if (denied) return denied;
  try {
    return await tenantDataObjectResponse(request, env, signed, keyFromPath, namespace.scope, diagnostics);
  } catch (error) {
    if (error instanceof TenantObjectIntegrityError) return dataError(409, 'OBJECT_INTEGRITY', error.message);
    throw error;
  }
}

/** Refuses a machine the scope a name's namespace maps to, and records why; null when it may touch it. LFS objects belong
 * to a live project and are written only under a durable publication pin; workspace objects need this machine's live
 * checkout of the workspace. A drive request names the workspace its machine is attached to: that workspace's own drive
 * is writable, and it reads the drives its sessions read (a worktree its project's base drive, the base its worktrees'
 * drives). */
async function dataScopeRefusal(env: Env, machine: AdmittedMachine, signed: SignedControlRequest, namespace: TenantNamespace): Promise<Response | null> {
  const refuse = (message: string, status = 403, code = 'DATA_SCOPE_DENIED'): Response => {
    recordMachineRefusal(env, machine, signed, message);
    return dataError(status, code, message);
  };
  const write = DATA_WRITE_OPERATIONS[signed.operation] === true;
  if (namespace.kind === 'lfs') {
    const authority = accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${namespace.projectId}`);
    const project = await authority.getProject();
    if (!project || project.id !== namespace.projectId || project.lifecycle === 'deleting') return refuse('LFS project is unavailable');
    const publishes = signed.operation === 'data.put' || signed.operation === 'data.multipart.create';
    if (publishes && signed.payload.hash !== `sha256:${namespace.oid}`) return dataError(400, 'INVALID_OBJECT_METADATA', 'An LFS object is named by the SHA-256 of its bytes');
    if ((publishes || signed.operation === 'data.multipart.complete') && !await authority.lfsObjectAccess(namespace.oid)) {
      return Response.json(publicError('LFS_PUBLICATION_REQUIRED', 'LFS upload requires a durable publication pin'), { status: 409 });
    }
    return null;
  }
  const workspace = RuntimeIdentitySchema.safeParse(namespace.kind === 'space' ? { projectId: namespace.projectId, workspaceId: namespace.spaceId } : signed.payload).data;
  if (!workspace) return dataError(400, 'INVALID_OBJECT_METADATA', 'Drive objects name the workspace the machine is attached to');
  try {
    const access = await requireWorkspaceAccess(env, env.ACCOUNT_ID, workspace, write);
    const attachments = await access.authority.runtimeAttachmentRecords(workspace);
    if (!attachments.some(item => item.machineId === signed.machineId && item.state !== 'detached')) return refuse('This machine has no checkout of the workspace');
  } catch {
    return refuse('The workspace is unavailable to this machine');
  }
  const { projectId, workspaceId }: { projectId: string; workspaceId: string } = workspace;
  // A drive file streamed before its digest was known is written by the account alone.
  if (write && namespace.kind === 'drive' && namespace.named === 'id') return refuse('Drive objects named by an upload id are read only', 400, 'OBJECT_NAMESPACE_REFUSED');
  if (namespace.kind === 'space' || namespace.workspaceId === workspaceId) return null;
  if (!write && namespace.workspaceId === projectId) return null;
  if (!write && workspaceId === projectId) {
    const definition = await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`).getWorkspace(namespace.workspaceId);
    if (definition?.projectId === projectId) return null;
  }
  return refuse('This workspace cannot reach that drive');
}

/** Tenant objects carry plaintext both ways; the store encrypts them at rest under `scope`'s key and verifies whole reads. */
async function tenantDataObjectResponse(request: Request, env: Env, signed: SignedControlRequest, name: string, scope: string, diagnostics?: SyncRequestDiagnostics): Promise<Response> {
  const store = tenantStore(env);
  const noStore = { 'cache-control': 'private, no-store' };
  switch (signed.operation) {
    case 'data.head':
    case 'data.get': {
      if (diagnostics) diagnostics.stage = signed.operation === 'data.head' ? 'r2.head' : 'r2.get';
      const read = dataObjectReadSchema.safeParse(signed.payload);
      if (!read.success) return dataError(400, 'INVALID_OBJECT_METADATA', 'A read names the SHA-256 it expects, if any');
      // An object that records no digest of its own is read against the one its reader expects.
      const expected = read.data.hash ? { sha256: read.data.hash } : undefined;
      // A machine checks every download's digest and size itself (`verifiedBytes`), so the bytes pass unhashed: hashing
      // them here too ran three 54–72 MB LFS reads past the request's CPU limit.
      const object = signed.operation === 'data.get' ? await store.get(name, scope, { ...(expected ? { expected } : {}), readerVerifies: true }) : null;
      const metadata = signed.operation === 'data.get' ? object : await store.head(name, scope, expected);
      if (!metadata) return new Response(null, { status: 404 });
      if (read.data.hash !== undefined && read.data.hash !== metadata.sha256) {
        await object?.body.cancel();
        return dataError(409, 'HASH_MISMATCH', 'Application object hash does not match');
      }
      const headers = new Headers({
        ...noStore, 'content-length': String(metadata.size), 'content-type': 'application/octet-stream',
        'x-gitspace-sha256': metadata.sha256, 'x-gitspace-size': String(metadata.size),
      });
      return new Response(object?.body ?? null, { headers });
    }
    case 'data.put': {
      const declared = dataObjectWriteSchema.safeParse(signed.payload);
      if (!declared.success) return dataError(400, 'INVALID_OBJECT_METADATA', 'Application object metadata requires a SHA-256 hash and a non-negative safe integer size in bytes');
      const { hash, size } = declared.data;
      const body = dataUploadBody(request, size, DATA_PUT_MAX_BYTES);
      if (body instanceof Response) return body;
      if (diagnostics) diagnostics.stage = 'r2.head';
      const existing = await store.head(name, scope);
      if (existing) {
        await body.cancel();
        return existing.size === size && existing.sha256 === hash
          ? new Response(null, { status: 204 })
          : dataError(409, 'OBJECT_CONFLICT', 'Application object key already has different content');
      }
      if (diagnostics) diagnostics.stage = 'r2.put';
      if (!await store.put(name, scope, { stream: body, size, sha256: hash }, { onlyIfAbsent: true })) {
        if (diagnostics) diagnostics.stage = 'r2.head';
        const raced = await store.head(name, scope);
        if (raced?.size !== size || raced.sha256 !== hash) return dataError(409, 'OBJECT_CONFLICT', 'Application object publication raced with different content');
      }
      return new Response(null, { status: 201 });
    }
    case 'data.multipart.create': {
      const declared = dataObjectWriteSchema.safeParse(signed.payload);
      if (!declared.success) return dataError(400, 'INVALID_OBJECT_METADATA', 'A multipart object declares its SHA-256 hash and size in bytes');
      const uploadId = await store.createMultipart(name, scope, { sha256: declared.data.hash, size: declared.data.size });
      return Response.json({ status: 'ok', value: { uploadId, partBytes: TENANT_OBJECT_PART_BYTES } }, { headers: noStore });
    }
    case 'data.multipart.part': {
      const part = dataMultipartPartSchema.safeParse(signed.payload);
      if (!part.success) return dataError(400, 'INVALID_OBJECT_METADATA', 'A part names its upload, number, SHA-256 hash and size in bytes');
      const body = dataUploadBody(request, part.data.size, TENANT_OBJECT_PART_BYTES);
      if (body instanceof Response) return body;
      const uploaded = await store.uploadPart(name, scope, part.data.uploadId, part.data.partNumber, { stream: body, size: part.data.size, sha256: part.data.hash });
      return Response.json({ status: 'ok', value: { partNumber: uploaded.partNumber, etag: uploaded.etag } }, { headers: noStore });
    }
    case 'data.multipart.complete': {
      const completion = dataMultipartCompleteSchema.safeParse(signed.payload);
      if (!completion.success) return dataError(400, 'INVALID_OBJECT_METADATA', 'Completion names its upload and parts');
      const completed = await store.completeMultipart(name, scope, completion.data.uploadId, completion.data.parts);
      return Response.json({ status: 'ok', value: { hash: completed.sha256, size: completed.size } }, { status: 201, headers: noStore });
    }
    case 'data.multipart.abort': {
      const abort = dataMultipartAbortSchema.safeParse(signed.payload);
      if (!abort.success) return dataError(400, 'INVALID_OBJECT_METADATA', 'Abort names its upload');
      await store.abortMultipart(name, scope, abort.data.uploadId);
      return new Response(null, { status: 204 });
    }
    default: throw new DataRequestError(400, 'INVALID_OPERATION', 'Application object operation is invalid');
  }
}

/** A published release's files, which machines read through the account: from the channel (`channel.ts`), each checked
 * by the machine against the digest its release names. The channel keeps no digest beside a file, so a read names that
 * digest and the answer carries it; the machine verifies the bytes against it as they arrive. */
async function publishedDataObjectResponse(env: Env, signed: SignedControlRequest, keyFromPath: string): Promise<Response> {
  if (signed.operation !== 'data.get' && signed.operation !== 'data.head') return dataError(400, 'OBJECT_NAMESPACE_REFUSED', 'Published release files are read only');
  const hash = signed.payload.hash;
  if (typeof hash !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(hash)) return dataError(400, 'INVALID_OBJECT_METADATA', 'A published release file is read by the SHA-256 its release names');
  const file = await releaseFile(env, env.ACCOUNT_ID, keyFromPath, signed.operation === 'data.head' ? 'HEAD' : 'GET');
  if (!file) return new Response(null, { status: 404 });
  const headers = new Headers({ 'cache-control': 'private, no-store', 'content-type': 'application/octet-stream', etag: file.etag, 'x-gitspace-sha256': hash });
  if (file.size !== null) headers.set('content-length', String(file.size));
  return new Response(file.body, { headers });
}

/** Release objects machines publish and read in plain text (release trees, executable chunks): not
 * tenant storage, so neither scoped nor encrypted at rest, and written whole. Upstream native files (`natives/sha256/`) are
 * read here and written by the account alone. */
async function releaseDataObjectResponse(request: Request, env: Env, signed: SignedControlRequest, keyFromPath: string, objectKey: string, diagnostics?: SyncRequestDiagnostics): Promise<Response> {
  const operation = signed.operation;
  // The account mirrors native files itself (`portable-release.ts`); machines only read them.
  if (operation === 'data.put' && keyFromPath.startsWith('natives/')) return dataError(400, 'OBJECT_NAMESPACE_REFUSED', 'Native files are mirrored by the account');
  if (operation === 'data.put') {
    const declared = dataObjectWriteSchema.safeParse(signed.payload);
    if (!declared.success) return dataError(400, 'INVALID_OBJECT_METADATA', 'Application object metadata requires a SHA-256 hash and a non-negative safe integer size in bytes');
    const { hash, size } = declared.data;
    const body = dataUploadBody(request, size, DATA_OBJECT_MAX_BYTES);
    if (body instanceof Response) return body;
    if (diagnostics) diagnostics.stage = 'r2.head';
    const existing = await env.DATA.head(objectKey);
    if (existing) {
      await body.cancel();
      return existing.size === size && existing.customMetadata?.sha256 === hash
        ? new Response(null, { status: 204 })
        : dataError(409, 'OBJECT_CONFLICT', 'Application object key already has different content');
    }
    if (diagnostics) diagnostics.stage = 'r2.put';
    // The bytes are checked against the signed digest and size as they pass, so a mismatch is reported as the
    // request's fault rather than as the R2 failure it causes; R2 checks the digest again.
    const stored = await sendSized(body.pipeThrough(verifying({ sha256: hash, size })), size, verified => env.DATA.put(objectKey, verified, {
      onlyIf: { etagDoesNotMatch: '*' },
      customMetadata: { sha256: hash },
      sha256: hash.slice('sha256:'.length),
    })).catch((error: unknown) => {
      if (error instanceof TenantObjectIntegrityError) throw new DataRequestError(400, 'OBJECT_DIGEST_MISMATCH', 'Application object bytes do not match the signed SHA-256 and size');
      throw error;
    });
    if (!stored) {
      if (diagnostics) diagnostics.stage = 'r2.head';
      const raced = await env.DATA.head(objectKey);
      if (!raced || raced.size !== size || raced.customMetadata?.sha256 !== hash) return dataError(409, 'OBJECT_CONFLICT', 'Application object publication raced with different content');
    }
    return new Response(null, { status: 201 });
  }
  if (operation !== 'data.head' && operation !== 'data.get') return dataError(400, 'OBJECT_NAMESPACE_REFUSED', 'Release objects are written whole');
  if (diagnostics) diagnostics.stage = operation === 'data.head' ? 'r2.head' : 'r2.get';
  const object = operation === 'data.head' ? await env.DATA.head(objectKey) : await env.DATA.get(objectKey);
  if (!object) {
    // Machines name every release's files `releases/<sha>/…`; a published release's are in the channel.
    const named = /^releases\/([^/]+)\/(.+)$/u.exec(keyFromPath);
    if (!named) return new Response(null, { status: 404 });
    const published = await accountObject(env.TENANT_RELEASES, env.ACCOUNT_ID).publishedRelease(named[1]!);
    if (!published) return new Response(null, { status: 404 });
    // A published release lists its frontend in its pinned manifest and has no frontend manifest file. A machine reads
    // one unnamed by digest before it takes any release (`ReleaseFollower.launchFrontend`), so it is made from that list.
    if (named[2] === 'frontend.manifest.json') {
      const { manifest } = await publishedRelease(env, { pin: published.pin });
      const body = JSON.stringify({ files: manifest.frontend.files.map(file => ({ path: file.path, hash: `sha256:${file.sha256}`, size: file.size })) });
      // As every release file: a compressed answer (Cloudflare compresses JSON) loses the length the machine checks.
      const headers = new Headers({ 'cache-control': 'private, no-store', 'content-type': 'application/octet-stream', 'content-length': String(new TextEncoder().encode(body).byteLength), 'x-gitspace-sha256': `sha256:${await sha256Hex(body)}` });
      return new Response(operation === 'data.head' ? null : body, { headers });
    }
    if (!published.portableKey?.endsWith(`/${PORTABLE_MANIFEST_FILE}`)) return new Response(null, { status: 404 });
    return publishedDataObjectResponse(env, signed, `${published.portableKey.slice(0, -PORTABLE_MANIFEST_FILE.length)}${named[2]}`);
  }
  // An object stored with its hash is served only under that hash.
  const expectedHash = signed.payload.hash;
  const recordedHash = object.customMetadata?.sha256;
  if (expectedHash !== undefined && recordedHash !== undefined && expectedHash !== recordedHash) {
    return dataError(409, 'HASH_MISMATCH', 'Application object hash does not match');
  }
  const headers = new Headers({
    'cache-control': 'private, no-store',
    'content-length': String(object.size),
    'content-type': 'application/octet-stream',
    etag: object.httpEtag,
  });
  if (recordedHash) headers.set('x-gitspace-sha256', recordedHash);
  if (operation === 'data.head') return new Response(null, { headers });
  if (!('body' in object) || !(object.body instanceof ReadableStream)) throw new Error('Application object body is missing');
  return new Response(object.body, { headers });
}

function catalogMachinePayload(payload: Record<string, unknown>): FleetMachineDefinition {
  return {
    id: String(payload.id ?? ''),
    label: String(payload.label ?? ''),
    state: payload.state === 'provisioning' || payload.state === 'sleeping' || payload.state === 'resuming' || payload.state === 'deleting' || payload.state === 'error' || payload.state === 'online' ? payload.state : 'offline',
    rpcEndpoint: typeof payload.rpcEndpoint === 'string' ? payload.rpcEndpoint : null,
    kind: payload.kind === 'sandbox' ? 'sandbox' : 'physical',
    notes: typeof payload.notes === 'string' ? payload.notes : '',
    provider: payload.provider === 'cloudflare-sandbox' ? 'cloudflare-sandbox' : 'physical',
    desiredState: payload.desiredState === 'offline' || payload.desiredState === 'removed' ? payload.desiredState : 'online',
    lifecycleRevision: Number.isInteger(payload.lifecycleRevision) ? Number(payload.lifecycleRevision) : 0,
    operationId: typeof payload.operationId === 'string' ? payload.operationId : null,
    error: typeof payload.error === 'string' ? payload.error : null,
  };
}

/** The fleet catalog's placements naming a machine as holder (`FleetCatalogDO.machinePlacements`). */
type MachinePlacementSource = { machinePlacements(machineId: string): Promise<SpaceAuthorityRecord[]> };

export async function assertMachineHasNoOpenSpaces(catalog: MachinePlacementSource, machineId: string): Promise<void> {
  const open = (await catalog.machinePlacements(machineId)).find(placement => placement.state !== 'closed');
  if (open) throw new Error(`Machine ${machineId} still owns open space ${open.spaceId}`);
}

async function checkpointAndStopFleetMachine(env: Env, userId: string, catalog: MachinePlacementSource & {
  putMachine(machine: FleetMachineDefinition): Promise<FleetMachineDefinition>;
}, current: FleetMachineDefinition, observed?: FleetMachineDefinition, action: 'sleep' | 'destroy' = 'sleep', discardConfirmation?: MachineDiscardConfirmation): Promise<FleetMachineDefinition> {
  const provider = machineProviderFor(env, userId, current);
  if (provider.id === 'physical') return provider.sleep(current);
  const durableCatalog = accountObject(env.FLEET_CATALOG, userId);
  const pendingDiscard = await durableCatalog.pendingMachineDiscard(current.id);
  // Offline intent is committed only after stopping. An interrupted or failed save
  // must never become permission for a later reconciliation to discard live work.
  const transition = await catalog.putMachine({
    ...current, state: 'sleeping', desiredState: pendingDiscard ? 'offline' : 'online',
    lifecycleRevision: current.lifecycleRevision + 1, operationId: crypto.randomUUID(), error: null,
  });
  let preparationAttempted = false;
  let discard: MachineDiscardScope[] | undefined = pendingDiscard?.workspaces;
  let discardStopAttempted = pendingDiscard !== null;
  try {
    observed ??= await provider.status(current);
    const alreadyStopped = observed.state === 'offline' && observed.desiredState === 'offline';
    if (!alreadyStopped && !pendingDiscard) {
      preparationAttempted = true;
      discard = (await provider.prepareReplacement(transition, action, discardConfirmation)).discard;
      if (discard && (!discardConfirmation || discardConfirmation.machineId !== current.id || discardConfirmation.action !== action)) {
        throw new Error('Runtime returned discard permission without the matching explicit confirmation');
      }
    }
    // Also check cloud ownership: a stale runtime cannot acknowledge spaces it
    // never loaded. An already stopped machine cannot save any remaining owners.
    if (!discard) await assertMachineHasNoOpenSpaces(catalog, current.id);
    else {
      for (const placement of await catalog.machinePlacements(current.id)) {
        if (!discard.some(scope => scope.workspaceId === placement.spaceId && scope.projectId === placement.projectId && scope.generation === placement.generation)) {
          throw new Error('Cloud ownership changed after discard confirmation');
        }
      }
    }
    if (discard && !pendingDiscard) {
      if (!discardConfirmation) throw new Error('Explicit local discard confirmation is required');
      // A lost persistence acknowledgement may already have authorized recovery;
      // never reopen admission after crossing this uncertain-effect boundary.
      discardStopAttempted = true;
      await durableCatalog.beginMachineDiscard({ confirmation: discardConfirmation, workspaces: discard });
    }
    discardStopAttempted = discard !== undefined;
    const stopped = alreadyStopped ? observed : await provider.sleep(transition);
    if (discard) {
      for (const scope of discard) {
        const authority = accountObject(env.SPACE_AUTHORITY, `${userId}:${scope.workspaceId}`);
        const placement = await authority.get();
        // Stale disk work is discarded locally; it cannot fence a different holder.
        if (placement?.machineId !== current.id) continue;
        const fenced = await authority.discardStoppedLocalWork({ userId, machineId: current.id, projectId: scope.projectId, spaceId: scope.workspaceId, expectedGeneration: scope.generation });
        if (fenced.status === 'error') throw new Error(fenced.failure.message);
      }
      await assertMachineHasNoOpenSpaces(catalog, current.id);
      await durableCatalog.finishMachineDiscard(current.id);
    }
    return await catalog.putMachine({
      ...stopped, desiredState: 'offline', lifecycleRevision: Math.max(transition.lifecycleRevision, stopped.lifecycleRevision) + 1,
      operationId: null, error: null,
    });
  } catch (error) {
    let failure = error;
    let recovered = true;
    if (preparationAttempted && !discardStopAttempted) {
      try {
        await provider.cancelReplacement(transition);
        observed = await provider.status(transition);
      }
      catch (cancellationError) {
        recovered = false;
        failure = new Error(`${error instanceof Error ? error.message : String(error)}; preparation recovery failed: ${cancellationError instanceof Error ? cancellationError.message : String(cancellationError)}`, { cause: error });
      }
    }
    await catalog.putMachine({
      ...(observed ?? current), state: discardStopAttempted ? 'error' : recovered ? (observed ?? current).state : 'error', desiredState: discardStopAttempted ? 'offline' : 'online',
      lifecycleRevision: Math.max(transition.lifecycleRevision, observed?.lifecycleRevision ?? 0) + 1, operationId: null,
      error: failure instanceof Error ? failure.message : String(failure),
    });
    throw failure;
  }
}


async function confirmProvisionedCloudImage(env: Env, userId: string, machine: FleetMachineDefinition): Promise<void> {
  const catalog = accountObject(env.FLEET_CATALOG, userId);
  const image = await catalog.cloudImage(machine.id);
  if (!image || image.operation || image.currentImage !== null || image.desiredImage === null) return;
  const provider = cloudImageProviderStatusSchema.parse(await cloudImageProviderCall(env, `/v1/sandboxes/${encodeURIComponent(machine.id)}/image/status`));
  if (machine.state !== 'online' || provider.image !== image.desiredImage || provider.prepared) throw new Error('Provisioned machine has not confirmed its selected image is ready');
  await catalog.saveCloudImage({ ...image, currentImage: provider.image });
}



/**
 * Removes a paired computer from the account: releases it in each workspace it is attached to, empties its device
 * capabilities (the relay then rechecks and closes its sockets) and deletes its catalog entry. Returns whether the
 * catalog held it. A release that fails throws naming its workspaces before anything else changes; each step is
 * idempotent, so calling again finishes the removal.
 */
export async function removePairedMachine(env: Env, userId: string, machineId: string): Promise<boolean> {
  await releaseMachineAttachments(env, userId, machineId, 'machine-revoked');
  await credentialVault(env, userId).removeManagedDevice(machineId);
  return accountObject(env.FLEET_CATALOG, userId).removeMachine(machineId);
}

export function controlFleetMachine(env: Env, userId: string, machineId: string, action: 'sleep' | 'resume', discardConfirmation?: MachineDiscardConfirmation): Promise<FleetMachineDefinition>;
export function controlFleetMachine(env: Env, userId: string, machineId: string, action: 'destroy', discardConfirmation?: MachineDiscardConfirmation): Promise<{ machineId: string; removed: true }>;
export function controlFleetMachine(env: Env, userId: string, machineId: string, action: 'sleep' | 'resume' | 'destroy', discardConfirmation?: MachineDiscardConfirmation): Promise<FleetMachineDefinition | { machineId: string; removed: true }>;
export async function controlFleetMachine(env: Env, userId: string, machineId: string, action: 'sleep' | 'resume' | 'destroy', discardConfirmation?: MachineDiscardConfirmation): Promise<FleetMachineDefinition | { machineId: string; removed: true }> {
  if (userId !== env.ACCOUNT_ID) throw new Error('Machine belongs to another team');
  const catalog = accountObject(env.FLEET_CATALOG, userId);
  if (cloudImageOperationActive(await catalog.cloudImage(machineId))) throw new Error('Recover or cancel this machine’s cloud image operation before changing its lifecycle');
  let existing: FleetMachineDefinition | null = await catalog.getMachine(machineId);
  if (!existing) {
    if (action === 'destroy') return { machineId, removed: true };
    throw new Error('Machine does not exist');
  }
  if (existing.provider === 'physical') {
    if (action === 'destroy') throw new Error(`${existing.label} is a paired computer: remove it with machine.remove (Settings › Machines › Remove) instead of destroying it.`);
    throw new Error(`${existing.label} is a paired computer: a paired computer's power isn't managed by GitSpace.`);
  }
  if (action === 'resume') {
    if (await catalog.pendingMachineDiscard(machineId)) throw new Error('Finish the confirmed local discard and provider-stop recovery before starting this machine');
    const provisioning = await catalog.resumeSandboxProvisioning(userId, machineId);
    if (provisioning) return provisioning;
  } else if (action === 'sleep' && await catalog.hasPendingSandbox(machineId)) {
    throw new Error('Finish sandbox provisioning before sleeping the machine');
  } else if (action === 'sleep' && await catalog.abandonedSandbox(machineId)) {
    throw new Error(existing.error ?? 'Sandbox provisioning failed permanently; destroy this entry and create a new machine.');
  }
  if (action === 'sleep' && existing.state === 'offline' && existing.desiredState === 'offline' && !await catalog.pendingMachineDiscard(machineId)) return existing;
  if (discardConfirmation && (discardConfirmation.machineId !== machineId || discardConfirmation.action !== action)) throw new Error('Discard confirmation does not match this machine operation');
  if (action === 'sleep') return checkpointAndStopFleetMachine(env, userId, catalog, existing, undefined, action, discardConfirmation);
  if (action === 'destroy' && !await catalog.hasPendingSandbox(machineId) && !await catalog.abandonedSandbox(machineId)) {
    const approved = discardConfirmation ? await catalog.forcedDiscardScope(discardConfirmation) : null;
    if (approved) return forceDestroyCloudMachine(env, userId, catalog, existing, approved);
    try {
      existing = await checkpointAndStopFleetMachine(env, userId, catalog, existing, undefined, action, discardConfirmation);
    } catch (error) {
      if (error instanceof MachineDiscardRequired) throw error;
      // The cloud can always end a cloud machine: when saving fails for any reason, offer explicit loss
      // back to each workspace's last completed checkpoint rather than leaving it undestroyable.
      const workspaces = await ownedWorkspaceScopes(catalog, machineId);
      throw new MachineDiscardRequired({
        message: `Saving this machine failed (${(error instanceof Error ? error.message : String(error)).slice(0, 500)}). Destroying it now discards everything on it since each workspace's last completed checkpoint.`,
        confirmation: await catalog.issueForcedDiscard(machineId, workspaces), workspaces,
      });
    }
  }
  const desiredState = action === 'resume' ? 'online' : 'removed';
  if (action === 'destroy') await assertMachineHasNoOpenSpaces(catalog, machineId);
  const transition = await catalog.putMachine({
    ...existing, state: action === 'resume' ? 'resuming' : 'deleting',
    desiredState, lifecycleRevision: existing.lifecycleRevision + 1, operationId: existing.operationId ?? crypto.randomUUID(), error: null,
  });
  const provider = machineProviderFor(env, userId, transition);
  try {
    if (action === 'destroy') {
      await releaseMachineAttachments(env, userId, machineId, 'machine-destroyed');
      await credentialVault(env, userId).removeManagedDevice(machineId);
      await provider.destroy(transition);
      await catalog.removeMachine(machineId, true);
      return { machineId, removed: true };
    }
    const machine = await provider.resume(transition);
    await confirmProvisionedCloudImage(env, userId, machine);
    return await catalog.putMachine({ ...machine, desiredState, lifecycleRevision: transition.lifecycleRevision + 1, operationId: null, error: null });
  } catch (error) {
    await catalog.putMachine({ ...transition, state: 'error', lifecycleRevision: transition.lifecycleRevision + 1, operationId: null, error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

/** Legacy machine-held workspaces this machine still owns, as the scope a discard of its local work would cover. */
export async function ownedWorkspaceScopes(catalog: MachinePlacementSource, machineId: string): Promise<MachineDiscardScope[]> {
  return (await catalog.machinePlacements(machineId)).filter(placement => placement.state !== 'closed')
    .map((placement): MachineDiscardScope => ({ projectId: placement.projectId, workspaceId: placement.spaceId, generation: placement.generation, reason: 'unpublished-local-work' }));
}

/** Ends a cloud machine whose runtime could not checkpoint, once the user approved the exact loss scope.
 * The provider destroy precedes fencing, so the machine cannot write after its workspaces return to their
 * last completed checkpoints. Every step is idempotent: a retry after a partial failure converges. */
async function forceDestroyCloudMachine(env: Env, userId: string, catalog: DurableObjectStub<FleetCatalogDO>, existing: FleetMachineDefinition, approved: MachineDiscardScope[]): Promise<{ machineId: string; removed: true }> {
  const owned = await ownedWorkspaceScopes(catalog, existing.id);
  if (owned.some(scope => !approved.some(item => item.workspaceId === scope.workspaceId && item.projectId === scope.projectId && item.generation === scope.generation))) {
    throw new MachineDiscardRequired({
      message: 'Workspace ownership on this machine changed after you approved discarding its unsaved work. Review the current loss scope before destroying it.',
      confirmation: await catalog.issueForcedDiscard(existing.id, owned), workspaces: owned,
    });
  }
  const transition = await catalog.putMachine({ ...existing, state: 'deleting', desiredState: 'removed', lifecycleRevision: existing.lifecycleRevision + 1, operationId: crypto.randomUUID(), error: null });
  try {
    await releaseMachineAttachments(env, userId, existing.id, 'machine-destroyed');
    await credentialVault(env, userId).removeManagedDevice(existing.id);
    await machineProviderFor(env, userId, transition).destroy(transition);
    for (const scope of owned) {
      const fenced = await accountObject(env.SPACE_AUTHORITY, `${userId}:${scope.workspaceId}`)
        .discardStoppedLocalWork({ userId, machineId: existing.id, projectId: scope.projectId, spaceId: scope.workspaceId, expectedGeneration: scope.generation });
      if (fenced.status === 'error') throw new Error(fenced.failure.message);
    }
    await catalog.finishMachineDiscard(existing.id);
    await catalog.removeMachine(existing.id, true);
    return { machineId: existing.id, removed: true };
  } catch (error) {
    await catalog.putMachine({ ...transition, state: 'error', lifecycleRevision: transition.lifecycleRevision + 1, operationId: null, error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}
export async function provisionManagedSandbox(env: Env, userId: string, controlUrl: string, imageSelection?: CloudImageSelection): Promise<FleetMachineDefinition> {
  if (userId !== env.ACCOUNT_ID) throw new Error('Machine belongs to another team');
  await accountObject(env.USER_STORAGE, userId).requireReady(userId);
  const catalog = accountObject(env.FLEET_CATALOG, userId);
  await catalog.assertCloudMachineCapacity();
  const choice = imageSelection ? await resolveCloudImage(env, cloudImageSelectionSchema.parse(imageSelection)) : await catalog.cloudImageDefault();
  const vault = credentialVault(env, userId);
  const rootPublicKey = await vault.rootPublicKey();
  if (!rootPublicKey) throw new Error('Vault is not configured');
  const machineId = `sandbox-${crypto.randomUUID().slice(0, 8)}`;
  const handle = (await accountObject(env.ACCOUNT_STATE, 'account').get(userId))?.handle;
  if (!handle) throw new Error('This team is not provisioned');
  const signingPrivateKey = crypto.getRandomValues(new Uint8Array(32));
  const exchangePrivateKey = crypto.getRandomValues(new Uint8Array(32));
  const device = {
    userId, machineId,
    signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(signingPrivateKey)),
    exchangePublicKey: credentialProtocolBase64.encode(x25519.getPublicKey(exchangePrivateKey)),
    capabilities: ['storage.access', 'space.control', 'credential.access'] satisfies Array<'storage.access' | 'space.control' | 'credential.access'>,
  };
  const registered = await vault.registerManagedDevice(device);
  if (registered.status === 'error') throw new Error(registered.error.message);
  // The worker holds no root key: the managed grant is self-signed and the vault's
  // managed-device row (this generation) is what the relay authorizes against.
  const machineGrant = signCredentialAuthorityGrant({ version: 1, ...device, generation: registered.value.generation }, signingPrivateKey);
  // The tenant commits this complete enrollment and immutable image before
  // acknowledging. Slow preparation/boot belongs to its durable background run.
  return catalog.beginSandboxProvisioning({
    userId, machineId, choice,
    environment: {
      GITSPACE_ENVIRONMENT_ROOT: '/workspace/gitspace',
      GITSPACE_MACHINE_ID: machineId,
      GITSPACE_MACHINE_LABEL: `Cloudflare ${machineId.slice('sandbox-'.length)}`,
      GITSPACE_CONTROL_URL: controlUrl,
      GITSPACE_USER_ID: userId,
      // Worker provisioning pins the same root that installed the machine key.
      GITSPACE_ROOT_PUBLIC_KEY: rootPublicKey,
      GITSPACE_MACHINE_SIGNING_PRIVATE_KEY: credentialProtocolBase64.encode(signingPrivateKey),
      // Every machine executes through the tenant relay, exactly like paired computers.
      GITSPACE_RELAY_URL: env.RELAY_URL,
      GITSPACE_MACHINE_GRANT: JSON.stringify(machineGrant),
      GITSPACE_CONTROL_TOKEN: credentialProtocolBase64.encode(crypto.getRandomValues(new Uint8Array(32))),
      GITSPACE_SERVICE_DOMAIN: domainsFromSettings(env).service,
      GITSPACE_SERVICE_NAMESPACE: handle,
      GITSPACE_MANAGED_SPACE_ROOT: '/workspace/spaces',
      GITSPACE_MIGRATIONS_FOLDER: '/opt/gitspace/drizzle',
      GITSPACE_RPC_PORT: '8081',
      GITSPACE_RPC_HOST: '0.0.0.0',
    },
  }).catch(async (error: unknown) => {
    // The cap can race between the early check and enrollment; a refused machine keeps no usable credential.
    await vault.removeManagedDevice(machineId);
    throw error;
  });
}


/** Forward once: a transport error cannot prove that the signed operation did not run. */
export async function proxyAccountMachineRpc(request: Request, env: Env, userId: string, machine: FleetMachineDefinition): Promise<Response> {
  if (machine.provider === 'cloudflare-sandbox' && (await accountObject(env.FLEET_CATALOG, userId).cloudImage(machine.id))?.operation?.barrier) {
    return Response.json(publicError('CLOUD_IMAGE_IN_PROGRESS', 'This cloud machine is checkpointing or recovering'), { status: 503, headers: { 'cache-control': 'private, no-store' } });
  }
  const headers = new Headers(request.headers);
  headers.delete('x-gitspace-user');
  headers.delete('host');
  const target = new URL(request.url);
  headers.set('x-gitspace-signed-target', `${target.pathname}${target.search}`);
  const managedSandbox = machine.provider === 'cloudflare-sandbox';
  if (managedSandbox) headers.set('x-gitspace-user-id', userId);
  const upstream = new Request(managedSandbox
    ? `https://sandbox.internal/v1/sandboxes/${encodeURIComponent(machine.id)}/rpc`
    : machine.rpcEndpoint!, {
    method: request.method,
    headers,
    body: request.body,
    signal: request.signal,
    redirect: 'manual',
  });
  if (managedSandbox) {
    const compute = accountHost(env).compute;
    if (!compute) return Response.json(publicError('CLOUD_MACHINES_UNAVAILABLE', NO_CLOUD_MACHINES), { status: 503, headers: { 'cache-control': 'private, no-store' } });
    return compute.fetch(upstream);
  }
  const endpoint = new URL(upstream.url);
  const tunnel = endpoint.origin === new URL(env.RELAY_URL).origin ? tunnelTarget(endpoint) : null;
  return tunnel ? forwardTunnelRequest(upstream, env, tunnel) : fetch(upstream);
}

interface RoutedAccountRpc {
  response: Response;
  procedures?: readonly string[];
  /** `cloud` when the account router answered; otherwise the machine it was forwarded to. */
  target?: string;
}

async function routeAccountRpc(request: Request, env: Env): Promise<RoutedAccountRpc> {
  const userId = request.headers.get('x-gitspace-user');
  if (!userId || !/^u-[a-f0-9]{32}$/u.test(userId)) {
    return { response: Response.json(publicError('ACCOUNT_REQUIRED', 'Account identity is missing'), { status: 401 }) };
  }
  const account = await activeAccount(env, userId);
  const denied = accountAccessResponse(account);
  if (denied) return { response: denied };
  const handle = account.status === 'ok' ? account.value.handle : null;
  const hostname = new URL(request.url).hostname.toLowerCase();
  if (!handle || hostname !== accountHostname(domainsFromSettings(env), handle)) {
    return { response: Response.json(publicError('ACCOUNT_HOST_MISMATCH', 'Request does not belong to this account hostname'), { status: 403 }) };
  }
  const route = await handleAccountCloudRpc(request, env, userId);
  if (route.kind === 'response') return route;
  const response = await proxyAccountMachineRpc(request, env, userId, route.machine);
  await route.settle(response);
  return { response, procedures: route.procedures, target: route.machine.id };
}

const SLOW_RPC_BATCH_MS = 5_000;
const rpcErrorBodySchema = z.object({ error: z.object({ code: z.string() }) });

/** Workers observability records only the path (no query, headers or bodies):
 * name failed and slow batches. Proxied streams are timed to their response headers. */
async function accountRpcResponse(request: Request, env: Env): Promise<Response> {
  const started = Date.now();
  const { response, procedures, target } = await routeAccountRpc(request, env);
  const durationMs = Date.now() - started;
  if (response.status < 400 && durationMs <= SLOW_RPC_BATCH_MS) return response;
  let code: string | undefined;
  if (response.status >= 400 && response.headers.get('content-type')?.includes('application/json')) {
    code = rpcErrorBodySchema.safeParse(await response.clone().json().catch(() => null)).data?.error.code;
  }
  console.log(JSON.stringify({
    event: 'rpc_batch',
    procedures: procedures ?? new URL(request.url).searchParams.get('p')?.split(',') ?? [],
    status: response.status, code, durationMs, target,
  }));
  return response;
}

const worker = {
  async fetch(request: Request, env: Env, diagnostics?: SyncRequestDiagnostics): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/v1/directory/events') {
      return accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).fetch(request);
    }
    if (url.pathname.startsWith('/shared-artifacts/')) return serveArtifactShare(request, env);
    const distribution = await accountDistributionResponse(request, env, url.pathname);
    if (distribution) return distribution;
    if (url.pathname.startsWith('/files/')) return serveArtifactFile(request, env);
    if (url.pathname.startsWith('/images/')) return serveRuntimeImage(request, env);
    if (url.pathname.startsWith('/wait/')) return serveWait(request, env);
    if (url.pathname.startsWith('/v1/shared-guides/')) {
      const denied = accountAccessResponse(await activeAccount(env, env.ACCOUNT_ID));
      return denied ?? serveGuideShare(request, env, url);
    }
    if (url.pathname.startsWith('/v1/service-share/')) {
      const denied = accountAccessResponse(await activeAccount(env, env.ACCOUNT_ID));
      return denied ?? serveServiceShareApi(request, env, url);
    }
    if (url.pathname === TRACE_SYNC_MANIFEST_PATH) return serveTraceSyncManifest(request, env);
    if (url.pathname === TRACE_SYNC_BUNDLE_PATH) return serveTraceSyncBundle(request);
    if (url.pathname === TRACE_SYNC_INGEST_PATH) {
      const denied = accountAccessResponse(await activeAccount(env, env.ACCOUNT_ID));
      return denied ?? serveTraceSyncIngest(request, env);
    }

    const mcpAccessRoute = /^\/v1\/mcp-access\/(status|create|rotate|disable|regrant)$/u.exec(url.pathname);
    if (mcpAccessRoute) {
      const headers = {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': `content-type, ${RPC_DEVICE_HEADER}, x-gitspace-user, ${STEP_UP_HEADER}`,
        'cache-control': 'private, no-store',
      };
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers });
      if (url.origin !== new URL(env.ACCOUNT_URL).origin) {
        return Response.json(publicError('ACCOUNT_HOST_MISMATCH', 'MCP setup belongs to this account origin'), { status: 403, headers });
      }
      try {
        const reader = request.body?.getReader();
        const chunks: Uint8Array[] = [];
        let length = 0;
        if (reader) {
          try {
            for (;;) {
              const chunk = await reader.read();
              if (chunk.done) break;
              length += chunk.value.byteLength;
              if (length > REQUEST_MAX_BYTES) { await reader.cancel(); return new Response('Request too large', { status: 413, headers }); }
              chunks.push(chunk.value);
            }
          } finally { reader.releaseLock(); }
        }
        const body = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
        const parsed = JSON.parse(new TextDecoder().decode(body)) as { userId?: unknown };
        if (parsed.userId !== env.ACCOUNT_ID || request.headers.get('x-gitspace-user') !== env.ACCOUNT_ID) {
          return Response.json(publicError('RPC_FORBIDDEN', 'Account identity is invalid'), { status: 403, headers });
        }
        const account = await activeAccount(env, env.ACCOUNT_ID);
        const denied = accountAccessResponse(account);
        if (denied) return denied;
        if (account.status !== 'ok' || url.hostname !== accountHostname(domainsFromSettings(env), account.value.handle)) {
          return Response.json(publicError('ACCOUNT_HOST_MISMATCH', 'MCP setup belongs to the current account hostname'), { status: 403, headers });
        }
        const result = await credentialVault(env, env.ACCOUNT_ID).mcpAccessRequest({
          operation: mcpAccessRoute[1] as McpAccessOperation, header: request.headers.get(RPC_DEVICE_HEADER), stepUp: request.headers.get(STEP_UP_HEADER), target: `${url.pathname}${url.search}`, body,
        });
        return Response.json(result, { status: result.status === 'ok' ? 200 : result.error.code === 'MCP_ACCESS_CONFLICT' ? 409 : result.error.code === 'MCP_NOT_FOUND' ? 404 : 403, headers });
      } catch {
        return Response.json(publicError('INVALID_MCP_ACCESS', 'MCP access request is invalid'), { status: 400, headers });
      }
    }
    const browserInvitationRoute = /^\/v1\/devices\/browser-invitations\/(create|status|cancel)$/u.exec(url.pathname);
    if (browserInvitationRoute) {
      const cors = {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': `content-type, ${RPC_DEVICE_HEADER}, x-gitspace-user, ${STEP_UP_HEADER}`,
        'cache-control': 'private, no-store',
      };
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: cors });
      try {
        const declared = Number(request.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > REQUEST_MAX_BYTES) throw new Error('Browser invitation request is too large');
        const body = new Uint8Array(await request.arrayBuffer());
        if (body.byteLength > REQUEST_MAX_BYTES) throw new Error('Browser invitation request is too large');
        const parsed = JSON.parse(new TextDecoder().decode(body)) as { userId?: unknown };
        if (typeof parsed.userId !== 'string' || !/^u-[a-f0-9]{32}$/u.test(parsed.userId)
          || request.headers.get('x-gitspace-user') !== parsed.userId) throw new Error('Account identity is invalid');
        const account = await activeAccount(env, parsed.userId);
        if (account.status === 'error') {
          const denied = accountAccessResponse(account)!;
          return new Response(denied.body, { status: denied.status, headers: { ...Object.fromEntries(denied.headers), ...cors } });
        }
        const handle = accountHandleForHostname(env, url.hostname);
        if (handle && handle !== account.value.handle) return Response.json(publicError('ACCOUNT_HOST_MISMATCH', 'Request does not belong to this account hostname'), { status: 403, headers: cors });
        const result = await credentialVault(env, parsed.userId).browserInvitationRequest({
          operation: browserInvitationRoute[1]!, header: request.headers.get(RPC_DEVICE_HEADER), stepUp: request.headers.get(STEP_UP_HEADER), target: `${url.pathname}${url.search}`, body,
        });
        return Response.json(result, { status: result.status === 'ok' ? 200 : 403, headers: cors });
      } catch (error) {
        return Response.json(publicError('INVALID_BROWSER_INVITATION', error instanceof Error ? error.message : 'Invalid browser invitation request'), { status: 400, headers: cors });
      }
    }
    // Passkeys run their WebAuthn ceremonies on the account's own origin, so these routes are same-origin only.
    const passkeyRoute = /^\/v1\/passkeys\/(list|challenge|register|revoke)$/u.exec(url.pathname);
    const passkeySignInRoute = /^\/v1\/passkeys\/sign-in\/(options|complete)$/u.exec(url.pathname);
    if (passkeyRoute || passkeySignInRoute) {
      const headers = { 'cache-control': 'private, no-store' };
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers });
      try {
        const body = new Uint8Array(await request.arrayBuffer());
        if (body.byteLength > REQUEST_MAX_BYTES) throw new Error('Passkey request is too large');
        const account = await activeAccount(env, env.ACCOUNT_ID);
        if (account.status === 'error') return accountAccessResponse(account)!;
        const handle = accountHandleForHostname(env, url.hostname);
        if (handle && handle !== account.value.handle) return Response.json(publicError('ACCOUNT_HOST_MISMATCH', 'Request does not belong to this account hostname'), { status: 403, headers });
        // A fresh stub per attempt: one that saw an error can stay broken.
        const vault = () => credentialVault(env, env.ACCOUNT_ID);
        if (passkeyRoute) {
          if (request.headers.get('x-gitspace-user') !== env.ACCOUNT_ID) throw new Error('Account identity is invalid');
          const result = await acrossRelease(async () => vault().passkeyRequest({
            operation: z.enum(['list', 'challenge', 'register', 'revoke']).parse(passkeyRoute[1]), header: request.headers.get(RPC_DEVICE_HEADER), stepUp: request.headers.get(STEP_UP_HEADER),
            target: `${url.pathname}${url.search}`, body, accountName: url.hostname,
          }));
          return Response.json(result, { status: result.status === 'ok' ? 200 : 403, headers });
        }
        const input: unknown = JSON.parse(new TextDecoder().decode(body));
        if (passkeySignInRoute?.[1] === 'options') {
          const options = await acrossRelease(async () => vault().passkeySignInOptions(input));
          return Response.json(options, { status: options.status === 'ok' ? 200 : 400, headers });
        }
        const signedIn = await acrossRelease(async () => vault().passkeySignIn(input));
        if (signedIn.status === 'error') return Response.json(signedIn, { status: 400, headers });
        // Whoever joined with GitHub is looked up there as they sign in: leaving the organization ends their access.
        const joiner = await acrossRelease(async () => vault().githubJoinerOn(signedIn.value.deviceId));
        if (joiner !== null && !await acrossRelease(() => accountObject(env.GITHUB_APP, env.ACCOUNT_ID).joinerSigningIn(joiner))) {
          return Response.json(publicError('PRINCIPAL_REMOVED', 'You are not in the GitHub organization you joined this team from any more, so your access ended.'), { status: 403, headers });
        }
        return Response.json(signedIn, { headers });
      } catch (error) {
        if (error instanceof ReleaseUpdatingError) return Response.json(publicError('RELEASE_UPDATING', error.message), { status: 503, headers });
        return Response.json(publicError('INVALID_PASSKEY_REQUEST', error instanceof Error ? error.message : 'Invalid passkey request'), { status: 400, headers });
      }
    }
    const pairingRoute = /^\/v1\/machine-pairings\/(create|inspect|approve|cancel|claim|poll)$/u.exec(url.pathname);
    if (pairingRoute) {
      const cors = {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': `content-type, ${RPC_DEVICE_HEADER}, x-gitspace-user`,
        'cache-control': 'private, no-store',
      };
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: cors });
      try {
        const body = new Uint8Array(await request.arrayBuffer());
        if (body.byteLength > REQUEST_MAX_BYTES) throw new Error('Pairing request is too large');
        const parsed = JSON.parse(new TextDecoder().decode(body)) as { userId?: unknown };
        if (typeof parsed.userId !== 'string' || !/^u-[a-f0-9]{32}$/u.test(parsed.userId)) throw new Error('Account identity is invalid');
        const denied = accountAccessResponse(await activeAccount(env, parsed.userId));
        if (denied) return new Response(denied.body, { status: denied.status, headers: { ...Object.fromEntries(denied.headers), ...cors } });
        const result = await credentialVault(env, parsed.userId).machinePairingRequest({
          operation: pairingRoute[1]!, header: request.headers.get(RPC_DEVICE_HEADER), target: `${url.pathname}${url.search}`, body, apiUrl: env.ACCOUNT_URL,
        });
        return Response.json(result, { status: result.status === 'ok' ? 200 : 403, headers: cors });
      } catch (error) {
        return Response.json(publicError('INVALID_PAIRING', error instanceof Error ? error.message : 'Invalid pairing request'), { status: 400, headers: cors });
      }
    }
    if (url.pathname === '/health') {
      return Response.json({ status: 'ok', providers: [...SUPPORTED_PROVIDERS] }, { headers: { 'cache-control': 'no-store' } });
    }
    if (url.pathname === '/healthz') {
      return Response.json({ ok: true, version: WORKER_STAMP.version }, { headers: { 'cache-control': 'no-store', [WORKER_VERSION_HEADER]: WORKER_STAMP.version } });
    }
    if (url.pathname === '/rpc') return accountRpcResponse(request, env);
    if (url.pathname === '/v1/relay/authorize' && request.method === 'POST') {
      try {
        const body = await readBoundedJson(request) as { grant?: unknown; capability?: unknown };
        const capability = body.capability;
        if (capability !== 'space.control' && capability !== 'storage.access') {
          return Response.json(publicError('INVALID_CAPABILITY', 'Relay capability is invalid'), { status: 400 });
        }
        const grant = signedCredentialAuthorityGrantSchema.parse(body.grant);
        const result = await withDeviceAuthority(env, (view, now) => {
          const authorized = view.authorizeRelayGrant(grant, capability, now);
          if (authorized.status === 'error') return authorized;
          const account = accountStatus(env, view, grant.grant.userId);
          return account.status === 'error' ? { ...account, miss: false } : authorized;
        });
        if (result.status === 'ok') return Response.json({ status: 'ok', value: { authorized: true } }, { headers: { 'cache-control': 'no-store' } });
        const unavailable = result.error.code === 'ACCOUNT_AUTHORITY_UNAVAILABLE' || result.error.code === DEVICE_AUTHORITY_UNAVAILABLE;
        return Response.json(result, { status: unavailable ? 503 : 401, headers: { 'cache-control': 'no-store' } });
      } catch {
        return Response.json(publicError('DEVICE_UNAUTHORIZED', 'Invalid relay authorization'), { status: 401 });
      }
    }
    if (url.pathname === '/v1/accounts/recover' && request.method === 'POST') {
      const body = await readBoundedJson(request) as { rootPublicKey?: unknown; handle?: unknown };
      if (typeof body.rootPublicKey !== 'string' || typeof body.handle !== 'string') {
        return Response.json(publicError('INVALID_RECOVERY', 'Root public key and handle are required'), { status: 400 });
      }
      const userId = accountIdForRootPublicKey(body.rootPublicKey);
      if (!userId) return Response.json(publicError('INVALID_RECOVERY', 'Root public key is invalid'), { status: 400 });
      const authorized = await credentialVault(env, userId).authorizeRoot(request.headers.get('authorization'), `${url.pathname}${url.search}`);
      if (authorized.status === 'error') return Response.json(authorized, { status: 401 });
      const account = await accountObject(env.ACCOUNT_STATE, 'account').get(userId);
      if (!account || account.handle !== body.handle.trim().toLowerCase()) {
        return Response.json(publicError('ACCOUNT_NOT_FOUND', 'No account matches this recovery key and handle'), { status: 404 });
      }
      const handle = accountHandleForHostname(env, url.hostname);
      if (handle && handle !== account.handle) {
        return Response.json(publicError('ACCOUNT_HOST_MISMATCH', 'Request does not belong to this account hostname'), { status: 403 });
      }
      if (account.status !== 'active') {
        return Response.json(publicError('ACCOUNT_UNAVAILABLE', 'Account is not active; contact the operator'), { status: 409 });
      }
      const denied = accountAccessResponse(await activeAccount(env, userId));
      if (denied) return denied;
      return Response.json({
        status: 'ok',
        value: {
          userId,
          handle: account.handle,
          relayUrl: env.RELAY_URL,
          accountUrl: env.ACCOUNT_URL,
          apiUrl: env.ACCOUNT_URL,
        },
      }, { headers: { 'cache-control': 'private, no-store' } });
    }
    if (url.pathname === '/v1/accounts/bootstrap' && request.method === 'POST') {
      try {
        const body = await readBoundedJson(request) as { rootPublicKey?: unknown; vaultKey?: unknown; handle?: unknown };
        if (body.rootPublicKey !== env.AUTH_PUBLIC_KEY || body.handle !== env.TENANT_ID || typeof body.vaultKey !== 'string') return Response.json(publicError('TENANT_MISMATCH', 'Bootstrap identity does not own this tenant'), { status: 403 });
        const proof = verifyRelayAuthorization({ header: request.headers.get('authorization'), signingPublicKey: env.AUTH_PUBLIC_KEY, target: url.pathname + url.search, maxSkewMs: SIGNED_REQUEST_MAX_AGE_MS });
        if (proof.status === 'error') {
          return Response.json(proof.error.expired ? publicError(SIGNED_REQUEST_EXPIRED_CODE, SIGNED_REQUEST_EXPIRED_MESSAGE) : publicError('ROOT_UNAUTHORIZED', proof.error.message), { status: 401 });
        }
        const userId = env.ACCOUNT_ID;
        const vault = credentialVault(env, userId);
        const configured = await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: body.vaultKey });
        if (configured.status === 'error') return Response.json(configured, { status: 409 });
        const settings = principalObject(env.USER_SETTINGS, userId);
        const current = await settings.get('account-bootstrap');
        if (current.profile.handle !== env.TENANT_ID) {
          const result = await settings.setHandle('account-bootstrap', current.revision, env.TENANT_ID);
          if (result.status === 'conflict') throw new Error('Account settings changed during bootstrap');
        }
        await projectSecrets(env, userId).bootstrap({ userId, vaultKey: body.vaultKey });
        const storage = accountObject(env.USER_STORAGE, userId);
        await storage.beginProvisioning({ userId, gitBucketName: env.STORAGE_BUCKET });
        await storage.markReady({ userId, gitBucketName: env.STORAGE_BUCKET });
        await ensureAccountGitSpaceProject(env, userId);
        return Response.json({ status: 'ok', value: { userId, handle: env.TENANT_ID, relayUrl: env.RELAY_URL, accountUrl: env.ACCOUNT_URL, apiUrl: env.ACCOUNT_URL } }, { headers: { 'cache-control': 'private, no-store' } });
      } catch (error) { return Response.json(publicError('BOOTSTRAP_FAILED', error instanceof Error ? error.message : 'Bootstrap failed'), { status: 502 }); }
    }
    if (url.pathname === '/v1/machines/enroll' && request.method === 'POST') {
      try {
        const body = await readBoundedJson(request) as { userId?: unknown; label?: unknown; deviceGrant?: unknown; machineProtocol?: unknown; machinePlatform?: unknown };
        if (typeof body.userId !== 'string' || typeof body.label !== 'string') {
          return Response.json(publicError('INVALID_MACHINE', 'Machine identity and label are required'), { status: 400 });
        }
        const vault = credentialVault(env, body.userId);
        const authorized = await vault.authorizeRoot(request.headers.get('authorization'), `${url.pathname}${url.search}`);
        if (authorized.status === 'error') return Response.json(authorized, { status: 401 });
        const denied = accountAccessResponse(await activeAccount(env, body.userId));
        if (denied) return denied;
        const signedGrant = signedCredentialAuthorityGrantSchema.parse(body.deviceGrant);
        if (signedGrant.grant.userId !== body.userId) return Response.json(publicError('INVALID_MACHINE', 'Machine grant belongs to another account'), { status: 400 });
        const registered = await vault.registerDevice(signedGrant);
        if (registered.status === 'error' && registered.error.code !== 'STALE_DEVICE_GRANT') {
          return Response.json(registered, { status: 400 });
        }
        if (registered.status === 'error') {
          const current = await withDeviceAuthority(env, (view, now) => view.authorizeRelayGrant(signedGrant, 'space.control', now));
          if (current.status === 'error') return accountAccessResponse(current)!;
        }
        const handle = (await accountObject(env.ACCOUNT_STATE, 'account').get(body.userId))?.handle;
        if (!handle) return Response.json(publicError('ACCOUNT_UNPROVISIONED', 'Account tenant is not provisioned'), { status: 409 });
        const relayUrl = relayUrlOf(domainsFromSettings(env), handle);
        const machine = await accountObject(env.FLEET_CATALOG, body.userId).putMachine({
          id: signedGrant.grant.machineId,
          label: body.label.slice(0, 160),
          state: 'offline',
          rpcEndpoint: `${relayUrl}/tunnel/${encodeURIComponent(signedGrant.grant.machineId)}/rpc`,
          kind: 'physical',
          provider: 'physical',
          notes: '',
          desiredState: 'online',
          lifecycleRevision: registered.status === 'ok' ? registered.value.generation : signedGrant.grant.generation,
          operationId: null,
          error: null,
        });
        const machineExecution = await tenantReleases(env, body.userId).machineProtocol(machine.id, machineProtocolInputSchema.parse({ version: body.machineProtocol ?? null, platform: body.machinePlatform ?? null }));
        return Response.json({ status: 'ok', value: { machine, relayUrl, machineExecution } }, { headers: { 'cache-control': 'private, no-store' } });
      } catch (error) {
        return Response.json(publicError('INVALID_MACHINE', error instanceof Error ? error.message : 'Machine enrollment failed'), { status: 400 });
      }
    }
    if (url.pathname === '/v1/machines/revoke' && request.method === 'POST') {
      try {
        const body = await readBoundedJson(request) as { userId?: unknown; machineId?: unknown };
        if (typeof body.userId !== 'string' || typeof body.machineId !== 'string') {
          return Response.json(publicError('INVALID_MACHINE', 'Machine identity is required'), { status: 400 });
        }
        const vault = credentialVault(env, body.userId);
        const root = await vault.authorizeRoot(request.headers.get('authorization'), `${url.pathname}${url.search}`);
        const machineId = body.machineId;
        const authorized = root.status === 'ok' ? root
          : await withDeviceAuthority(env, (view, now) => view.authorizeMachineRelay(request.headers.get('authorization'), `${url.pathname}${url.search}`, machineId, now));
        if (authorized.status === 'error') return accountAccessResponse(authorized)!;
        const denied = accountAccessResponse(await activeAccount(env, body.userId));
        if (denied) return denied;
        const removed = await removePairedMachine(env, body.userId, body.machineId);
        return Response.json({ status: 'ok', value: { machineId: body.machineId, removed } }, { headers: { 'cache-control': 'private, no-store' } });
      } catch (error) {
        return Response.json(publicError('INVALID_MACHINE', error instanceof Error ? error.message : 'Machine revocation failed'), { status: 400 });
      }
    }
    if (url.pathname === '/__dev/bootstrap' && request.method === 'POST' && env.GITSPACE_DEV_BOOTSTRAP_TOKEN) {
      if (!bearerMatchesSecret(request, env.GITSPACE_DEV_BOOTSTRAP_TOKEN)) return new Response('Unauthorized', { status: 401 });
      try {
        const body = await readBoundedJson(request) as {
          userId?: unknown;
          handle?: unknown;
          rootPublicKey?: unknown;
          vaultKey?: unknown;
          deviceGrant?: unknown;
          gitBucketName?: unknown;
          credentials?: unknown;
        };
        if (typeof body.userId !== 'string' || typeof body.rootPublicKey !== 'string' || typeof body.vaultKey !== 'string') {
          throw new Error('Development bootstrap is invalid');
        }
        if (typeof body.handle !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/u.test(body.handle)) {
          throw new Error('Development account handle is required');
        }
        if (body.userId !== env.ACCOUNT_ID || body.handle !== env.TENANT_ID || body.rootPublicKey !== env.AUTH_PUBLIC_KEY) throw new Error('Development tenant identity does not match');
        const settings = principalObject(env.USER_SETTINGS, body.userId);
        const current = await settings.get('development-bootstrap');
        if (current.profile.handle !== body.handle) {
          const changed = await settings.setHandle('development-bootstrap', current.revision, body.handle);
          if (changed.status === 'conflict') throw new Error('Development account settings changed');
        }
        const vault = credentialVault(env, body.userId);
        const configured = await vault.bootstrap({ userId: body.userId, rootPublicKey: body.rootPublicKey, vaultKey: body.vaultKey });
        if (configured.status === 'error') return Response.json(configured, { status: 400 });
        const deviceGrant = signedCredentialAuthorityGrantSchema.parse(body.deviceGrant);
        const registered = await vault.registerDevice(deviceGrant);
        if (registered.status === 'error' && registered.error.code !== 'STALE_DEVICE_GRANT') return Response.json(registered, { status: 400 });
        const catalog = accountObject(env.FLEET_CATALOG, body.userId), { machineId } = deviceGrant.grant;
        if (await catalog.getMachine(machineId) === null) await catalog.putMachine({
          id: machineId, label: machineId, state: 'offline', rpcEndpoint: `${env.RELAY_URL}/tunnel/${encodeURIComponent(machineId)}/rpc`,
          kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: deviceGrant.grant.generation, operationId: null, error: null,
        });
        if (typeof body.gitBucketName === 'string') {
          const storage = accountObject(env.USER_STORAGE, body.userId);
          await storage.beginProvisioning({ userId: body.userId, gitBucketName: body.gitBucketName });
          await storage.markReady({ userId: body.userId, gitBucketName: body.gitBucketName });
        }
        await projectSecrets(env, body.userId).bootstrap({ userId: body.userId, vaultKey: body.vaultKey });
        if (Array.isArray(body.credentials)) {
          for (const candidate of body.credentials) {
            if (!candidate || typeof candidate !== 'object') throw new Error('Development credential is invalid');
            const value = candidate as Record<string, unknown>;
            if (typeof value.id !== 'string' || typeof value.provider !== 'string' || !SUPPORTED_PROVIDERS.has(value.provider) || typeof value.access !== 'string' || typeof value.refresh !== 'string' || typeof value.expires !== 'number') {
              throw new Error('Development credential is invalid');
            }
            await vault.putCredential({
              id: value.id,
              credential: {
                provider: value.provider as StoredOAuthCredential['provider'],
                access: value.access,
                refresh: value.refresh,
                expires: value.expires,
                ...(typeof value.accountId === 'string' ? { accountId: value.accountId } : {}),
                ...(typeof value.email === 'string' ? { email: value.email } : {}),
                ...(typeof value.orgId === 'string' ? { orgId: value.orgId } : {}),
                ...(typeof value.projectId === 'string' ? { projectId: value.projectId } : {}),
              },
            });
          }
        }
        await ensureAccountGitSpaceProject(env, body.userId);
        return Response.json(registered.status === 'ok' ? registered : { status: 'ok', value: { machineId: 'existing', generation: 0 } });
      } catch (error) {
        return Response.json({ status: 'error', error: { code: 'BAD_REQUEST', message: error instanceof Error ? error.message : 'Development bootstrap is invalid' } }, { status: 400 });
      }
    }
    const dataMatch = /^\/v1\/data\/(.+)$/u.exec(url.pathname);
    if (dataMatch) {
      try {
        if (diagnostics) diagnostics.stage = 'parse';
        return await dataObjectResponse(request, env, dataKeyFromPath(dataMatch[1]!), diagnostics);
      } catch (error) {
        if (diagnostics) {
          diagnostics.caughtError = true;
          diagnostics.error = caughtErrorSummary(error);
        }
        return dataFailureResponse(error);
      }
    }
    // The settings object admits the socket; its signed proof rides in `Sec-WebSocket-Protocol`. Only a machine
    // credential opens it, and a machine acts for the owner principal, the account id, as its `/v1/control` settings
    // reads do: the socket follows that principal's settings object.
    if (url.pathname === '/v1/settings/events') return principalObject(env.USER_SETTINGS, env.ACCOUNT_ID).fetch(request);
    if (url.pathname === '/v1/devices/enroll') {
      // Browsers enroll cross-origin from the machine-served app; the invite is
      // the credential, so the route is open to any origin.
      const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type', 'cache-control': 'private, no-store' };
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: cors });
      try {
        const body = await readBoundedJson(request) as { invite?: unknown; binding?: unknown };
        const invite = signedDeviceInviteSchema.parse(body.invite);
        const binding = deviceBindingSchema.parse(body.binding);
        const account = await activeAccount(env, invite.invite.userId);
        if (account.status === 'error') {
          const denied = accountAccessResponse(account)!;
          return new Response(denied.body, { status: denied.status, headers: { ...cors, 'content-type': 'application/json' } });
        }
        const handle = accountHandleForHostname(env, url.hostname);
        if (handle && handle !== account.value.handle) return Response.json(publicError('ACCOUNT_HOST_MISMATCH', 'Request does not belong to this account hostname'), { status: 403, headers: cors });
        const result = await credentialVault(env, invite.invite.userId).enrollDevice({ invite, binding });
        // A team invitation's projects and onboarding; if this stops short, the person's next request applies them.
        if (result.status === 'ok') await applyTeamJoins(env, invite.invite.userId, { inviteId: invite.invite.inviteId });
        return Response.json(result, { status: result.status === 'ok' ? 200 : 400, headers: cors });
      } catch (error) {
        return Response.json({ status: 'error', error: { code: 'INVALID_DEVICE_ENROLLMENT', message: error instanceof Error ? error.message : 'Invalid enrollment' } }, { status: 400, headers: cors });
      }
    }
    // The join page reads what it is joining before redeeming the link; the id is the link's invite id. Unauthenticated
    // and open to any origin like enrollment, and rate-limited per client address by the vault.
    const teamInviteRoute = /^\/v1\/team-invites\/([0-9a-f-]{36})$/u.exec(url.pathname);
    if (teamInviteRoute) {
      const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'cache-control': 'private, no-store' };
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: cors });
      const account = await activeAccount(env, env.ACCOUNT_ID);
      if (account.status === 'error') {
        const denied = accountAccessResponse(account)!;
        return new Response(denied.body, { status: denied.status, headers: { ...cors, 'content-type': 'application/json' } });
      }
      const handle = accountHandleForHostname(env, url.hostname);
      if (handle && handle !== account.value.handle) return Response.json(publicError('ACCOUNT_HOST_MISMATCH', 'Request does not belong to this account hostname'), { status: 403, headers: cors });
      const preview = await credentialVault(env, env.ACCOUNT_ID).teamInvitePreview({ inviteId: teamInviteRoute[1]!, client: request.headers.get('cf-connecting-ip') ?? 'unknown' });
      if (preview.status === 'error') {
        const status = preview.error.code === 'RATE_LIMITED' ? 429 : 404;
        const retryAfter: Record<string, string> = preview.error.retryAfterMs === undefined ? {} : { 'retry-after': String(Math.ceil(preview.error.retryAfterMs / 1000)) };
        return Response.json(preview, { status, headers: { ...cors, ...retryAfter } });
      }
      const { inviter, ...invitation } = preview.value;
      // The vault holds no name for the account's first Owner: their profile does.
      const [name, teamName] = await Promise.all([
        inviter.name ?? principalObject(env.USER_SETTINGS, inviter.principalId).get('team-invite').then(({ profile }) => profile.displayName || null),
        accountObject(env.USER_SETTINGS, env.ACCOUNT_ID).teamName(),
      ]);
      return Response.json({ status: 'ok', value: { team: account.value.handle, teamName, ...invitation, inviter: name } }, { headers: cors });
    }
    const joining = await joinRoute(request, env, url);
    if (joining) return joining;
    // GitHub reaches these without a GitSpace credential: webhooks carry the App's signature, callbacks a one-time state.
    if (url.pathname.startsWith('/github/')) {
      const github = await githubRoute(request, env, url);
      if (github) return github;
    }
    // Slack's install callback carries the one-time state the install started with; its events, the app's signature.
    if (url.pathname.startsWith('/slack/')) {
      const slack = await slackRoute(request, env, url);
      if (slack) return slack;
    }
    // `principal` names the person whose MCP connections the authorization completes; the account is this Worker's.
    if (url.pathname === '/v1/mcp/composio/callback' && request.method === 'GET') {
      const principalId = url.searchParams.get('principal') ?? '';
      const state = url.searchParams.get('gitspace_state') ?? '';
      const signature = url.searchParams.get('signature') ?? '';
      const denied = accountAccessResponse(await activeAccount(env, env.ACCOUNT_ID));
      if (denied) return denied;
      const accountApiKey = principalId ? await credentialVault(env, env.ACCOUNT_ID).getProviderSecret('composio') : null;
      if (!principalId || !state || !await verifyComposioState(env, principalId, state, signature, accountApiKey)) {
        return new Response('Invalid or expired Composio authorization', { status: 400, headers: { 'cache-control': 'no-store' } });
      }
      try {
        const connections = userMcpConnections(env, principalId);
        const gateway = new ComposioPluginGateway(env, accountApiKey);
        const authorization = await connections.consumeComposioAuthorization(principalId, state);
        const status = await gateway.status(authorization.connectedAccountId);
        // The connection's own account records what Composio reports; a reconnect's new account replaces it only once active.
        if (authorization.replaces === null) {
          await connections.updateComposioStatus(principalId, authorization.connectionId, status.status, status.message);
        } else if (status.status === 'ready') {
          await connections.replaceComposioAccount(principalId, authorization.connectionId, authorization.connectedAccountId);
          try { await gateway.disconnect(authorization.replaces); }
          catch (error) { throw new Error(`Plugin reconnected; removing its previous Composio account failed: ${error instanceof Error ? error.message : String(error)}`); }
        } else {
          return new Response(`Composio has not connected the account (${status.status}${status.message ? `: ${status.message}` : ''}). The plugin keeps its previous connection; choose Reconnect again.`, { status: 400, headers: { 'cache-control': 'no-store' } });
        }
        return new Response(`<!doctype html><meta charset=\"utf-8\"><title>Plugin connected</title><style>body{font:16px system-ui;margin:48px;color:#161616}p{color:#5f5f5f}</style><h1>Plugin connected</h1><p>You can close this window and return to GitSpace.</p><script>window.opener?.postMessage({type:'gitspace:composio-connected'},location.origin);window.close()</script>`, {
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        });
      } catch (error) {
        return new Response(error instanceof Error ? error.message : 'Composio authorization failed', { status: 400, headers: { 'cache-control': 'no-store' } });
      }
    }
    // The authorization server sends the browser here with the `state` GitSpace issued; it is single-use.
    if (url.pathname === MCP_OAUTH_CALLBACK_PATH && request.method === 'GET') {
      const denied = accountAccessResponse(await activeAccount(env, env.ACCOUNT_ID));
      if (denied) return denied;
      const state = url.searchParams.get('state') ?? '';
      const connectionId = state ? await credentialVault(env, env.ACCOUNT_ID).consumeMcpOAuth(state) : null;
      const connections = userMcpConnections(env, env.ACCOUNT_ID);
      const connection = connectionId ? await connections.get(env.ACCOUNT_ID, connectionId) : null;
      if (!connection) return mcpSignInPage('Sign-in expired', 'This sign-in expired or was already used. Start it again from Plugins.', 400);
      const record = async (status: McpConnectionStatus, message: string | null, serverVersion: string | null = null) => {
        const latest = await connections.get(env.ACCOUNT_ID, connection.id);
        if (latest) await connections.recordStatus({ principalId: env.ACCOUNT_ID, connectionId: connection.id, observedRevision: latest.revision, status, message, serverVersion }).catch(() => undefined);
      };
      try {
        const refused = url.searchParams.get('error');
        if (refused) throw new Error(url.searchParams.get('error_description') ?? refused);
        const code = url.searchParams.get('code');
        if (!code) throw new Error('The authorization server returned no code');
        const outcome = await completeMcpSignIn(env, connection, code);
        await record(outcome.status, outcome.message, outcome.serverVersion);
        return outcome.status === 'failed'
          ? mcpSignInPage('Signed in, but the plugin did not connect', outcome.message ?? 'Connection failed', 502)
          : mcpSignInPage('Plugin signed in', `${connection.label} is connected. You can close this window.`, 200);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await record('sign-in-required', `Sign-in failed: ${message}`.slice(0, 1024));
        return mcpSignInPage('Sign-in failed', message, 400);
      }
    }
    if (url.pathname === '/v1/control' && request.method === 'POST') {
      let signedControl: SignedControlRequest | null = null;
      let admittedMachine: AdmittedMachine | null = null;
      try {
        if (diagnostics) diagnostics.stage = 'parse';
        const body = signedControlRequestSchema.parse(await readBoundedJson(request));
        signedControl = body;
        recordSyncRequestParsed(diagnostics, body);
        // A cleared shell's values (`runtime.dispatch.secrets`, `runtime.terminal.secrets`), a script run's
        // (`runtime.script.secrets`) and a login it unlocks (`runtime.script.unlock`) are plaintext secrets, as a
        // materialize is.
        const capability = body.operation === 'secrets.materialize' || body.operation === 'runtime.dispatch.secrets' || body.operation === 'runtime.script.secrets' || body.operation === 'runtime.script.unlock' || body.operation === 'runtime.terminal.secrets' ? 'credential.access'
          : body.operation.startsWith('runtime.repository.') || body.operation.startsWith('settings.') ? 'storage.access'
          : body.operation.startsWith('runtime.')
            || body.operation.startsWith('catalog.')
            || body.operation.startsWith('mcp.')
            || body.operation.startsWith('devices.')
            || body.operation.startsWith('account.issues.')
            || body.operation.startsWith('deploy.')
            || body.operation.startsWith('lfs.')
            || body.operation.startsWith('project.environment.')
            || body.operation.startsWith('project.mcp.')
            || body.operation === 'project.services.token'
            || body.operation === 'project.base.update' ? 'space.control'
          : 'storage.access';
        if (diagnostics) diagnostics.stage = 'authorize';
        const authorized = await authorizeControl(env, body, capability);
        if (authorized.status === 'error') return accountAccessResponse(authorized)!;
        const admitted = await admitMachine(env, body);
        if (admitted.status === 'error') return machineRefusalResponse(admitted.error, body.operation);
        const machine = admittedMachine = admitted.value;
        if (body.operation === 'catalog.machine.put' && body.payload.id !== machine.id) {
          recordMachineRefusal(env, machine, body, 'A machine credential may only report its own machine.');
          return Response.json({ status: 'error', error: { code: 'MACHINE_FLEET_CONTROL_DENIED', message: 'A machine credential may only report its own machine.' } }, { status: 403, headers: { 'cache-control': 'no-store' } });
        }
        if (body.operation.startsWith('runtime.')) {
          // A Durable Object that fails or resets answers only "internal error; reference = …"; the operation and
          // workspace are logged here so the failure can be found.
          const value = await runtimeMachineControl(env, body, machine).catch((error: unknown) => {
            const payload = z.object({ workspaceId: z.string() }).partial().safeParse(body.payload).data;
            console.error(JSON.stringify({
              event: 'machine_control_failed', operation: body.operation, machineId: body.machineId, workspaceId: payload?.workspaceId ?? null,
              error: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack ?? null : null,
            }));
            throw error;
          });
          return Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'private, no-store' } });
        }
        if (diagnostics) diagnostics.stage = 'processing';
        if (body.operation === 'lfs.pin' || body.operation === 'lfs.release') {
          const identity = z.object({ projectId: z.string().min(1), publicationId: z.string().min(1).max(256) });
          const input = body.operation === 'lfs.pin'
            ? { operation: body.operation, ...identity.extend({ objects: z.array(GitLfsObjectSchema).max(10_000) }).strict().parse(body.payload) }
            : { operation: body.operation, ...identity.strict().parse(body.payload) };
          if (body.userId !== env.ACCOUNT_ID) throw new Error('LFS account identity mismatch');
          projectStorageRoot(input.projectId);
          const authority = accountObject(env.PROJECT_AUTHORITY, `${body.userId}:${input.projectId}`);
          const project = await authority.getProject();
          if (!project || project.id !== input.projectId || project.lifecycle === 'deleting') throw new Error('LFS project is unavailable');
          const publicationId = `${body.machineId}:${input.publicationId}`;
          if (input.operation === 'lfs.pin') return Response.json({ status: 'ok', value: GitLfsProtectionSchema.parse({ objects: await authority.lfsProtect({ publicationId, objects: input.objects }) }) }, { headers: { 'cache-control': 'private, no-store' } });
          await authority.lfsReleasePublication(publicationId);
          return Response.json({ status: 'ok', value: null }, { headers: { 'cache-control': 'private, no-store' } });
        }
        if (body.operation === 'lfs.keep') {
          const { projectId, workspaceId, repoId, objects } = GitLfsKeepInputSchema.parse(body.payload);
          projectStorageRoot(projectId);
          const authority = accountObject(env.PROJECT_AUTHORITY, `${body.userId}:${projectId}`);
          if ((await authority.getProject())?.id !== projectId) throw new Error('LFS project is unavailable');
          const value = GitLfsKeptSchema.parse(await authority.lfsKeep({ workspaceId, owner: `${body.machineId}:${repoId}`, objects }));
          return Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'private, no-store' } });
        }
        if (body.operation.startsWith('storage.migration.')) {
          if (body.userId !== env.ACCOUNT_ID) throw new Error('Storage migration account identity mismatch');
          const migration = accountObject(env.STORAGE_MIGRATION, body.userId);
          let value: unknown;
          switch (body.operation) {
            case 'storage.migration.status':
              value = storageMigrationStatusInputSchema.parse(body.payload).dryRun ? { dryRun: true, inventory: await migration.inventory() } : await migration.status();
              break;
            case 'storage.migration.start':
              z.object({}).strict().parse(body.payload);
              value = await migration.start();
              break;
            case 'storage.migration.verify':
              z.object({}).strict().parse(body.payload);
              value = await migration.verify();
              break;
            case 'storage.migration.purge':
              z.object({}).strict().parse(body.payload);
              value = await migration.purge();
              break;
            default:
              throw new Error(`Unknown storage migration operation ${body.operation}`);
          }
          return Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'private, no-store' } });
        }
        if (body.operation.startsWith('deploy.')) {
          const releases = tenantReleases(env, body.userId);
          let value: unknown;
          switch (body.operation) {
            case 'deploy.machineProtocol':
              // What a machine reports of itself is the same each time.
              value = await repeatedRead(() => tenantReleases(env, body.userId).machineProtocol(body.machineId, machineProtocolInputSchema.parse(body.payload)));
              break;
            case 'deploy.stage': {
              const input = stageReleaseInputSchema.parse(body.payload);
              const refused = await launchRefusal(env, machine, body, input.sha);
              if (refused) return refused;
              if (input.artifacts.portable) await admitPortableRelease(env, body.userId, input.sha, input.artifacts.portable);
              value = await releases.stage(input, body.machineId);
              break;
            }
            case 'deploy.launch': {
              const refused = await launchRefusal(env, machine, body, launchReleaseInputSchema.parse(body.payload).sha);
              if (refused) return refused;
              value = await launchRelease(env, body.userId, body.machineId, body.payload);
              break;
            }
            case 'deploy.status':
              await ensureDefaultRelease(env, body.userId);
              // A machine reads no `machineExecution`, and one on an older release parses it in names status no
              // longer sends (`state`/`releaseSha`), so machines get none.
              value = machineDeploymentStatusSchema.parse(await repeatedRead(async () => tenantReleases(env, body.userId).status(body.userId, await runningWorkerVersion(accountHost(env), body.userId), body.machineId)));
              break;
            case 'deploy.launchProgress': {
              const progress = launchProgressSchema.parse(body.payload);
              const asked = machine.owner !== null || wasAsked(machine, (task) => task.kind === 'launch');
              if (await releases.recordLaunchProgress(body.machineId, progress, asked) === false) return refuseMachine(env, machine, body, `Nobody asked ${machine.label} for this launch, so its progress is not recorded.`);
              if (machine.owner === null && progress.status !== 'running') await onEitherRelease<void>(() => accountObject(env.FLEET_CATALOG, body.userId).endMachineTask(machine.id, { kind: 'launch', projectId: null, ref: progress.launchId }), () => {});
              value = null;
              break;
            }
            case 'deploy.machineApplied': {
              const input = machineAppliedInputSchema.parse(body.payload);
              value = await releases.machineApplied(body.machineId, input);
              if (value === null) throw new ReleaseNotFoundError(input.sha);
              break;
            }
            case 'deploy.launcherStarted': {
              const started = launcherStartedInputSchema.parse(body.payload);
              await releases.launcherStarted(body.machineId, started);
              if (machine.owner === null) await onEitherRelease<void>(() => accountObject(env.FLEET_CATALOG, body.userId).endMachineLaunchesBefore(machine.id, Date.parse(started.startedAt)), () => {});
              value = null;
              break;
            }
            case 'deploy.machineChannelApplied':
              await releases.machineChannelApplied(body.machineId, machineChannelAppliedInputSchema.parse(body.payload));
              value = null;
              break;
            default:
              throw new Error('Unsupported deployment operation');
          }
          return Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'private, no-store' } });
        }
        if (body.operation === 'devices.list') {
          const value = machine.owner === null ? await credentialVault(env, body.userId).listDeviceGrants() : await machineCallers(env, machine, machine.owner);
          return Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'private, no-store' } });
        }
        if (body.operation === 'browser.pair') {
          // `gitspace browser install`: the code Pair a Chrome makes, left in the extension's folder; you still confirm
          // the Chrome's fingerprint on a signed-in device. The Chrome is the machine owner's, and a team machine's is a
          // team Chrome, which an Owner or Admin confirms (`browser-owners.ts`).
          z.object({}).strict().parse(body.payload);
          if (body.userId !== env.ACCOUNT_ID) throw new Error('Browser pairing account identity mismatch');
          const value = await env.RELAY.getByName(env.RELAY_NAME).browserRelayPair(await accountObject(env.ACCOUNT_STATE, env.ACCOUNT_ID).browserTrust(), machine.owner?.principalId ?? null, body.machineId);
          return Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'private, no-store' } });
        }
        if (body.operation === 'account.issues.list' || body.operation === 'account.issues.resolve') {
          // Read from the account object alone: listing never opens a workspace or project object.
          const state = accountObject(env.ACCOUNT_STATE, 'account');
          const value = body.operation === 'account.issues.list'
            ? await state.listFiledIssues(FiledIssueListInputSchema.parse(body.payload))
            : await state.resolveFiledIssue(FiledIssueResolveInputSchema.parse(body.payload));
          return Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'private, no-store' } });
        }
        if (body.operation.startsWith('mcp.')) {
          // `owner`: the person whose connection a hosting machine runs (TEAMS-DESIGN §13), reached only while that
          // connection is pinned to this machine; absent, the account's store: the team's connections and the first
          // Owner's own.
          const owner = typeof body.payload.owner === 'string' ? body.payload.owner : body.userId;
          const connections = userMcpConnections(env, owner);
          if (owner !== body.userId) {
            const pinned = await connections.get(owner, String(body.payload.connectionId ?? ''));
            if (pinned?.target.kind !== 'machine' || pinned.target.machineId !== body.machineId) throw new MachineRefusal('A machine reaches a person\'s MCP connection only while it is pinned to that machine');
          } else if (machine.owner !== null) {
            // As in the web app, anyone reads a team connection and only the first Owner their own. A connection pinned
            // to another machine runs only there, so only that machine reports on it.
            const connection = await connections.get(owner, String(body.payload.connectionId ?? ''));
            const pinnedTo = connection?.target.kind === 'machine' ? connection.target.machineId : null;
            const reports = body.operation === 'mcp.audit.append' || body.payload.status !== undefined;
            const refused = pinnedTo !== machine.id && (reports && pinnedTo !== null || connection?.scope === 'personal' && machine.owner.principalId !== owner);
            if (refused) return refuseMachine(env, machine, body, `This plugin connection does not run on ${machine.label}. Whoever manages the connection can pin it to this computer under Plugins.`);
          }
          let value: unknown;
          switch (body.operation) {
            case 'mcp.connections.status': {
              if (body.payload.status === undefined) {
                value = await connections.get(owner, String(body.payload.connectionId ?? ''));
              } else {
                value = await connections.recordStatus({
                  principalId: owner,
                  connectionId: String(body.payload.connectionId ?? ''),
                  observedRevision: Number(body.payload.observedRevision ?? -1),
                  status: String(body.payload.status) as Parameters<UserMcpConnectionsDO['recordStatus']>[0]['status'],
                  message: typeof body.payload.message === 'string' ? body.payload.message : null,
                  serverFingerprint: typeof body.payload.serverFingerprint === 'string' ? body.payload.serverFingerprint : null,
                  serverVersion: typeof body.payload.serverVersion === 'string' ? body.payload.serverVersion : null,
                });
              }
              break;
            }
            case 'mcp.audit.append':
              value = await connections.appendAudit({
                principalId: owner,
                projectId: typeof body.payload.projectId === 'string' ? body.payload.projectId : null,
                connectionId: String(body.payload.connectionId ?? ''),
                machineId: body.machineId,
                type: body.payload.type as Parameters<UserMcpConnectionsDO['appendAudit']>[0]['type'],
                toolName: typeof body.payload.toolName === 'string' ? body.payload.toolName : null,
                outcome: body.payload.outcome as Parameters<UserMcpConnectionsDO['appendAudit']>[0]['outcome'],
                message: typeof body.payload.message === 'string' ? body.payload.message : null,
              });
              break;
            default:
              throw new Error('Unsupported MCP control operation');
          }
          return Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'private, no-store' } });
        }
        if (body.operation.startsWith('secrets.')) {
          // `principalId`: the person a run or a connection's binding uses the secrets as. A machine that names no one
          // uses them as its owner when it is someone's own computer, else as the account, the Owner. The cloud's own
          // record of the run or the connection must bear the name out (`machineSecretRefusal`), and on someone's own
          // computer its owner's rules bind the delivery too (`machineOwner`). `purpose`: the lifecycle phase or the
          // connection. `team`: the connection is the team's; a machine from before it was sent counts one bound as the
          // account (or as no one) as the team's.
          const use = z.object({ principalId: z.string().min(1).optional(), channel: z.enum(['script', 'connection']).default('script'), team: z.boolean().optional(), purpose: z.string().max(256).default('') }).parse(body.payload);
          const projectId = String(body.payload.projectId ?? '');
          const workspaceId = await requireSecretContext(env, body.userId, projectId, body.payload.workspaceId);
          const machineOwner = machine.owner?.principalId ?? null;
          const names = Array.isArray(body.payload.names) ? body.payload.names.map(String) : [];
          const why = body.operation === 'secrets.materialize'
            ? await machineSecretRefusal(env, machine, { projectId, workspaceId, names, channel: use.channel, principalId: use.principalId, team: use.team })
            : machine.owner !== null || hasWork(machine, projectId, workspaceId ?? projectId) ? null : noWork(machine, 'workspace');
          if (why !== null) return refuseMachine(env, machine, body, why);
          let value: unknown;
          switch (body.operation) {
            case 'secrets.effective.list':
              value = await projectSecrets(env, body.userId).listEffective(projectId, workspaceId, machineOwner === null && use.principalId === undefined ? null
                : await secretUser(env, body.userId, { principalId: machineOwner ?? use.principalId ?? body.userId, projectId, workspaceId }));
              break;
            case 'secrets.materialize':
              value = await deliverSecrets(env, body.userId, {
                principalId: use.principalId ?? machineOwner ?? body.userId, actor: { principalId: use.principalId ?? SYSTEM_ACTOR, via: null, deviceId: body.machineId }, machineOwner,
                projectId, workspaceId, names, purpose: use.purpose,
                ...(use.channel === 'connection' ? { channel: 'connection', team: use.team ?? (use.principalId === undefined || use.principalId === body.userId) } : { channel: 'script' }),
              }).catch(refusedThere);
              break;
            default: throw new Error('Unsupported secret operation');
          }
          return Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'no-store' } });
        }
        if (body.operation.startsWith('settings.')) {
          // A team machine's settings are the account's, the first Owner's; a person's or bot's own machine reads theirs.
          // The Git SSH identity is the team key, or on a person's or bot's own machine their own (TEAMS-DESIGN §7, P5);
          // the first Owner's own is apart from the team's (`personalObjectName`).
          const owner = machine.owner?.principalId;
          const identitySettings = () => owner === undefined ? accountObject(env.USER_SETTINGS, body.userId) : principalObject(env.USER_SETTINGS, personalObjectName(body.userId, owner));
          let value: unknown;
          switch (body.operation) {
            case 'settings.get':
              value = await repeatedRead(() => principalObject(env.USER_SETTINGS, owner ?? body.userId).get(body.machineId));
              break;
            case 'settings.git.get':
              value = await repeatedRead(() => identitySettings().getGitIdentity());
              break;
            case 'settings.git.update': {
              const update = gitIdentityUpdateSchema.parse(body.payload);
              // A team machine stores the team's key only while there is none: the conflict has it read the one there is.
              const stored = owner === undefined ? await identitySettings().getGitIdentity() : null;
              if (stored) {
                // Asking to replace the key there is takes knowing its generation; a machine that made one at the same time does not.
                if (update.expectedGeneration === stored.generation) recordMachineRefusal(env, machine, body, 'The team has an SSH key already, and a machine does not replace it.');
                throw new SettingsRevisionConflict('user-settings', update.expectedGeneration, stored.generation);
              }
              const result = await identitySettings().updateGitIdentity(body.machineId, update);
              if (result.status === 'conflict') throw new SettingsRevisionConflict(result.resource, result.expected, result.actual);
              value = result.value;
              break;
            }
            default:
              throw new Error('Unsupported settings operation');
          }
          return Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'private, no-store' } });
        }
        if (body.operation.startsWith('project.')) {
          const projectId = String(body.payload.projectId ?? '');
          if (!projectId) {
            return Response.json(
              { status: 'error', error: { code: 'INVALID_PROJECT', message: 'Project id is required' } },
              { status: 400 },
            );
          }
          const authority = accountObject(env.PROJECT_AUTHORITY, `${body.userId}:${projectId}`);
          let value: unknown;
          switch (body.operation) {
            case 'project.environment.get':
            case 'project.environment.mutate':
            case 'project.environment.runLog': {
              const spaceId = String(body.payload.spaceId ?? '');
              // The workspace object owns the environment and checks the workspace belongs to the project.
              const space = accountObject(env.SPACE_AUTHORITY, `${body.userId}:${spaceId}`);
              const identity = { projectId, workspaceId: spaceId };
              const projects = accountObject(env.USER_PROJECTS, body.userId);
              if (body.operation === 'project.environment.runLog') {
                value = await space.getLifecycleRunLog(identity, String(body.payload.runId ?? ''), Number(body.payload.offset ?? 0));
                break;
              }
              // A team machine that is not attached to the workspace reads and ends its own runs there, and no more.
              const attached = machine.owner !== null || hasWork(machine, projectId, spaceId);
              const wasHere = async () => (await space.runtimeAttachmentRecords({ projectId, workspaceId: spaceId })).some((item) => item.machineId === machine.id) ? 'attached' : null;
              const released = async (cleaning: boolean) => attached ? 'attached' : onEitherRelease<LifecycleState | 'attached' | null>(() => space.releasedLifecycleState({ ...identity, machineId: machine.id, cleaning }), wasHere);
              let state: LifecycleState;
              if (body.operation === 'project.environment.get') {
                const left = await released(!attached && await machineCleaning(env, machine.id, projectId, spaceId));
                if (left === null) return refuseMachine(env, machine, body, noWork(machine, 'workspace'));
                if (left !== 'attached') { value = left; break; }
                state = await space.currentLifecycleState(identity);
              } else {
                const input = LifecycleMutationSchema.parse(body.payload.input);
                const left = await released(false);
                if (left !== 'attached' && !('runId' in input && left?.runs.some(run => run.id === input.runId))) return refuseMachine(env, machine, body, noWork(machine, 'workspace'));
                // A script's or check's hash is what a person approves, so it is computed here from the content sent.
                if (input.op === 'configure') await assertExecutionHashes(input.executions ?? []);
                if (input.op === 'cancel' && machine.owner !== null) {
                  // Its own run stops with the role that started it; another machine's, with the role the web app asks for.
                  const run = (await space.getLifecycleState(identity)).runs.find(item => item.id === input.runId);
                  const why = run === undefined || run.machineId === machine.id ? null : await ownerProjectRefusal(env, machine.owner, projectId, 'environment.approve');
                  if (why !== null) return refuseMachine(env, machine, body, why);
                }
                const online = input.op === 'claim'
                  ? await accountObject(env.FLEET_CATALOG, body.userId).getMachine(body.machineId)
                  : null;
                const attachment = input.op === 'claim' && input.attachment
                  ? (await space.runtimeAttachmentRecords(identity)).find(item => item.attachmentId === input.attachment?.attachmentId && item.generation === input.attachment.generation && item.workspaceId === spaceId)
                  : undefined;
                authorizeLifecycleMachineMutation(input, {
                  machineId: body.machineId,
                  projectId,
                  machineOnline: online?.state === 'online' && online.desiredState === 'online',
                  attachment,
                });
                const result = await space.mutateLifecycleState(identity, input, { machineId: body.machineId, actorId: body.machineId, kind: 'machine', lifecycleControl: false, ...(input.op === 'claim' && input.attachment && attachment ? { attachment: input.attachment } : {}) });
                if (result.status === 'error') {
                  recordFailedAsk(env, machine, body, result.failure);
                  return Response.json({ status: 'error', error: result.failure }, { status: 409 });
                }
                if (left !== 'attached') { value = await released(false); break; }
                state = result.state;
              }
              state.values.global = await projects.getEnvironmentValues();
              value = state;
              break;
            }
            case 'project.base.update':
              value = await machineProjectBaseUpdate(env, body.userId, body.machineId, body.payload);
              break;
            case 'project.get':
              value = await authority.getProject();
              break;
            // With `workspaceId` (machines of this release), also what the workspace's commands get from GitSpace.
            case 'project.environment.revision': {
              const { workspaceId } = body.payload;
              const current = await acrossRelease(() => authority.currentEnvironment());
              const revision = current && { n: current.n, terminal: current.snapshot.terminal ?? null };
              value = typeof workspaceId === 'string' ? { revision, variables: pretendVariables(env, workspaceId, await acrossRelease(() => authority.testPeople())) } : revision;
              break;
            }
            case 'project.environment.profiles': {
              const current = await acrossRelease(() => authority.currentEnvironment());
              value = current && await accountObject(env.FLEET_CATALOG, body.userId).projectMachineProfiles(current.snapshot.profiles);
              break;
            }
            case 'project.environment.signedCallers': {
              const current = await acrossRelease(() => authority.currentEnvironment());
              value = current && (current.snapshot.signedCallers ?? []);
              break;
            }
            // A time a team machine reads where it is attached, or cleans a checkout up.
            case 'project.environment.retired':
              if (machine.owner === null && !hasWork(machine, projectId) && !await machineCleaning(env, machine.id, projectId, null)) return refuseMachine(env, machine, body, noWork(machine, 'project'));
              value = await acrossRelease(() => authority.lifecycleRetiredAt());
              break;
            case 'project.workspaces.list':
              value = await authority.listWorkspaces();
              break;
            case 'project.mcp.grants.list':
              value = await onEitherRelease(() => authority.machineMcpGrants(), () => authority.listMcpGrants());
              break;
            case 'project.routes.list':
              value = { routes: await authority.listHostedRoutes(), pointers: await authority.listHostedPointers() };
              break;
            // The hosted route registry decides (a machine URL's one machine, a workspace URL's pointer); the project mirrors what it accepted.
            case 'project.routes.lease':
            case 'project.routes.pin': {
              const input = hostedServiceRouteSchema.omit({ updatedAt: true }).parse(body.payload.route);
              const ingress = new URL(input.ingress);
              if (input.machineId !== body.machineId || !input.hostname.endsWith(hostedServiceSuffix(domainsFromSettings(env), env.TENANT_ID)) || ingress.protocol !== 'http:' || ingress.hostname !== '127.0.0.1' || Number(ingress.port) !== input.port || ingress.pathname !== '/' || ingress.search || ingress.username || ingress.password) throw new MachineRefusal('Invalid tenant service route');
              const workspace = (await authority.listWorkspaces()).find(item => item.id === input.workspaceId);
              if (!workspace) throw new MachineRefusal('Service workspace does not belong to this project');
              if (!hostnameServesWorkspace(env, input.hostname, input.workspaceId)) throw new MachineRefusal(`${input.hostname} is not a URL of this workspace`);
              // A machine serves only workspaces it is attached to: one detached since keeps its service running, and its renewals end here.
              const fleet = accountObject(env.FLEET_CATALOG, body.userId);
              if (!await onEitherRelease<boolean>(() => fleet.machineAttached(body.machineId, input.workspaceId), () => machine.workspaces.some((held) => held.workspaceId === input.workspaceId))) throw new MachineRefusal(`${machine.label} is not attached to this workspace. Whoever holds the workspace can attach it on the workspace’s page.`);
              const route = { ...input, updatedAt: new Date().toISOString() };
              const registry = env.HOSTED_ROUTES.getByName(route.hostname);
              const leased = body.operation === 'project.routes.pin'
                ? await registry.pin(body.userId, projectId, route, { hostname: route.hostname, workspaceId: route.workspaceId, machineId: route.machineId, machineLabel: machine.label, serviceName: route.serviceName, source: route.source, portName: route.portName, setAt: route.updatedAt, setBy: 'pin' })
                : await registry.lease(body.userId, projectId, route, machine.label);
              if (leased.route) {
                try {
                  await authority.leaseHostedRoute(input, leased.pointer);
                } catch (error) {
                  await registry.release(body.userId, route.machineId, route.generation);
                  throw error;
                }
              }
              value = leased;
              break;
            }
            case 'project.routes.release': {
              const hostname = String(body.payload.hostname ?? '');
              const generation = z.number().int().nonnegative().parse(body.payload.generation);
              const released = await authority.releaseHostedRoute(hostname, body.machineId, generation);
              if (released) {
                await env.HOSTED_ROUTES.getByName(hostname).release(body.userId, body.machineId, generation);
              }
              value = released;
              break;
            }
            // Signed callers: the machine running an approved provision or materialize script on the workspace (or, in a project with a
            // saved Environment revision, its machine/prepare run) replaces its registrations, one per workspace URL with approved declared
            // routes, which are the current revision's Signed callers when the project has one. The hosted route registries decide; the
            // project mirrors which URLs to end at archive or delete.
            case 'project.routes.ingress': {
              const input = HostedIngressRegistrationSchema.parse(body.payload);
              if (input.projectId !== projectId) throw new MachineRefusal('Signed caller registration names another project');
              if (!(await authority.listWorkspaces()).some(item => item.id === input.workspaceId && item.archivedAt === null)) throw new Error('Signed callers are registered only on an active workspace of this project');
              const current = await acrossRelease(() => authority.currentEnvironment());
              const state = await accountObject(env.SPACE_AUTHORITY, `${body.userId}:${input.workspaceId}`).getLifecycleState({ projectId, workspaceId: input.workspaceId });
              const run = state.runs.find(item => item.id === input.runId);
              const registering = run?.phase === 'cloud/provision' || run?.phase === 'workspace/materialize' || (current !== null && run?.phase === 'machine/prepare');
              if (!run || run.machineId !== body.machineId || run.status !== 'running' || !registering) throw new MachineRefusal(current === null ? 'Signed callers are registered only by this machine\'s running provision or materialize run' : 'Signed callers are registered only by this machine\'s running machine/prepare, provision or materialize run');
              if (current !== null && input.ingress !== serviceIngressGroupsContent(current.snapshot.signedCallers ?? [])) throw new MachineRefusal(`Signed caller routes are not the Signed callers of the project’s current Environment revision (${current.n})`);
              const approved = await executionHash({ kind: 'ingress', command: input.ingress });
              if (!state.approvals.some(approval => approval.executionHash === approved)) throw new MachineRefusal('Signed caller routes are not approved');
              const declared = new Map(parseServiceIngressContent(input.ingress).map(group => [`${group.service} ${group.port}`, group.routes]));
              const registrations = input.registrations.flatMap(item => {
                const routes = declared.get(`${item.service} ${item.port}`);
                return routes ? [{ ...item, routes }] : [];
              });
              const named = new Set(input.registrations.map(item => `${item.service} ${item.port}`));
              const hostnames = input.registrations.map(item => item.hostname);
              if (registrations.length !== input.registrations.length || named.size !== registrations.length || named.size !== declared.size) throw new Error('Signed callers register each declared service port once');
              if (new Set(hostnames).size !== hostnames.length || hostnames.some(hostname => hostedServiceUrlKind(hostname) !== 'workspace' || !hostname.endsWith(hostedServiceSuffix(domainsFromSettings(env), env.TENANT_ID)))) throw new MachineRefusal('Signed callers are registered on distinct workspace URLs');
              const foreign = hostnames.find(hostname => !hostnameServesWorkspace(env, hostname, input.workspaceId));
              if (foreign !== undefined) throw new MachineRefusal(`${foreign} is not a URL of this workspace`);
              const mirrored = await authority.addHostedIngress(input.workspaceId, hostnames);
              const registeredAt = new Date().toISOString();
              await Promise.all(registrations.map(item => env.HOSTED_ROUTES.getByName(item.hostname).registerIngress(body.userId, input.workspaceId, item.routes, item.credentials ?? null, registeredAt)));
              // Service tokens: the vault keeps a key for each service with routes that set `tokens: true`, and each such URL
              // admits it beside (never replaced by) the credentials a script registers.
              const managed = await credentialVault(env, body.userId).registerServiceTokenUrls(input.workspaceId,
                registrations.filter(item => item.routes.some(route => route.tokens)).map(item => ({ hostname: item.hostname, service: item.service, port: item.port })));
              await Promise.all(registrations.map(item => {
                const service = item.routes.some(route => route.tokens) ? managed[item.service] : undefined;
                const registry = env.HOSTED_ROUTES.getByName(item.hostname);
                return service ? registry.registerManaged(body.userId, input.workspaceId, item.service, item.port, service.issuer, service.keys) : registry.clearManaged(body.userId, input.workspaceId);
              }));
              const ended = mirrored.filter(hostname => !hostnames.includes(hostname));
              await Promise.all(ended.map(hostname => env.HOSTED_ROUTES.getByName(hostname).clearIngress(body.userId, input.workspaceId)));
              await authority.removeHostedIngress(input.workspaceId, ended);
              value = { hostnames };
              break;
            }
            // `gitspace service token` on a machine: a token for a service of an active workspace of this project.
            case 'project.services.token': {
              const workspaceId = z.string().min(1).max(160).parse(body.payload.workspaceId);
              const request = ServiceTokenRequestSchema.parse(body.payload.request);
              if (!(await authority.listWorkspaces()).some(item => item.id === workspaceId && item.archivedAt === null)) throw new Error('Service tokens are signed only for an active workspace of this project');
              value = await mintServiceToken(env, workspaceId, request);
              break;
            }
            case 'project.events.append':
              value = await (await authority.appendEvent(
                body.payload.event as Parameters<ProjectAuthorityDO['appendEvent']>[0],
              )).json();
              break;
            default:
              throw new Error('Unsupported project operation');
          }
          return Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'private, no-store' } });
        }
        if (body.operation.startsWith('catalog.')) {
          const catalog = accountObject(env.FLEET_CATALOG, body.userId);
          let value: unknown;
          switch (body.operation) {
            case 'catalog.machine.put': value = await catalog.reportMachine(catalogMachinePayload(body.payload)); break;
            // Native startup reads this snapshot before readiness; provider reconciliation would wait on startup itself. A
            // machine that starts ends on any failure, so an object that restarts meanwhile is asked again, as for its Git key.
            case 'catalog.machine.list': {
              const { owner } = machine;
              const machines = await repeatedRead(() => accountObject(env.FLEET_CATALOG, body.userId).listMachines());
              value = owner === null ? machines : machines.filter(item => seesMachine(owner, item.owner));
              break;
            }
            default: throw new Error('Unsupported catalog operation');
          }
          return Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'no-store' } });
        }
        throw new Error('Unsupported control operation');
      } catch (error) {
        if (diagnostics) {
          diagnostics.caughtError = true;
          diagnostics.error = caughtErrorSummary(error);
        }
        if (admittedMachine && signedControl) recordFailedAsk(env, admittedMachine, signedControl, error);
        if (error instanceof MachineDiscardRequired) return Response.json({ status: 'error', error: {
          _tag: error._tag, message: error.message, confirmation: error.confirmation, workspaces: error.workspaces,
        } }, { status: 409, headers: { 'cache-control': 'no-store' } });
        const lifecycleFailure = environmentFailure(error);
        if (lifecycleFailure) {
          console.error(JSON.stringify({ event: 'control_request_failed', operation: signedControl?.operation ?? null, machineId: signedControl?.machineId ?? null, code: lifecycleFailure.code, message: lifecycleFailure.message }));
          return Response.json({ status: 'error', error: lifecycleFailure }, { status: 409 });
        }
        if (error instanceof InstallManagedReleases) {
          return Response.json({ status: 'error', error: { code: error.code, message: error.message } }, { status: 409 });
        }
        if (error instanceof InspectorConflictError) {
          return Response.json({ status: 'error', error: { code: 'INSPECTOR_CONFLICT', message: error.message, resource: error.resource, expected: error.expected, actual: error.actual } }, { status: 409 });
        }
        if (error instanceof InspectorStateError) {
          return Response.json({ status: 'error', error: { code: 'INSPECTOR_STATE', message: error.message, resource: 'inspector' } }, { status: 409 });
        }
        if (error instanceof SettingsRevisionConflict) {
          return Response.json({ status: 'error', error: { code: 'SETTINGS_CONFLICT', message: error.message, resource: error.resource, expected: error.expected, actual: error.actual } }, { status: 409 });
        }
        if (error instanceof McpConnectionRevisionConflictError) {
          return Response.json({ status: 'error', error: { code: 'MCP_CONNECTION_CONFLICT', message: error.message, resource: `connection:${error.connectionId}`, expected: error.expected, actual: error.actual } }, { status: 409 });
        }
        if (error instanceof McpConnectionNotFoundError) {
          return Response.json({ status: 'error', error: { code: 'MCP_CONNECTION_NOT_FOUND', message: error.message, resource: 'connection', id: error.connectionId } }, { status: 404 });
        }
        if (error instanceof ReleaseNotFoundError) {
          return Response.json({ status: 'error', error: { code: 'RELEASE_NOT_FOUND', message: error.message, sha: error.sha } }, { status: 404 });
        }
        if (error instanceof McpConnectionValidationError) {
          return Response.json({ status: 'error', error: { code: 'MCP_INVALID', message: error.message, field: error.field } }, { status: 400 });
        }
        // A paused workspace refuses every request until an administrator resumes it: the machine stops asking for it.
        if (isStorageQuarantined(error)) {
          return Response.json({ status: 'error', error: { code: WORKSPACE_PAUSED_CODE, message: error instanceof Error ? error.message : String(error) } }, { status: 423 });
        }
        // An object that failed by itself, or runs another release than this Worker for the moment, decided nothing about
        // the request: the request was valid, so the caller may repeat it.
        if (objectFailed(error)) {
          console.error(JSON.stringify({ event: 'control_request_failed', operation: signedControl?.operation ?? null, machineId: signedControl?.machineId ?? null, ...caughtErrorSummary(error) }));
          return Response.json({ status: 'error', error: { code: 'CONTROL_UNAVAILABLE', message: 'The control request failed; try again' } }, { status: 503 });
        }
        const message = error instanceof Error ? error.message : 'Control request is invalid';
        console.error(JSON.stringify({ event: 'control_request_failed', operation: signedControl?.operation ?? null, machineId: signedControl?.machineId ?? null, message }));
        return Response.json({ status: 'error', error: { code: 'BAD_REQUEST', message } }, { status: 400 });
      }
    }
    if ((request.method === 'GET' || request.method === 'HEAD')
      && !url.pathname.startsWith('/v1/') && !url.pathname.startsWith('/omp/') && !url.pathname.startsWith('/__dev/')
      && !request.headers.has('x-gitspace-control')) {
      const served = await releaseFrontendResponse(request, env, url.pathname);
      if (served) return withDomainsPage(served, domainsFromSettings(env));
    }
    if ((request.method === 'GET' || request.method === 'HEAD') && !url.pathname.startsWith('/v1/') && !url.pathname.startsWith('/omp/') && env.ASSETS) {
      return withDomainsPage(await env.ASSETS.fetch(request), domainsFromSettings(env));
    }
    const match = /^\/v1\/users\/([^/]+)\/credentials\/([^/]+)\/access$/u.exec(url.pathname);
    if (!match || request.method !== 'POST') return new Response('Not found', { status: 404 });
    try {
      const body = credentialAccessRequestSchema.parse(await readBoundedJson(request));
      if (body.userId !== decodeURIComponent(match[1]!) || body.credentialId !== decodeURIComponent(match[2]!)) {
        return Response.json({ status: 'error', error: { code: 'PATH_MISMATCH', message: 'Request path does not match signed body' } }, { status: 400 });
      }
      const denied = accountAccessResponse(await activeAccount(env, body.userId));
      if (denied) return denied;
      const result = await credentialVault(env, body.userId).getAccess(body);
      const status = result.status === 'ok' ? 200 : result.error.code.includes('UNAUTHORIZED') || result.error.code === 'REQUEST_EXPIRED' || result.error.code === 'INFERENCE_SCOPE_REQUIRED' ? 401 : 400;
      const ask = { operation: 'credentials.access' };
      if (result.status === 'error' && result.error.code === 'ACCESS_DENIED') recordMachineRefusal(env, { id: body.machineId, label: body.machineId }, ask, result.error.message);
      if (result.status === 'ok') {
        // Asked after the vault checked the signature: a refusal names the computer and its owner.
        const standing = await machineStanding(env, body.machineId, ask);
        if (standing.status === 'error') return machineRefusalResponse(standing.error);
        const why = standing.value.owner === null ? null : ownerAccountRefusal(standing.value.owner, 'account.inference');
        if (why !== null) {
          recordMachineRefusal(env, standing.value, ask, why);
          return machineRefusalResponse({ code: MACHINE_ACCESS_DENIED, message: why });
        }
      }
      return Response.json(result, { status, headers: { 'cache-control': 'no-store' } });
    } catch {
      return Response.json({ status: 'error', error: { code: 'BAD_REQUEST', message: 'Credential request is invalid' } }, { status: 400 });
    }
  },
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const diagnostics = syncRequestDiagnostics(request);
    if (!diagnostics) return worker.fetch(request, env);
    logSyncRequest(diagnostics, 'received');
    try {
      const response = await worker.fetch(request, env, diagnostics);
      // Response construction is complete; streaming bodies are intentionally untouched.
      logSyncRequest(diagnostics, diagnostics.caughtError ? 'caught_error' : response.status >= 400 ? 'http_error' : 'response', response.status);
      return response;
    } catch (error) {
      logSyncRequest(diagnostics, 'exception');
      throw error;
    }
  },
} satisfies ExportedHandler<Env>;
