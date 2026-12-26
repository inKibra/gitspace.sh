// What the app hands every Settings page, and first-run setup: the settings draft, the machines, the runtime's settings
// and the calls that change them. A page that asks the server itself takes only what it needs of this.
import type { DeploymentStatusView, DeviceView, RuntimeSettingValue, UserSettings } from '@gitspace/protocol';
import type { CloudImageChoice, CloudImageSelection, CloudImageState } from '@gitspace/protocol/cloud-image';
import type { CommandSandboxSetting } from '@gitspace/protocol/deployment';
import type { MachineDiscardConfirmation } from '@gitspace/protocol/machine-discard';
import type { AccountRole } from '@gitspace/protocol/teams';
import type { BrowserConnectionActions } from '../ConnectBrowserDialog.js';
import type { McpAccessActions } from '../mcp-access.js';

/** One of the runtime's settings, as Team › Runtime and first-run setup show it. */
export interface RuntimeSettingView {
  path: string;
  tab: string;
  label: string;
  description: string | null;
  kind: 'boolean' | 'enum' | 'number' | 'string' | 'array' | 'record' | 'other';
  valueJson: string;
  defaultJson?: string;
  options: readonly string[];
  optionLabels?: Readonly<Record<string, string>>;
  credential: boolean;
}

export interface SettingsMachineView { id: string; label: string; state: 'provisioning' | 'online' | 'sleeping' | 'offline' | 'resuming' | 'deleting' | 'error'; kind: 'physical' | 'sandbox'; provider: 'physical' | 'cloudflare-sandbox'; notes: string; desiredState: 'online' | 'offline' | 'removed'; lifecycleRevision: number; operationId: string | null; error: string | null; agentsMayAttach?: boolean; commandSandbox?: CommandSandboxSetting; owner?: string }

export interface SettingsPageProps extends BrowserConnectionActions, McpAccessActions {
  settings: UserSettings;
  machines: readonly SettingsMachineView[];
  runtimeSettings: readonly RuntimeSettingView[];
  runtimeGeneration: number;
  /** The SSH key team machines use (`settings.state`); its `publicKey` null for whoever doesn't manage team machines. */
  teamGitIdentity: { generation: number; publicKey: string | null; fingerprint: string; updatedAt: string; updatedBy: string } | null;
  onChange: (settings: UserSettings) => void;
  onSave: (settings: UserSettings) => Promise<void>;
  onSetRuntimeSetting: (path: string, value: RuntimeSettingValue) => Promise<void>;
  onUpdateMachine: (machineId: string, notes: string) => Promise<void>;
  onSetMachineAgentAttach: (machineId: string, agentsMayAttach: boolean) => Promise<void>;
  onSetMachineCommandSandbox: (machineId: string, commandSandbox: CommandSandboxSetting) => Promise<void>;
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
