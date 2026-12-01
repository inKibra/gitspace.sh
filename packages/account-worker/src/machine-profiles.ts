// The team's machine profile library and each machine's readiness for it, held in the fleet catalog beside the
// machines (environment map §3b). A version is immutable; a new version's content gets a new hash, and readiness
// recorded for an older hash is cleared, so placement only trusts checks of the current version.
import {
  MachineProfileReadinessSchema, MachineProfileWriteSchema, ProfileCheckSchema, machineProfileHash, profileReadinessOfRun, workspaceLifecycleRetired,
  type LifecycleRun, type LifecycleState, type MachineProfile, type MachineProfileReadiness, type MachineProfilesView, type MachineProfileVersion, type ProjectMachineProfile,
} from '@gitspace/protocol-environment';
import { z } from 'zod';
import { accountObject } from './account-objects.js';
import { acrossRelease } from './release-worker.js';

interface ProfileRow extends Record<string, SqlStorageValue> { id: string; name: string; summary: string; image: string | null; created_by: string }
interface VersionRow extends Record<string, SqlStorageValue> { profile_id: string; n: number; hash: string; setup: string; teardown: string; checks_json: string; by_principal: string; at: number; note: string }
interface ReadinessRow extends Record<string, SqlStorageValue> { machine_id: string; profile_id: string; version_hash: string; state: string; missing_json: string; checked_at: number }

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

  view(): MachineProfilesView {
    const profiles = this.storage.sql.exec<ProfileRow>('SELECT * FROM machine_profiles ORDER BY name COLLATE NOCASE').toArray().map((row) => this.profile(row));
    const readiness = this.storage.sql.exec<ReadinessRow>('SELECT * FROM machine_profile_readiness ORDER BY machine_id,profile_id').toArray().map((row) => MachineProfileReadinessSchema.parse({
      machineId: row.machine_id, profileId: row.profile_id, versionHash: row.version_hash, state: row.state, missing: missingSchema.parse(JSON.parse(row.missing_json)), checkedAt: row.checked_at,
    }));
    return { profiles, readiness };
  }

  /** Creates a profile, or saves a new version of one; content equal to the current version's saves no version. A
   * new version clears the profile's readiness, which was of the older content. */
  async save(raw: unknown, by: string, now = Date.now()): Promise<MachineProfile> {
    const input = MachineProfileWriteSchema.parse(raw);
    const hash = await machineProfileHash(input);
    return this.storage.transactionSync(() => {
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
      const row = this.profileRow(id);
      if (!row) throw new Error(`No machine profile is named ${id}`);
      return this.profile(row);
    });
  }

  remove(id: string): boolean {
    return this.storage.transactionSync(() => {
      if (!this.profileRow(id)) return false;
      for (const table of ['machine_profile_versions', 'machine_profile_readiness']) this.storage.sql.exec(`DELETE FROM ${table} WHERE profile_id=?`, id);
      this.storage.sql.exec('DELETE FROM machine_profiles WHERE id=?', id);
      return true;
    });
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

  /** For each library profile among `ids`, the machines ready for its current version; an id the library lacks has
   * no entry. */
  readyMachines(ids: readonly string[]): Record<string, string[]> {
    const ready: Record<string, string[]> = {};
    for (const profile of this.current(ids)) {
      ready[profile.id] = this.storage.sql.exec<{ machine_id: string }>("SELECT machine_id FROM machine_profile_readiness WHERE profile_id=? AND version_hash=? AND state='ready' ORDER BY machine_id", profile.id, profile.hash).toArray().map((row) => row.machine_id);
    }
    return ready;
  }

  forgetMachine(machineId: string): void {
    this.storage.sql.exec('DELETE FROM machine_profile_readiness WHERE machine_id=?', machineId);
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
