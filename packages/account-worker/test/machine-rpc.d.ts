import type { VerifiedDevice } from '@gitspace/protocol';
import type { WorkspaceTerminalView } from '@gitspace/protocol/rpc-contract';

type ProcedureKind = (path: string) => 'query' | 'mutation' | 'subscription' | null;

export declare function createGitSpaceRpcHandler(options: {
  machineId: string;
  terminals: { createShell(spaceId: string, deviceId: string | null): Promise<WorkspaceTerminalView> };
}): { handler: (request: Request) => Promise<Response>; procedureKind: ProcedureKind };
export declare function createSignedRpcHandler(options: {
  handler: (request: Request) => Promise<Response>;
  lookupDevice(deviceId: string): Promise<VerifiedDevice | null>;
  procedureKind: ProcedureKind;
  workspaceProject(workspaceId: string): string | null;
}): (request: Request) => Promise<Response>;
