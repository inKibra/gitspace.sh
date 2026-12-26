// Project homes on this machine (#172): each project's new workspaces start with a copy of one home folder, so their first
// install finds what an earlier one downloaded. GitSpace alone fills it, by running the project's approved
// `project-home` script on the base branch in a sandbox no workspace shares. What that leaves in its home folder is
// copied, cleared of secrets and becomes the project's home; a run that fails changes nothing.
//
// Under `project-homes/<project>`: `versions/<run>` never changes once it is there and only the one `state.json` names is
// used; `ready/<run>.<time>.<random>` is a whole copy waiting for the next workspace, which takes it by moving it;
// `making` and `runs` hold what isn't finished. Each is made in `making` and renamed, so a name outside it is whole.
// A machine that sandboxes no commands gives workspaces no home folders of their own, and does none of this.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, statfs, writeFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { scriptContentHash } from '@gitspace/protocol/approved-scripts';
import { PROJECT_HOME_LEFT_OUT_MAX, PROJECT_HOME_SCRIPT, ProjectHomeCommitsSchema, type ProjectHomeFinishInput, type ProjectHomeRepository, type ProjectHomeResult, type ProjectHomeRun, type ProjectHomeScript, type ProjectHomeStart, type ProjectHomeStartInput } from '@gitspace/protocol/project-home';
import { redactKnown } from '@gitspace/protocol/redact';
import { checkoutRootOf } from '@gitspace/protocol/workspace-repositories';
import type { EnvironmentRevisionTerminal } from '@gitspace/protocol/environment-revisions';
import { sanitizeLifecycleOutput } from '@gitspace/protocol-environment';
import type { RuntimeWorkspaceHome } from '@gitspace/protocol-runtime';
import { checkoutTerminalEnvironment, machinePlatformEnvironment, workspaceTempDir } from '@gitspace/runtime-machine';
import { CommandSandbox, commandSandbox, ContainedFiles, hardenedGitEnvironment, inheritedCommandEnvironment } from '@gitspace/supervisor';
import { ArtifactsGitRemote } from './artifacts-git-remote.js';
import { killPathsProcesses } from './checkout-gc.js';
import { coalesced } from './coalesced.js';
import { homeFolders } from './command-sandbox.js';
import { atomicJson } from './machine-update.js';
import { clonesFiles, copyCommand, copyFolder, flushFolder, moveInto, removeFolder, removeOwn, SHORTEST_SECRET, takeOutPrivate } from './project-home-files.js';

const GIB = 1024 ** 3;
export const PROJECT_HOME_LIMITS = {
  /** How long after its attach began a workspace's first command may still wait for the copy; then it starts empty. */
  waitMs: 20_000,
  /** The least time between two runs of the same script. */
  everyMs: 24 * 60 * 60_000,
  /** The least time after one that failed. */
  retryMs: 60 * 60_000,
  runMs: 30 * 60_000,
  /** A project no workspace was opened in here for this long loses its home. */
  unusedMs: 30 * 24 * 60 * 60_000,
};
/** Free space project homes leave alone: a tenth of the disk, at most 20 GB. */
const reserve = (total: number) => Math.min(total / 10, 20 * GIB);

const StateSchema = z.object({
  projectId: z.string().min(1),
  /** The project home new workspaces get a copy of. */
  current: z.object({ runId: z.string().min(1), madeAt: z.iso.datetime(), bytes: z.number() }).nullable(),
  /** The last run, `at` when it began or was last found not to be due. */
  last: z.object({ contentHash: z.string(), commits: ProjectHomeCommitsSchema, at: z.number(), ok: z.boolean() }).nullable(),
  /** When a workspace of the project was last opened here. */
  usedAt: z.number(),
});
type State = z.infer<typeof StateSchema>;
/** What a workspace's own home folder started with, kept beside it. `choosing`: not decided. `moving`: the copy in
 * `arriving` is being moved into it, and is finished after a restart. */
const HomeRecordSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('choosing') }),
  z.object({ state: z.literal('moving'), madeAt: z.iso.datetime() }),
  z.object({ state: z.literal('copied'), madeAt: z.iso.datetime() }),
  z.object({ state: z.literal('own') }),
]);
const WorkspaceHomeSchema = z.object({ workspaceId: z.string().min(1), home: HomeRecordSchema });

export interface ProjectHomesOptions {
  readonly environmentRoot: string;
  readonly cloud: {
    projectHomeScript(projectId: string): Promise<ProjectHomeScript | null>;
    startProjectHome(input: ProjectHomeStartInput): Promise<ProjectHomeStart>;
    finishProjectHome(input: ProjectHomeFinishInput): Promise<void>;
  };
  /** Every checkout this machine keeps, closed ones included, and whether it is in use. */
  readonly checkouts: () => readonly { readonly projectId: string; readonly workspaceId: string; readonly open: boolean }[];
  readonly environmentRevision: (projectId: string) => Promise<EnvironmentRevisionTerminal | null>;
  /** Fetches a repository's base branch into the empty one at `root`, and answers its commit. */
  readonly fetchBase?: (projectId: string, repository: ProjectHomeRepository, root: string, signal: AbortSignal) => Promise<string>;
  readonly limits?: Partial<typeof PROJECT_HOME_LIMITS>;
  /** The disk the homes are on, in bytes. */
  readonly disk?: () => Promise<{ readonly free: number; readonly total: number }>;
  readonly now?: () => number;
}

/** Until every repository of the run is fetched, only GitSpace wrote in `root`, so its own git works there. */
async function fetchBase(projectId: string, repository: ProjectHomeRepository, root: string, signal: AbortSignal): Promise<string> {
  const { remote, plaintext, expiresAt } = repository;
  return new ArtifactsGitRemote({ credentials: async () => ({ remote, plaintext, expiresAt }) })
    .fetchTip({ binding: { projectId, repository: repository.repoId }, repositoryPath: root, own: true, ref: repository.ref, watch: { signal } });
}

const names = (folder: string): Promise<string[]> => readdir(folder).catch(() => []);
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const failed = (projectId: string) => (error: unknown): void => console.error('[gitspace-project-home]', projectId, message(error));

/** What a workspace starts with: `settle` waits for the copy as long as it may be waited for (telling `waiting` when it
 * does), and nothing changes the workspace's home folder after it answers. Null: the project has no home here, which is
 * no fault. */
export interface OpeningHome { settle(waiting?: () => void): Promise<RuntimeWorkspaceHome | null> }

export class ProjectHomes {
  private readonly limits: typeof PROJECT_HOME_LIMITS;
  private readonly now: () => number;
  private readonly folders: { projects: string; workspaces: string };
  private readonly states = new Map<string, State>();
  private readonly writes = new Map<string, Promise<void>>();
  /** Whole copies waiting for a workspace, by project. */
  private readonly ready = new Map<string, { runId: string; path: string }[]>();
  /** Copies being made, by project: one serves whoever waits. */
  private readonly making = new Map<string, Promise<'made' | 'none' | 'disk'>>();
  private readonly keeping = new Map<string, () => Promise<void>>();
  /** Everything that reads or deletes a version, one at a time: none is deleted while it is copied. */
  private files: Promise<unknown> = Promise.resolve();
  /** Runs, one at a time. */
  private runs: Promise<unknown> = Promise.resolve();
  private readonly opening = new Set<string>();
  private readonly stopping = new AbortController();
  private readonly started = Promise.withResolvers<void>();

  constructor(private readonly options: ProjectHomesOptions) {
    this.limits = { ...PROJECT_HOME_LIMITS, ...options.limits };
    this.now = options.now ?? Date.now;
    this.folders = homeFolders(options.environmentRoot);
  }

  private folder(projectId: string): string { return join(this.folders.projects, createHash('sha256').update(projectId).digest('hex').slice(0, 12)); }
  private version(projectId: string, runId: string): string { return join(this.folder(projectId), 'versions', runId); }

  /** Reads what earlier processes left, before any copy is given out: what they didn't finish goes, and so do copies a
   * power cut may have damaged, homes of projects unused for long, and own homes of workspaces no longer here. */
  async start(): Promise<void> {
    try {
      const sandbox = commandSandbox();
      const booted = Date.now() - uptime() * 1_000;
      for (const name of await names(this.folders.projects)) {
        const folder = join(this.folders.projects, name);
        const state = await readFile(join(folder, 'state.json'), 'utf8').then(text => StateSchema.parse(JSON.parse(text)), () => null);
        for (const run of await names(join(folder, 'runs'))) await this.clearRun(folder, run);
        await removeOwn(join(folder, 'making'));
        if (state === null) { await removeOwn(folder); continue; }
        this.states.set(state.projectId, state);
        if (this.now() - state.usedAt > this.limits.unusedMs && !this.inUse(state.projectId)) state.current = null;
        for (const run of await names(join(folder, 'versions'))) if (run !== state.current?.runId) await removeOwn(join(folder, 'versions', run));
        if (state.current !== null && !existsSync(this.version(state.projectId, state.current.runId))) state.current = null;
        for (const copy of await names(join(folder, 'ready'))) {
          const [runId = '', at = ''] = copy.split('.');
          const path = join(folder, 'ready', copy);
          if (runId === state.current?.runId && Number(at) > booted) this.ready.set(state.projectId, [...this.ready.get(state.projectId) ?? [], { runId, path }]);
          else await removeOwn(path);
        }
        await this.save(state.projectId, {});
      }
      const kept = new Set([...this.options.checkouts().map(({ workspaceId }) => workspaceId), ...this.opening]);
      for (const name of await names(this.folders.workspaces)) {
        const home = await this.workspaceHome(join(this.folders.workspaces, name));
        if (home !== null && !kept.has(home.workspaceId) && sandbox?.privateFolder(home.workspaceId) === join(this.folders.workspaces, name)) await removeFolder(join(this.folders.workspaces, name));
      }
      await this.serial(() => this.room(0, null));
    } finally { this.started.resolve(); }
  }

  /** Ends what is under way, for the next process to make again. */
  async stop(): Promise<void> {
    this.stopping.abort(new Error('the machine stopped while it ran'));
    this.started.resolve();
    await Promise.allSettled([this.files, this.runs]);
    await Promise.allSettled(this.writes.values());
  }

  /** A workspace of the project is being opened here: starts getting it a copy of the project's home. Called before
   * anything uses the workspace's home folder; one it already has is left as it is. */
  open(projectId: string, workspaceId: string): OpeningHome {
    const sandbox = commandSandbox();
    if (!sandbox?.applies) return { settle: async () => null };
    const folder = sandbox.privateFolder(workspaceId);
    const used = existsSync(join(folder, 'home'));
    const deadline = this.now() + this.limits.waitMs;
    const late = new AbortController();
    let moving = false;
    let decided = false;
    this.opening.add(workspaceId);
    const choosing = (async (): Promise<RuntimeWorkspaceHome | null> => {
      const known = (await this.workspaceHome(folder))?.home ?? null;
      const record = (home: z.infer<typeof HomeRecordSchema>) => atomicJson(join(folder, 'home.json'), { workspaceId, home });
      if (known?.state === 'copied') return { state: 'copied', madeAt: known.madeAt };
      if (known?.state === 'own' || (known === null && used)) return null;
      await mkdir(join(folder, 'home'), { recursive: true, mode: 0o700 });
      // Beside the home folder, where no other workspace is given it once this one has begun to empty it.
      const arriving = join(folder, 'arriving');
      const move = async (madeAt: string): Promise<RuntimeWorkspaceHome> => {
        await record({ state: 'moving', madeAt });
        await moveInto(arriving, join(folder, 'home'));
        await record({ state: 'copied', madeAt });
        return { state: 'copied', madeAt };
      };
      if (known?.state === 'moving') { moving = true; return move(known.madeAt); }
      await removeFolder(arriving);
      await record({ state: 'choosing' });
      const own = async (why: Extract<RuntimeWorkspaceHome, { state: 'empty' }>['why'] | null): Promise<RuntimeWorkspaceHome | null> => {
        moving = true;
        await record({ state: 'own' });
        return why === null ? null : { state: 'empty', why };
      };
      try {
        await Promise.race([this.started.promise, aborted(late.signal)]);
        // Asked each time: a script nobody approves any more gives nothing out.
        const script = await Promise.race([this.options.cloud.projectHomeScript(projectId), aborted(late.signal)]);
        if (script === null) { void this.forget(projectId).catch(failed(projectId)); return await own(null); }
        await this.save(projectId, { usedAt: this.now() });
        const copy = await this.take(projectId, late.signal);
        if (typeof copy === 'string') return await own(copy === 'none' ? null : copy);
        moving = true;
        await rename(copy.path, arriving);
        return await move(copy.madeAt);
      } catch (error) {
        // Moving is finished by the next attach, never replaced by an empty home.
        if (moving) throw error;
        const made = Boolean(this.states.get(projectId)?.current);
        if (late.signal.aborted) return own(made ? 'slow' : null);
        failed(projectId)(error);
        return own(made ? 'failed' : null);
      }
    })().finally(() => { this.opening.delete(workspaceId); decided = true; });
    void choosing.catch(() => undefined);
    return {
      settle: async waiting => {
        const timer = setTimeout(() => { if (!moving) late.abort(new Error('the copy was not ready in time')); }, Math.max(0, deadline - this.now()));
        if (!decided && this.states.get(projectId)?.current) waiting?.();
        try { return await choosing; } finally { clearTimeout(timer); }
      },
    };
  }

  /** The workspace's setup is over, or the project's script was approved or revoked: makes the project home anew when that
   * is due, and a copy for the next workspace, in the background. Does nothing for a project not in use here. */
  keep(projectId: string): Promise<void> {
    let keeping = this.keeping.get(projectId);
    if (!keeping) {
      keeping = coalesced(async () => {
        try {
          await this.started.promise;
          if (!commandSandbox()?.applies || this.stopping.signal.aborted || !this.inUse(projectId)) return;
          await this.refresh(projectId);
          await this.serial(() => this.room(0, null));
          if (this.states.get(projectId)?.current) await this.copy(projectId);
        } catch (error) { if (!this.stopping.signal.aborted) failed(projectId)(error); }
      });
      this.keeping.set(projectId, keeping);
    }
    return keeping();
  }

  private inUse(projectId: string): boolean { return this.options.checkouts().some(checkout => checkout.projectId === projectId && checkout.open); }

  private workspaceHome(folder: string) {
    return readFile(join(folder, 'home.json'), 'utf8').then(text => WorkspaceHomeSchema.parse(JSON.parse(text)), () => null);
  }

  private save(projectId: string, change: Partial<Omit<State, 'projectId'>>): Promise<void> {
    const state = { ...this.states.get(projectId) ?? { projectId, current: null, last: null, usedAt: this.now() }, ...change };
    this.states.set(projectId, state);
    const write = (this.writes.get(projectId) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      await mkdir(this.folder(projectId), { recursive: true, mode: 0o700 });
      await atomicJson(join(this.folder(projectId), 'state.json'), state);
    });
    this.writes.set(projectId, write);
    return write;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.files.catch(() => undefined).then(work);
    this.files = next.catch(() => undefined);
    return next;
  }

  /** Takes a whole copy of the project's current home, waiting for one until `signal` aborts. */
  private async take(projectId: string, signal: AbortSignal): Promise<{ path: string; madeAt: string } | 'none' | 'disk'> {
    for (;;) {
      signal.throwIfAborted();
      const current = this.states.get(projectId)?.current ?? null;
      if (current === null) return 'none';
      const copies = this.ready.get(projectId) ?? [];
      const at = copies.findIndex(copy => copy.runId === current.runId);
      const [copy] = at === -1 ? [] : copies.splice(at, 1);
      if (copy) return { path: copy.path, madeAt: current.madeAt };
      const made = await Promise.race([this.copy(projectId), aborted(signal)]);
      if (made !== 'made') return made;
    }
  }

  /** Makes a copy of the project's current home for the next workspace, unless one waits already. */
  private copy(projectId: string): Promise<'made' | 'none' | 'disk'> {
    const running = this.making.get(projectId);
    if (running) return running;
    const making = this.serial(async () => {
      const current = this.states.get(projectId)?.current ?? null;
      if (current === null) return 'none';
      if (this.ready.get(projectId)?.some(copy => copy.runId === current.runId)) return 'made';
      const from = this.version(projectId, current.runId);
      const clone = await this.clones(projectId);
      if (!await this.room(clone ? 0 : current.bytes, projectId)) return 'disk';
      const staged = await this.staged(projectId);
      await copyFolder(from, staged, clone, this.stopping.signal);
      const path = join(this.folder(projectId), 'ready', `${current.runId}.${Date.now()}.${randomUUID().slice(0, 8)}`);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await rename(staged, path);
      this.ready.set(projectId, [...this.ready.get(projectId) ?? [], { runId: current.runId, path }]);
      return 'made';
    }).finally(() => { this.making.delete(projectId); });
    this.making.set(projectId, making);
    return making;
  }

  private async staged(projectId: string): Promise<string> {
    const making = join(this.folder(projectId), 'making');
    await mkdir(making, { recursive: true, mode: 0o700 });
    return join(making, randomUUID());
  }

  private async clones(projectId: string): Promise<boolean> {
    await Promise.all([this.folder(projectId), this.folders.workspaces].map(folder => mkdir(folder, { recursive: true, mode: 0o700 })));
    return clonesFiles(this.folder(projectId), this.folders.workspaces);
  }

  /** Stops giving out what earlier runs made, and deletes it. */
  private async forget(projectId: string): Promise<void> {
    if (!this.states.get(projectId)?.current) return;
    await this.save(projectId, { current: null, last: null });
    await this.serial(() => this.clearOld(projectId));
  }

  /** Deletes the project's versions and copies its state doesn't name. */
  private async clearOld(projectId: string): Promise<void> {
    const runId = this.states.get(projectId)?.current?.runId;
    const old = (this.ready.get(projectId) ?? []).filter(copy => copy.runId !== runId);
    this.ready.set(projectId, (this.ready.get(projectId) ?? []).filter(copy => copy.runId === runId));
    for (const { path } of old) await removeOwn(path);
    for (const name of await names(join(this.folder(projectId), 'versions'))) if (name !== runId) await removeOwn(this.version(projectId, name));
  }

  private async disk(): Promise<{ free: number; total: number }> {
    if (this.options.disk) return this.options.disk();
    const { bavail, blocks, bsize } = await statfs(this.options.environmentRoot);
    return { free: bavail * bsize, total: blocks * bsize };
  }

  /** Whether `bytes` fit while the disk keeps its reserve, after deleting what can be made again as far as needed:
   * waiting copies first, then homes of projects not in use here, then the others, the longest unused first; not
   * `except`'s. Checkouts and workspaces' own homes are never touched. Runs inside `serial`. */
  private async room(bytes: number, except: string | null): Promise<boolean> {
    const enough = async () => { const { free, total } = await this.disk(); return free - bytes >= reserve(total); };
    if (await enough()) return true;
    const others = [...this.states.values()].filter(({ projectId }) => projectId !== except).sort((left, right) => left.usedAt - right.usedAt);
    for (const { projectId } of others) {
      const copies = this.ready.get(projectId)?.splice(0) ?? [];
      for (const { path } of copies) await removeOwn(path);
      if (copies.length > 0 && await enough()) return true;
    }
    const homes = others.filter(({ current }) => current !== null);
    for (const { projectId } of [...homes.filter(state => !this.inUse(state.projectId)), ...homes.filter(state => this.inUse(state.projectId))]) {
      console.warn('[gitspace-project-home]', `the disk is nearly full: deleting the home of project ${projectId}`);
      // Making it again waits as long as after any run.
      await this.save(projectId, { current: null });
      await this.clearOld(projectId);
      if (await enough()) return true;
    }
    return false;
  }

  /** Runs the project's script when one is due: at once for a newly approved version; else when the base branch moved
   * since the last run, which began at least `everyMs` ago (`retryMs` for one that failed). */
  private async refresh(projectId: string): Promise<void> {
    const script = await this.options.cloud.projectHomeScript(projectId);
    if (script === null) return this.forget(projectId);
    const due = () => {
      const last = this.states.get(projectId)?.last;
      return !last || last.contentHash !== script.contentHash || this.now() - last.at >= (last.ok ? this.limits.everyMs : this.limits.retryMs);
    };
    if (!due()) return;
    const running = this.runs.catch(() => undefined).then(async () => {
      if (this.stopping.signal.aborted || !due()) return;
      const { current = null, last = null } = this.states.get(projectId) ?? {};
      // The run's home and the version made of it are on the disk at once.
      if (!await this.serial(() => this.room((current?.bytes ?? 0) * 2, projectId))) return;
      const at = this.now();
      const start = await this.options.cloud.startProjectHome({ projectId, last: last?.ok && current ? { contentHash: last.contentHash, commits: last.commits } : null });
      switch (start.state) {
        case 'none': return this.forget(projectId);
        case 'current': if (last) await this.save(projectId, { last: { ...last, at } }); return;
        case 'refused': await this.save(projectId, { last: { contentHash: script.contentHash, commits: {}, at, ok: false } }); return;
        case 'run': return this.run(projectId, start, at);
      }
    });
    this.runs = running.catch(() => undefined);
    await running;
  }

  /** One run: a checkout of the base branch and the approved script, in a sandbox and home folder of their own. */
  private async run(projectId: string, { runId, script, secrets, repositories }: ProjectHomeRun, at: number): Promise<void> {
    const values = Object.values(secrets);
    const folder = join(this.folder(projectId), 'runs', runId);
    const checkout = join(folder, 'checkout');
    const result: ProjectHomeResult = { commits: {}, made: null, leftOut: [], leftOutMore: 0, error: null, output: '' };
    let exitCode: number | null = null;
    let staged: string | null = null;
    const ended = new AbortController();
    const signal = AbortSignal.any([this.stopping.signal, ended.signal]);
    const tooLong = setTimeout(() => ended.abort(new Error(`it ran for more than ${Math.round(this.limits.runMs / 60_000)} minutes`)), this.limits.runMs);
    const watch = setInterval(() => { void this.disk().then(({ free, total }) => { if (free < reserve(total) / 2) ended.abort(new Error('the machine’s disk was nearly full')); }, () => undefined); }, 5_000);
    try {
      const short = Object.entries(secrets).find(([, value]) => value.length < SHORTEST_SECRET);
      if (short) throw new Error(`${short[0]} has fewer than ${SHORTEST_SECRET} characters, so GitSpace couldn’t tell whether the script left it in its home folder`);
      if (await scriptContentHash(script.body) !== script.contentHash) throw new Error('its body is not the approved version’s');
      const box = this.box(runId, checkout, repositories);
      await mkdir(checkout, { recursive: true, mode: 0o700 });
      const environment = { ...inheritedCommandEnvironment(), ...await box.environment(checkout), ...machinePlatformEnvironment(), GITSPACE_PROJECT_ID: projectId, GIT_TERMINAL_PROMPT: '0' };
      const roots = repositories.map(repository => ({ repository, root: checkoutRootOf(repositories, checkout, repository.repoId) }));
      const area = new ContainedFiles(checkout);
      // Every fetch, which is given a token, comes before the first checkout: until then only GitSpace wrote here.
      for (const { repository, root } of roots) {
        await area.makeFolder(root);
        await inside(box, root, ['git', 'init', '--quiet'], environment, signal);
        result.commits[repository.repoId] = await (this.options.fetchBase ?? fetchBase)(projectId, repository, root, signal);
      }
      for (const { repository, root } of roots) {
        const git = await inside(box, root, ['git', 'checkout', '--quiet', '--detach', result.commits[repository.repoId] ?? ''], hardenedGitEnvironment({ ...environment, GIT_LFS_SKIP_SMUDGE: '1' }), signal);
        if (git.exitCode !== 0) throw new Error(`the base branch could not be checked out: ${git.output.trim().slice(-400)}`);
      }
      const file = join(await box.handoff(runWorkspace(runId)), `${PROJECT_HOME_SCRIPT}.sh`);
      await writeFile(file, script.body, { mode: 0o600 });
      const command = await checkoutTerminalEnvironment({ workspace: checkout, firstRepository: roots[0]?.root ?? checkout }, await this.options.environmentRevision(projectId), environment);
      // Files a tool doesn't mean to be private get modes that say so (`takeOutPrivate`).
      const ran = await inside(box, checkout, ['/bin/bash', '-c', 'umask 022; exec /bin/bash --noprofile --norc "$1"', PROJECT_HOME_SCRIPT, file], { ...command, ...secrets }, signal);
      result.output = sanitizeLifecycleOutput(redactKnown(ran.output, values)).slice(-16_384);
      exitCode = ran.exitCode;
      if (exitCode === 0) {
        const home = join(box.privateFolder(runWorkspace(runId)), 'home');
        staged = await this.staged(projectId);
        await mkdir(staged, { mode: 0o700 });
        // A program the script left running may still change its home folder, but can't reach the copy: a link it puts there
        // leads this no further than the run's own sandbox.
        const copied = await inside(box, checkout, copyCommand(home, staged, 'auto'), environment, signal, staged);
        if (copied.exitCode !== 0) throw new Error(`its home folder could not be copied: ${copied.output.trim().slice(-400)}`);
        const { files, bytes, leftOut } = await takeOutPrivate(staged, home, values);
        result.leftOut = leftOut.slice(0, PROJECT_HOME_LEFT_OUT_MAX).map(path => redactKnown(path, values).slice(0, 1_024));
        result.leftOutMore = Math.max(0, leftOut.length - PROJECT_HOME_LEFT_OUT_MAX);
        if (files === 0) throw new Error('it left nothing in its home folder to share');
        await flushFolder(staged);
        signal.throwIfAborted();
        await mkdir(join(this.folder(projectId), 'versions'), { recursive: true, mode: 0o700 });
        await rename(staged, this.version(projectId, runId));
        await this.save(projectId, { current: { runId, madeAt: new Date(this.now()).toISOString(), bytes }, last: { contentHash: script.contentHash, commits: result.commits, at, ok: true } });
        result.made = { bytes, files };
        await this.serial(() => this.clearOld(projectId));
      }
    } catch (error) {
      result.error = redactKnown(message(signal.aborted ? signal.reason : error), values).slice(0, 2_000);
    } finally { clearInterval(watch); clearTimeout(tooLong); }
    // A stopped machine makes it when it is next due, as if this had not run.
    if (result.made === null && !this.stopping.signal.aborted) await this.save(projectId, { last: { contentHash: script.contentHash, commits: result.commits, at, ok: false } });
    await this.clearRun(this.folder(projectId), runId).catch(failed(projectId));
    if (staged !== null) await removeOwn(staged).catch(failed(projectId));
    await this.options.cloud.finishProjectHome({ projectId, runId, exitCode: result.error === null ? exitCode : null, result }).catch(failed(projectId));
  }

  /** The run's own boundary: it is a workspace nobody can open, with nothing of any other. */
  private box(runId: string, checkout: string, repositories: readonly ProjectHomeRepository[]): CommandSandbox {
    const sandbox = commandSandbox();
    if (!sandbox?.applies) throw new Error('this machine no longer runs commands in a sandbox');
    const own = { workspaceId: runWorkspace(runId), rootPath: checkout, repositories: repositories.map(({ repoId }) => checkoutRootOf(repositories, checkout, repoId)), objects: [] };
    return new CommandSandbox({ ...sandbox.options, workspaceOf: path => path === checkout || path.startsWith(`${checkout}/`) ? own : sandbox.options.workspaceOf(path) });
  }

  private async clearRun(folder: string, runId: string): Promise<void> {
    const own = commandSandbox()?.privateFolder(runWorkspace(runId));
    const temporary = workspaceTempDir(runWorkspace(runId));
    const run = join(folder, 'runs', basename(runId));
    await killPathsProcesses([run, temporary, ...own === undefined ? [] : [own]], { graceMs: 1_000 }).catch(() => []);
    for (const path of [run, temporary, ...own === undefined ? [] : [own]]) await removeFolder(path);
  }
}

const runWorkspace = (runId: string) => `${PROJECT_HOME_SCRIPT}:${runId}`;

/** Rejects once `signal` aborts. */
function aborted(signal: AbortSignal): Promise<never> {
  const { promise, reject } = Promise.withResolvers<never>();
  if (signal.aborted) reject(signal.reason);
  else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  return promise;
}

/** How much of what a program prints is kept, from its end. */
const OUTPUT_KEPT = 64 * 1024;
/** Runs `argv` in `cwd` inside `box`, giving way to people's own work; it alone may write in the folder `write`. Aborting
 * `signal` kills it and what it started. */
async function inside(box: CommandSandbox, cwd: string, argv: readonly string[], env: Record<string, string>, signal: AbortSignal, write?: string): Promise<{ exitCode: number; output: string }> {
  signal.throwIfAborted();
  const command = await box.confine(cwd, argv, { extra: write === undefined ? [] : [{ kind: 'write', path: write }] });
  if (command === null) throw new Error('this machine no longer runs commands in a sandbox');
  const child = spawn('nice', ['-n', '10', ...command.argv], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const kill = () => { try { if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL'); } catch { /* It ended. */ } };
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => { output = (output + chunk).slice(-OUTPUT_KEPT); });
  }
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  child.once('error', reject);
  child.once('exit', code => resolve(code ?? 128));
  signal.addEventListener('abort', kill, { once: true });
  try {
    const exitCode = await promise;
    signal.throwIfAborted();
    // What it printed last is still on its way; a program it left running may hold the pipe open.
    await Promise.race([Promise.all([child.stdout, child.stderr].map(stream => stream.closed || once(stream, 'close'))), Bun.sleep(500)]);
    return { exitCode, output };
  } finally {
    signal.removeEventListener('abort', kill);
    kill();
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
