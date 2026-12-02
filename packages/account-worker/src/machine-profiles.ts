// The team's machine profile library and each machine's readiness for it, held in the fleet catalog beside the
// machines (environment map §3b). A version is immutable; a new version's content gets a new hash, and readiness
// recorded for an older hash is cleared, so placement only trusts checks of the current version. Leads propose
// versions; an Owner's or Admin's save, or their approval of a proposal, approves that version for team machines
// (approvals map §4i), and a team machine claims a profile's checks and setup only for that version. A personal
// machine's owner approves each version on it, and anyone allowed may decline a profile on a machine
// (`machine_profile_decisions`, the latest per machine and profile); a machine is ready for a profile only while
// `profileStateOn` approves it there.
import {
  MachineProfileDecisionSchema, MachineProfileReadinessSchema, MachineProfileWriteSchema, ProfileCheckSchema, ProfileProposalInputSchema, ProfileProposalViewSchema, machineDecisionRefusal,
  machineProfileHash, profileApprovalsOn, profileMachineAsk, profileProposalDecisionRefusal, profileReadinessOfRun, profileStateOn, teamApprovalOfSave, workspaceLifecycleRetired,
  type LifecycleRun, type LifecycleState, type LifecycleTransitionFacts, type MachineProfile, type MachineProfileDecision, type MachineProfileDecisionInput, type MachineProfileReadiness, type MachineProfilesView,
  type MachineProfileVersion, type MachineProfileWrite, type ProfileApproverRole, type ProfileDecider, type ProfileMachine, type ProfileProposalView, type ProfileTeamApproval,
  type ProjectMachineProfile,
} from '@gitspace/protocol-environment';
import { z } from 'zod';
import { accountObject } from './account-objects.js';
import { acrossRelease } from './release-worker.js';

interface ProfileRow extends Record<string, SqlStorageValue> { id: string; name: string; summary: string; image: string | null; created_by: string }
interface VersionRow extends Record<string, SqlStorageValue> { profile_id: string; n: number; hash: string; setup: string; teardown: string; checks_json: string; by_principal: string; at: number; note: string }
interface ReadinessRow extends Record<string, SqlStorageValue> { machine_id: string; profile_id: string; version_hash: string; state: string; missing_json: string; checked_at: number }
interface TeamApprovalRow extends Record<string, SqlStorageValue> { profile_id: string; hash: string; by_principal: string; at: number }
interface DecisionRow extends Record<string, SqlStorageValue> { machine_id: string; profile_id: string; version_hash: string; decision: string; reason: string | null; by_principal: string; at: number }
interface ProposalRow extends Record<string, SqlStorageValue> {
  id: string; input_json: string; hash: string; by_principal: string; at: number; status: string; decided_by: string | null; decided_at: number | null; reason: string | null;
}

const checksSchema = z.array(ProfileCheckSchema);
const missingSchema = z.array(z.string());

/** A new profile's id: its name as lowercase words joined by hyphens, numbered when taken. */
function profileIdFor(name: string, taken: (id: string) => boolean): string {
  const base = (name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^[^a-z]+|-+$/gu, '') || 'profile').slice(0, 56);
  let id = base;
  for (let n = 2; taken(id); n += 1) id = `${base}-${n}`;
  return id;
}

export class MachineProfileStore {
  constructor(private readonly storage: Pick<DurableObjectStorage, 'sql' | 'transactionSync'>) {
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS machine_profiles(id TEXT PRIMARY KEY,name TEXT NOT NULL,summary TEXT NOT NULL,image TEXT,created_by TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS machine_profile_versions(profile_id TEXT NOT NULL,n INTEGER NOT NULL,hash TEXT NOT NULL,setup TEXT NOT NULL,teardown TEXT NOT NULL,checks_json TEXT NOT NULL,by_principal TEXT NOT NULL,at INTEGER NOT NULL,note TEXT NOT NULL,PRIMARY KEY(profile_id,n));
      CREATE TABLE IF NOT EXISTS machine_profile_readiness(machine_id TEXT NOT NULL,profile_id TEXT NOT NULL,version_hash TEXT NOT NULL,state TEXT NOT NULL,missing_json TEXT NOT NULL,checked_at INTEGER NOT NULL,PRIMARY KEY(machine_id,profile_id));
      CREATE TABLE IF NOT EXISTS machine_profile_team_approvals(profile_id TEXT PRIMARY KEY,hash TEXT NOT NULL,by_principal TEXT NOT NULL,at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS machine_profile_proposals(id TEXT PRIMARY KEY,input_json TEXT NOT NULL,hash TEXT NOT NULL,by_principal TEXT NOT NULL,at INTEGER NOT NULL,status TEXT NOT NULL,decided_by TEXT,decided_at INTEGER,reason TEXT);
      CREATE TABLE IF NOT EXISTS machine_profile_decisions(machine_id TEXT NOT NULL,profile_id TEXT NOT NULL,version_hash TEXT NOT NULL,decision TEXT NOT NULL CHECK(decision IN ('approved','declined')),reason TEXT,by_principal TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(machine_id,profile_id));
    `);
  }

  private versions(profileId: string): MachineProfileVersion[] {
    return this.storage.sql.exec<VersionRow>('SELECT * FROM machine_profile_versions WHERE profile_id=? ORDER BY n DESC', profileId).toArray().map((row) => ({
      n: row.n, hash: row.hash, setup: row.setup, teardown: row.teardown, checks: checksSchema.parse(JSON.parse(row.checks_json)), by: row.by_principal, at: row.at, note: row.note,
    }));
  }

  private profile(row: ProfileRow): MachineProfile {
    return { id: row.id, name: row.name, summary: row.summary, image: row.image, createdBy: row.created_by, versions: this.versions(row.id) };
  }

  private profileRow(id: string): ProfileRow | undefined {
    return this.storage.sql.exec<ProfileRow>('SELECT * FROM machine_profiles WHERE id=?', id).toArray()[0];
  }

  private teamApprovals(): ProfileTeamApproval[] {
    return this.storage.sql.exec<TeamApprovalRow>('SELECT * FROM machine_profile_team_approvals ORDER BY profile_id').toArray()
      .map((row) => teamApprovalOfSave(row.profile_id, row.hash, row.by_principal, row.at));
  }

  /** A stored proposal; an approved one's `hash` is the version it saved. */
  private proposalOf(row: ProposalRow): ProfileProposalView {
    const decided = { decidedBy: row.decided_by, decidedAt: row.decided_at };
    const status = row.status === 'approved' ? { status: 'approved', ...decided } : row.status === 'declined' ? { status: 'declined', ...decided, reason: row.reason } : { status: 'open' };
    return ProfileProposalViewSchema.parse({ id: row.id, by: row.by_principal, at: row.at, input: JSON.parse(row.input_json), hash: row.hash, ...status });
  }

  /** Proposal `id`, as the library lists it; null when there is none. */
  proposal(id: string): ProfileProposalView | null {
    const row = this.storage.sql.exec<ProposalRow>('SELECT * FROM machine_profile_proposals WHERE id=?', id).toArray()[0];
    return row ? this.proposalOf(row) : null;
  }

  view(): MachineProfilesView {
    const profiles = this.storage.sql.exec<ProfileRow>('SELECT * FROM machine_profiles ORDER BY name COLLATE NOCASE').toArray().map((row) => this.profile(row));
    const readiness = this.storage.sql.exec<ReadinessRow>('SELECT * FROM machine_profile_readiness ORDER BY machine_id,profile_id').toArray().map((row) => MachineProfileReadinessSchema.parse({
      machineId: row.machine_id, profileId: row.profile_id, versionHash: row.version_hash, state: row.state, missing: missingSchema.parse(JSON.parse(row.missing_json)), checkedAt: row.checked_at,
    }));
    const proposals = this.storage.sql.exec<ProposalRow>('SELECT * FROM machine_profile_proposals ORDER BY at DESC, id').toArray().map((row) => this.proposalOf(row));
    return { profiles, readiness, teamApprovals: this.teamApprovals(), proposals, decisions: this.decisions() };
  }

  /** The latest decision per machine and profile. */
  private decisions(): MachineProfileDecision[] {
    return this.storage.sql.exec<DecisionRow>('SELECT * FROM machine_profile_decisions ORDER BY machine_id,profile_id').toArray().map((row) => MachineProfileDecisionSchema.parse({
      machineId: row.machine_id, profileId: row.profile_id, decision: row.decision, hash: row.version_hash, by: row.by_principal, at: row.at, ...(row.decision === 'declined' ? { reason: row.reason } : {}),
    }));
  }

  /** Records `decider`'s decision on `machine` for a profile's current version, which `input.hash` names; it replaces
   * the machine's earlier decision for the profile. Answers the profile and the decision. */
  decide(machine: ProfileMachine, input: MachineProfileDecisionInput, decider: ProfileDecider, now = Date.now()): { profile: MachineProfile; decision: MachineProfileDecision } {
    return this.storage.transactionSync(() => {
      const refusal = machineDecisionRefusal(decider, machine, input.decision);
      if (refusal) throw new Error(refusal);
      const row = this.profileRow(input.profileId);
      if (!row) throw new Error(`No machine profile is named ${input.profileId}`);
      const current = this.versions(input.profileId)[0];
      if (current?.hash !== input.hash) throw new Error(`${row.name}'s current version is not ${input.hash}; reread the library and decide on the version it shows`);
      const decision = MachineProfileDecisionSchema.parse({ ...input, machineId: machine.id, by: decider.principalId, at: now });
      this.storage.sql.exec('INSERT INTO machine_profile_decisions(machine_id,profile_id,version_hash,decision,reason,by_principal,at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(machine_id,profile_id) DO UPDATE SET version_hash=excluded.version_hash,decision=excluded.decision,reason=excluded.reason,by_principal=excluded.by_principal,at=excluded.at',
        machine.id, input.profileId, input.hash, input.decision, decision.decision === 'declined' ? decision.reason : null, decider.principalId, now);
      return { profile: this.profile(row), decision };
    });
  }

  /** The decisions `machine`'s owner owes for the current versions of the library profiles among `ids`
   * (`profileMachineAsk`): none on a team machine, nor for a version approved or a profile declined there. */
  asks(machine: ProfileMachine, ids: readonly string[]): Array<{ profileId: string; name: string; n: number; hash: string; owner: string }> {
    const decisions = this.decisions();
    return this.current(ids).flatMap((profile) => {
      const ask = profileMachineAsk(machine, profile, decisions);
      const n = this.versions(profile.id)[0]?.n;
      return ask && n !== undefined ? [{ profileId: profile.id, name: profile.name, n, hash: profile.hash, owner: ask.principals[0] }] : [];
    });
  }

  /** Writes `input` (content hash `hash`) as `by`, inside the caller's transaction; `approvedBy`: the Owner or Admin
   * whose save or approval approves the version now current for team machines. */
  private write(input: MachineProfileWrite, hash: string, by: string, approvedBy: string | null, now: number): MachineProfile {
    const existing = input.id === undefined ? undefined : this.profileRow(input.id);
    if (input.id !== undefined && !existing) throw new Error(`No machine profile is named ${input.id}`);
    const id = existing?.id ?? profileIdFor(input.name, (candidate) => this.profileRow(candidate) !== undefined);
    const current = existing ? this.versions(id)[0] : undefined;
    if (current && input.expected !== undefined && current.n !== input.expected) throw new Error(`Version ${current.n} of ${existing?.name ?? id} was saved since you opened it; reopen it and save again`);
    if (existing) this.storage.sql.exec('UPDATE machine_profiles SET name=?,summary=?,image=? WHERE id=?', input.name, input.summary, input.image, id);
    else this.storage.sql.exec('INSERT INTO machine_profiles(id,name,summary,image,created_by) VALUES(?,?,?,?,?)', id, input.name, input.summary, input.image, by);
    if (current?.hash !== hash) {
      this.storage.sql.exec('INSERT INTO machine_profile_versions(profile_id,n,hash,setup,teardown,checks_json,by_principal,at,note) VALUES(?,?,?,?,?,?,?,?,?)',
        id, (current?.n ?? 0) + 1, hash, input.setup, input.teardown, JSON.stringify(input.checks), by, now, input.note || (current ? `Version ${current.n + 1}` : 'First version'));
      this.storage.sql.exec('DELETE FROM machine_profile_readiness WHERE profile_id=? AND version_hash<>?', id, hash);
    }
    if (approvedBy !== null) this.approve(id, hash, approvedBy, now);
    const row = this.profileRow(id);
    if (!row) throw new Error(`No machine profile is named ${id}`);
    return this.profile(row);
  }

  private approve(profileId: string, hash: string, by: string, now: number): void {
    this.storage.sql.exec('INSERT INTO machine_profile_team_approvals(profile_id,hash,by_principal,at) VALUES(?,?,?,?) ON CONFLICT(profile_id) DO UPDATE SET hash=excluded.hash,by_principal=excluded.by_principal,at=excluded.at', profileId, hash, by, now);
  }

  /** Creates a profile, or saves a new version of one; content equal to the current version's saves no version. A
   * new version clears the profile's readiness, which was of the older content. `approvedBy`: the Owner or Admin whose
   * save approves the version for team machines; null leaves the team approval as it was. */
  async save(raw: unknown, by: string, approvedBy: string | null = null, now = Date.now()): Promise<MachineProfile> {
    const input = MachineProfileWriteSchema.parse(raw);
    const hash = await machineProfileHash(input);
    return this.storage.transactionSync(() => this.write(input, hash, by, approvedBy, now));
  }

  /** Approves `profileId`'s current version, of content hash `hash`, for team machines. */
  approveForTeam(profileId: string, hash: string, by: string, now = Date.now()): MachineProfile {
    return this.storage.transactionSync(() => {
      const row = this.profileRow(profileId);
      if (!row) throw new Error(`No machine profile is named ${profileId}`);
      const current = this.versions(profileId)[0];
      if (current?.hash !== hash) throw new Error(`${row.name}'s current version is not ${hash}; reread the library and approve the version it shows`);
      this.approve(profileId, hash, by, now);
      return this.profile(row);
    });
  }

  /** Records a Lead's proposal; answers it. A new version names a profile of the library. */
  async propose(raw: unknown, by: string, now = Date.now()): Promise<ProfileProposalView> {
    const input = ProfileProposalInputSchema.parse(raw);
    const hash = await machineProfileHash(input);
    const id = crypto.randomUUID();
    this.storage.transactionSync(() => {
      if (input.profileId !== null && !this.profileRow(input.profileId)) throw new Error(`No machine profile is named ${input.profileId}`);
      this.storage.sql.exec("INSERT INTO machine_profile_proposals(id,input_json,hash,by_principal,at,status) VALUES(?,?,?,?,?,'open')", id, JSON.stringify(input), hash, by, now);
    });
    const proposal = this.proposal(id);
    if (!proposal) throw new Error('The proposal was not recorded');
    return proposal;
  }

  /** Approves open proposal `proposalId` (content hash `hash`) as `decider`: saves its content as the profile's next
   * version on top of version `against`, the one the decider reviewed it against, by its proposer, and approves that
   * version for team machines, in one transaction. */
  approveProposal(input: { proposalId: string; hash: string; against: number | null; decider: { principalId: string; accountRole: ProfileApproverRole } }, now = Date.now()): { proposal: ProfileProposalView; profile: MachineProfile } {
    return this.storage.transactionSync(() => {
      const proposal = this.proposal(input.proposalId);
      if (!proposal) throw new Error('No machine profile proposal has that id');
      const refusal = profileProposalDecisionRefusal(input.decider.accountRole, proposal, 'approve', null);
      if (refusal) throw new Error(refusal);
      if (proposal.hash !== input.hash) throw new Error('The proposal is not the content you reviewed; reread it and approve again');
      const { profileId, base: _base, ...content } = proposal.input;
      const current = profileId === null ? undefined : this.versions(profileId)[0];
      if ((current?.n ?? null) !== input.against) throw new Error(`The profile is at ${current ? `version ${current.n}` : 'no version'}, not the one you reviewed the proposal against; reread it and approve again`);
      const profile = this.write({ ...content, ...(profileId === null ? {} : { id: profileId }), ...(current ? { expected: current.n } : {}) }, proposal.hash, proposal.by, input.decider.principalId, now);
      this.storage.sql.exec("UPDATE machine_profile_proposals SET status='approved',decided_by=?,decided_at=? WHERE id=?", input.decider.principalId, now, proposal.id);
      const decided = this.proposal(proposal.id);
      if (!decided) throw new Error('No machine profile proposal has that id');
      return { proposal: decided, profile };
    });
  }

  /** Declines open proposal `proposalId` as `decider`, with `reason`. */
  declineProposal(input: { proposalId: string; reason: string; decider: { principalId: string; accountRole: ProfileApproverRole } }, now = Date.now()): ProfileProposalView {
    return this.storage.transactionSync(() => {
      const proposal = this.proposal(input.proposalId);
      if (!proposal) throw new Error('No machine profile proposal has that id');
      const refusal = profileProposalDecisionRefusal(input.decider.accountRole, proposal, 'decline', input.reason);
      if (refusal) throw new Error(refusal);
      this.storage.sql.exec("UPDATE machine_profile_proposals SET status='declined',decided_by=?,decided_at=?,reason=? WHERE id=?", input.decider.principalId, now, input.reason.trim().slice(0, 200), proposal.id);
      const decided = this.proposal(proposal.id);
      if (!decided) throw new Error('No machine profile proposal has that id');
      return decided;
    });
  }

  /** Removes a profile with its versions, readiness, team approval and the proposals of new versions of it; answers
   * the ids of the open proposals removed, or null when there was no such profile. */
  remove(id: string): string[] | null {
    return this.storage.transactionSync(() => {
      if (!this.profileRow(id)) return null;
      const proposals = this.storage.sql.exec<ProposalRow>('SELECT * FROM machine_profile_proposals').toArray().map((row) => this.proposalOf(row)).filter((proposal) => proposal.input.profileId === id);
      for (const proposal of proposals) this.storage.sql.exec('DELETE FROM machine_profile_proposals WHERE id=?', proposal.id);
      for (const table of ['machine_profile_versions', 'machine_profile_readiness', 'machine_profile_team_approvals', 'machine_profile_decisions']) this.storage.sql.exec(`DELETE FROM ${table} WHERE profile_id=?`, id);
      this.storage.sql.exec('DELETE FROM machine_profiles WHERE id=?', id);
      return proposals.filter((proposal) => proposal.status === 'open').map((proposal) => proposal.id);
    });
  }

  /** The execution hashes of the checks and setup of the library profiles among `ids` that `machine` may claim
   * (`profileApprovalsOn`): on a team machine those of the version approved for team machines, on a personal machine
   * those of the version its owner approved there; never those of a profile declined there. */
  profileApprovals(machine: ProfileMachine, ids: readonly string[]): Promise<Record<string, true>> {
    return profileApprovalsOn(machine, this.current(ids), this.decisions(), this.teamApprovals());
  }

  /** The current versions of the library profiles among `ids`, in that order; an id the library lacks is skipped. */
  current(ids: readonly string[]): ProjectMachineProfile[] {
    return ids.flatMap((id) => {
      const row = this.profileRow(id);
      const version = row ? this.versions(id)[0] : undefined;
      return row && version ? [{ id, name: row.name, hash: version.hash, checks: version.checks, setup: version.setup, teardown: version.teardown }] : [];
    });
  }

  /** Readiness a checks run on `machineId` reported; an entry for a version that is no longer current is dropped. */
  record(machineId: string, entries: readonly Omit<MachineProfileReadiness, 'machineId' | 'checkedAt'>[], now = Date.now()): void {
    this.storage.transactionSync(() => {
      for (const entry of entries) {
        if (this.versions(entry.profileId)[0]?.hash !== entry.versionHash) continue;
        this.storage.sql.exec('INSERT INTO machine_profile_readiness(machine_id,profile_id,version_hash,state,missing_json,checked_at) VALUES(?,?,?,?,?,?) ON CONFLICT(machine_id,profile_id) DO UPDATE SET version_hash=excluded.version_hash,state=excluded.state,missing_json=excluded.missing_json,checked_at=excluded.checked_at',
          machineId, entry.profileId, entry.versionHash, entry.state, JSON.stringify(entry.missing), now);
      }
    });
  }

  /** For each library profile among `ids`, the machines ready for its current version: its last checks passed and
   * `profileStateOn` approves it there (`machineOf`: the fleet's machine, its owner). An id the library lacks has no
   * entry. */
  readyMachines(ids: readonly string[], machineOf: (machineId: string) => ProfileMachine): Record<string, string[]> {
    const ready: Record<string, string[]> = {};
    const decisions = this.decisions();
    const teamApprovals = this.teamApprovals();
    for (const profile of this.current(ids)) {
      const team = teamApprovals.find((entry) => entry.profileId === profile.id) ?? null;
      ready[profile.id] = this.storage.sql.exec<{ machine_id: string }>("SELECT machine_id FROM machine_profile_readiness WHERE profile_id=? AND version_hash=? AND state='ready' ORDER BY machine_id", profile.id, profile.hash).toArray()
        .map((row) => row.machine_id).filter((machineId) => profileStateOn(machineOf(machineId), profile, decisions, team) === 'approved');
    }
    return ready;
  }

  forgetMachine(machineId: string): void {
    this.storage.sql.exec('DELETE FROM machine_profile_readiness WHERE machine_id=?', machineId);
    this.storage.sql.exec('DELETE FROM machine_profile_decisions WHERE machine_id=?', machineId);
  }
}

/** `workspaceLifecycleRetired` for a workspace of the project, from its project's retirement time. */
export async function lifecycleRetired(env: Env, projectId: string, state: Pick<LifecycleState, 'provisioned' | 'destroyedAt'>): Promise<boolean> {
  return workspaceLifecycleRetired(state, await acrossRelease(() => accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`).lifecycleRetiredAt()));
}

/** The machine profiles of the project's current saved Environment revision; null while it has none. */
export async function projectMachineProfiles(env: Env, projectId: string): Promise<ProjectMachineProfile[] | null> {
  const current = await acrossRelease(() => accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`).currentEnvironment());
  if (!current) return null;
  return accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).projectMachineProfiles(current.snapshot.profiles);
}

/** Records the readiness a workspace's checks runs report, for the profiles of its project's current revision. */
export async function recordRunReadiness(env: Env, projectId: string, runs: readonly LifecycleRun[]): Promise<void> {
  const profiles = await projectMachineProfiles(env, projectId);
  if (!profiles?.length) return;
  const catalog = accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID);
  for (const run of runs) {
    const entries = await profileReadinessOfRun(run, profiles);
    if (entries.length) await catalog.recordProfileReadiness(run.machineId, entries);
  }
}

/** What a claim by `machineId` reads of the project's current revision's machine profiles: the execution hashes the
 * machine may claim (`LifecycleTransitionFacts.profileApprovals`), none while the project has no revision, and the
 * machine a refusal names (`profileMachine`), absent for a machine the fleet lacks. */
export async function machineProfileClaimFacts(env: Env, projectId: string, machineId: string): Promise<Pick<LifecycleTransitionFacts, 'profileApprovals' | 'profileMachine'>> {
  const current = await acrossRelease(() => accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`).currentEnvironment());
  if (!current) return { profileApprovals: {} };
  const catalog = accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID);
  const [profileApprovals, profileMachine] = await Promise.all([catalog.machineProfileApprovals(machineId, current.snapshot.profiles), catalog.profileMachine(machineId)]);
  return profileMachine === null ? { profileApprovals } : { profileApprovals, profileMachine };
}

/** Asks `machineId`'s owner to decide each profile of the project's current revision whose current version waits for
 * them there (Q-F2): one `profile-machine` Needs-you row per machine and profile, for the owner only. A team machine,
 * a version decided there and a profile declined there ask no one. */
export async function askMachineProfileDecisions(env: Env, projectId: string, machineId: string): Promise<void> {
  const current = await acrossRelease(() => accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`).currentEnvironment());
  if (!current?.snapshot.profiles.length) return;
  const asks = await accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).machineProfileAsks(machineId, current.snapshot.profiles);
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  for (const ask of asks) await vault.raiseProfileMachine(ask);
}
