import type { ReactNode } from 'react';
import type { BrowserSiteLevel, BrowserSiteView, LifecycleRunPhase } from '@gitspace/protocol-environment';
import type { WorkspaceStatusColor } from '@gitspace/protocol-workspace';
import type { BrowserActivity } from '../RuntimeBrowserTab.js';
import type { MachineStatus } from '../workspace-status.js';

/** The result of one script or check on the machine the Setup section shows. */
export type ScriptRun =
  | { status: 'succeeded' | 'failed'; runId: string; detail: string }
  | { status: 'running' | 'interrupted' | 'not-started'; runId: string }
  | { status: 'never' };

export interface EnvironmentScript {
  /** Execution id: the check id, or `<phase>:<fileName>` for a script. */
  id: string;
  label: string;
  /** Prompts for input, so it runs only in a terminal on the machine. */
  interactive: boolean;
  /** Hash approvals: not read for a machine profile's checks and setup (`profile`), which run on a machine only for the
   * version approved for it in Settings › Machine profiles. */
  approval: { approved: true; by: string; at: string } | { approved: false };
  profile: boolean;
  lastRun: ScriptRun;
}

export interface EnvironmentStep {
  phase: LifecycleRunPhase;
  label: string;
  scripts: readonly EnvironmentScript[];
}

/** One attached machine as the gitspace.status document reports it; nothing here is derived in the browser. */
export interface EnvironmentMachine {
  id: string;
  name: string;
  /** `Linux · online`, `Linux · out of step`, `Linux · starting`, `Offline` or `Paused`. */
  status: string;
  color: WorkspaceStatusColor;
  online: boolean;
  ready: boolean;
  setup: MachineStatus['setup'];
  sync: MachineStatus['sync'];
  kept: MachineStatus['kept'];
  waiting: MachineStatus['waiting'];
  home: MachineStatus['home'];
  onlyHere: MachineStatus['onlyHere'];
  /** `terminalName` is set while an interactive run is running in that terminal. */
  runs: readonly { id: string; phase: LifecycleRunPhase; status: string; startedAt: string; active: boolean; terminalName: string | null }[];
  /** Why the viewer may not detach it, or null. */
  detachRefusal: string | null;
  /** Why the viewer may not open a terminal on it, or null. */
  terminalRefusal: string | null;
}

export interface EnvironmentViewModel {
  project: string;
  workspace: string;
  profile: { selected: string; options: readonly string[] };
  /** The repository has an environment bundle or lifecycle scripts. */
  configured: boolean;
  notes: string;
  bindings: Readonly<Record<string, string>>;
  machines: readonly EnvironmentMachine[];
  /** Why the viewer may not attach machines or settle conflicts here, or null. */
  changeRefusal: string | null;
  /** Why the viewer may not run checks and setup here or prompt the agent, or null. */
  driveRefusal: string | null;
  /** `refusal`: why this one can't be attached, such as someone's own computer whose owner does not hold the workspace. */
  attachable: readonly { id: string; label: string; refusal: string | null }[];
  /** The machine whose results the Setup section shows and whose runs it starts. */
  setupMachineId: string | null;
  steps: readonly EnvironmentStep[];
  /** The workspace's browser sites: committed ones are approved or need approval; one only the working copy declares
   * is uncommitted and cannot be approved until it is committed. */
  browserSites: readonly BrowserSiteView[];
  /** The routes open to signed callers, from `source` (the project's current revision's Signed callers, or with no
   * revision `.gitspace/services.json`): approved like a script, never run. */
  signedCallers: readonly { id: string; label: string; source: string; approved: boolean }[];
  /** Conflicted paths in the cloud working copy. */
  conflicts: readonly string[];
  /** The profile's secrets: `source` is the team's (`account`), the project's, or the viewer's own value (`personal`). */
  secrets: readonly { name: string; source: 'account' | 'project' | 'personal'; granted: boolean }[];
  /** What the project asks each holder for, and whether the viewer set theirs. */
  asked: readonly { name: string; description: string; filled: boolean }[];
  values: readonly { name: string; source: 'workspace' | 'project' | 'account' | 'default'; value: string }[];
}

export interface EnvironmentViewProps {
  model: EnvironmentViewModel;
  busy?: boolean;
  /** Rendered at the end of the Machines section: browser groups and held-back LFS changes. */
  machinesFooter?: ReactNode;
  /** Rendered after Signed callers in the Setup section: a Service tokens panel per service whose approved routes admit tokens. */
  serviceTokens?: ReactNode;
  /** Rendered after Values: the workspace's cleared shells (`ClearedShells`). */
  clearedShells?: ReactNode;
  onProfileChange(profile: string): void;
  onConfigure?(): void;
  onAttach(machineId: string): void;
  onDetach(machineId: string): void;
  onOpenTerminal?(machineId: string): void;
  /** Shows the terminal an interactive run is running in. */
  onOpenRunTerminal?(machineId: string, terminalName: string): void;
  onSelectSetupMachine(machineId: string): void;
  onRunPhase(machineId: string, phase: LifecycleRunPhase, options?: { rerun?: boolean; interactive?: boolean; retire?: boolean }): void;
  onApprove(targetId: string): void;
  onRevoke(targetId: string): void;
  /** Sets an approved browser site to read, interact or full. */
  onBrowserLevel(hash: string, level: BrowserSiteLevel): void;
  onOpenScript(scriptId: string): void;
  onOpenLog(runId: string, script: { id: string; label: string }): void;
  onCancelRun(runId: string): void;
  onSyncNow(machineId: string): void;
  onShowUnsent(machineId: string): void;
  onResolveConflict(path: string, keep: 'cloud' | 'machine'): void;
  onOpenSecrets(): void;
  /** Opens You › Secrets & values, where the viewer adds their own secrets for what the project asks. */
  onOpenMySecrets(): void;
  onEditValue(name: string, value: string): void;
  onOpenAgentSetup?(): void;
  /** The workspace's browsers with open tabs, for the Browser line; null until read. */
  browser?: BrowserActivity | null;
  /** Switches to the Browser tab; the Browser line shows only with it. */
  onOpenBrowser?(): void;
}
