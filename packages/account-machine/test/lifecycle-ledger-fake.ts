import type { CloudWorkspaceDefinition } from '@gitspace/protocol';
import { profileApprovalsOn, transitionLifecycle, type EnvironmentLifecycleAuthority, type HostedIngressRegistration, type LifecycleActor, type LifecycleMutation, type LifecycleState, type LifecycleRunRecord, type MachineProfileDecision, type ProfileTeamApproval, type ProjectMachineProfile, type ServiceIngressGroup } from '@gitspace/protocol-environment';

/** The account's lifecycle record of one workspace, `spaceId` of `projectId`, as its machine `machine-a` sees it. */
export class LifecycleLedgerFake implements EnvironmentLifecycleAuthority {
  readonly workspaces: CloudWorkspaceDefinition[] = [];
  async listProjectWorkspaces() { return structuredClone(this.workspaces); }
  /** The project's revision's machine profiles; null: the project has no revision. */
  profiles: ProjectMachineProfile[] | null = null;
  async machineProfiles() { return structuredClone(this.profiles); }
  /** `machine-a`'s owner (null: a team machine), its decisions and the team approvals, from which the cloud derives
   * the profile executions a claim may run (`profileApprovalsOn`). */
  owner: string | null = null;
  decisions: MachineProfileDecision[] = [];
  teamApprovals: ProfileTeamApproval[] = [];
  /** The project's revision's Signed callers; null: the project has no revision. */
  revisionSignedCallers: ServiceIngressGroup[] | null = null;
  async signedCallers() { return structuredClone(this.revisionSignedCallers); }
  /** When the project's lifecycle was retired; null: not retired. */
  retiredAt: number | null = null;
  async lifecycleRetiredAt() { return this.retiredAt; }
  /** Each signed-caller registration with its run's status when it arrived. */
  readonly registrations: Array<{ input: HostedIngressRegistration; status: string | undefined }> = [];
  async registerHostedIngress(input: HostedIngressRegistration) {
    this.registrations.push({ input: structuredClone(input), status: this.state.runs.find((run) => run.id === input.runId)?.status });
    return { hostnames: input.registrations.map((registration) => registration.hostname) };
  }
  readonly bindingWritten = Promise.withResolvers<void>();
  private readonly records = new Map<string, LifecycleRunRecord>();
  readonly state: LifecycleState;
  constructor(projectId = 'project-a', spaceId = 'workspace-a') {
    this.state = {
      revision: 0, projectId, spaceId, bundleJson: null, selectedProfile: null,
      values: { global: {}, project: {}, workspace: {} }, approvals: [], policy: { automatic: false },
      bindings: {}, provisioned: null, destroyedAt: null, runs: [], claim: null, executions: [], browserOrigins: [],
    };
  }
  async getLifecycleState() { return structuredClone(this.state); }
  async getLifecycleRunLog(_projectId: string, _spaceId: string, runId: string) {
    return { output: this.state.runs.find((run) => run.id === runId)?.output ?? '', nextOffset: null, cursor: 1 };
  }
  async mutateLifecycleState(_projectId: string, _spaceId: string, input: LifecycleMutation) {
    if (input.op === 'value' && input.scope === 'global') {
      if (input.value === null) delete this.state.values.global[input.name]; else this.state.values.global[input.name] = input.value;
      return structuredClone(this.state);
    }
    // The account gateway authenticates attachment admission before forwarding a cache claim.
    const actor: LifecycleActor = { actorId: 'machine-a', machineId: 'machine-a', kind: 'machine', lifecycleControl: false, ...(input.op === 'claim' && input.attachment ? { attachment: input.attachment } : {}) };
    const profileApprovals = input.op === 'claim' ? await profileApprovalsOn({ id: 'machine-a', owner: this.owner }, this.profiles ?? [], this.decisions, this.teamApprovals) : {};
    const transition = transitionLifecycle({ state: this.state, runs: [...this.records.values()], actor, now: new Date().toISOString(), profileApprovals }, input);
    if (transition.record) this.records.set(transition.record.run.id, transition.record);
    Object.assign(this.state, transition.state);
    if (this.state.bindings.resourceId) this.bindingWritten.resolve();
    return structuredClone(this.state);
  }
}

/** Each profile's current version approved for team machines by an Admin. */
export function teamApprovalsOf(profiles: readonly ProjectMachineProfile[]): ProfileTeamApproval[] {
  return profiles.map((profile) => ({ profileId: profile.id, hash: profile.hash, by: 'p-admin', at: 1 }));
}
