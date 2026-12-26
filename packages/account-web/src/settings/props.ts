// What the app hands every Settings page, and first-run setup: the settings draft, the machines, the runtime's settings
// and the calls that change them. A page that asks the server itself takes only what it needs of this.
import type { DeploymentStatusView, DeviceView, ComposioSetupRpcView, RuntimeSettingValue, UserSettings } from '@gitspace/protocol';
import type { CloudImageChoice, CloudImageSelection, CloudImageState } from '@gitspace/protocol/cloud-image';
import type { MachineDiscardConfirmation } from '@gitspace/protocol/machine-discard';
import type { AccountRole } from '@gitspace/protocol/teams';
import type { ReactNode } from 'react';
import type { BrowserConnectionActions } from '../ConnectBrowserDialog.js';
import type { OnboardingInferenceGate } from '../InferencePage.js';
import type { McpAccessActions } from '../mcp-access.js';
import type { RuntimeSettingView } from '../SettingsPage.js';

export interface SettingsMachineView { id: string; label: string; state: 'provisioning' | 'online' | 'sleeping' | 'offline' | 'resuming' | 'deleting' | 'error'; kind: 'physical' | 'sandbox'; provider: 'physical' | 'cloudflare-sandbox'; notes: string; desiredState: 'online' | 'offline' | 'removed'; lifecycleRevision: number; operationId: string | null; error: string | null; agentsMayAttach?: boolean; owner?: string }

export interface SettingsPageProps extends BrowserConnectionActions, McpAccessActions {
  settings: UserSettings;
  machines: readonly SettingsMachineView[];
  runtimeSettings: readonly RuntimeSettingView[];
  runtimeGeneration: number;
  inferenceSetup: ReactNode;
  /** Onboarding cannot leave the Inference step by Continue until the Default profile has a runnable Default model;
  * with no provider connected (`connect-provider`) it can skip the step. */
  inferenceGate: OnboardingInferenceGate;
  /** The SSH key team machines use (`settings.state`); its `publicKey` null for whoever doesn't manage team machines. */
  teamGitIdentity: { generation: number; publicKey: string | null; fingerprint: string; updatedAt: string; updatedBy: string } | null;
  onChange: (settings: UserSettings) => void;
  onSave: (settings: UserSettings) => Promise<void>;
  onSetRuntimeSetting: (path: string, value: RuntimeSettingValue) => Promise<void>;
  onUpdateMachine: (machineId: string, notes: string) => Promise<void>;
  onSetMachineAgentAttach: (machineId: string, agentsMayAttach: boolean) => Promise<void>;
  onCreateSandbox: (image?: CloudImageSelection) => Promise<void>;
  cloudImages: readonly CloudImageState[];
  cloudImageDefault: CloudImageChoice | null;
  cloudImageError: string | null;
  onChangeCloudImage: (machineId: string, selection: CloudImageSelection, previousOperationId?: string, discardUncheckpointedCandidate?: boolean) => Promise<void>;
  onRecoverCloudImage: (machineId: string, operationId: string, cancel: boolean) => Promise<void>;
  onSetCloudImageDefault: (selection: CloudImageSelection) => Promise<void>;
  onControlMachine: (action: 'sleep' | 'resume', machineId: string, discardConfirmation?: MachineDiscardConfirmation) => Promise<void>;
  onDestroyMachine: (machineId: string, discardConfirmation?: MachineDiscardConfirmation) => Promise<void>;
  /** Removes a paired computer from the account, online or offline. */
  onRemoveMachine: (machineId: string) => Promise<void>;
  /** Who looks at Machines; null while loading, which reads as an Owner's. */
  machineViewer: { principalId: string; accountRole: AccountRole } | null;
  /** The active people and bots a machine can be given to. */
  machinePeople: readonly { principalId: string; name: string }[];
  /** The viewer's own email on the team; null while unknown, or for a first Owner nobody invited. */
  viewerEmail: string | null;
  /** Gives a machine to a person or bot, or to the team (null). */
  onSetMachineOwner: (machineId: string, owner: string | null) => Promise<void>;
  /** Enrolled browsers and clients, each with its principal: every person's for an Owner or Admin, else the viewer's
   * own; null while loading. */
  devices: readonly DeviceView[] | null;
  onRevokeDevice: (deviceId: string) => Promise<void>;
  /** Revoke this browser's own device and return to the enrollment screen. */
  onSignOut: () => Promise<void>;
  composioSetup: ComposioSetupRpcView | null;
  onPutComposioSetup: (apiKey: string) => Promise<void>;
  onDeleteComposioSetup: () => Promise<void>;
  /** Projects this account can scope an MCP client to. */
  projects: ReadonlyArray<{ id: string; name: string }>;
  onComplete: (settings: UserSettings) => Promise<void>;
  runtimeSync: { status: 'connecting' | 'synced' | 'offline' | 'conflict' | 'error'; message: string | null };
  /** What GitSpace runs here and across the fleet; null until the account answers. */
  deployment: DeploymentStatusView | null;
  /** Reads `deployment` again now. */
  onRefreshDeployment: () => Promise<void>;
  saving: boolean;
  error: string | null;
}
