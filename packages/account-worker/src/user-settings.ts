import { parseDocument, stringify } from 'yaml';
import {
  agentPreferencesError,
  type AgentPreferences,
  extractInferenceSettings,
  inferenceCredentialPaths,
  inferenceSettingsSchema,
  gitIdentityUpdateSchema,
  runtimeConfigUpdateSchema,
  runtimeSettingValueSchema,
  parseRuntimeSettings,
  runtimeSettingsView,
  setRuntimeSetting,
  stripInferenceSettings,
  userSettingsUpdateSchema,
  type GitIdentityDocument,
  type RuntimeConfigDocument,
  type RuntimeSettingValue,
  type UserSettings,
  type UserSettingsUpdate,
} from '@gitspace/protocol';
import type { OwnSitesChange } from '@gitspace/protocol/browser-sites';
import { changedPlan, readPlan, type JoiningChange, type Plan, type PlanChange, type PlanEntry } from '@gitspace/protocol/onboarding';
import type { SquareChange } from '@gitspace/protocol/square';
import { z } from 'zod';
import { subscriptionIdentity, subscriptionActive } from './account-access.js';
import { LiveChanges } from './live-changes.js';
import { notifyBrowsers } from './live-notices.js';
import { notifyMachines } from './machine-notices.js';
import { BudgetedDurableObject } from './storage-quarantine.js';
import type { MovePolicy } from './object-move.js';
import type { ProjectAllows } from './chrome-sites.js';
import { OwnSites, type OwnSitesView } from './own-sites.js';

const EMPTY_SHA256 = 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' as const;
export class SettingsRevisionConflict extends Error {
  constructor(readonly resource: 'user-settings' | 'runtime-config', readonly expected: number, readonly actual: number) {
    super(`${resource} generation changed from ${expected} to ${actual}`); this.name = 'SettingsRevisionConflict';
  }
}
export interface SettingsSnapshot { user: UserSettings; runtime: RuntimeConfigDocument; git: Omit<GitIdentityDocument, 'privateKey'> | null; inferenceRevision: number; teamName: string | null }
const TEAM_NAME_MAX = 60;
export type SettingsWriteResult<T> = { status: 'ok'; value: T } | { status: 'conflict'; resource: 'user-settings' | 'runtime-config'; expected: number; actual: number };
/** A save of agent preferences: written, a revision conflict, or refused for its text (`agentPreferencesError`). */
export type AgentPreferencesWriteResult = { status: 'ok'; value: AgentPreferences } | { status: 'conflict'; resource: 'agent-preferences'; expected: number; actual: number } | { status: 'refused'; reason: string };
/** Rows written before account machine settings existed read as their defaults. */
function defaultSettings(machineId: string): UserSettings {
  return { version: 1, revision: 0, onboardingComplete: false, profile: { displayName: '', handle: null }, git: { authorName: '', authorEmail: '' }, defaults: { machineId: null, enterAction: 'queue', appearance: 'system' }, updatedAt: new Date(0).toISOString(), updatedBy: machineId };
}
async function sha256(content: string): Promise<`sha256:${string}`> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content)));
  return `sha256:${[...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}
function parseOmp(content: string): { config: Record<string, unknown>; settings: Record<string, RuntimeSettingValue> } {
  let config: Record<string, unknown>;
  try {
    const document = parseDocument(content, { merge: true });
    if (document.errors.length || document.warnings.length) throw new Error();
    const value: unknown = document.toJS({ maxAliasCount: 100 }) ?? {};
    if (typeof value !== 'object' || Array.isArray(value) || !runtimeSettingValueSchema.safeParse(value).success) throw new Error();
    config = value as Record<string, unknown>;
  } catch {
    // YAML/schema diagnostics may quote credential-bearing source lines or values.
    throw new Error('OMP configuration must be a valid YAML mapping with JSON-compatible values. Repair the original configuration and retry; it has not been removed.');
  }
  if (inferenceCredentialPaths(config).length) {
    throw new Error('OMP configuration contains raw provider authentication. Remove the raw authentication fields, retry inference migration, then connect those credentials through the Default profile credential vault before running inference. Existing configuration is retained for protected recovery.');
  }
  let settings: Record<string, RuntimeSettingValue>;
  try {
    settings = extractInferenceSettings(config);
    if (!inferenceSettingsSchema.safeParse(settings).success) throw new Error();
  } catch {
    throw new Error('OMP inference configuration is unsafe. Remove raw authentication fields, retry migration, then connect credentials through the Default profile credential vault before running inference.');
  }
  return { config, settings };
}
interface StoredSettingsRow { [key: string]: SqlStorageValue; revision: number; settings_json: string; updated_at: string; updated_by: string }
interface StoredOmpRow { [key: string]: SqlStorageValue; generation: number; content: string; checksum: string; updated_at: string; updated_by: string }
interface StoredGitIdentityRow { [key: string]: SqlStorageValue; generation: number; private_key: string; public_key: string; fingerprint: string; updated_at: string; updated_by: string }
interface StoredAgentPreferencesRow { [key: string]: SqlStorageValue; text: string; revision: number; updated_at: string; updated_by: string }
interface InferenceMigrationRow extends Record<string, SqlStorageValue> {
  state: 'blocked' | 'prepared' | 'complete';
  prepared_generation: number | null;
  settings_json: string | null;
}
interface SettingsChangedEvent { type: 'settings.changed'; userRevision: number; runtimeGeneration: number; inferenceRevision?: number }

export class UserSettingsDO extends BudgetedDurableObject {
  private readonly changes: LiveChanges;
  private readonly sites: OwnSites;
  /** The team's handle, and the address a bot's commits are signed with. */
  protected override movePolicy(): MovePolicy { return { addresses: { user_settings: ['settings_json'] } }; }
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.changes = new LiveChanges(ctx.storage, (notices) => { ctx.waitUntil(notifyBrowsers(env, notices)); });
    this.sites = new OwnSites(ctx.storage, () => { this.changes.mark('browsers'); this.changes.mark('needs-you'); this.changes.wake(); });
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS user_settings (
          id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, settings_json TEXT NOT NULL,
          updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS omp_config (
          id INTEGER PRIMARY KEY CHECK (id = 1), generation INTEGER NOT NULL, content TEXT NOT NULL,
          checksum TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS runtime_config (
          id INTEGER PRIMARY KEY CHECK (id = 1), generation INTEGER NOT NULL, content TEXT NOT NULL,
          checksum TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS git_identity (
          id INTEGER PRIMARY KEY CHECK (id = 1), generation INTEGER NOT NULL, private_key TEXT NOT NULL,
          public_key TEXT NOT NULL, fingerprint TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS omp_inference_migration (
          id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL,
          original_generation INTEGER NOT NULL, original_content TEXT NOT NULL, original_checksum TEXT NOT NULL,
          original_updated_at TEXT NOT NULL, original_updated_by TEXT NOT NULL,
          prepared_generation INTEGER, settings_json TEXT
        );
        CREATE TABLE IF NOT EXISTS inference_settings_revision (
          id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agent_preferences (
          id INTEGER PRIMARY KEY CHECK (id = 1), text TEXT NOT NULL, revision INTEGER NOT NULL,
          updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS directory_name (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS team_name (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS first_steps (id INTEGER PRIMARY KEY CHECK (id = 1), begun_at TEXT NOT NULL, dismissed_at TEXT, kept_json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS square (id INTEGER PRIMARY KEY CHECK (id = 1), hidden INTEGER NOT NULL DEFAULT 0, news_at TEXT, done_json TEXT NOT NULL DEFAULT '[]');
        -- pages_json: the pages they get, kept as they first open so that one doesn't go while they are on it. workspace_json: the
        -- workspace they were invited with. ticked_json: the team's own steps they ticked.
        CREATE TABLE IF NOT EXISTS joining (
          id INTEGER PRIMARY KEY CHECK (id = 1), begun_at TEXT NOT NULL, finished_at TEXT, at_page TEXT NOT NULL DEFAULT 'you', pages_json TEXT, workspace_json TEXT, ticked_json TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE IF NOT EXISTS login_asked (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL);
        -- Only in the account's own settings: what the team asks of somebody new.
        CREATE TABLE IF NOT EXISTS onboarding_plan (id INTEGER PRIMARY KEY CHECK (id = 1), plan_json TEXT NOT NULL);
      `);
      if (!this.ctx.storage.sql.exec('SELECT id FROM runtime_config WHERE id = 1').toArray().length) {
        const legacy = this.readOmp();
        let migrated = parseRuntimeSettings({});
        // Keep the original document as migration input; never expose unsupported fields as active.
        try {
          const { config } = parseOmp(legacy.content);
          for (const item of runtimeSettingsView({})) {
            let value: unknown = config;
            for (const part of item.path.split('.')) value = value && typeof value === 'object' ? (value as Record<string, unknown>)[part] : undefined;
            if (value !== undefined) {
              try { migrated = setRuntimeSetting(migrated, item.path, runtimeSettingValueSchema.parse(value)); } catch { /* Unsupported legacy values remain only in the original document. */ }
            }
          }
        } catch { /* The protected legacy migration retains and reports malformed or credential-bearing input. */ }
        const content = JSON.stringify(migrated);
        this.ctx.storage.sql.exec('INSERT INTO runtime_config(id, generation, content, checksum, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?)', legacy.generation, content, await sha256(content), legacy.updatedAt, 'runtime-migration');
      }
    });
  }
  /** The sites this person lets agents open in their own Chromes (`own-sites.ts`), met by `projects`. */
  sitesFor(projects: readonly ProjectAllows[]): OwnSitesView {
    return this.sites.view(projects);
  }
  /** They let agents open what the projects `kept` allow before they had a list: it goes on it, now and later. The list is
   * then met by `projects`. */
  keepSitesOf(kept: readonly ProjectAllows[], projects: readonly ProjectAllows[]): OwnSitesView {
    for (const project of kept) this.sites.answer(project, true, project.allowed);
    return this.sites.view(projects);
  }
  changeSites(change: OwnSitesChange, allowed: readonly string[]): void {
    this.sites.change(change, allowed);
  }
  /** The person's first steps, with those they left as they were; null when they have no list, or dismissed it. */
  firstSteps(): { kept: string[] } | null {
    const row = this.ctx.storage.sql.exec<{ dismissed_at: string | null; kept_json: string }>('SELECT dismissed_at, kept_json FROM first_steps WHERE id = 1').toArray()[0];
    return row === undefined || row.dismissed_at !== null ? null : { kept: JSON.parse(row.kept_json) };
  }
  /** Gives the person the list, once: somebody who had one keeps what they made of it. */
  beginFirstSteps(): void {
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO first_steps(id, begun_at, dismissed_at, kept_json) VALUES (1, ?, NULL, '[]')", new Date().toISOString());
  }
  keepFirstStep(step: string): void {
    const kept = this.firstSteps()?.kept;
    if (kept !== undefined && !kept.includes(step)) this.ctx.storage.sql.exec('UPDATE first_steps SET kept_json = ? WHERE id = 1', JSON.stringify([...kept, step]));
  }
  dismissFirstSteps(): void {
    this.ctx.storage.sql.exec('UPDATE first_steps SET dismissed_at = ? WHERE id = 1 AND dismissed_at IS NULL', new Date().toISOString());
  }
  /** What the person's square remembers. `newsSince`: what's new they saw up to; before any, when they joined, and null
   * for somebody who was here before first steps. `done`: the steps seen done that nothing undoes. `begun`: they are new
   * enough to be asked for a first answer and a first workspace. */
  square(): { hidden: boolean; newsSince: string | null; done: string[]; begun: boolean } {
    const row = this.ctx.storage.sql.exec<{ hidden: number; news_at: string | null; done_json: string }>('SELECT hidden, news_at, done_json FROM square WHERE id = 1').toArray()[0];
    const began = this.ctx.storage.sql.exec<{ at: string | null }>('SELECT coalesce((SELECT begun_at FROM joining), (SELECT begun_at FROM first_steps)) AS at').one().at;
    return { hidden: row?.hidden === 1, newsSince: row?.news_at ?? began, done: z.array(z.string()).parse(JSON.parse(row?.done_json ?? '[]')), begun: began !== null };
  }
  /** Closes the square or shows it again. Seen news (`news`) never goes back, and shows a closed square again. */
  changeSquare(change: SquareChange): void {
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO square(id) VALUES (1)');
    if (change.kind === 'news') this.ctx.storage.sql.exec('UPDATE square SET hidden = 0, news_at = max(coalesce(news_at, ?1), ?1) WHERE id = 1', change.at);
    else this.ctx.storage.sql.exec('UPDATE square SET hidden = ? WHERE id = 1', change.kind === 'hide' ? 1 : 0);
  }
  /** Somebody who joins a team gets its pages, once; `workspace`: the one they were invited with. */
  beginJoining(workspace: { projectId: string; workspaceId: string } | null): void {
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO joining(id, begun_at, workspace_json) VALUES (1, ?, ?)', new Date().toISOString(), workspace && JSON.stringify(workspace));
  }
  /** Where they are in them; null for whoever never joined with them. `pages`: null until they opened them. */
  joining(): { begunAt: string; finished: boolean; at: string; pages: string[] | null; workspace: { projectId: string; workspaceId: string } | null; ticked: string[]; asked: boolean } | null {
    const row = this.ctx.storage.sql.exec<{ begun_at: string; finished_at: string | null; at_page: string; pages_json: string | null; workspace_json: string | null; ticked_json: string }>('SELECT * FROM joining').toArray()[0];
    return row === undefined ? null : {
      begunAt: row.begun_at, finished: row.finished_at !== null, at: row.at_page, pages: row.pages_json === null ? null : z.array(z.string()).parse(JSON.parse(row.pages_json)),
      workspace: row.workspace_json === null ? null : z.object({ projectId: z.string(), workspaceId: z.string() }).parse(JSON.parse(row.workspace_json)), ticked: z.array(z.string()).parse(JSON.parse(row.ticked_json)),
      asked: this.ctx.storage.sql.exec('SELECT 1 FROM login_asked').toArray().length > 0,
    };
  }
  joiningPages(pages: readonly string[]): void {
    this.ctx.storage.sql.exec('UPDATE joining SET pages_json = ? WHERE pages_json IS NULL', JSON.stringify(pages));
  }
  changeJoining(change: Exclude<JoiningChange, { kind: 'ask' }>): void {
    const { sql } = this.ctx.storage;
    if (change.kind === 'at') { sql.exec('UPDATE joining SET at_page = ?', change.page); return; }
    if (change.kind === 'tick') {
      const ticked = (this.joining()?.ticked ?? []).filter((id) => id !== change.id);
      sql.exec('UPDATE joining SET ticked_json = ?', JSON.stringify(change.done ? [...ticked, change.id] : ticked));
      return;
    }
    this.ctx.storage.transactionSync(() => { sql.exec('UPDATE joining SET finished_at = ? WHERE finished_at IS NULL', new Date().toISOString()); this.changes.mark('settings'); });
    this.changes.wake();
  }
  /** They ask the team for a provider account; false when they did within a day. */
  askLogin(): boolean {
    const now = Date.now();
    return this.ctx.storage.sql.exec('INSERT INTO login_asked(id, at) VALUES (1, ?1) ON CONFLICT(id) DO UPDATE SET at = ?1 WHERE at < ?2 RETURNING id', now, now - 24 * 60 * 60_000).toArray().length > 0;
  }
  /** What the team asks of somebody new. Only the account's own settings hold it. */
  onboardingPlan(): Plan {
    return readPlan(this.ctx.storage.sql.exec<{ plan_json: string }>('SELECT plan_json FROM onboarding_plan').toArray()[0]?.plan_json ?? null);
  }
  changeOnboardingPlan(change: PlanChange, by: PlanEntry['by']): Plan {
    const plan = changedPlan(this.onboardingPlan(), change, by);
    this.ctx.storage.sql.exec('INSERT INTO onboarding_plan(id, plan_json) VALUES (1, ?1) ON CONFLICT(id) DO UPDATE SET plan_json = ?1', JSON.stringify(plan));
    return plan;
  }
  /** Keeps that `steps` are done, so that what tells is not asked again. */
  squareDone(steps: readonly string[]): void {
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO square(id) VALUES (1)');
    this.ctx.storage.sql.exec('UPDATE square SET done_json = ? WHERE id = 1', JSON.stringify([...new Set([...this.square().done, ...steps])]));
  }
  get(machineId: string): UserSettings {
    const row = this.ctx.storage.sql.exec<StoredSettingsRow>('SELECT revision, settings_json, updated_at, updated_by FROM user_settings WHERE id = 1').toArray()[0];
    if (!row) return defaultSettings(machineId);
    // Rows written before machine cache settings were removed still carry `machines`; it is dropped here.
    const { machines: _removed, ...value } = JSON.parse(row.settings_json) as Omit<UserSettings, 'revision' | 'updatedAt' | 'updatedBy' | 'defaults'> & { defaults: Partial<UserSettings['defaults']> & Omit<UserSettings['defaults'], 'appearance'>; machines?: unknown };
    // Rows written before `appearance` existed read as the system scheme.
    return { ...value, defaults: { appearance: 'system', ...value.defaults }, revision: row.revision, updatedAt: row.updated_at, updatedBy: row.updated_by };
  }
  update(machineId: string, input: UserSettingsUpdate): SettingsWriteResult<UserSettings> {
    const parsed = userSettingsUpdateSchema.parse(input);
    const current = this.get(machineId);
    if (parsed.expectedRevision !== current.revision) return { status: 'conflict', resource: 'user-settings', expected: parsed.expectedRevision, actual: current.revision };
    const revision = current.revision + 1;
    const updatedAt = new Date().toISOString();
    const stored = { version: 1 as const, onboardingComplete: parsed.onboardingComplete, profile: parsed.profile, git: parsed.git, defaults: parsed.defaults };
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`INSERT INTO user_settings(id, revision, settings_json, updated_at, updated_by) VALUES (1, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, settings_json = excluded.settings_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by`, revision, JSON.stringify(stored), updatedAt, machineId);
      this.changes.mark('settings');
    });
    const value = { ...stored, revision, updatedAt, updatedBy: machineId };
    this.changes.wake();
    this.ctx.waitUntil(this.broadcast({ type: 'settings.changed', userRevision: revision, runtimeGeneration: this.getRuntime().generation }));
    return { status: 'ok', value };
  }
  setHandle(machineId: string, expectedRevision: number, handle: string): SettingsWriteResult<UserSettings> {
    const current = this.get(machineId);
    if (expectedRevision !== current.revision) return { status: 'conflict', resource: 'user-settings', expected: expectedRevision, actual: current.revision };
    return this.update(machineId, { expectedRevision, onboardingComplete: current.onboardingComplete, profile: { ...current.profile, handle }, git: current.git, defaults: current.defaults });
  }
  /** The profile name, trimmed, when the people directory (the vault's `principals.display_name`) doesn't have it yet:
   * null once `nameSynced` recorded it. A store from before the copy existed has no record, so its name is unsynced. */
  unsyncedName(machineId: string): string | null {
    const name = this.get(machineId).profile.displayName.trim();
    const synced = this.ctx.storage.sql.exec<{ name: string }>('SELECT name FROM directory_name WHERE id = 1').toArray()[0]?.name;
    return synced === name ? null : name;
  }
  /** Records `name` as the one the people directory was given. */
  nameSynced(name: string): void {
    this.ctx.storage.sql.exec('INSERT INTO directory_name(id, name) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name', name);
  }
  private readOmp(): RuntimeConfigDocument {
    const row = this.ctx.storage.sql.exec<StoredOmpRow>('SELECT generation, content, checksum, updated_at, updated_by FROM omp_config WHERE id = 1').toArray()[0];
    return row ? { generation: row.generation, content: row.content, checksum: row.checksum, updatedAt: row.updated_at, updatedBy: row.updated_by }
      : { generation: 0, content: '', checksum: EMPTY_SHA256, updatedAt: new Date(0).toISOString(), updatedBy: 'uninitialized' };
  }
  getRuntime(): RuntimeConfigDocument {
    const row = this.ctx.storage.sql.exec<StoredOmpRow>('SELECT generation, content, checksum, updated_at, updated_by FROM runtime_config WHERE id = 1').toArray()[0];
    const document: RuntimeConfigDocument = row
      ? { generation: row.generation, content: row.content, checksum: row.checksum, updatedAt: row.updated_at, updatedBy: row.updated_by }
      : { generation: 0, content: '', checksum: EMPTY_SHA256, updatedAt: new Date(0).toISOString(), updatedBy: 'uninitialized' };
    parseRuntimeSettings(JSON.parse(document.content || '{}'));
    return document;
  }
  private migration(): InferenceMigrationRow | undefined {
    return this.ctx.storage.sql.exec<InferenceMigrationRow>('SELECT state, prepared_generation, settings_json FROM omp_inference_migration WHERE id = 1').toArray()[0];
  }
  prepareInferenceMigration(): { generation: number; settings: Record<string, RuntimeSettingValue> } {
    const migration = this.migration();
    if (migration && migration.prepared_generation !== null && migration.settings_json !== null) {
      return { generation: migration.prepared_generation, settings: JSON.parse(migration.settings_json) as Record<string, RuntimeSettingValue> };
    }
    const current = this.readOmp();
    // Retain the first original even when validation fails. This row has no public reader,
    // and a repair/retry must never overwrite it or publish it in the settings change log.
    this.ctx.storage.sql.exec(`INSERT OR IGNORE INTO omp_inference_migration
      (id, state, original_generation, original_content, original_checksum, original_updated_at, original_updated_by)
      VALUES (1, 'blocked', ?, ?, ?, ?, ?)`, current.generation, current.content, current.checksum, current.updatedAt, current.updatedBy);
    const { settings } = parseOmp(current.content);
    this.ctx.storage.sql.exec(`UPDATE omp_inference_migration SET state = 'prepared', prepared_generation = ?, settings_json = ? WHERE id = 1`, current.generation, JSON.stringify(settings));
    return { generation: current.generation, settings };
  }
  async finishInferenceMigration(expectedGeneration: number): Promise<RuntimeConfigDocument> {
    const migration = this.migration();
    if (!migration || migration.state === 'blocked') throw new Error('Prepare inference migration before finishing it');
    if (migration.prepared_generation !== expectedGeneration) throw new SettingsRevisionConflict('runtime-config', expectedGeneration, migration.prepared_generation!);
    if (migration.state === 'complete') return this.readOmp();
    const current = this.readOmp();
    if (current.generation !== expectedGeneration) throw new SettingsRevisionConflict('runtime-config', expectedGeneration, current.generation);
    const { config, settings } = parseOmp(current.content);
    const content = Object.keys(settings).length ? stringify(stripInferenceSettings(config)) : current.content;
    const checksum = await sha256(content);
    const result = this.ctx.storage.transactionSync(() => {
      // Hashing yields: another retry may have completed the same durable preparation.
      const latestMigration = this.migration()!;
      if (latestMigration.state === 'complete') return { changed: false, value: this.readOmp() };
      const latest = this.readOmp();
      if (latest.generation !== expectedGeneration) throw new SettingsRevisionConflict('runtime-config', expectedGeneration, latest.generation);
      const value = content === latest.content ? latest : {
        generation: latest.generation + 1, content, checksum,
        updatedAt: new Date().toISOString(), updatedBy: 'inference-migration',
      };
      if (value !== latest) {
        this.ctx.storage.sql.exec(`INSERT INTO omp_config(id, generation, content, checksum, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET generation = excluded.generation, content = excluded.content, checksum = excluded.checksum, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        value.generation, value.content, value.checksum, value.updatedAt, value.updatedBy);
      }
      this.ctx.storage.sql.exec(`UPDATE omp_inference_migration SET state = 'complete' WHERE id = 1`);
      this.changes.mark('settings');
      return { changed: true, value };
    });
    if (result.changed) {
      this.changes.wake();
      this.ctx.waitUntil(this.broadcast({ type: 'settings.changed', userRevision: this.get('inference-migration').revision, runtimeGeneration: this.getRuntime().generation }));
    }
    return result.value;
  }
  inferenceChanged(revision: number): void {
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Inference revision must be a nonnegative safe integer');
    const changed = this.ctx.storage.transactionSync(() => {
      const current = this.inferenceRevision();
      if (revision <= current) return false;
      this.ctx.storage.sql.exec(`INSERT INTO inference_settings_revision(id, revision) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET revision = excluded.revision`, revision);
      this.changes.mark('settings');
      return true;
    });
    if (changed) {
      this.changes.wake();
      this.ctx.waitUntil(this.broadcast({ type: 'settings.changed', userRevision: this.get('inference').revision, runtimeGeneration: this.getRuntime().generation, inferenceRevision: revision }));
    }
  }
  private inferenceRevision(): number {
    return this.ctx.storage.sql.exec<{ revision: number }>('SELECT revision FROM inference_settings_revision WHERE id = 1').toArray()[0]?.revision ?? 0;
  }
  async updateRuntime(machineId: string, input: { expectedGeneration: number; content: string; checksum: string }): Promise<SettingsWriteResult<RuntimeConfigDocument>> {
    const parsed = runtimeConfigUpdateSchema.parse(input);
    parseRuntimeSettings(JSON.parse(parsed.content || '{}'));
    const computed = await sha256(parsed.content);
    if (computed !== parsed.checksum) throw new Error('Runtime configuration checksum does not match its content');
    const result = this.ctx.storage.transactionSync((): SettingsWriteResult<RuntimeConfigDocument> => {
      const current = this.getRuntime();
      if (parsed.expectedGeneration !== current.generation) return { status: 'conflict', resource: 'runtime-config', expected: parsed.expectedGeneration, actual: current.generation };
      if (computed === current.checksum) return { status: 'ok', value: current };
      const generation = current.generation + 1;
      const updatedAt = new Date().toISOString();
      this.ctx.storage.sql.exec(`INSERT INTO runtime_config(id, generation, content, checksum, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET generation = excluded.generation, content = excluded.content, checksum = excluded.checksum, updated_at = excluded.updated_at, updated_by = excluded.updated_by`, generation, parsed.content, parsed.checksum, updatedAt, machineId);
      this.changes.mark('settings');
      return { status: 'ok', value: { generation, content: parsed.content, checksum: parsed.checksum, updatedAt, updatedBy: machineId } };
    });
    if (result.status === 'ok') {
      this.changes.wake();
      this.ctx.waitUntil(this.broadcast({ type: 'settings.changed', userRevision: this.get(machineId).revision, runtimeGeneration: result.value.generation }));
    }
    return result;
  }
  async setRuntime(actorId: string, input: { expectedGeneration: number; path: string; valueJson: string }): Promise<SettingsWriteResult<RuntimeConfigDocument>> {
    const current = this.getRuntime();
    if (current.generation !== input.expectedGeneration) return { status: 'conflict', resource: 'runtime-config', expected: input.expectedGeneration, actual: current.generation };
    const content = JSON.stringify(setRuntimeSetting(parseRuntimeSettings(JSON.parse(current.content || '{}')), input.path, runtimeSettingValueSchema.parse(JSON.parse(input.valueJson))));
    return this.updateRuntime(actorId, { expectedGeneration: input.expectedGeneration, content, checksum: await sha256(content) });
  }
  getGitIdentity(): GitIdentityDocument | null {
    const row = this.ctx.storage.sql.exec<StoredGitIdentityRow>('SELECT generation, private_key, public_key, fingerprint, updated_at, updated_by FROM git_identity WHERE id = 1').toArray()[0];
    return row ? { generation: row.generation, privateKey: row.private_key, publicKey: row.public_key, fingerprint: row.fingerprint, updatedAt: row.updated_at, updatedBy: row.updated_by } : null;
  }
  updateGitIdentity(machineId: string, input: { expectedGeneration: number; privateKey: string; publicKey: string; fingerprint: string }): SettingsWriteResult<GitIdentityDocument> {
    const parsed = gitIdentityUpdateSchema.parse(input);
    const current = this.getGitIdentity();
    const actual = current?.generation ?? 0;
    if (parsed.expectedGeneration !== actual) return { status: 'conflict', resource: 'user-settings', expected: parsed.expectedGeneration, actual };
    const generation = actual + 1;
    const updatedAt = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`INSERT INTO git_identity(id, generation, private_key, public_key, fingerprint, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET generation = excluded.generation, private_key = excluded.private_key, public_key = excluded.public_key,
          fingerprint = excluded.fingerprint, updated_at = excluded.updated_at, updated_by = excluded.updated_by`, generation, parsed.privateKey, parsed.publicKey, parsed.fingerprint, updatedAt, machineId);
      this.changes.mark('settings');
    });
    const value = { generation, privateKey: parsed.privateKey, publicKey: parsed.publicKey, fingerprint: parsed.fingerprint, updatedAt, updatedBy: machineId };
    this.changes.wake();
    this.ctx.waitUntil(this.broadcast({ type: 'settings.changed', userRevision: this.get(machineId).revision, runtimeGeneration: this.getRuntime().generation }));
    return { status: 'ok', value };
  }
  /** The principal's personal agent preferences; revision 0 with empty text before the first save. */
  getAgentPreferences(): AgentPreferences {
    const row = this.ctx.storage.sql.exec<StoredAgentPreferencesRow>('SELECT text, revision, updated_at, updated_by FROM agent_preferences WHERE id = 1').toArray()[0];
    return row ? { text: row.text, revision: row.revision, updatedAt: row.updated_at, updatedBy: row.updated_by } : { text: '', revision: 0, updatedAt: null, updatedBy: null };
  }
  /** Saves `text` as revision `expectedRevision + 1` when `expectedRevision` is the current one. */
  setAgentPreferences(deviceId: string, input: { expectedRevision: number; text: string }): AgentPreferencesWriteResult {
    const reason = agentPreferencesError(input.text);
    if (reason !== null) return { status: 'refused', reason };
    const result = this.ctx.storage.transactionSync((): AgentPreferencesWriteResult => {
      const current = this.getAgentPreferences();
      if (input.expectedRevision !== current.revision) return { status: 'conflict', resource: 'agent-preferences', expected: input.expectedRevision, actual: current.revision };
      const value = { text: input.text, revision: current.revision + 1, updatedAt: new Date().toISOString(), updatedBy: deviceId };
      this.ctx.storage.sql.exec(`INSERT INTO agent_preferences(id, text, revision, updated_at, updated_by) VALUES (1, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET text = excluded.text, revision = excluded.revision, updated_at = excluded.updated_at, updated_by = excluded.updated_by`, value.text, value.revision, value.updatedAt, value.updatedBy);
      this.changes.mark('settings');
      return { status: 'ok', value };
    });
    if (result.status === 'ok') this.changes.wake();
    return result;
  }
  /** What the team is called, null while nobody named it. Only the account's own settings hold one. */
  teamName(): string | null {
    return this.ctx.storage.sql.exec<{ name: string }>('SELECT name FROM team_name WHERE id = 1').toArray()[0]?.name ?? null;
  }
  /** Names the team, or takes its name away (null or blank). Answers the name and the one before it. */
  setTeamName(input: string | null): { name: string | null; before: string | null } {
    const name = input?.replace(/\s+/gu, ' ').trim() || null;
    if (name !== null && name.length > TEAM_NAME_MAX) throw new Error(`A team’s name has at most ${TEAM_NAME_MAX} characters`);
    const before = this.teamName();
    if (name === before) return { name, before };
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM team_name');
      if (name !== null) this.ctx.storage.sql.exec('INSERT INTO team_name(id, name) VALUES (1, ?)', name);
      this.changes.mark('settings');
    });
    this.changes.wake();
    return { name, before };
  }
  snapshot(): SettingsSnapshot {
    const identity = this.getGitIdentity();
    const git = identity ? { generation: identity.generation, publicKey: identity.publicKey, fingerprint: identity.fingerprint, updatedAt: identity.updatedAt, updatedBy: identity.updatedBy } : null;
    return { user: this.get('uninitialized'), runtime: this.getRuntime(), git, inferenceRevision: this.inferenceRevision(), teamName: this.teamName() };
  }
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
    const identity = await subscriptionIdentity(this.env, request, 'settings.subscribe', 'storage.access');
    if (identity instanceof Response) return identity;
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(identity.attachment);
    return new Response(null, { status: 101, webSocket: client, headers: { 'sec-websocket-protocol': identity.protocol } });
  }
  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (await subscriptionActive(this.env, socket, 'storage.access') && message === 'ping') socket.send('pong');
  }
  /** Current machines learn of the change from a relay notice; previous-release machines hold a settings socket here. */
  private async broadcast(event: SettingsChangedEvent): Promise<void> {
    await notifyMachines(this.env, 'all', ['settings']);
    const encoded = JSON.stringify(event);
    await Promise.all(this.ctx.getWebSockets().map(async (socket) => {
      if (!await subscriptionActive(this.env, socket, 'storage.access')) return;
      try { socket.send(encoded); } catch { socket.close(1011, 'Settings event delivery failed'); }
    }));
  }
}

