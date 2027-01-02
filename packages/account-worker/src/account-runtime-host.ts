import { accountObject, principalObject } from './account-objects.js';
import { isAsleep } from './asleep.js';
import { spaceContext } from './space-context-move.js';
import { attributedPrincipals } from './device-authority.js';
import type { WorkspaceEnvironment } from './space-environment.js';
import { createDocumentMarkdown } from './document-markdown.js';
import { createChatAttachmentRenditions } from './chat-attachments.js';
import { InspectorCloudArtifacts, readInspectorContext } from './account-inspector-data.js';
import { workersAiRecording } from './dictation.js';
import { ArtifactsCodeStore, artifactsProjectRepository, artifactsWorkspaceRepository, createWorkspaceRuntime, ExecutorNotConnected, ProjectImportRequiresMachineError, projectCode, repositoryKey, type AttachmentServices, type WorkspaceRuntime } from '@gitspace/runtime-workspace-do';
import { questionClosedAs, type RuntimeAttachment, type RuntimeGitCheckpoint } from '@gitspace/protocol-runtime';
import { forwardTunnelRequest } from './relay-request.js';
import { createRuntimeServices, type RuntimeIdentity } from './runtime-services.js';
import { runtimeFailureReporter } from './runtime-failures.js';
import { workspaceBrowsersDocument } from './runtime-browser.js';
import { createCloudRuntimeInference, historyJudgment } from './runtime-inference.js';
import type { CreditSettleOutbox } from './gitspace-credits.js';
import { z } from 'zod';
import { parseRuntimeSettings, projectRepositories, withRuntimeDefaults, type CloudProjectSummary } from '@gitspace/protocol';
import { createRuntimeRuleServices } from './runtime-instructions.js';
import { createRuntimeInstructionLoader, instructionRepositories } from './runtime-instruction-loader.js';
import { createLatestSender } from './latest-sender.js';
import type { WorkspaceStatusSend } from './project-authority.js';
import { createAccountGitLfsStore } from './git-lfs-store.js';
import { importedProjectRepository, setCloudWorkspacePhase } from './cloud-workspace-lifecycle.js';
import { readSourceCheckpoint, readWorkspaceMetadata, readWorkspaceReport, storeWorkspaceReport, storeWorkspaceStatus } from './workspace-metadata.js';
import { giveBackAnsweredNote, takeAnsweredNotes } from './workspace-notes.js';
import { commentExcerpt } from '@gitspace/protocol-runtime/comments';
import { slackNotifyThreadMilestoneBestEffort } from './slack-app.js';
import { projectWatchHooks, reconcileProjectWatch } from './project-watch.js';
import { ASSISTANT_REQUEST_PREFIX, automationOf, automationTurnHooks, reconcileAutomationTurns } from './automation-turns.js';
import { setUpBefore, setupApproval, setupEnded } from './setup-approvals.js';
import { lastWords } from './last-words.js';
import { assistantTurnChanged } from './assistant-thread.js';
import { notifyMachines } from './machine-notices.js';
import { notifyBrowsers } from './live-notices.js';
import { messageAuthors, othersWords } from './turn-words.js';
import { workspaceLiveKey } from '@gitspace/protocol/live-notice';
import { WORKSPACE_PREVIEW_MAX, type WorkspaceWords, type WorkspaceWork } from '@gitspace/protocol/account-directory';
import { WORK_WORDS_MAX } from '@gitspace/protocol-workspace';
import { messagePreview, turnOutcome } from '@gitspace/protocol/block-markdown';
import { originAccess, originReadCredentials } from './origin-access.js';
import { remoteDefaultBranch } from './cloud-project.js';
import { createRuntimeImages } from './runtime-images.js';
import { inferenceWorkerRunner } from './inference-runner.js';
import { journalMessageDecisions } from './message-decisions.js';
import { WORKER_VERSION } from './storage-quarantine.js';
import { turnActors, type TurnActor } from './turn-starters.js';
import { artifactsRepositoryOf, workspaceLayoutOf, workspaceRepositories } from '@gitspace/protocol/workspace-repositories';

/** A project-level repository every workspace's copy of that repository forks (`projectCode`): a scratch repository
 * with an initial commit, or the origin's history, imported natively from a public origin or streamed with
 * installation-token reads from a covered one. `repoId` names one of the project's repositories, the first when absent;
 * the first's origin and base branch are the project's own. An origin the cloud cannot read is copied in through a
 * machine for the first repository only: another's is refused. */
export async function ensureProjectCodeRepository(env: Env, code: ArtifactsCodeStore, project: Pick<CloudProjectSummary, 'id' | 'repositoryReference' | 'baseBranch' | 'repositories'>, repoId?: string) {
  const available = projectRepositories(project);
  const entry = repoId === undefined ? available[0] : available.find(repo => repo.id === repoId);
  if (!entry) throw new Error(`${repoId} is not a repository of project ${project.id}`);
  const first = entry.id === available[0]?.id;
  const { url, baseBranch } = first ? { url: project.repositoryReference, baseBranch: project.baseBranch } : entry;
  const target = projectCode(project.id, { list: workspaceLayoutOf(available), repoId: entry.id });
  if (url === null) return code.ensureEmptyProject(target, baseBranch);
  const access = await originAccess(env, url, project.id);
  // A covered import is read by branch name: an unresolved base ('HEAD') is the origin's default branch.
  const branch = access.kind === 'github-app' && baseBranch === 'HEAD' ? await remoteDefaultBranch(env, url, project.id) : baseBranch;
  if (branch === null) throw new Error(`GitSpace can't read the default branch of ${access.remote}`);
  if (first) return code.importProject(target, { url: access.remote, branch }, originReadCredentials(access));
  return code.importProject(target, { url: access.remote, branch }, originReadCredentials(access)).catch((error: unknown) => {
    if (!(error instanceof ProjectImportRequiresMachineError)) throw error;
    throw new Error(`GitSpace can't read ${url} in the cloud (${error.message}); copying a repository in through a machine is not supported for extra repositories yet.`, { cause: error });
  });
}

/** Repository identities and origins come only from canonical project metadata. The project repository's first import
 * runs as a project operation this waits on. */
export async function ensureRuntimeCodeRepository(env: Env, userId: string, identity: RuntimeIdentity) {
  if (userId !== env.ACCOUNT_ID) throw new Error('Repository lease belongs to a different team');
  const authority = accountObject(env.PROJECT_AUTHORITY, `${userId}:${identity.projectId}`);
  const project = await authority.getProject();
  if (!project || project.id !== identity.projectId) throw new Error('Project is unavailable');
  if (identity.workspaceId !== project.id && !await authority.getWorkspace(identity.workspaceId)) throw new Error('Workspace is not owned by this project');
  await importedProjectRepository(env, project);
  return new ArtifactsCodeStore(env.ARTIFACTS).forkWorkspace(project.id, identity.workspaceId);
}

/** Resolves the workspace branch ref once its code repository exists. A failed preparation
 * is not cached: an import waiting on a machine seed succeeds on a later call. */
export function runtimeWorkspaceCodeRef(env: Env, identity: RuntimeIdentity, branch: () => string): () => Promise<string> {
  let codeReady: Promise<unknown> | undefined;
  return async () => {
    codeReady ??= ensureRuntimeCodeRepository(env, env.ACCOUNT_ID, identity).catch((error: unknown) => {
      codeReady = undefined;
      throw error;
    });
    await codeReady;
    return `refs/heads/${branch()}`;
  };
}

/** The SpaceAuthority actor supplies storage, its seeded workspace metadata and its coalesced outbox/runtime alarm. */
export async function createAccountWorkspaceRuntime(
  ctx: DurableObjectState,
  env: Env,
  identity: RuntimeIdentity,
  schedule: (timestamp: number) => Promise<void>,
  requestAttachment: (machineId: string, by: TurnActor) => Promise<{ attachment: RuntimeAttachment }>,
  environment: WorkspaceEnvironment,
  creditSettles: Pick<CreditSettleOutbox, 'hold' | 'flush'>,
): Promise<WorkspaceRuntime> {
  // The workspace's own metadata, read per use: a base branch change moves the branch this runtime reads code from.
  const metadata = () => {
    const current = readWorkspaceMetadata(ctx.storage);
    if (!current || current.projectId !== identity.projectId || current.workspaceId !== identity.workspaceId) throw new Error('Workspace metadata is unavailable');
    return current;
  };
  /** The names of the background work not settled yet. */
  const background = new Map<symbol, string>();
  // Diagnostic for idle wakes (2026-10-22): remove once diagnosed. Background work this slow keeps the object awake.
  const waitUntil = (label: string, promise: Promise<unknown>) => {
    const startedAt = Date.now(), id = Symbol(label);
    background.set(id, label);
    ctx.waitUntil(promise.finally(() => {
      background.delete(id);
      const durationMs = Date.now() - startedAt;
      if (durationMs >= 30_000) console.warn(JSON.stringify({ event: 'slow_wait_until', label, durationMs }));
    }));
  };
  const base = metadata().kind === 'base';
  // A project's base space has no phase; it is never plan-locked.
  const workspacePhase = base ? 'code' : metadata().phase ?? 'plan';
  // Conversations with live foreground work as the runtime opens: pi retries an interrupted generation, and a live tool's
  // completion starts the conversation's next one, both before any hook binds its model. pi's `tasks` table exists from
  // the workspace's first open on.
  const tasksTable = ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='tasks'").toArray().length > 0;
  const retrying = tasksTable ? ctx.storage.sql.exec<{ conversation_id: number }>("SELECT DISTINCT conversation_id FROM tasks WHERE status != 'terminal' AND background = 0").toArray().map(row => String(row.conversation_id)) : [];
  const images = await createRuntimeImages(env, identity);
  const inference = await createCloudRuntimeInference(ctx, env, identity, retrying, inferenceWorkerRunner(ctx, env, identity), turnActors(env, ctx.storage, identity, audit => waitUntil('answer audit', audit)), creditSettles);
  // Runtime configuration is a team resource: the account's, whoever a turn or session acts as.
  const configuration = await accountObject(env.USER_SETTINGS, env.ACCOUNT_ID).getRuntime();
  const settings = withRuntimeDefaults(parseRuntimeSettings(JSON.parse(configuration.content || '{}')));
  const judge = (conversationId: string, state: string, questions: Record<string, string>) => historyJudgment(args => inference.modelHelper({ conversationId, operation: 'judge', args }), state, questions);
  const code = new ArtifactsCodeStore(env.ARTIFACTS, ctx.storage);
  const repository = artifactsWorkspaceRepository(identity.workspaceId);
  const ref = runtimeWorkspaceCodeRef(env, identity, () => metadata().branch);
  // A repository's base branch is fixed once the project is created, so it is read once.
  const baseBranches = new Map<string, Promise<string>>();
  const baseBranch = (repoId: string) => {
    let branch = baseBranches.get(repoId);
    if (!branch) {
      branch = accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${identity.projectId}`).getProject().then(project => {
        const entry = project && projectRepositories(project).find(candidate => candidate.id === repoId);
        if (!entry) throw new Error(`${repoId} is not a repository of project ${identity.projectId}`);
        return entry.baseBranch;
      });
      baseBranches.set(repoId, branch);
      void branch.catch(() => { if (baseBranches.get(repoId) === branch) baseBranches.delete(repoId); });
    }
    return branch;
  };
  // Logged and told once per change of state: repeated failures while degraded only count up. Each repository's nested
  // AGENTS.md listing is kept in this object's storage across restarts.
  const instructionLoader = createRuntimeInstructionLoader({ code, storage: ctx.storage, repositories() {
    const current = metadata();
    return instructionRepositories({ list: workspaceRepositories(current), workspaceId: identity.workspaceId, base: current.kind === 'base', workspaceRef: ref, baseBranch });
  }, onLoaded(load) {
    console.info(JSON.stringify({ event: 'instructions_loaded', workspaceId: identity.workspaceId, ...load }));
  }, onState(change) {
    console.warn(JSON.stringify({ event: change.state === 'degraded' ? 'instructions_degraded' : 'instructions_recovered', workspaceId: identity.workspaceId, ...change }));
    if (!change.notify || !runtime) return;
    const text = change.state === 'degraded'
      ? `This workspace's instructions could not be refreshed from its repository (${change.failure}). New conversations' instructions and skill:// reads use the copy loaded at ${new Date(change.loadedAt).toISOString().slice(11, 16)} UTC until they can be read again.`
      : 'This workspace\'s instructions are current again.';
    waitUntil('instructions notice', runtime.notice(text, undefined, 'Repository').catch((error: unknown) => console.error('Instructions notice was not added', { workspaceId: identity.workspaceId, error })));
  } });
  let runtime: WorkspaceRuntime | undefined;
  const documentMarkdown = createDocumentMarkdown(ctx.storage, env.AI);
  const attachmentRenditions = createChatAttachmentRenditions(ctx.storage, {
    async read(attachment) {
      const artifacts = new InspectorCloudArtifacts(env, env.ACCOUNT_ID, await readInspectorContext(env, env.ACCOUNT_ID, identity.workspaceId, identity.projectId));
      return (await artifacts.bytes(attachment.url, attachment.hash)).bytes;
    },
    images: env.IMAGES, stored: images, documentMarkdown, transcribe: (audio, type) => workersAiRecording(env.AI, audio, type),
  });
  const services = createRuntimeServices({ ctx, env, identity, schedule, requestAttachment, environment, documentMarkdown, images: { store: images.store, load: images.load }, generateImage: inference.generateImage, model: inference.modelHelper, webSearch: inference.webSearch, decide: inference.decide, judge, profileId: inference.profileId, instructionLoader, runtime() {
    if (!runtime) throw new Error('Runtime services were invoked before the Harness opened');
    return runtime;
  } });
  const lfs = await createAccountGitLfsStore(env, env.ACCOUNT_ID, identity.projectId, `runtime:${identity.workspaceId}`);
  // Failures the runtime records become GitSpace tooling posts in the project's Chatter, in the background.
  const reportFailure = runtimeFailureReporter(env, identity);
  // A watched turn reports to the workspace that started it, the project's base or a stack's head; the report wakes that
  // workspace through its own alarm, never inline (`WorkspaceRuntime.workspaceReport`).
  const watch = projectWatchHooks(ctx.storage, identity, (report, onDone, to) => waitUntil('project report', accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${to}`).runtimeWorkspaceReport({ projectId: identity.projectId, workspaceId: to }, report, onDone).catch((error: unknown) => console.error('Workspace report was not sent', { workspaceId: identity.workspaceId, to, error }))));
  const automationTurns = automationTurnHooks(ctx.storage, identity, report => report.requestId.startsWith(ASSISTANT_REQUEST_PREFIX)
    ? assistantTurnChanged(env, report)
    : accountObject(env.PROJECT_AUTOMATIONS, `${env.ACCOUNT_ID}:${identity.projectId}`).runTurnChanged(report), waitUntil);
  /** Tells the Slack threads that follow this workspace of a question that waits, or no longer does. */
  const slackQuestion = (item: { key: string; title: string }, milestone: { kind: 'question' } | { kind: 'question-closed'; as: 'replaced' | 'withdrawn' }) => waitUntil('slack question milestone', (async () => {
    const ws = await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${identity.projectId}`).getWorkspace(identity.workspaceId).catch(() => null);
    await slackNotifyThreadMilestoneBestEffort(env, { ...milestone, projectId: identity.projectId, workspaceId: identity.workspaceId, workspaceName: ws?.name ?? identity.workspaceId, itemId: item.key, question: item.title });
  })().catch(() => {}));
  // The account's copy of this workspace's status: the sidebar's and the project agent's board. A send that fails stays
  // owed (retried, and sent again by every publication until one arrives); before, a failed send left the account on the
  // previous state, since this object's own copy already held the new one. The first publication of an instance is sent
  // whatever its copy says: a send lost before it (cut off by a reset or a restart) left the account behind.
  const status = createLatestSender<WorkspaceStatusSend>(payload => {
    const sent = accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).setWorkspaceStatus(payload);
    waitUntil('workspace status', sent.catch(() => {}));
    const blocking = payload.waiting?.items.find((item) => item.kind === 'ask' || item.kind === 'plan');
    if (blocking) slackQuestion(blocking, { kind: 'question' });
    return sent;
  }, error => console.error('Workspace status was not sent', { workspaceId: identity.workspaceId, error }),
  undefined,
  () => { void schedule(Date.now() + 60_000).catch(() => {}); });
  // The sidebar's preview of the main agent's latest message and what came out by it, made once per message, and what
  // this instance last sent.
  let preview: { reply: string | null; text: string | null; outcome: string | null } = { reply: null, text: null, outcome: null };
  let sentPreview: string | null | undefined, sentWork: string | undefined, sentWords: WorkspaceWords | null | undefined;
  runtime = await createWorkspaceRuntime({
    ...inference,
    statusOwed: () => status.owed(),
    async readDrive(url) {
      const artifacts = new InspectorCloudArtifacts(env, env.ACCOUNT_ID, await readInspectorContext(env, env.ACCOUNT_ID, identity.workspaceId, identity.projectId));
      const { bytes } = await artifacts.bytes(url, null);
      const name = url.split('/').at(-1) ?? url;
      const markdown = await documentMarkdown(decodeURIComponent(name), bytes);
      if (markdown !== null) return markdown;
      try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
    },
    workspacePhase,
    async setWorkspacePhase(phase, expected) { await setCloudWorkspacePhase(env, env.ACCOUNT_ID, identity, phase, expected); },
    /** A plan's approval or rejection becomes a `decision` entry of the workspace journal, naming the principal the
     * person's device acts as. */
    async recordDecision(decision) {
      const owned = { projectId: identity.projectId, spaceId: identity.workspaceId };
      try {
        const createdBy = (await attributedPrincipals(env))(decision.deviceId);
        const entry = await spaceContext(env, env.ACCOUNT_ID, owned.projectId, owned.spaceId).appendJournalEntry({
          ...owned, id: `plan-decision:${crypto.randomUUID()}`, kind: 'decision', phase: 'plan', title: decision.title, body: decision.body,
          outcome: null, decisions: decision.decisions, evidence: [], createdBy,
        });
        await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${identity.projectId}`).appendEvent({ scope: 'workspace', entity: 'journal', entityId: entry.id, revision: entry.sequence, operation: 'append', payload: { spaceId: owned.spaceId } });
      } catch (error) { console.error('Plan decision was not journaled', { workspaceId: identity.workspaceId, conversationId: decision.conversationId, error }); }
    },
    /** The decisions a person sent with a message are journaled in the workspace's phase (a base space's: `project`); a
     * failure throws, and the runtime retries the message. */
    async recordMessageDecisions(sent) {
      const current = metadata();
      await journalMessageDecisions(env, identity, current.kind === 'base' ? 'project' : current.phase ?? 'plan', sent);
    },
    published: (snapshot, report, reply) => {
      const summary = report.summary;
      if (reply !== preview.reply) preview = { reply, text: reply === null ? null : messagePreview(reply, WORKSPACE_PREVIEW_MAX) || null, outcome: reply === null ? null : turnOutcome(reply, WORK_WORDS_MAX) };
      // A message of a turn under way says what the agent does next, not what came out.
      const over = snapshot.conversations.find(({ parentId }) => parentId === null)?.status !== 'running';
      const work: WorkspaceWork = { outcome: over ? preview.outcome : null, repliedAt: report.repliedAt, todo: report.todo }, workSent = JSON.stringify(work);
      // Sent when the status, what the board shows or the preview changed, or while an earlier send is still owed. Sends
      // run in the background and can arrive out of order (a turn's last message, then its end, a moment apart), so each
      // carries the snapshot's cursor and the account keeps the newest.
      const previous = readWorkspaceReport(ctx.storage), words = lastWords(ctx.storage, snapshot.conversations.find(({ parentId }) => parentId === null)?.messages ?? []);
      const reportChanged = JSON.stringify(previous?.waiting ?? null) !== JSON.stringify(report.waiting) || JSON.stringify(previous?.planStep ?? null) !== JSON.stringify(report.planStep) || (previous?.lastReply ?? null) !== report.lastReply || JSON.stringify(previous?.lastReplySource ?? null) !== JSON.stringify(report.lastReplySource) || sentPreview !== preview.text || sentWork !== workSent || JSON.stringify(sentWords) !== JSON.stringify(words);
      const statusChanged = storeWorkspaceStatus(ctx.storage, summary);
      if (statusChanged || reportChanged || status.owed()) {
        status.send({ ...identity, status: summary, preview: preview.text, asked: words, work, waiting: report.waiting, planStep: report.planStep, lastReply: report.lastReply, lastReplySource: report.lastReplySource, cursor: snapshot.cursor });
        sentPreview = preview.text;
        sentWork = workSent;
        sentWords = words;
      }
      // A question the agent itself replaced or withdrew waits no more: its post in Slack says so.
      for (const item of previous?.waiting?.items ?? []) {
        const closed = item.kind === 'ask' ? snapshot.questions.find(question => question.id === item.key)?.closed : undefined;
        const as = closed ? questionClosedAs(closed) : null;
        if (as === 'replaced' || as === 'withdrawn') slackQuestion(item, { kind: 'question-closed', as });
      }
      storeWorkspaceReport(ctx.storage, report);
      watch.published(report);
      automationTurns.published(report);
      waitUntil('browser notice', notifyBrowsers(env, [{ ...workspaceLiveKey(identity.workspaceId, 'runtime', identity.projectId), version: snapshot.cursor }]));
      // Every attachment change publishes, including those made inside the runtime (the machines tool's detach); the
      // write is skipped when nothing a machine reads changed.
      waitUntil('machine assignments', environment.publishMachineAssignments());
    },
    /** The writers of the notes the agent answered get a notice, once each. */
    onAnswered: comments => {
      const notes = takeAnsweredNotes(ctx.storage, comments).filter(note => note.author !== note.sentBy);
      if (!notes.length) return;
      waitUntil('notes answered', (async () => {
        const name = (await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${identity.projectId}`).getWorkspace(identity.workspaceId))?.name ?? identity.workspaceId;
        for (let note = notes[0]; note; note = notes[0]) {
          await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).leaveHandleNotices({
            to: [note.author], actor: note.sentBy,
            notice: { kind: 'note.answered', workspace: { workspaceId: identity.workspaceId, name, projectId: identity.projectId }, excerpt: commentExcerpt(note.text, 140), noteId: note.noteId },
          });
          notes.shift();
        }
      })().catch((error: unknown) => {
        for (const note of notes) giveBackAnsweredNote(ctx.storage, note.noteId);
        console.error('Note writers were not told of an answer', { workspaceId: identity.workspaceId, error });
      }));
    },
    turnChanged: (requestId, turn) => { watch.turnChanged(requestId, turn); automationTurns.turnChanged(requestId, turn); },
    automationOf: requestId => automationOf(ctx.storage, requestId),
    setupApproval: runId => setupApproval(ctx.storage, runId),
    setupEnded: runId => setupEnded(ctx.storage, runId),
    setUpBefore: phase => setUpBefore(ctx.storage, phase),
    personPrompted: watch.personPrompted,
    snapshotChanged: machineIds => {
      // The fleet catalog holds the new checkpoint before any machine hears of it: a machine-wide read offering the one
      // it replaced would have the machine install that older version over its checkout.
      waitUntil('machine snapshot notice', environment.publishMachineAssignments().then(() => notifyMachines(env, machineIds, ['workspace.snapshot'], identity)));
      // The environment is derived from the workspace's files: derive it when they change, not when it is read.
      waitUntil('environment derivation', environment.currentLifecycleState(identity).catch((error: unknown) => console.error('Environment was not derived', { workspaceId: identity.workspaceId, error })));
    },
    code,
    lfs,
    async retainLfs(checkpoint, publicationId, uncommitted) {
      // Stubs are made per call here: this runtime outlives any one of them, and one that saw an error (the project
      // object resetting for a release) stays broken, failing every later snapshot commit until the workspace restarts.
      const project = accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${identity.projectId}`);
      await project.lfsRetain({ snapshotId: `runtime:${identity.workspaceId}:${checkpoint.worktreeCommit}`, workspaceId: identity.workspaceId, kind: 'runtime', objects: checkpoint.lfs?.objects ?? [] }, uncommitted);
      if (publicationId) await project.lfsReleasePublication(publicationId);
      else await lfs.releasePublication();
    },
    documentMarkdown,
    repositories: () => workspaceRepositories(readWorkspaceMetadata(ctx.storage) ?? {}),
    attachmentRenditions,
    imageUrl: images.urls,
    messageAuthors: messageAuthors(ctx.storage),
    // Every repository's first checkpoint is on the workspace branch, in its own Artifacts repository. A base workspace's
    // other repositories are the project-level copies of them (`projectCode`): each is imported first and starts on its
    // own base branch.
    initialCheckpoint: async repo => {
      const branchRef = await ref();
      const current = metadata();
      const list = workspaceRepositories(current);
      const name = artifactsRepositoryOf(list, identity.workspaceId, repo.repoId);
      if (current.kind === 'base' && repo.repoId !== list[0]?.repoId) {
        const project = await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${identity.projectId}`).getProject();
        const entry = project && projectRepositories(project).find(candidate => candidate.id === repo.repoId);
        if (!project || !entry) throw new Error(`${repo.repoId} is not a repository of project ${identity.projectId}`);
        await ensureProjectCodeRepository(env, code, project, entry.id);
        return code.initialCheckpoint(name, identity.workspaceId, entry.baseBranch);
      }
      const branch = branchRef.slice('refs/heads/'.length);
      const sourceCheckpoint = readSourceCheckpoint(ctx.storage, repositoryKey(list, repo));
      const checkpoint = await code.initialCheckpoint(name, identity.workspaceId, branch, sourceCheckpoint);
      if (checkpoint !== null || current.kind !== 'worktree') return checkpoint;
      // refs/heads/<branch> could not be read on a populated worktree fork: it starts from the checkpointRef its creation
      // wrote, and the first repository also from its recorded sourceCommit (re-seeded from the project repository if
      // needed), which is a commit of that one alone.
      const definition = repo.repoId === list[0]?.repoId ? await accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${identity.projectId}`).getWorkspace(identity.workspaceId) : null;
      const recovery = { recoverFromCheckpointRef: true, fallbackCommit: definition?.sourceCommit ?? null };
      const recovered = await code.initialCheckpoint(name, identity.workspaceId, branch, sourceCheckpoint, recovery);
      if (recovered !== null) return recovered;
      if (!definition?.sourceCommit) return null;
      const projectRepo = artifactsProjectRepository(identity.projectId);
      if (await code.readCommit(projectRepo, definition.sourceCommit) === null) return null;
      await code.createWorkspaceRepository({ workspaceId: identity.workspaceId, name, donor: artifactsWorkspaceRepository(identity.projectId), source: projectRepo, start: definition.sourceCommit });
      await code.setBranch(name, branch, definition.sourceCommit);
      return code.initialCheckpoint(name, identity.workspaceId, branch, sourceCheckpoint, recovery);
    },
    settings,
    retainedRules: createRuntimeRuleServices({ code, repository, ref }),
    ...services,
    browser: services.browser,
    storage: ctx.storage,
    identity,
    version: WORKER_VERSION,
    waitUntil: promise => waitUntil('runtime', promise),
    schedule,
    // The runtime names its own work in its marks.
    background: () => [...background.values()].filter(label => label !== 'runtime'),
    savesTold: speed => {
      waitUntil('save speed', accountObject(env.ACCOUNT_STATE, 'account').recordSaveSpeed({ ...speed, projectId: identity.projectId, workspaceId: identity.workspaceId })
        .catch((error: unknown) => console.error('Save speed was not recorded', { workspaceId: identity.workspaceId, error })));
    },
    browsers: () => workspaceBrowsersDocument(ctx.storage),
    onReport: (error, source) => { waitUntil('runtime failure', reportFailure(source, error)); },
    words: othersWords(env, ctx.storage, identity),
    attachments: {
      seal: (secret, scope) => accountObject(env.CREDENTIALS, env.ACCOUNT_ID).sealRuntimeGrant(secret, scope),
      open: (ciphertext, scope) => accountObject(env.CREDENTIALS, env.ACCOUNT_ID).openRuntimeGrant(ciphertext, scope),
      dispatch: input => dispatchRuntimeAttachment(env, input),
    },
  });
  // On an install that is asleep a workspace opens to be read: what it left unfinished goes on where the account works.
  if (isAsleep(env)) return runtime;
  waitUntil('wake', runtime.wake());
  waitUntil('project watch', reconcileProjectWatch(ctx.storage, runtime, watch).catch((error: unknown) => console.error('Project watch was not reconciled', { workspaceId: identity.workspaceId, error })));
  waitUntil('automation turns', reconcileAutomationTurns(ctx.storage, runtime, automationTurns).catch((error: unknown) => console.error('Automation turns were not reconciled', { workspaceId: identity.workspaceId, error })));
  return runtime;
}

/** Every machine executes through the tenant relay tunnel; a missing tunnel fails at once. */
export function dispatchRuntimeAttachment(env: Env, input: Parameters<AttachmentServices['dispatch']>[0]): Promise<Response> {
  // AttachmentStore signs this exact serialized string; never re-encode the body.
  return dispatchThroughRelay(env, input.machineId, '/runtime/execute', { 'x-gitspace-execution-signature': input.signature }, input.body, input.signal);
}

/** A call to an MCP server pinned to `machineId`, which hosts it (`MCP_HOST_FEATURE`): `body` names the call
 * (`RuntimeMcpHostRequestSchema`), which the machine claims from the account before it runs anything. */
export function dispatchRuntimeMcp(env: Env, input: { machineId: string; body: string; signal: AbortSignal }): Promise<Response> {
  return dispatchThroughRelay(env, input.machineId, '/runtime/mcp', {}, input.body, input.signal);
}

/** A test of a server not yet saved, on the machine it would run on (`MCP_TEST_FEATURE`): `body` names the test
 * (`RuntimeMcpTestRequestSchema`), which the machine claims from the account before it starts anything. */
export function dispatchRuntimeMcpTest(env: Env, input: { machineId: string; body: string; signal: AbortSignal }): Promise<Response> {
  return dispatchThroughRelay(env, input.machineId, '/runtime/mcp/test', {}, input.body, input.signal);
}

/** An answer to an approved script run's prompt, to the machine running it (`SCRIPT_PROMPTS_FEATURE`): `body`
 * (`RuntimeScriptInputSchema`) carries the step's token, which the machine checks before it hands the answer to the
 * one process that asked. */
export function dispatchRuntimeScriptInput(env: Env, input: { machineId: string; body: string; signal: AbortSignal }): Promise<Response> {
  return dispatchThroughRelay(env, input.machineId, '/runtime/script-input', {}, input.body, input.signal);
}
/** A sign-in's question or answer to the machine whose program waits for it (`sign-ins.ts`). The body may carry a code
 * worth a login: like a script's answer, it is never logged. */
export function dispatchMachineSignIn(env: Env, input: { machineId: string; path: string; body: string; signal: AbortSignal }): Promise<Response> {
  return dispatchThroughRelay(env, input.machineId, input.path, {}, input.body, input.signal);
}

async function dispatchThroughRelay(env: Env, machineId: string, path: string, headers: Record<string, string>, body: string, signal: AbortSignal): Promise<Response> {
  const machine = await accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).getMachine(machineId);
  if (!machine || machine.state !== 'online' || machine.desiredState !== 'online') throw new ExecutorNotConnected(machineId);
  const request = new Request(new URL(`/tunnel/${encodeURIComponent(machineId)}${path}`, env.RELAY_URL), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    signal,
  });
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await Promise.race([forwardTunnelRequest(request, env, { machineId, path }), aborted.promise]);
    if (response.status === 503) {
      // The relay answers MACHINE_OFFLINE only before dispatch: the request provably never left.
      const offline = z.object({ error: z.object({ code: z.string() }) }).safeParse(await Promise.race([response.clone().json().catch(() => null), aborted.promise]));
      if (offline.success && offline.data.error.code === 'MACHINE_OFFLINE') throw new ExecutorNotConnected(machineId);
    }
    return response;
  } finally { signal.removeEventListener('abort', onAbort); }
}
