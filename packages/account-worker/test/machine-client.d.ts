import type { ControlOperation, LaunchProgress } from '@gitspace/protocol';
import type { LifecycleMutation, ServiceTokenRequest } from '@gitspace/protocol-environment';
import type { z } from 'zod';

export interface CloudOptions {
  baseUrl: string;
  userId: string;
  machineId: string;
  signingPrivateKey: Uint8Array;
  fetcher: typeof fetch;
}
export type SecretUse =
  | { principalId: string | null; channel: 'script'; purpose: string }
  | { principalId: string; channel: 'connection'; team: boolean; purpose: string };

export declare class CloudRuntimeClient {
  constructor(options: CloudOptions);
  call<S extends z.ZodType>(operation: ControlOperation, payload: Record<string, unknown>, schema: S): Promise<z.output<S>>;
}
export declare class CloudDataCheckpointBlobStore {
  constructor(options: CloudOptions);
  getStream(key: string, expected: { hash: string; size: number }): Promise<AsyncIterable<Uint8Array> | null>;
}
export declare class CloudSpaceCheckpointAuthority {
  constructor(options: CloudOptions);
  getProject(projectId: string): Promise<unknown>;
  updateProjectBase(projectId: string, copied: { baseBranch: string; previous: string | null; commit: string }): Promise<unknown>;
  getLifecycleState(projectId: string, spaceId: string): Promise<unknown>;
  mutateLifecycleState(projectId: string, spaceId: string, input: LifecycleMutation): Promise<unknown>;
  environmentRevision(projectId: string): Promise<unknown>;
  machineProfiles(projectId: string): Promise<unknown>;
  signedCallers(projectId: string): Promise<unknown>;
  lifecycleRetiredAt(projectId: string): Promise<number | null>;
  listProjectWorkspaces(projectId: string): Promise<unknown>;
  appendProjectEvent(input: { projectId: string; eventId: string; scope: string; entity: string; entityId: string; revision: number; operation: string; payload: Record<string, unknown> }): Promise<unknown>;
  listDeviceGrants(): Promise<unknown>;
  listHostedRoutes(projectId: string): Promise<unknown>;
  releaseHostedRoute(projectId: string, hostname: string, generation: number): Promise<boolean>;
  mintServiceToken(projectId: string, workspaceId: string, request: ServiceTokenRequest): Promise<unknown>;
  listMachineDefinitions(): Promise<unknown>;
  getUserSettings(): Promise<unknown>;
  getGitIdentity(): Promise<unknown>;
  updateGitIdentity(input: { expectedGeneration: number; privateKey: string; publicKey: string; fingerprint: string }): Promise<unknown>;
  materializeProjectSecrets(projectId: string, names: string[], workspaceId: string | null, use: SecretUse): Promise<Record<string, string>>;
  listEffectiveSecrets(projectId: string, workspaceId: string | null): Promise<unknown>;
  getMcpConnectionStatus(connectionId: string, owner?: string): Promise<unknown>;
  listProjectMcpGrants(projectId: string): Promise<unknown[]>;
  appendMcpAudit(event: { projectId: string | null; connectionId: string; owner?: string; type: string; toolName: string | null; outcome: string; message: string | null }): Promise<unknown>;
  launchRelease(sha: string, targets: Array<'worker' | 'machine' | 'frontend'>): Promise<unknown>;
  deploymentStatus(): Promise<unknown>;
  reportLaunchProgress(progress: LaunchProgress): Promise<void>;
  launcherStarted(input: { runningSha: string | null; startedAt: string }): Promise<void>;
  machineProtocol(input: { version: number | null; platform: string; features: string[] }): Promise<unknown>;
}
export declare function createCloudGitLfsPublisher(options: { projectId: string; publicationId: string; blobs: CloudDataCheckpointBlobStore; controlOptions: CloudOptions }): {
  protect(objects: ReadonlyArray<{ oid: string; size: number }>): Promise<unknown>;
};
