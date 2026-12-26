// The approved-script library (TEAMS-DESIGN §14, approvals map §3a), held in `ProjectSecretsDO` beside the secrets its
// versions use, so a decision's secret check and a run's delivery are each one call into one object. A script is a
// name in one scope (the team's, a project's, a principal's own) with numbered versions; each decision re-reads the
// version in the transaction that writes it.
import {
  ApprovedScriptViewSchema, ScriptForwardSchema, ScriptManifestSchema, ScriptRunViewSchema, SCRIPT_RUN_STATES, SCRIPT_SCOPES, SCRIPT_VERSION_STATES, resolveByName,
  revokeRefusal, scopeChangeRefusal, scopeOfView, scopePhrase, scopeRoleRefusal, scriptOfView, widerScope,
  type ApprovedScriptView, type ScriptDecider, type ScriptManifest, type ScriptResolution, type ScriptRunContext, type ScriptRunView, type ScriptScope,
  type ScriptPrompt, type ScriptScopeKind, type ScriptVersionView,
} from '@gitspace/protocol/approved-scripts';
import { PROJECT_HOME_SCRIPT, ProjectHomeResultSchema, projectHomeRefusal, type ProjectHomeResult } from '@gitspace/protocol/project-home';
import { filesNamed, type ScriptFileContent } from '@gitspace/protocol/script-files';
import { z } from 'zod';

interface ScriptRow extends Record<string, SqlStorageValue> {
  id: string; name: string; description: string; scope: string; scope_id: string; created_by: string; created_at: number;
  revoked_at: number | null; revoked_by: string | null; revoke_reason: string | null;
}
interface VersionRow extends Record<string, SqlStorageValue> {
  script_id: string; n: number; content_hash: string; version_hash: string; body: string; manifest_json: string; state: string;
  requested_scope: string; submitted_by: string; submitted_via: string | null; project_id: string; workspace_id: string | null;
  conversation_id: string | null; submitted_at: number; forwarded_to_json: string | null; decided_by: string | null;
  decided_at: number | null; note: string | null; confirmed_with: string | null; files_saved_at: number | null;
}
interface RunRow extends Record<string, SqlStorageValue> {
  id: string; script_id: string; n: number; content_hash: string; project_id: string; workspace_id: string; attempt_id: string;
  principal_id: string; machine_id: string | null; inputs_json: string; state: string; exit_code: number | null; started_at: number;
  ended_at: number | null;
}
interface PromptRow extends Record<string, SqlStorageValue> {
  run_id: string; step: number; name: string; state: string; token: string; request_id: string; asked_at: number;
  answered_by: string | null; answered_at: number | null; reason: string | null;
}
/** How a run's prompt stands: `open` waits for a person; `answered` went back to the run; `declined` and `expired`
 * (nobody answered in time) ended the run; `done` a link prompt's command finished; `ended` the run ended first. */
export const SCRIPT_PROMPT_STATES = ['open', 'answered', 'declined', 'expired', 'done', 'ended'] as const;
/** Step `step` of a run's prompts as the account keeps it: the run, its script and version, the prompt it asks, its
 * secure-input request, how it stands and, once answered or declined, by whom and why. Never the answer. */
export interface ScriptPromptRecord {
  readonly run: ScriptRunView;
  readonly script: string;
  readonly step: number;
  readonly prompt: ScriptPrompt;
  readonly requestId: string;
  readonly token: string;
  readonly state: typeof SCRIPT_PROMPT_STATES[number];
  readonly askedAt: number;
  readonly answeredBy: string | null;
  readonly reason: string | null;
}

const scopeSchema = z.enum(SCRIPT_SCOPES);
const stateSchema = z.enum(SCRIPT_VERSION_STATES);
const forwardsSchema = z.array(ScriptForwardSchema);
const iso = (at: number | null): string | null => at === null ? null : new Date(at).toISOString();

/** What a decider's secret refusal reads of a version: the secrets it needs, where it was submitted and by whom (a bot
 * submitter's own secrets are the ones its runs get). */
export interface ScriptSecretUse {
  readonly secrets: readonly string[];
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly submittedBy: string;
}
/** Why the secrets a version needs refuse a decider, naming the first, or null; bound to that decider by the caller. */
export type ScriptSecretRefusal = (version: ScriptSecretUse) => string | null;

function secretUse(version: VersionRow): ScriptSecretUse {
  return { secrets: ScriptManifestSchema.parse(JSON.parse(version.manifest_json)).secrets, projectId: version.project_id, workspaceId: version.workspace_id, submittedBy: version.submitted_by };
}

/** A file a version runs, as kept with it: what it holds is in `approved_script_file_texts`, by `hash`. */
export interface ScriptFileRecord { readonly path: string; readonly hash: string; readonly bytes: number }

/** A conversation that submits scripts: its project, its workspace (null for the project's base) and its id, which is
 * unique only within that workspace (every workspace's main conversation is `1`). */
export interface ScriptConversation {
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly conversationId: string;
}

/** A version as submitted: its content, hashes and where it came from. */
export interface ScriptSubmission {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly manifest: ScriptManifest;
  readonly contentHash: string;
  readonly versionHash: string;
  readonly scope: ScriptScopeKind;
  readonly submittedBy: string;
  readonly submittedVia: string | null;
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly conversationId: string | null;
  /** The files of the working copy it runs (`captureScriptFiles`); null when an object still on the former release
   * submits it, which reads none. */
  readonly files: readonly ScriptFileContent[] | null;
}

/** A decision's common input: the script, version and scope it names, and who decides, resolved in the version's
 * project (`projectName`). `projectId`: the project a project-scope decision names, which must be the version's. */
export interface ScriptDecision {
  readonly scriptId: string;
  readonly n: number;
  readonly scope: ScriptScopeKind;
  readonly projectId?: string;
  readonly decider: ScriptDecider;
  readonly projectName: string;
}

export class ScriptLibrary {
  constructor(private readonly storage: Pick<DurableObjectStorage, 'sql' | 'transactionSync'>) {
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS approved_scripts(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
        scope TEXT NOT NULL CHECK (scope IN ('team', 'project', 'personal')), scope_id TEXT NOT NULL,
        created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
        revoked_at INTEGER, revoked_by TEXT, revoke_reason TEXT,
        UNIQUE(scope, scope_id, name)
      );
      CREATE TABLE IF NOT EXISTS approved_script_versions(
        script_id TEXT NOT NULL, n INTEGER NOT NULL, content_hash TEXT NOT NULL, version_hash TEXT NOT NULL, body TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'declined', 'changes', 'revoked')),
        requested_scope TEXT NOT NULL CHECK (requested_scope IN ('team', 'project', 'personal')),
        submitted_by TEXT NOT NULL, submitted_via TEXT, project_id TEXT NOT NULL, workspace_id TEXT, conversation_id TEXT,
        submitted_at INTEGER NOT NULL, forwarded_to_json TEXT,
        decided_by TEXT, decided_at INTEGER, note TEXT, confirmed_with TEXT,
        PRIMARY KEY(script_id, n)
      );
      CREATE TABLE IF NOT EXISTS approved_script_runs(
        id TEXT PRIMARY KEY, script_id TEXT NOT NULL, n INTEGER NOT NULL, content_hash TEXT NOT NULL,
        project_id TEXT NOT NULL, workspace_id TEXT NOT NULL, attempt_id TEXT NOT NULL UNIQUE,
        principal_id TEXT NOT NULL, machine_id TEXT, inputs_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('waiting-sponsor', 'running', 'paused', 'ended', 'failed', 'refused')),
        exit_code INTEGER, started_at INTEGER NOT NULL, ended_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS approved_script_runs_by_script ON approved_script_runs(script_id, started_at);
      -- A run's prompts (ENVIRONMENT-DESIGN §5): who answered and when, never the answer. token: what the machine's
      -- run takes an answer with, which only this account and that machine hold.
      CREATE TABLE IF NOT EXISTS approved_script_prompts(
        run_id TEXT NOT NULL, step INTEGER NOT NULL, name TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('open', 'answered', 'declined', 'expired', 'done', 'ended')),
        token TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE, asked_at INTEGER NOT NULL,
        answered_by TEXT, answered_at INTEGER, reason TEXT,
        PRIMARY KEY(run_id, step)
      );
      -- What a run of a project's project-home script, started by GitSpace on a machine, made there.
      CREATE TABLE IF NOT EXISTS project_home_results(run_id TEXT PRIMARY KEY, result_json TEXT NOT NULL);
      -- The files of the working copy a version runs, by their paths from where it was submitted, and what they hold,
      -- once for all versions. A version's files_saved_at says they were kept: null for one from before.
      CREATE TABLE IF NOT EXISTS approved_script_files(script_id TEXT NOT NULL, n INTEGER NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(script_id, n, path));
      CREATE TABLE IF NOT EXISTS approved_script_file_texts(hash TEXT PRIMARY KEY, text TEXT NOT NULL);
      -- Who opened what: it holds for every version of the script whose file there is the same.
      CREATE TABLE IF NOT EXISTS approved_script_file_opens(script_id TEXT NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL, principal_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(script_id, path, hash, principal_id));
    `);
    if (!storage.sql.exec<{ name: string }>('PRAGMA table_info(approved_script_versions)').toArray().some((column) => column.name === 'files_saved_at')) storage.sql.exec('ALTER TABLE approved_script_versions ADD COLUMN files_saved_at INTEGER');
  }

  /** One script with its versions, newest first; null when there is none by that id. */
  get(scriptId: string): ApprovedScriptView | null {
    const row = this.scriptRow(scriptId);
    return row === undefined ? null : this.viewOf(row);
  }

  /** The scripts `visible` reaches: every team script, those of `projects` (every project's when null) and the personal
   * libraries of `principals`. */
  list(visible: { readonly projects: readonly string[] | null; readonly principals: readonly string[] }): ApprovedScriptView[] {
    return this.storage.sql.exec<ScriptRow>('SELECT * FROM approved_scripts ORDER BY name, scope, scope_id').toArray()
      .filter((row) => row.scope === 'team'
        || (row.scope === 'project' && (visible.projects === null || visible.projects.includes(row.scope_id)))
        || (row.scope === 'personal' && visible.principals.includes(row.scope_id)))
      .map((row) => this.viewOf(row));
  }

  /** The script `name` resolves to for a run in `context`, personal → project → team, and its version (Q-V8, Q-V12). */
  resolve(context: ScriptRunContext, request: { readonly name: string; readonly scope?: ScriptScopeKind; readonly version?: number }): ScriptResolution {
    const rows = this.storage.sql.exec<ScriptRow>('SELECT * FROM approved_scripts WHERE name = ?', request.name).toArray();
    return resolveByName(rows.map((row) => scriptOfView(this.viewOf(row))), context, request);
  }

  /** The scripts holding a version submitted from `conversation`, with all their versions. */
  submittedFrom(conversation: ScriptConversation): ApprovedScriptView[] {
    return this.storage.sql.exec<ScriptRow>('SELECT * FROM approved_scripts WHERE id IN (SELECT script_id FROM approved_script_versions WHERE project_id = ? AND workspace_id IS ? AND conversation_id = ?) ORDER BY name',
      conversation.projectId, conversation.workspaceId, conversation.conversationId).toArray().map((row) => this.viewOf(row));
  }

  /** Records a run of version `n` sent to a machine as `attemptId`, running. A call retried with the same attempt gets
   * the run already recorded for it. `principalId`: whose secrets it uses (`system` when nobody's). */
  startRun(input: {
    readonly scriptId: string; readonly n: number; readonly contentHash: string; readonly projectId: string; readonly workspaceId: string;
    readonly attemptId: string; readonly principalId: string; readonly machineId: string; readonly inputs: Readonly<Record<string, string>>;
  }, now = Date.now()): ScriptRunView {
    this.storage.sql.exec(`
      INSERT INTO approved_script_runs(id, script_id, n, content_hash, project_id, workspace_id, attempt_id, principal_id, machine_id, inputs_json, state, started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?) ON CONFLICT(attempt_id) DO NOTHING
    `, crypto.randomUUID(), input.scriptId, input.n, input.contentHash, input.projectId, input.workspaceId, input.attemptId, input.principalId, input.machineId,
    JSON.stringify(input.inputs), now);
    return this.runView(this.storage.sql.exec<RunRow>('SELECT * FROM approved_script_runs WHERE attempt_id = ?', input.attemptId).one());
  }

  /** Ends a running or paused run: `ended` with the exit code its machine reported, or `failed` (null: refused there,
   * or cut off; or one of its prompts was declined or not answered in time, whatever the exit code). */
  endRun(runId: string, exitCode: number | null, now = Date.now()): ScriptRunView | null {
    const stopped = this.storage.sql.exec("SELECT 1 FROM approved_script_prompts WHERE run_id = ? AND state IN ('declined', 'expired')", runId).toArray().length > 0;
    const failed = exitCode === null || stopped;
    const row = this.storage.sql.exec<RunRow>("UPDATE approved_script_runs SET state = ?, exit_code = ?, ended_at = ? WHERE id = ? AND state IN ('running', 'paused') RETURNING *",
      failed ? 'failed' : 'ended', failed ? null : exitCode, now, runId).toArray()[0];
    return row === undefined ? null : this.runView(row);
  }

  /** The version that fills `projectId`'s project home: the newest approved one of its own `project-home` script; null
   * without one, or when it declares what a run nobody started can't have (`projectHomeRefusal`). */
  projectHome(projectId: string): { readonly script: ApprovedScriptView; readonly version: ScriptVersionView } | null {
    const row = this.storage.sql.exec<ScriptRow>("SELECT * FROM approved_scripts WHERE scope = 'project' AND scope_id = ? AND name = ? AND revoked_at IS NULL", projectId, PROJECT_HOME_SCRIPT).toArray()[0];
    if (row === undefined) return null;
    const script = this.viewOf(row);
    const version = script.versions.find((entry) => entry.state === 'approved');
    return version === undefined || projectHomeRefusal({ scope: script.scope, manifest: version.manifest }) !== null ? null : { script, version };
  }

  /** Records a run of that version GitSpace starts on `machineId`, in the project's own space, with secrets as the person
   * who approved it. A machine makes one project home at a time, so an earlier run it never reported ended with it. */
  startHomeRun(input: { readonly projectId: string; readonly machineId: string }, now = Date.now()): { readonly run: ScriptRunView; readonly attemptId: string } {
    return this.storage.transactionSync(() => {
      const home = this.projectHome(input.projectId);
      if (home === null) throw new Error(`This project has no approved ${PROJECT_HOME_SCRIPT} script`);
      this.storage.sql.exec("UPDATE approved_script_runs SET state = 'failed', ended_at = ? WHERE machine_id = ? AND project_id = ? AND attempt_id LIKE ? AND state = 'running'",
        now, input.machineId, input.projectId, `${PROJECT_HOME_SCRIPT}:%`);
      const attemptId = `${PROJECT_HOME_SCRIPT}:${crypto.randomUUID()}`;
      const run = this.startRun({
        scriptId: home.script.id, n: home.version.n, contentHash: home.version.contentHash, projectId: input.projectId, workspaceId: input.projectId,
        attemptId, principalId: home.version.decidedBy ?? home.version.submittedBy, machineId: input.machineId, inputs: {},
      }, now);
      return { run, attemptId };
    });
  }

  /** Ends a run `startHomeRun` recorded for `machineId`, with what it made; null when it already ended. */
  endHomeRun(input: { readonly runId: string; readonly projectId: string; readonly machineId: string; readonly exitCode: number | null; readonly result: ProjectHomeResult }, now = Date.now()): ScriptRunView | null {
    return this.storage.transactionSync(() => {
      const row = this.storage.sql.exec<RunRow>('SELECT * FROM approved_script_runs WHERE id = ?', input.runId).toArray()[0];
      if (row === undefined || row.project_id !== input.projectId || row.machine_id !== input.machineId || !row.attempt_id.startsWith(`${PROJECT_HOME_SCRIPT}:`)) throw new Error('This machine has no such project home run');
      const ended = this.endRun(input.runId, input.exitCode, now);
      if (ended !== null) this.storage.sql.exec('INSERT INTO project_home_results(run_id, result_json) VALUES (?, ?)', input.runId, JSON.stringify(input.result));
      return ended;
    });
  }

  /** Which of `runIds` GitSpace ran for a project home, each with what it made (null until its machine reported it). */
  homeResults(runIds: readonly string[]): Record<string, ProjectHomeResult | null> {
    return Object.fromEntries(this.storage.sql.exec<{ id: string; result_json: string | null }>(
      'SELECT id, result_json FROM approved_script_runs LEFT JOIN project_home_results ON run_id = id WHERE id IN (SELECT value FROM json_each(?)) AND attempt_id LIKE ?', JSON.stringify(runIds), `${PROJECT_HOME_SCRIPT}:%`,
    ).toArray().map((row) => [row.id, row.result_json === null ? null : ProjectHomeResultSchema.parse(JSON.parse(row.result_json))]));
  }

  /** Holds run `runId`, recorded but not yet sent, in `waiting-sponsor` (TEAMS-DESIGN §10, Q-B11): it waits for a bot's
   * sponsor to approve its secrets, and starts only when the agent runs it again with its id (`resumeRun`). */
  holdRun(runId: string): void {
    this.storage.sql.exec("UPDATE approved_script_runs SET state = 'waiting-sponsor' WHERE id = ? AND state = 'running'", runId);
  }

  /** Refuses run `runId` before it started: its sponsor denied a secret it needs, or didn't answer within the hour. */
  refuseRun(runId: string, now = Date.now()): void {
    this.storage.sql.exec("UPDATE approved_script_runs SET state = 'refused', ended_at = ? WHERE id = ? AND state IN ('running', 'waiting-sponsor')", now, runId);
  }

  /** Run `runId` as it waits for a sponsor: run `name`, as `principalId`, in this project's `workspaceId`. Throws
   * naming why when it is another's, elsewhere, or not waiting. */
  waitingRun(input: { readonly runId: string; readonly name: string; readonly projectId: string; readonly workspaceId: string; readonly principalId: string | null }): ScriptRunView {
    const run = this.storage.sql.exec<RunRow>('SELECT * FROM approved_script_runs WHERE id = ?', input.runId).toArray()[0];
    if (run === undefined || run.project_id !== input.projectId || run.workspace_id !== input.workspaceId || run.principal_id !== (input.principalId ?? '')) throw new Error(`No run ${input.runId} of yours in this workspace`);
    const script = this.requireScript(run.script_id);
    if (script.name !== input.name) throw new Error(`Run ${input.runId} is ${script.name}’s, not ${input.name}’s`);
    if (run.state !== 'waiting-sponsor') throw new Error(`${script.name}’s run ${run.id} is ${run.state}: run ${script.name} again without runId`);
    return this.runView(run);
  }

  /** Run `runId`, or null. */
  run(runId: string): ScriptRunView | null {
    const row = this.storage.sql.exec<RunRow>('SELECT * FROM approved_script_runs WHERE id = ?', runId).toArray()[0];
    return row === undefined ? null : this.runView(row);
  }

  /** Starts waiting run `runId`, sent now as `attemptId` to `machineId`. */
  resumeRun(input: { readonly runId: string; readonly attemptId: string; readonly machineId: string }): ScriptRunView {
    const row = this.storage.sql.exec<RunRow>("UPDATE approved_script_runs SET state = 'running', attempt_id = ?, machine_id = ? WHERE id = ? AND state = 'waiting-sponsor' RETURNING *",
      input.attemptId, input.machineId, input.runId).toArray()[0];
    if (row === undefined) throw new Error(`Run ${input.runId} isn’t waiting for its sponsor`);
    return this.runView(row);
  }

  /** Step `step` of run `runId` asks prompt `name` (approvals map §4h.3): the run was sent as `attemptId` to this
   * project's workspace and is running or paused, and its version declares `name`. Records the step open with its
   * secure-input request and the machine's `token`, and pauses the run. Asked again (a retry), the step already
   * recorded is answered. Throws naming what fails. */
  askPrompt(input: { readonly runId: string; readonly attemptId: string; readonly projectId: string; readonly workspaceId: string; readonly step: number; readonly name: string; readonly requestId: string; readonly token: string }, now = Date.now()): ScriptPromptRecord {
    return this.storage.transactionSync(() => {
      const run = this.storage.sql.exec<RunRow>('SELECT * FROM approved_script_runs WHERE id = ?', input.runId).toArray()[0];
      if (run === undefined || run.attempt_id !== input.attemptId || run.project_id !== input.projectId || run.workspace_id !== input.workspaceId) throw new Error('This command was not sent as that approved script run');
      const script = this.requireScript(run.script_id);
      if (run.state !== 'running' && run.state !== 'paused') throw new Error(`${script.name}’s run ${run.id} is ${run.state}`);
      const manifest = ScriptManifestSchema.parse(JSON.parse(this.requireVersion(script, run.n).manifest_json));
      if (!manifest.prompts.some((prompt) => prompt.name === input.name)) throw new Error(`${input.name} is not a prompt ${script.name} v${run.n} declares`);
      this.storage.sql.exec(`
        INSERT INTO approved_script_prompts(run_id, step, name, state, token, request_id, asked_at) VALUES (?, ?, ?, 'open', ?, ?, ?)
        ON CONFLICT(run_id, step) DO NOTHING
      `, input.runId, input.step, input.name, input.token, input.requestId, now);
      this.storage.sql.exec("UPDATE approved_script_runs SET state = 'paused' WHERE id = ? AND state = 'running'", input.runId);
      const record = this.prompt(input.runId, input.step);
      if (record === null || record.prompt.name !== input.name) throw new Error(`Step ${input.step} of run ${input.runId} already asked another prompt`);
      return record;
    });
  }

  /** Step `step` of run `runId`, or null when it asked nothing. */
  prompt(runId: string, step: number): ScriptPromptRecord | null {
    const row = this.storage.sql.exec<PromptRow>('SELECT * FROM approved_script_prompts WHERE run_id = ? AND step = ?', runId, step).toArray()[0];
    if (row === undefined) return null;
    const run = this.storage.sql.exec<RunRow>('SELECT * FROM approved_script_runs WHERE id = ?', runId).one();
    const script = this.requireScript(run.script_id);
    const prompt = ScriptManifestSchema.parse(JSON.parse(this.requireVersion(script, run.n).manifest_json)).prompts.find((entry) => entry.name === row.name);
    if (prompt === undefined) throw new Error(`${row.name} is not a prompt ${script.name} v${run.n} declares`);
    return {
      run: this.runView(run), script: script.name, step: row.step, prompt, requestId: row.request_id, token: row.token,
      state: z.enum(SCRIPT_PROMPT_STATES).parse(row.state), askedAt: row.asked_at, answeredBy: row.answered_by, reason: row.reason,
    };
  }

  /** Settles open step `step` of run `runId`: `answered` (by `by`) or `done` resumes the run unless another step is
   * open; `declined` (by `by`, with `reason`) and `expired` leave it paused until its machine reports it ended. The
   * step settled, or null when it was not open. */
  settlePrompt(input: { readonly runId: string; readonly step: number; readonly state: 'answered' | 'done' | 'declined' | 'expired'; readonly by: string | null; readonly reason: string | null }, now = Date.now()): ScriptPromptRecord | null {
    return this.storage.transactionSync(() => {
      const settled = this.storage.sql.exec("UPDATE approved_script_prompts SET state = ?, answered_by = ?, answered_at = ?, reason = ? WHERE run_id = ? AND step = ? AND state = 'open'",
        input.state, input.by, now, input.reason, input.runId, input.step).rowsWritten === 1;
      if (!settled) return null;
      if ((input.state === 'answered' || input.state === 'done') && this.storage.sql.exec("SELECT 1 FROM approved_script_prompts WHERE run_id = ? AND state = 'open'", input.runId).toArray().length === 0) {
        this.storage.sql.exec("UPDATE approved_script_runs SET state = 'running' WHERE id = ? AND state = 'paused'", input.runId);
      }
      return this.prompt(input.runId, input.step);
    });
  }

  /** Closes run `runId`'s open steps as `ended` (the run ended first); the steps closed. */
  closePrompts(runId: string, now = Date.now()): ScriptPromptRecord[] {
    const steps = this.storage.sql.exec<{ step: number }>("UPDATE approved_script_prompts SET state = 'ended', answered_at = ? WHERE run_id = ? AND state = 'open' RETURNING step", now, runId).toArray();
    return steps.flatMap(({ step }) => this.prompt(runId, step) ?? []);
  }

  /** A script's runs in `projects` (every project's when null), newest first, at most `limit`. */
  runs(scriptId: string, limit: number, projects: readonly string[] | null): ScriptRunView[] {
    const rows = projects === null
      ? this.storage.sql.exec<RunRow>('SELECT * FROM approved_script_runs WHERE script_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?', scriptId, limit).toArray()
      : this.storage.sql.exec<RunRow>(`SELECT * FROM approved_script_runs WHERE script_id = ? AND project_id IN (SELECT value FROM json_each(?)) ORDER BY started_at DESC, rowid DESC LIMIT ?`,
        scriptId, JSON.stringify(projects), limit).toArray();
    return rows.map((row) => this.runView(row));
  }

  /** The version run `runId` may still use, read when its machine pulls its secrets (approvals map §4f.3): the run was
   * sent as `attemptId` to this project's workspace and is running; its script isn't revoked and its version is still
   * approved with the content hash the run was sent; a personal script is `principalId`'s own while they hold the
   * workspace (Q-V2), a project script this project's (Q-V11). Throws naming the first that fails. */
  runVersion(input: { readonly runId: string; readonly attemptId: string; readonly projectId: string; readonly workspaceId: string; readonly principalId: string | null; readonly holding: boolean }): { readonly name: string; readonly n: number; readonly secrets: readonly string[] } {
    const run = this.storage.sql.exec<RunRow>('SELECT * FROM approved_script_runs WHERE id = ?', input.runId).toArray()[0];
    if (run === undefined || run.attempt_id !== input.attemptId || run.project_id !== input.projectId || run.workspace_id !== input.workspaceId) throw new Error('This command was not sent as that approved script run');
    const script = this.requireScript(run.script_id);
    if (run.state !== 'running') throw new Error(`${script.name}’s run ${run.id} is ${run.state}`);
    if (script.revoked_at !== null) throw new Error(`${script.name} was revoked${script.revoke_reason === null ? '' : `: ${script.revoke_reason}`}`);
    const version = this.requireVersion(script, run.n);
    if (version.state !== 'approved') throw new Error(`${script.name} v${version.n} is ${version.state}, not approved`);
    if (version.content_hash !== run.content_hash) throw new Error(`${script.name} v${version.n} changed since the run was sent`);
    if (script.scope === 'personal' && (script.scope_id !== input.principalId || !input.holding)) throw new Error(`${script.name} is a personal script: it runs only for its owner, while they hold the workspace`);
    if (script.scope === 'project' && script.scope_id !== run.project_id) throw new Error(`${script.name} is another project’s script`);
    return { name: script.name, n: version.n, secrets: ScriptManifestSchema.parse(JSON.parse(version.manifest_json)).secrets };
  }

  /** Saves a submitted version as pending in its requested scope's script (a personal one is the submitter's own):
   * a version still pending is replaced in place, otherwise it is the next. A version equal to an approved one is not
   * saved: the answer names it. A revoked script of that name takes it as a new version. */
  submit(input: ScriptSubmission, now = Date.now()): { readonly scriptId: string; readonly n: number; readonly state: 'pending' | 'approved' } {
    const scopeId = input.scope === 'team' ? '' : input.scope === 'project' ? input.projectId : input.submittedBy;
    return this.storage.transactionSync(() => {
      const existing = this.storage.sql.exec<ScriptRow>('SELECT * FROM approved_scripts WHERE scope = ? AND scope_id = ? AND name = ?', input.scope, scopeId, input.name).toArray()[0];
      const scriptId = existing?.id ?? crypto.randomUUID();
      if (existing === undefined) {
        this.storage.sql.exec('INSERT INTO approved_scripts(id, name, description, scope, scope_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          scriptId, input.name, input.description, input.scope, scopeId, input.submittedBy, now);
      } else {
        const same = this.versionRows(scriptId).find((row) => row.state === 'approved' && row.version_hash === input.versionHash);
        if (same !== undefined) return { scriptId, n: same.n, state: 'approved' };
        this.storage.sql.exec('UPDATE approved_scripts SET description = ?, revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL WHERE id = ?', input.description, scriptId);
      }
      const newest = this.versionRows(scriptId)[0];
      const n = newest?.state === 'pending' ? newest.n : (newest?.n ?? 0) + 1;
      this.storage.sql.exec('DELETE FROM approved_script_versions WHERE script_id = ? AND n = ?', scriptId, n);
      this.storage.sql.exec(`
        INSERT INTO approved_script_versions(script_id, n, content_hash, version_hash, body, manifest_json, state, requested_scope, submitted_by,
          submitted_via, project_id, workspace_id, conversation_id, submitted_at, files_saved_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)
      `, scriptId, n, input.contentHash, input.versionHash, input.body, JSON.stringify(input.manifest), input.scope, input.submittedBy,
      input.submittedVia, input.projectId, input.workspaceId, input.conversationId, now, input.files === null ? null : now);
      this.keepFiles(scriptId, n, input.files ?? []);
      return { scriptId, n, state: 'pending' };
    });
  }

  /** Approves version `n` for `scope` in one transaction: it must still be pending (or approved, to promote it) with the
   * hash the decider reviewed, their role must decide that scope, and they must be able to use every secret it needs
   * (`secretRefusal`). Where it lands: its own script while the scope is unchanged, or while no version was ever
   * approved (the first approver picks the scope); else a wider scope's script of the same name, a promotion that keeps
   * the old one, closing the version there when it was pending (Q-V5). `revokeOld` revokes the earlier approved
   * versions of the script it lands in. */
  approve(input: ScriptDecision & {
    readonly versionHash: string;
    readonly revokeOld: boolean;
    readonly confirmedWith: string | null;
    readonly secretRefusal: ScriptSecretRefusal;
  }, now = Date.now()): { readonly script: ApprovedScriptView; readonly n: number; readonly revokedOld: readonly number[] } {
    return this.storage.transactionSync(() => {
      const { script, version } = this.decidable(input);
      if (version.version_hash !== input.versionHash) throw new Error(`${script.name} v${version.n} changed since it was reviewed: review it again`);
      if (version.state !== 'pending' && version.state !== 'approved') throw new Error(`${script.name} v${version.n} is ${version.state}, not waiting for approval`);
      const refused = scopeRoleRefusal(input.decider, input.scope, input.projectName)
        ?? input.secretRefusal(secretUse(version))
        ?? this.unreadRefusal(script, version, input.decider.principalId);
      if (refused !== null) throw new Error(refused);
      const scopeId = input.scope === 'team' ? '' : input.scope === 'project' ? version.project_id : input.decider.personalFor ?? '';
      const current = this.viewOf(script);
      const sameScope = script.scope === input.scope && script.scope_id === scopeId;
      if (sameScope && version.state === 'approved') throw new Error(`${script.name} v${version.n} is already approved ${this.phrase(script, input.projectName)}`);
      const fixed = current.versions.some((entry) => entry.state === 'approved' || entry.state === 'revoked');
      const other = sameScope ? undefined : this.storage.sql.exec<ScriptRow>('SELECT * FROM approved_scripts WHERE scope = ? AND scope_id = ? AND name = ?', input.scope, scopeId, script.name).toArray()[0];
      let target = script;
      let n = version.n;
      if (!sameScope && !fixed && other === undefined) {
        this.storage.sql.exec('UPDATE approved_scripts SET scope = ?, scope_id = ? WHERE id = ?', input.scope, scopeId, script.id);
        target = { ...script, scope: input.scope, scope_id: scopeId };
      } else if (!sameScope) {
        if (fixed && !widerScope(input.scope, scopeSchema.parse(script.scope))) {
          throw new Error(scopeChangeRefusal(scriptOfView(current), scopeOfView({ scope: input.scope, scopeId })) ?? `${script.name} can’t move there`);
        }
        target = other ?? this.insertScript({ name: script.name, description: script.description, scope: input.scope, scopeId, createdBy: input.decider.principalId, now });
        n = (this.versionRows(target.id)[0]?.n ?? 0) + 1;
        this.storage.sql.exec(`
          INSERT INTO approved_script_versions(script_id, n, content_hash, version_hash, body, manifest_json, state, requested_scope, submitted_by,
            submitted_via, project_id, workspace_id, conversation_id, submitted_at, forwarded_to_json, files_saved_at)
          SELECT ?, ?, content_hash, version_hash, body, manifest_json, 'pending', ?, submitted_by, submitted_via, project_id, workspace_id,
            conversation_id, submitted_at, forwarded_to_json, files_saved_at FROM approved_script_versions WHERE script_id = ? AND n = ?
        `, target.id, n, input.scope, script.id, version.n);
        this.storage.sql.exec('INSERT OR REPLACE INTO approved_script_files(script_id, n, path, hash, bytes) SELECT ?, ?, path, hash, bytes FROM approved_script_files WHERE script_id = ? AND n = ?', target.id, n, script.id, version.n);
        if (version.state === 'pending') {
          this.storage.sql.exec("UPDATE approved_script_versions SET state = 'declined', decided_by = ?, decided_at = ?, note = ? WHERE script_id = ? AND n = ?",
            input.decider.principalId, now, `Approved ${this.phrase(target, input.projectName)} instead, as v${n}`, script.id, version.n);
        }
        this.storage.sql.exec('UPDATE approved_scripts SET revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL WHERE id = ?', target.id);
      }
      this.storage.sql.exec("UPDATE approved_script_versions SET state = 'approved', decided_by = ?, decided_at = ?, note = NULL, confirmed_with = ? WHERE script_id = ? AND n = ?",
        input.decider.principalId, now, input.confirmedWith, target.id, n);
      const revokedOld = input.revokeOld
        ? this.storage.sql.exec<{ n: number }>("UPDATE approved_script_versions SET state = 'revoked', decided_by = ?, decided_at = ? WHERE script_id = ? AND state = 'approved' AND n < ? RETURNING n",
          input.decider.principalId, now, target.id, n).toArray().map((row) => row.n).sort((a, b) => a - b)
        : [];
      return { script: this.viewOf(this.requireScript(target.id)), n, revokedOld };
    });
  }

  /** Declines a pending version with a reason, or sends it back for changes with a note; the decider's role must decide
   * `scope`. Neither needs the secrets. */
  close(input: ScriptDecision & { readonly state: 'declined' | 'changes'; readonly note: string }, now = Date.now()): ApprovedScriptView {
    return this.storage.transactionSync(() => {
      const { script, version } = this.decidable(input);
      if (version.state !== 'pending') throw new Error(`${script.name} v${version.n} is ${version.state}, not waiting for a decision`);
      const refused = scopeRoleRefusal(input.decider, input.scope, input.projectName);
      if (refused !== null) throw new Error(refused);
      this.storage.sql.exec('UPDATE approved_script_versions SET state = ?, decided_by = ?, decided_at = ?, note = ? WHERE script_id = ? AND n = ?',
        input.state, input.decider.principalId, now, input.note, script.id, version.n);
      return this.viewOf(this.requireScript(script.id));
    });
  }

  /** Of `candidates`, the principals who could approve version `n` for `scope`: their role decides it and every secret
   * it needs passes them. */
  approvers(input: { readonly scriptId: string; readonly n: number; readonly scope: ScriptScopeKind; readonly projectName: string; readonly candidates: readonly { readonly decider: ScriptDecider; readonly secretRefusal: ScriptSecretRefusal }[] }): string[] {
    const script = this.requireScript(input.scriptId);
    const use = secretUse(this.requireVersion(script, input.n));
    return input.candidates.filter(({ decider, secretRefusal }) => scopeRoleRefusal(decider, input.scope, input.projectName) === null
      && secretRefusal(use) === null).map(({ decider }) => decider.principalId);
  }

  /** Forwards pending version `n` to `to` for `scope` (TEAMS-DESIGN §14): by someone whose role decides that scope but
   * whom one of its secrets refuses (`secretRefusal`), or by a holder of the submitting workspace (`holds`). Everyone in
   * `to` must be among `approvers`. The version is then requested for `scope`. */
  forward(input: ScriptDecision & {
    readonly holds: boolean;
    readonly secretRefusal: ScriptSecretRefusal;
    readonly approvers: readonly string[];
    readonly to: readonly string[];
    readonly name: (principalId: string) => string;
  }, now = Date.now()): ApprovedScriptView {
    return this.storage.transactionSync(() => {
      const { script, version } = this.decidable(input);
      if (version.state !== 'pending') throw new Error(`${script.name} v${version.n} is ${version.state}, not waiting for a decision`);
      const byRole = scopeRoleRefusal(input.decider, input.scope, input.projectName) === null
        && input.secretRefusal(secretUse(version)) !== null;
      if (!input.holds && !byRole) throw new Error('Only a holder of the workspace, or someone whose role decides this scope but who can’t use one of its secrets, forwards a script');
      const phrase = scopePhrase(scopeOfView({ scope: input.scope, scopeId: input.scope === 'team' ? '' : input.scope === 'project' ? version.project_id : input.decider.personalFor ?? input.decider.principalId }), { person: input.name, project: () => input.projectName });
      const outside = input.to.find((principalId) => !input.approvers.includes(principalId));
      if (outside !== undefined) throw new Error(`${input.name(outside)} can’t approve ${script.name} v${version.n} ${phrase}`);
      const forwards = [...forwardsSchema.parse(JSON.parse(version.forwarded_to_json ?? '[]')), ...input.to.map((to) => ({ to, by: input.decider.principalId, at: new Date(now).toISOString() }))];
      this.storage.sql.exec('UPDATE approved_script_versions SET requested_scope = ?, forwarded_to_json = ? WHERE script_id = ? AND n = ?',
        input.scope, JSON.stringify(forwards), script.id, version.n);
      return this.viewOf(this.requireScript(script.id));
    });
  }

  /** Revokes version `n`, which must be approved, or the whole script: its approved versions are revoked and its
   * pending ones declined. `scope` must be the script's own; `revokeRefusal` decides who may. Running runs finish; a
   * run's secrets are checked against the version again when it pulls them. */
  revoke(input: Omit<ScriptDecision, 'n'> & { readonly n?: number; readonly sponsor: string | null; readonly owner: string; readonly reason: string | null }, now = Date.now()): { readonly script: ApprovedScriptView; readonly revoked: readonly number[] } {
    return this.storage.transactionSync(() => {
      const script = this.ownScript(input);
      if (script.revoked_at !== null) throw new Error(`${script.name} is already revoked`);
      const refused = revokeRefusal({ decider: input.decider, scope: this.scopeOf(script), sponsor: input.sponsor, owner: input.owner, projectName: input.projectName });
      if (refused !== null) throw new Error(refused);
      const by = input.decider.principalId;
      if (input.n !== undefined) {
        const version = this.requireVersion(script, input.n);
        if (version.state !== 'approved') throw new Error(`${script.name} v${version.n} is ${version.state}, not approved`);
        this.storage.sql.exec("UPDATE approved_script_versions SET state = 'revoked', decided_by = ?, decided_at = ?, note = ? WHERE script_id = ? AND n = ?", by, now, input.reason, script.id, version.n);
        return { script: this.viewOf(this.requireScript(script.id)), revoked: [version.n] };
      }
      const revoked = this.storage.sql.exec<{ n: number }>("UPDATE approved_script_versions SET state = 'revoked', decided_by = ?, decided_at = ?, note = ? WHERE script_id = ? AND state = 'approved' RETURNING n",
        by, now, input.reason, script.id).toArray().map((row) => row.n).sort((a, b) => a - b);
      this.storage.sql.exec("UPDATE approved_script_versions SET state = 'declined', decided_by = ?, decided_at = ?, note = ? WHERE script_id = ? AND state = 'pending'",
        by, now, `Revoked with the script${input.reason === null ? '' : `: ${input.reason}`}`, script.id);
      this.storage.sql.exec('UPDATE approved_scripts SET revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE id = ?', now, by, input.reason, script.id);
      return { script: this.viewOf(this.requireScript(script.id)), revoked };
    });
  }

  /** A person's edit of the newest version's body, its hashes computed against `base` (that version's number) by the
   * caller: a pending newest version is replaced in place, else the edit is the next version, pending; the manifest
   * stays. An edit equal to an approved version is refused, naming it. `scope` must be the script's own;
   * `revokeRefusal` decides who may. */
  edit(input: Omit<ScriptDecision, 'n'> & {
    readonly base: number;
    readonly body: string;
    readonly contentHash: string;
    readonly versionHash: string;
    readonly sponsor: string | null;
    readonly owner: string;
  }, now = Date.now()): { readonly script: ApprovedScriptView; readonly n: number } {
    return this.storage.transactionSync(() => {
      const script = this.ownScript(input);
      if (script.revoked_at !== null) throw new Error(`${script.name} is revoked: submit it again instead`);
      const refused = revokeRefusal({ decider: input.decider, scope: this.scopeOf(script), sponsor: input.sponsor, owner: input.owner, projectName: input.projectName });
      if (refused !== null) throw new Error(refused);
      const versions = this.versionRows(script.id);
      const newest = versions[0];
      if (newest === undefined || newest.n !== input.base) throw new Error(`${script.name} has a newer version since it was opened: open it again`);
      const same = versions.find((row) => row.state === 'approved' && row.version_hash === input.versionHash);
      if (same !== undefined) throw new Error(`${script.name} is already approved as v${same.n}`);
      const n = newest.state === 'pending' ? newest.n : newest.n + 1;
      this.storage.sql.exec(`
        INSERT OR REPLACE INTO approved_script_versions(script_id, n, content_hash, version_hash, body, manifest_json, state, requested_scope, submitted_by,
          submitted_via, project_id, workspace_id, conversation_id, submitted_at, files_saved_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL, ?, ?, ?, ?, ?)
      `, script.id, n, input.contentHash, input.versionHash, input.body, newest.manifest_json, script.scope, input.decider.principalId,
      newest.project_id, newest.workspace_id, newest.conversation_id, now, newest.files_saved_at);
      // It runs the files its version did: an edit that names another is refused before this.
      if (n !== newest.n) this.storage.sql.exec('INSERT OR REPLACE INTO approved_script_files(script_id, n, path, hash, bytes) SELECT script_id, ?, path, hash, bytes FROM approved_script_files WHERE script_id = ? AND n = ?', n, script.id, newest.n);
      return { script: this.viewOf(this.requireScript(script.id)), n };
    });
  }

  /** Every script in `principalId`'s own library, revoked and pending ones included, by name. */
  ownedBy(principalId: string): { id: string; name: string }[] {
    return this.storage.sql.exec<{ id: string; name: string }>("SELECT id, name FROM approved_scripts WHERE scope = 'personal' AND scope_id = ? ORDER BY name", principalId).toArray();
  }

  /** Deletes `principalId`'s own library, every version of each script and the files it ran, in the caller's transaction.
   * The records of its runs stay. Answers the ids of the scripts deleted. */
  deleteOwnedBy(principalId: string): string[] {
    const ids = this.ownedBy(principalId).map((script) => script.id);
    for (const id of ids) {
      for (const table of ['approved_script_files', 'approved_script_file_opens', 'approved_script_versions']) this.storage.sql.exec(`DELETE FROM ${table} WHERE script_id = ?`, id);
      this.storage.sql.exec('DELETE FROM approved_scripts WHERE id = ?', id);
    }
    this.dropUnusedTexts();
    return ids;
  }

  /** The files version `n` runs, by path; null for a version from before GitSpace kept them. */
  files(scriptId: string, n: number): ScriptFileRecord[] | null {
    const version = this.requireVersion(this.requireScript(scriptId), n);
    return version.files_saved_at === null ? null : this.fileRows(scriptId, n);
  }

  /** Which of the files version `n` runs `principalId` has opened, by path. */
  opened(scriptId: string, n: number, principalId: string): string[] {
    return this.storage.sql.exec<{ path: string }>(`SELECT f.path FROM approved_script_files f JOIN approved_script_file_opens o ON o.script_id = f.script_id AND o.path = f.path AND o.hash = f.hash
      WHERE f.script_id = ? AND f.n = ? AND o.principal_id = ? ORDER BY f.path`, scriptId, n, principalId).toArray().map((row) => row.path);
  }

  /** What file `path` of version `n` holds, once it is recorded that `principalId` opened it, and what the version in use
   * before it holds there (null: nothing, or it wasn't kept). */
  openFile(input: { readonly scriptId: string; readonly n: number; readonly path: string; readonly principalId: string }, now = Date.now()): { readonly path: string; readonly hash: string; readonly text: string; readonly before: string | null } {
    return this.storage.transactionSync(() => {
      const script = this.requireScript(input.scriptId);
      const version = this.requireVersion(script, input.n);
      const file = this.fileRows(script.id, version.n).find((entry) => entry.path === input.path);
      if (file === undefined) throw new Error(`${script.name} v${version.n} runs no file ${input.path}`);
      this.storage.sql.exec('INSERT OR IGNORE INTO approved_script_file_opens(script_id, path, hash, principal_id, at) VALUES (?, ?, ?, ?, ?)', script.id, file.path, file.hash, input.principalId, now);
      const text = (hash: string) => this.storage.sql.exec<{ text: string }>('SELECT text FROM approved_script_file_texts WHERE hash = ?', hash).one().text;
      const inUse = this.versionRows(script.id).find((row) => row.state === 'approved' && row.n < version.n);
      const before = inUse === undefined ? undefined : this.fileRows(script.id, inUse.n).find((entry) => entry.path === file.path);
      return { path: file.path, hash: file.hash, text: text(file.hash), before: before === undefined ? null : text(before.hash) };
    });
  }

  /** Why `principalId` may not approve `version` yet: a file it runs that they haven't opened, or files nobody can. */
  private unreadRefusal(script: ScriptRow, version: VersionRow, principalId: string): string | null {
    if (version.files_saved_at === null) {
      const [file] = filesNamed(version.body, ScriptManifestSchema.parse(JSON.parse(version.manifest_json)).inputs);
      return file === undefined ? null : `${script.name} v${version.n} runs ${file}, and was submitted before GitSpace kept the files a script runs, so nobody can read it here: ask for changes, and the agent submits it again`;
    }
    const opened = new Set(this.opened(script.id, version.n, principalId));
    const unread = this.fileRows(script.id, version.n).filter((file) => !opened.has(file.path)).map((file) => file.path);
    return unread.length === 0 ? null : `Open ${unread.join(', ')} first: ${script.name} v${version.n} runs ${unread.length === 1 ? 'it' : 'them'}, and approving covers what ${unread.length === 1 ? 'it holds' : 'they hold'}`;
  }

  private fileRows(scriptId: string, n: number): ScriptFileRecord[] {
    return this.storage.sql.exec<{ path: string; hash: string; bytes: number }>('SELECT path, hash, bytes FROM approved_script_files WHERE script_id = ? AND n = ? ORDER BY path', scriptId, n).toArray();
  }

  /** Keeps `files` as those version `n` runs, in place of any it had; what no version runs any more goes. */
  private keepFiles(scriptId: string, n: number, files: readonly ScriptFileContent[]): void {
    this.storage.sql.exec('DELETE FROM approved_script_files WHERE script_id = ? AND n = ?', scriptId, n);
    for (const file of files) {
      this.storage.sql.exec('INSERT INTO approved_script_files(script_id, n, path, hash, bytes) VALUES (?, ?, ?, ?, ?)', scriptId, n, file.path, file.hash, new TextEncoder().encode(file.text).byteLength);
      this.storage.sql.exec('INSERT OR IGNORE INTO approved_script_file_texts(hash, text) VALUES (?, ?)', file.hash, file.text);
    }
    this.dropUnusedTexts();
  }

  /** What a file held goes once no version runs it. */
  private dropUnusedTexts(): void {
    this.storage.sql.exec('DELETE FROM approved_script_file_texts WHERE hash NOT IN (SELECT hash FROM approved_script_files)');
  }

  /** The script and version a decision names, once a project-scope decision names the version's own project. */
  private decidable(input: { readonly scriptId: string; readonly n: number; readonly scope: ScriptScopeKind; readonly projectId?: string }): { script: ScriptRow; version: VersionRow } {
    const script = this.requireScript(input.scriptId);
    if (script.revoked_at !== null) throw new Error(`${script.name} is revoked`);
    const version = this.requireVersion(script, input.n);
    if (input.scope === 'project' && input.projectId === undefined) throw new Error(`Name ${script.name} v${version.n}’s project (projectId ${version.project_id}) to decide it for the project`);
    if (input.scope === 'project' && input.projectId !== version.project_id) throw new Error(`${script.name} v${version.n} was submitted in another project: name that project to decide it for the project`);
    return { script, version };
  }

  /** The script a revoke or edit names, once `scope` (and a project's id) is the script's own. */
  private ownScript(input: { readonly scriptId: string; readonly scope: ScriptScopeKind; readonly projectId?: string }): ScriptRow {
    const script = this.requireScript(input.scriptId);
    if (script.scope !== input.scope || (script.scope === 'project' && input.projectId !== script.scope_id)) {
      throw new Error(`${script.name} is ${script.scope === 'team' ? 'the team’s' : script.scope === 'project' ? 'a project’s' : 'a personal'} script: name its own scope${script.scope === 'project' ? ' and project' : ''}`);
    }
    return script;
  }

  private phrase(script: Pick<ScriptRow, 'scope' | 'scope_id'>, projectName: string): string {
    return scopePhrase(this.scopeOf(script), { person: (principalId) => principalId, project: () => projectName });
  }
  private scopeOf(script: Pick<ScriptRow, 'scope' | 'scope_id'>): ScriptScope {
    return scopeOfView({ scope: scopeSchema.parse(script.scope), scopeId: script.scope_id });
  }

  private insertScript(input: { name: string; description: string; scope: ScriptScopeKind; scopeId: string; createdBy: string; now: number }): ScriptRow {
    return this.storage.sql.exec<ScriptRow>('INSERT INTO approved_scripts(id, name, description, scope, scope_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *',
      crypto.randomUUID(), input.name, input.description, input.scope, input.scopeId, input.createdBy, input.now).one();
  }

  private scriptRow(scriptId: string): ScriptRow | undefined {
    return this.storage.sql.exec<ScriptRow>('SELECT * FROM approved_scripts WHERE id = ?', scriptId).toArray()[0];
  }

  private requireScript(scriptId: string): ScriptRow {
    const row = this.scriptRow(scriptId);
    if (row === undefined) throw new Error('No approved script has that id');
    return row;
  }

  private requireVersion(script: ScriptRow, n: number): VersionRow {
    const row = this.storage.sql.exec<VersionRow>('SELECT * FROM approved_script_versions WHERE script_id = ? AND n = ?', script.id, n).toArray()[0];
    if (row === undefined) throw new Error(`${script.name} has no v${n}`);
    return row;
  }

  /** A script's versions, newest first. */
  private versionRows(scriptId: string): VersionRow[] {
    return this.storage.sql.exec<VersionRow>('SELECT * FROM approved_script_versions WHERE script_id = ? ORDER BY n DESC', scriptId).toArray();
  }

  private runView(row: RunRow): ScriptRunView {
    return ScriptRunViewSchema.parse({
      runId: row.id, scriptId: row.script_id, n: row.n, contentHash: row.content_hash, projectId: row.project_id, workspaceId: row.workspace_id,
      principalId: row.principal_id, machineId: row.machine_id, inputs: JSON.parse(row.inputs_json), state: z.enum(SCRIPT_RUN_STATES).parse(row.state),
      exitCode: row.exit_code, startedAt: new Date(row.started_at).toISOString(), endedAt: iso(row.ended_at),
    });
  }

  private viewOf(row: ScriptRow): ApprovedScriptView {
    return ApprovedScriptViewSchema.parse({
      id: row.id, name: row.name, description: row.description, scope: scopeSchema.parse(row.scope), scopeId: row.scope_id, createdBy: row.created_by,
      createdAt: new Date(row.created_at).toISOString(), revokedAt: iso(row.revoked_at), revokedBy: row.revoked_by, revokeReason: row.revoke_reason,
      versions: this.versionRows(row.id).map((version): ScriptVersionView => ({
        n: version.n, state: stateSchema.parse(version.state), contentHash: version.content_hash, versionHash: version.version_hash, body: version.body,
        manifest: ScriptManifestSchema.parse(JSON.parse(version.manifest_json)), requestedScope: scopeSchema.parse(version.requested_scope),
        submittedBy: version.submitted_by, submittedVia: version.submitted_via, projectId: version.project_id, workspaceId: version.workspace_id,
        conversationId: version.conversation_id, submittedAt: new Date(version.submitted_at).toISOString(),
        forwardedTo: forwardsSchema.parse(JSON.parse(version.forwarded_to_json ?? '[]')), decidedBy: version.decided_by, decidedAt: iso(version.decided_at), note: version.note,
      })),
    });
  }
}
