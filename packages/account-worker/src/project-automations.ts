import { accountObject } from './account-objects.js';
import { WORKSPACE_PULLS_MAX, workspacePullSchema, type WorkspacePull } from '@gitspace/protocol/account-directory';
import {
  AUTOMATION_DEFAULT_SETTINGS,
  AUTOMATION_EVENT_ACTIONS,
  AUTOMATION_EVENT_LABEL,
  AUTOMATION_MAX_QUEUE_MS,
  AUTOMATION_MODES,
  AUTOMATION_START_LABELS,
  AUTOMATION_WATCH_EVERY_MS,
  AUTOMATION_WATCH_LABEL,
  AutomationActionSchema,
  AutomationConditionSchema,
  AutomationPhasesSchema,
  AutomationSubjectSchema,
  AutomationTriggerSchema,
  automationConditionKinds,
  isBotLogin,
  automationEventCount,
  automationFields,
  automationSubjectKey,
  automationSubjectName,
  describeAutomationAction,
  describeAutomationTrigger,
  nextAutomationRunAt,
  parseAutomationSchedule,
  renderAutomationInstruction,
  unknownAutomationPlaceholders,
  type AutomationAction,
  type AutomationAuthor,
  type AutomationAuthorEvent,
  type AutomationAuthors,
  type AutomationCheck,
  type AutomationCondition,
  type AutomationDraft,
  type AutomationDraftInput,
  type AutomationException,
  type AutomationLinkSource,
  type AutomationLinkView,
  type AutomationMessageEvent,
  type AutomationMode,
  type AutomationProjectSummary,
  type AutomationRecordedEvent,
  type AutomationRunState,
  type AutomationRunView,
  type AutomationSettings,
  type AutomationSubject,
  type AutomationSubjectRef,
  type AutomationTest,
  type AutomationTestResult,
  type AutomationTrigger,
  type AutomationView,
  automationMessage,
  PullRequestStateSchema,
  type PullRequestState,
} from '@gitspace/protocol/automations-contract';
import { githubRepositoryOf } from '@gitspace/protocol/github';
import { BUILT_IN_MODEL_ROLES } from '@gitspace/protocol/inference';
import { roleLabel } from '@gitspace/protocol/inference-profiles';
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import { cloudResourceId, projectRepositories, type CloudWorkspaceDefinition } from '@gitspace/protocol/project-authority';
import { profileModelRoles } from '@gitspace/runtime-core/inference';
import { z } from 'zod';
import { describeBoardCondition, type BoardRow } from '@gitspace/protocol/board-watch';
import { AutomationEventSchema, automationEventName, automationMessageEvent, describeAutomationEvent, foldsIntoComments, globMatches, triggerMatches, watchedEvent, type AutomationEvent } from './automation-events.js';
import { workspaceUrl } from './board-rows.js';
import type { BoardAutomation, BoardFiring } from './board-watches.js';
import type { PausedForLeaver } from './project-authority.js';
import { completedOperation, createCloudWorkspace, restoreCloudWorkspace, retryCloudWorkspaceCreation } from './cloud-workspace-lifecycle.js';
import { allowBeforeGitSpace, olderAllow } from './older-grants.js';
import type { PullRequestCheckSuite, PullRequestSettling } from './github-app.js';
import { notifyBrowsers } from './live-notices.js';
import { acrossRelease } from './release-worker.js';
import { BudgetedDurableObject } from './storage-quarantine.js';
import { phaseRefusal, principalRefusal, teamMember } from './turn-starters.js';
import { automationCaller, performAct } from './workspace-acts.js';
import { sharedWorkspaces } from './workspaces-as-data.js';
import {
  CodemodeAllowSchema,
  CodemodeAutomationStepResultSchema,
  analyzeCodemodeScript,
  AUTOMATION_SHIP_REFUSAL,
  codemodeActionPermitted,
  type CodemodeAllow,
  type CodemodeChannelView,
  type CodemodeReturnedAction,
  type CodemodeStepReceipt,
} from '@gitspace/protocol/codemode-unit';
import {
  CodemodeStateStore,
  createProjectCodemodeServices,
  executeCodemodeUnit,
  type CodemodeHostServices,
  type DueCodemodeTimer,
} from './codemode-host.js';
import type { ValueChange } from './workspace-data.js';

const DAY_MS = 24 * 60 * 60_000;
/** Runs kept per automation; older ended ones are deleted as new ones are recorded. */
const KEPT_RUNS = 200;
/** The newest runs each project pushes to the account index for the overview. */
const INDEXED_RUNS = 20;
/** A run whose message cannot reach its workspace (or whose workspace cannot be started) is tried again after each of
 * these delays, then fails. */
const SUBMIT_RETRY_MS: readonly number[] = [30_000, 2 * 60_000, 10 * 60_000];
/** GitHub events for the same automation and pull request or issue collect into one run: it is delivered once no
 * further event arrived for `BATCH_QUIET_MS`, at most `BATCH_MAX_MS` after its first. A pull request's batch then
 * settles (`settle`): it may wait for check suites or a review bot, reading GitHub again every `SETTLE_RECHECK_MS`. */
const BATCH_QUIET_MS = 90_000;
const BATCH_MAX_MS = 10 * 60_000;
const SETTLE_RECHECK_MS = 30_000;
/** The events a review bot still working on a pull request holds: its reviews and comments. */
const FEEDBACK_EVENTS: Readonly<Record<string, true>> = { pull_request_review: true, pull_request_review_comment: true, issue_comment: true };
/** Workspace agents post on GitHub as a person of the account (they run `gh` signed in as them) or as this account's
 * GitHub App, so what any of them authored is never delivered to a workspace: it may be an agent's own post. */
const OWN_ACCOUNT_SKIP = 'Skipped: posted from a GitHub account agents post as';
const OWN_APP_SKIP = 'Skipped: posted by this team\'s GitHub App, which agents post as';
/** A change of a workspace on the board this soon after an automation's run there ended is that run's doing. */
const BOARD_CAUSE_MS = 60_000;
/** What a wake by the board may do, per automation and workspace: a webhook's limits (`deliverWebhook`). */
const BOARD_WAKE_LIMITS = { maxHopDepth: 1, cooldownMs: 30_000, maxPerHour: 20, maxUnattendedStreak: 5 };
const MAX_NAME = 120;
const MAX_INSTRUCTION = 16_000;
/** Recorded deliveries a test without a chosen one reads, and the matching ones it shows. */
const TESTED_DELIVERIES = 50;
const TESTED_EVENTS = 5;
/** Recorded deliveries whose authors the People and Bots conditions suggest. */
const SUGGESTED_AUTHOR_EVENTS = 100;
const MAX_TRUSTED = 200;
/** Seen releases, tags and deployments a watch keeps; tag lists are not ordered by time, so a bounded set is kept. */
const WATCH_SEEN_KEPT = 500;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/u;
/** A run's submission to its workspace carries this request id prefix and the run id. */
export const AUTOMATION_REQUEST_PREFIX = 'automation:';

/** The start of the UTC day `at` falls in: daily run caps and "failed today" count from it. */
export function utcDay(at: number): number {
  return Math.floor(at / DAY_MS) * DAY_MS;
}

/** A UTC time as run timelines and tests show it: "2026-10-28 06:00 UTC". */
function utcLabel(at: number): string {
  return `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

const TimelineSchema = z.array(z.object({ at: z.number(), label: z.string() }));
type Timeline = z.infer<typeof TimelineSchema>;
const ChecksSchema = z.array(z.object({ label: z.string(), passed: z.boolean().nullable() }));
/** What a pull request's batch last read from GitHub before delivery (`settle`): its head commit's check suites (null
 * while it holds no check results, or holds ones collected since), the review bots it waited for, and what it waits for
 * now (null once settled). */
const SettleSchema = z.object({
  suites: z.array(z.object({ app: z.string(), status: z.string(), conclusion: z.string().nullable(), runs: z.number().int() })).nullable(),
  bots: z.array(z.string()),
  waiting: z.string().nullable(),
});
type Settle = z.infer<typeof SettleSchema>;

/** A run as the account index keeps it, times in epoch milliseconds. Runs indexed before GitHub events existed have no
 * event, subject or checks. */
export const AutomationRunRecordSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  automationId: z.string(),
  automationName: z.string(),
  trigger: z.enum(['schedule', 'manual', 'github', 'label', 'timer', 'webhook', 'board']),
  event: z.string().nullable().default(null),
  subject: AutomationSubjectSchema.nullable().default(null),
  state: z.enum(['queued', 'running', 'finished', 'skipped', 'failed']),
  workspaceId: z.string().nullable(),
  phase: z.enum(AUTOMATION_MODES).nullable().default(null),
  skipReason: z.enum(['phase']).nullable().default(null),
  outcome: z.string().nullable(),
  checks: ChecksSchema.default([]),
  timeline: TimelineSchema,
  scheduledFor: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
  /** Runs indexed before batches list no events. */
  events: z.array(z.object({ at: z.number(), event: z.string(), label: z.string(), url: z.string().nullable(), folded: z.boolean() })).default([]),
});
export type AutomationRunRecord = z.infer<typeof AutomationRunRecordSchema>;

export function automationRunView(record: AutomationRunRecord): AutomationRunView {
  return {
    ...record,
    timeline: record.timeline.map(entry => ({ at: new Date(entry.at), label: entry.label })),
    scheduledFor: new Date(record.scheduledFor),
    startedAt: record.startedAt === null ? null : new Date(record.startedAt),
    finishedAt: record.finishedAt === null ? null : new Date(record.finishedAt),
    events: record.events.map(entry => ({ ...entry, at: new Date(entry.at) })),
  };
}

const ProposalSchema = z.object({
  conversationId: z.string(),
  asked: z.string(),
  reason: z.string(),
  tested: z.array(z.object({ label: z.string(), result: z.string(), runs: z.boolean() })),
  proposedAt: z.number(),
  /** The workspace whose agent proposed it; absent, the project agent did. `automated`: an automation started that
   * workspace or messaged its agent, so what the agent read may come from outside. */
  by: z.object({ workspaceId: z.string(), name: z.string(), automated: z.boolean() }).optional(),
});
type StoredProposal = z.infer<typeof ProposalSchema>;

/** How an action is stored: a script whose grant an older release can't read says less of it (`olderAllow`), and beside
 * it stand the grant as rc.164 reads it (`known`) and, where it reads GitSpace's state, the whole one. */
function storedAction(action: AutomationAction): { json: string; known: string | null; whole: string | null } {
  const older = action.kind === 'codemode' ? olderAllow(action.allow) : null;
  if (action.kind !== 'codemode' || older === null) return { json: JSON.stringify(action), known: null, whole: null };
  const known = allowBeforeGitSpace(action.allow);
  return { json: JSON.stringify({ ...action, allow: older }), known: known && JSON.stringify(known), whole: action.allow.gitspace ? JSON.stringify(action.allow) : null };
}
const KeptGrantSchema = z.object({ revision: z.number(), proposed: z.number(), allow: CodemodeAllowSchema });
/** The fullest grant kept beside a script's action that this release reads; null for every other, and for what an older
 * release saved or approved since: whoever did saw the lesser one. */
function wholeGrant(row: AutomationRow): CodemodeAllow | null {
  for (const json of [row.whole_allow_json, row.allow_json]) {
    const kept = json === null ? null : KeptGrantSchema.safeParse(JSON.parse(json));
    if (kept?.success && kept.data.revision === row.revision && (kept.data.proposed === 1) === (row.proposal_json !== null)) return kept.data.allow;
  }
  return null;
}

/** When a schedule runs first once it is switched on. A check that writes a workspace's values runs at once: what shows
 * them would be empty until the first due time. */
function firstRunAt(cron: string | null, allow: CodemodeAllow | null, now: number): number | null {
  if (cron === null) return null;
  return (allow?.data?.write.length ?? 0) > 0 ? now : nextAutomationRunAt(cron, now);
}

/** What an automation does, for telling whether someone changed it since. */
function definitionOf(row: AutomationRow): string {
  const grant = wholeGrant(row);
  return JSON.stringify([row.name, row.trigger_json, row.conditions_json, row.action_json, row.phases_json, ...(grant === null ? [] : [grant])]);
}

const SettingsSchema = z.object({
  concurrency: z.number().int().min(1).max(10),
  dailyRunCap: z.number().int().min(1).max(1000),
  trusted: z.array(z.string().trim().transform(login => login.replace(/^@/u, '')).pipe(z.string().regex(GITHUB_LOGIN, 'A trusted author is a GitHub login'))).max(MAX_TRUSTED),
});

/** What a workspace started for a subject is: its name and branch, mode, model role, source and the subject it is
 * linked to. */
const StartSchema = z.object({
  name: z.string(),
  mode: z.enum(AUTOMATION_MODES),
  /** The model role its first run uses; null (and runs recorded before roles) the profile's default role. */
  role: z.string().nullable().default(null),
  sourceKind: z.enum(['base', 'branch', 'pull-request']),
  sourceRef: z.string(),
  subject: AutomationSubjectSchema,
  /** The subject's repository when it is not the project's first (`automationSubjectKey`); null for the first's. */
  repository: z.string().nullable().default(null),
  /** How the link reads: the automation, and the label that started it. */
  detail: z.string(),
  /** The workspace exists and is linked. */
  created: z.boolean(),
});
type Start = z.infer<typeof StartSchema>;

/** What the workspace tells a run's automations object about the run's turn: it started, or it ended (finished,
 * failed, withdrawn before it started, or stopped to ask a person). */
export const AutomationTurnReportSchema = z.discriminatedUnion('state', [
  z.object({ projectId: z.string(), workspaceId: z.string(), requestId: z.string(), state: z.literal('running') }),
  z.object({ projectId: z.string(), workspaceId: z.string(), requestId: z.string(), state: z.literal('ended'), outcome: z.enum(['finished', 'failed', 'withdrawn', 'asked']), text: z.string().nullable() }),
]);
export type AutomationTurnReport = z.infer<typeof AutomationTurnReportSchema>;

/** How a run ends with its turn: a turn that stops to ask a person frees its slot, as one that finished does; a
 * withdrawn instruction is a person's cancel, so its run is skipped as `cancelRun` records it. */
const TURN_END: Record<'finished' | 'failed' | 'withdrawn' | 'asked', { state: 'finished' | 'failed' | 'skipped'; label: string; outcome(text: string | null): string }> = {
  finished: { state: 'finished', label: 'Finished', outcome: text => text ?? 'Finished' },
  failed: { state: 'failed', label: 'Failed', outcome: text => `Failed: ${text ?? 'the turn ended without a reply'}` },
  withdrawn: { state: 'skipped', label: 'Cancelled', outcome: () => 'Cancelled' },
  asked: { state: 'finished', label: 'Stopped to ask a person', outcome: text => `Waiting for you: ${text ?? 'a question'}` },
};

const MODE_LABEL: Record<AutomationMode, string> = { plan: 'Plan', code: 'Work', review: 'Review', ship: 'Ship' };
const LINK_LABEL: Record<AutomationLinkSource, string> = { person: 'linked by a person', agent: 'linked by an agent', started: 'started for it', branch: 'same branch', closes: 'closed by its pull request' };
/** A stronger link replaces a weaker one (docs/AUTOMATIONS-DESIGN.md §4). */
const LINK_STRENGTH: Record<AutomationLinkSource, number> = { person: 3, agent: 3, started: 2, branch: 1, closes: 1 };

/** Why an automation operation was refused; each kind is one of `automationErrors`. */
export type AutomationFailure =
  | { kind: 'invalid'; field: string; message: string }
  | { kind: 'notFound'; automationId: string }
  | { kind: 'alreadyRunning'; automationId: string; runId: string }
  | { kind: 'runNotFound'; runId: string };
export type AutomationOutcome<T> = { status: 'ok'; value: T } | { status: 'error'; failure: AutomationFailure };

export function automationFailureMessage(failure: AutomationFailure): string {
  switch (failure.kind) {
    case 'invalid': return failure.message;
    case 'notFound': return `Automation ${failure.automationId} does not exist`;
    case 'alreadyRunning': return `Automation ${failure.automationId} already has run ${failure.runId} queued or working`;
    case 'runNotFound': return `Run ${failure.runId} does not exist`;
  }
}

/** The value of an outcome, or its refusal as an error (for the project agent's tool). */
export function automationValue<T>(outcome: AutomationOutcome<T>): T {
  if (outcome.status === 'error') throw new Error(automationFailureMessage(outcome.failure));
  return outcome.value;
}

/** A refusal inside the automations object; its public methods return it as an outcome, since errors crossing a
 * Durable Object call keep only their message. */
class AutomationRefusal extends Error {
  readonly failure: AutomationFailure;

  constructor(failure: AutomationFailure) {
    super(automationFailureMessage(failure));
    this.name = 'AutomationRefusal';
    this.failure = failure;
  }
}

function refuse(field: string, message: string): never {
  throw new AutomationRefusal({ kind: 'invalid', field, message });
}

async function settled<T>(work: () => T | Promise<T>): Promise<AutomationOutcome<T>> {
  try { return { status: 'ok', value: await work() }; } catch (error) {
    if (error instanceof AutomationRefusal) return { status: 'error', failure: error.failure };
    throw error;
  }
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

/** A draft with its name, values and schedule normalized, its action's defaults filled in (a message action without
 * `when` steers), or the field that refuses it. */
function checkDraft(draft: AutomationDraftInput): AutomationDraft {
  const name = draft.name.trim();
  if (name.length === 0 || name.length > MAX_NAME) refuse('name', `Name must be 1 to ${MAX_NAME} characters`);
  let trigger: AutomationTrigger = AutomationTriggerSchema.parse(draft.trigger);
  if (trigger.kind === 'schedule') {
    const cron = trigger.cron.trim().split(/\s+/u).join(' ');
    const parsed = parseAutomationSchedule(cron);
    if ('error' in parsed) refuse('trigger.cron', parsed.error);
    trigger = { kind: 'schedule', cron };
  }
  if (trigger.kind === 'github') {
    const events = trigger.events.map(entry => ({ event: entry.event, actions: [...new Set(entry.actions)] }));
    if (new Set(events.map(entry => entry.event)).size !== events.length) refuse('trigger.events', 'Choose each event once');
    for (const entry of events) {
      const known = AUTOMATION_EVENT_ACTIONS[entry.event];
      const unknown = entry.actions.filter(action => !known.includes(action));
      if (known.length === 0 && entry.actions.length > 0) refuse('trigger.events', `${AUTOMATION_EVENT_LABEL[entry.event]} has no actions to choose; it runs on every one`);
      if (known.length > 0 && entry.actions.length === 0) refuse('trigger.events', `Choose at least one ${AUTOMATION_EVENT_LABEL[entry.event].toLowerCase()} action: ${known.join(', ')}`);
      if (unknown.length > 0) refuse('trigger.events', `${unknown.join(', ')} ${unknown.length === 1 ? 'is not an action' : 'are not actions'} of ${entry.event}; choose from ${known.join(', ')}`);
    }
    trigger = { kind: 'github', events };
  }
  if (trigger.kind === 'webhook') {
    const secretName = trigger.secretName?.trim() || undefined;
    if (trigger.auth === 'hmac-sha256' && !secretName) {
      refuse('trigger.secretName', 'Choose a project secret name for HMAC-SHA256 webhook verification (or switch auth to oidc-or-hmac)');
    }
    const signatureHeader = (trigger.signatureHeader || 'x-gitspace-signature-256').trim().toLowerCase();
    trigger = { kind: 'webhook', auth: trigger.auth, ...(secretName ? { secretName } : {}), signatureHeader };
  }
  const offered = automationConditionKinds(trigger);
  const conditions = draft.conditions.map((condition): AutomationCondition => {
    if ('mode' in condition && condition.mode === 'none') return { ...condition, values: [] };
    return 'values' in condition ? { ...condition, values: [...new Set(condition.values.map(value => value.trim()).filter(Boolean))] } : condition;
  });
  for (const condition of conditions) {
    if (!offered.includes(condition.kind)) refuse('conditions', offered.length === 0 ? 'Conditions apply only to GitHub events' : `${condition.kind} is not a condition of these events; they offer ${offered.join(', ')}`);
    if ('values' in condition && condition.values.length === 0 && !('mode' in condition && condition.mode === 'none')) refuse('conditions', `Give ${condition.kind} at least one value`);
  }
  if (new Set(conditions.map(condition => condition.kind)).size !== conditions.length) refuse('conditions', 'Use each condition once');
  const action = AutomationActionSchema.parse(draft.action);
  const event = trigger.kind === 'github' || trigger.kind === 'label';
  if (trigger.kind === 'board' && (action.kind === 'sendToLinked' || action.kind === 'startWorkspace')) refuse('action.kind', 'A change of the board names no pull request, issue or branch: message an agent, or run a script');
  if (action.kind === 'sendToLinked' && !event) refuse('action.kind', 'Sending to the linked workspace needs a GitHub event or label: a schedule, manual run or watched repository has no pull request or issue');
  if (action.kind === 'startWorkspace' && !event && trigger.kind !== 'watch' && trigger.kind !== 'webhook') refuse('action.kind', 'Starting a workspace needs a GitHub event, a label, a watched repository or a webhook: a schedule or manual run starts none');
  if (action.kind === 'startWorkspace' && action.mode === null && trigger.kind !== 'label') refuse('action.mode', 'Choose the mode the workspace starts in; only a label trigger starts in the label\'s mode');
  if (action.kind === 'startWorkspace' && action.mode === 'ship') refuse('action.mode', AUTOMATION_SHIP_REFUSAL);
  if (action.kind === 'codemode') {
    const analysis = analyzeCodemodeScript(action.code, action.allow);
    if (!analysis.ok) refuse('action.code', analysis.violations.map(v => v.message).join(' '));
  } else {
    if (action.instruction.trim().length === 0 || action.instruction.length > MAX_INSTRUCTION) refuse('action.instruction', `Instruction must be 1 to ${MAX_INSTRUCTION.toLocaleString('en-US')} characters`);
    const unknown = unknownAutomationPlaceholders(action.instruction, trigger);
    if (unknown.length > 0) {
      const fields = automationFields(trigger).map(field => `{{${field.path}}}`).join(', ');
      refuse('action.instruction', `${unknown.map(path => `{{${path}}}`).join(', ')} ${unknown.length === 1 ? 'is not a field' : 'are not fields'} of this trigger; it provides ${fields}`);
    }
  }
  const phases = draft.phases === undefined ? undefined : AutomationPhasesSchema.safeParse(draft.phases);
  if (phases?.success === false) refuse('phases', phases.error.issues[0]?.message ?? 'Choose 1 to 4 phases, each once');
  return { name, trigger, conditions, action, enabled: draft.enabled, ...(phases === undefined ? {} : { phases: phases.data }) };
}

/** The `author` condition automations held before People and Bots: one list of logins and patterns. */
const LegacyAuthorConditionSchema = z.object({ kind: z.literal('author'), mode: z.enum(['oneOf', 'noneOf']), values: z.array(z.string()) });
/** Values that match every person's login, or every bot's. */
const EVERY_PERSON: Readonly<Record<string, true>> = { '*': true, '**': true };
const EVERY_BOT: Readonly<Record<string, true>> = { '*': true, '**': true, '*[bot]': true };

/** A stored `author` condition as People and Bots conditions. Its values split by the logins they can match: one ending
 * in `[bot]` matches bots, one ending in `*` both, any other people. A side with a value matching all of it passes
 * every author of it for `oneOf` (no condition) and none for `noneOf`; a side without values passes none for `oneOf`
 * and all for `noneOf`. */
function peopleAndBots(legacy: z.infer<typeof LegacyAuthorConditionSchema>): AutomationCondition[] {
  const sides: Array<{ kind: 'people' | 'bots'; values: string[]; every: Readonly<Record<string, true>> }> = [
    { kind: 'people', values: legacy.values.filter(value => !isBotLogin(value)), every: EVERY_PERSON },
    { kind: 'bots', values: legacy.values.filter(value => isBotLogin(value) || value.endsWith('*')), every: EVERY_BOT },
  ];
  return sides.flatMap(({ kind, values, every }): AutomationCondition[] => {
    if (values.some(value => every[value.toLowerCase()])) return legacy.mode === 'oneOf' ? [] : [{ kind, mode: 'none', values: [] }];
    if (values.length === 0) return legacy.mode === 'oneOf' ? [{ kind, mode: 'none', values: [] }] : [];
    return [{ kind, mode: legacy.mode, values }];
  });
}

/** The GitSpace project's release automation (docs/TENANT-RELEASES-DESIGN.md §5): GitSpace's releases go to its project
 * agent, which asks how to take each one. `repository` null watches the project's repository, or its upstream parent
 * when the project builds a fork, so it follows the project wherever Project settings point it. */
export const GITSPACE_RELEASES_AUTOMATION: AutomationDraftInput = {
  name: 'GitSpace releases', enabled: true,
  trigger: { kind: 'watch', repository: null, on: 'release', every: 'daily' },
  conditions: [{ kind: 'tag', mode: 'oneOf', values: ['v*'] }],
  action: {
    kind: 'messageProjectAgent',
    instruction: [
      'GitSpace {{release.tag}} is published: {{release.url}}',
      'Read this project\'s repository and base branch, and gitspace_deployment_status for what this team runs and its default release. From the release notes, say in a few lines what changes from the default.',
      'Then ask me with a question card. If this project\'s repository is inKibra/gitspace.sh: update this team to {{release.tag}}? Options: Launch it now (gitspace_deployment_launchPublished with tag {{release.tag}}; nothing is built), Not now, Skip this release. If it is a fork: bring {{release.tag}} into its base branch? Options: Merge it in a workspace and open a pull request, Not now, Skip this release; once that pull request is merged, ask whether to build and launch the branch.',
      'If I skipped {{release.tag}} earlier in this conversation, do not ask again.',
    ].join('\n\n'),
  },
};

/** Raised when `defaultAutomations` changes, so the GitHub App offers the projects it gave defaults the new ones. */
export const AUTOMATION_DEFAULTS_REVISION = 3;
/** The defaults every project received at once, before each default's offer was recorded by key. */
const FIRST_DEFAULT_KEYS = ['review-feedback', 'failed-checks', 'mentions', 'closed'];
/** Defaults no longer offered: one no person changed is deleted. */
const RETIRED_DEFAULT_KEYS = ['bot-review-feedback'];

/** The default automations installing the GitHub App adds (docs/AUTOMATIONS-DESIGN.md §4), by key. */
function defaultAutomations(bot: string): Array<{ key: string; draft: AutomationDraftInput }> {
  return [
    { key: 'review-feedback', draft: {
      name: 'Review feedback to its workspace', enabled: true,
      trigger: { kind: 'github', events: [{ event: 'pull_request_review', actions: ['submitted'] }, { event: 'pull_request_review_comment', actions: ['created'] }, { event: 'issue_comment', actions: ['created'] }] },
      conditions: [{ kind: 'linked', linked: true }, { kind: 'pullRequest', pullRequest: true }],
      action: { kind: 'sendToLinked', wake: true, orProjectAgent: false, instruction: 'New feedback on this workspace\'s pull request, from people and review bots: the reviews and comments below. Read each one and address it.' },
    } },
    { key: 'failed-checks', draft: {
      name: 'Failed checks to its workspace', enabled: true,
      trigger: { kind: 'github', events: [{ event: 'check_suite', actions: ['completed'] }] },
      conditions: [{ kind: 'linked', linked: true }, { kind: 'conclusion', values: ['failure', 'timed_out'] }],
      action: { kind: 'sendToLinked', wake: true, orProjectAgent: false, instruction: 'Checks failed on this workspace\'s branch. Find out why and fix it.' },
    } },
    { key: 'mentions', draft: {
      name: `Mentions of ${bot}`, enabled: true,
      trigger: { kind: 'github', events: [{ event: 'issue_comment', actions: ['created'] }, { event: 'pull_request_review_comment', actions: ['created'] }, { event: 'pull_request_review', actions: ['submitted'] }] },
      conditions: [{ kind: 'mentionsBot' }],
      action: { kind: 'sendToLinked', wake: true, orProjectAgent: true, instruction: `Someone mentioned ${bot} on GitHub. Read the comment and do what it asks. If it has no linked workspace and needs one, start or link one.` },
    } },
    { key: 'closed', draft: {
      name: 'Merged or closed', enabled: true,
      trigger: { kind: 'github', events: [{ event: 'pull_request', actions: ['closed'] }, { event: 'issues', actions: ['closed'] }] },
      conditions: [{ kind: 'linked', linked: true }],
      action: { kind: 'sendToLinked', wake: false, orProjectAgent: false, instruction: 'It was merged or closed. This workspace stays open.' },
    } },
  ];
}

/** The person who enabled an automation, with their name as runs and Needs you show it. */
interface EnabledBy { principalId: string; name: string }

interface AutomationRow extends Record<string, SqlStorageValue> {
  id: string;
  revision: number;
  name: string;
  trigger_json: string;
  conditions_json: string;
  action_json: string;
  /** A schedule trigger's expression; null for every other trigger. */
  cron: string | null;
  /** The workspace a message action names, as runs show it. */
  target_name: string;
  enabled: number;
  created_by: 'person' | 'projectAgent';
  /** Which default automation it is; null for every other. */
  default_key: string | null;
  proposal_json: string | null;
  /** Set only while the automation runs on a schedule: enabled and not proposed. */
  next_run_at: number | null;
  created_at: number;
  updated_at: number;
  /** The workspace phases it reaches a workspace in (`AutomationPhasesSchema`); null, every phase. */
  phases_json: string | null;
  /** Who last enabled it, approved it or saved it enabled, with their name then; null before GitSpace recorded who,
   * and for an automation no person enabled (a default, a proposal). */
  enabled_by: string | null;
  enabled_by_name: string | null;
  /** Whose leaving paused it, with their name then: it is off until someone saves, approves or settles it. Null while it
   * is not paused. */
  paused_for: string | null;
  paused_for_name: string | null;
  /** Set on a proposed change to an approved automation: that automation, its definition when this was proposed
   * (`definitionOf`), and the name this would give it. Such a row never runs. */
  change_of: string | null;
  change_base: string | null;
  change_name: string | null;
  /** What `action_json` leaves out of a script's grant (`storedAction`), each with the revision it was saved at and
   * whether it was a proposal then: the grant as rc.164 reads it, and the whole one where that release would refuse it. */
  allow_json: string | null;
  whole_allow_json: string | null;
  /** 1 while its latest ended run failed: Needs you has its row open. */
  failing: number;
}

/** A run that holds a slot while its agent works (`message`, `start`), or a notice that wakes no agent. */
type RunKind = 'message' | 'start' | 'notice';

interface RunRow extends Record<string, SqlStorageValue> {
  id: string;
  automation_id: string;
  automation_name: string;
  trigger: 'schedule' | 'manual' | 'github' | 'label' | 'timer' | 'webhook' | 'board';
  kind: RunKind;
  /** `pull_request.opened`; null for a schedule or manual run. */
  event: string | null;
  subject_json: string | null;
  /** The event as conditions and instructions read it. */
  event_json: string | null;
  checks_json: string;
  /** A `start` run's workspace (`Start`). */
  start_json: string | null;
  state: AutomationRunState;
  /** Null until it has a target; a `start` run's is chosen when it is recorded. */
  workspace_id: string | null;
  target_name: string;
  /** The rendered instruction, exactly as it is submitted. */
  message: string;
  outcome: string | null;
  timeline_json: string;
  scheduled_for: number;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  /** 1 once the workspace has accepted the submission. */
  submitted: number;
  attempts: number;
  retry_at: number | null;
  /** The workspace's phase when the run reached it; null for the project agent, or no workspace. */
  phase: AutomationMode | null;
  /** `phase` when the workspace's phase ruled the run out; null otherwise, and on runs recorded before it. */
  skip_reason: 'phase' | null;
  /** A GitHub event's run for an automation, subject and target: later events for the same key join it while it waits
   * to be delivered, or while its message waits in the workspace's inbox (behind the running turn, or for that turn's
   * next tool boundary when it steers). Null for every other run. */
  batch_key: string | null;
  /** The run's GitHub events (`AutomationEventSchema`), oldest first; null for a schedule or manual run. */
  events_json: string | null;
  /** When a waiting batch is delivered: 90 s after its latest event, at most 10 minutes after its first; a pull
   * request's batch held for check suites or a review bot, when it reads GitHub again. Null once it settled. */
  deliver_at: number | null;
  /** How a `message` run meets the agent's running turn, from its action's `when`: `steer` joins it at its next tool
   * boundary, `followUp` waits for it to end. Null for other runs, and on runs recorded before it (they steer). */
  when_busy: 'steer' | 'followUp' | null;
  /** The commit a batch's check results ran on, from its first one: a check result for another commit opens a batch of
   * its own. It stays when a push drops those results. Null for a batch without check results, and for other runs. */
  head_sha: string | null;
  /** What a pull request's batch read from GitHub before delivery (`SettleSchema`); null until it is read. */
  settle_json: string | null;
}

/** A pull request, issue or branch linked to a workspace, as a search reads it. */
export type SubjectLink = Pick<AutomationSubject, 'kind' | 'number' | 'title' | 'url'> & { workspaceId: string };

/** Open pull requests read again after a push, the newest links first. */
const BASE_READS = 20;

interface LinkRow extends Record<string, SqlStorageValue> {
  subject_key: string;
  subject_json: string;
  workspace_id: string;
  source: AutomationLinkSource;
  detail: string;
  linked_at: number;
  activity_label: string | null;
  activity_at: number | null;
  pull_request_json: string | null;
  /** Its `PullRequestFacts`, for its workspace's row (`sendPulls`). Beside its state: a release before them refuses a
   * state with more in it, and an open tab of one a link with more in it. */
  facts_json: string | null;
  /** A pull request's or issue's repository when it is not the project's first (lower case `owner/name`); null for
   * the first's, whose keys stay `pr:12` and `issue:7`, and for a branch. */
  repository: string | null;
}

interface ExceptionRow extends Record<string, SqlStorageValue> {
  automation_id: string;
  workspace_id: string;
  phase: AutomationMode;
  enabled: number;
  at: number;
  by: string;
}

interface Automation {
  id: string;
  name: string;
  trigger: AutomationTrigger;
  conditions: AutomationCondition[];
  action: AutomationAction;
  targetName: string;
  /** Absent: every phase. */
  phases?: AutomationMode[];
}

type Firing =
  | { trigger: 'schedule'; scheduledFor: number }
  | { trigger: 'manual'; requestedBy: string }
  | { trigger: 'webhook'; deliveryId: string; eventName: string; bodyText: string; authKind: string }
  | { trigger: 'board'; workspace: BoardRow; came: string }
  | { trigger: 'event'; event: AutomationEvent; replayedBy: string | null };
/** The workspace an event's subject reaches, and how. */
interface LinkedTarget { workspaceId: string; name: string; source: AutomationLinkSource; detail: string }

/** What one automation does with one firing, before it is recorded. */
interface RunPlan {
  checks: AutomationCheck[];
  /** Why it does not run ("Skipped: …" or "Failed: …"), or null. */
  ended: { state: 'finished' | 'skipped' | 'failed'; outcome: string; skipReason?: 'phase' } | null;
  kind: RunKind;
  workspaceId: string | null;
  targetName: string;
  message: string;
  /** The phase of the workspace it reaches, read when it is planned; null for the project agent. */
  phase: AutomationMode | null;
  start: Start | null;
  /** Timeline entries after the firing's own. */
  timeline: string[];
  /** What a test says it would do. */
  would: string;
  /** A send to a linked workspace: later automations matching the same delivery do not send to it again. */
  sendsTo: string | null;
}

/** What evaluating one event reads at most once, whatever number of automations match it. */
interface EventContext {
  event: AutomationEvent;
  bot: string | null;
  trust(): Promise<{ trusted: boolean; label: string } | { error: string }>;
  linked(): Promise<LinkedTarget | null>;
  changedFiles(): Promise<string[]>;
  /** Linked workspaces this delivery was already sent to, with the automation that sent it. */
  sentTo: Map<string, string>;
  /** The project's repositories as GitHub `owner/name`, first first; `''` for one not on GitHub. */
  repositories(): Promise<string[]>;
  /** The GitHub logins agents may post as: each person's saved login (`GitHubAppDO.ownLogins`), lowercased. */
  ownLogins(): Promise<ReadonlySet<string>>;
  /** True when evaluating for dry-run replay (`testDraft`), so codemode steps never persist state or timers. */
  dryRun?: boolean;
}

/** Remembers one call's promise: the first call runs it. */
function once<T>(work: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => pending ??= work();
}

/**
 * One project's automations (docs/AUTOMATIONS-DESIGN.md §4–§7): their definitions, runs, limits and trust list, and the
 * links between the project's pull requests, issues and branches and its workspaces. The GitHub App sends each delivery
 * for the project's repository here (`receive`). One alarm drives schedules and the queue; it is set only for a
 * deadline the work names (the next schedule time, a queued run's expiry, a retry) or to resume a run that holds a slot
 * but was not yet submitted. A submitted run learns its turn started and ended from its workspace (`runTurnChanged`),
 * never by asking.
 */
export class ProjectAutomationsDO extends BudgetedDurableObject {
  private readonly codemodeState: CodemodeStateStore;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.codemodeState = new CodemodeStateStore(ctx.storage);
    ctx.blockConcurrencyWhile(async () => {
      this.migrate();
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS automation_identity(id INTEGER PRIMARY KEY CHECK (id = 1), project_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS automation_settings(id INTEGER PRIMARY KEY CHECK (id = 1), concurrency INTEGER NOT NULL, daily_run_cap INTEGER NOT NULL, defaults_added INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS automation_trusted(login TEXT PRIMARY KEY COLLATE NOCASE);
        CREATE TABLE IF NOT EXISTS automations(
          id TEXT PRIMARY KEY,
          revision INTEGER NOT NULL,
          name TEXT NOT NULL COLLATE NOCASE UNIQUE,
          trigger_json TEXT NOT NULL,
          conditions_json TEXT NOT NULL,
          action_json TEXT NOT NULL,
          cron TEXT,
          target_name TEXT NOT NULL,
          enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
          created_by TEXT NOT NULL CHECK (created_by IN ('person', 'projectAgent')),
          default_key TEXT,
          proposal_json TEXT,
          next_run_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          phases_json TEXT,
          enabled_by TEXT,
          enabled_by_name TEXT,
          failing INTEGER NOT NULL DEFAULT 0,
          paused_for TEXT,
          paused_for_name TEXT,
          change_of TEXT,
          change_base TEXT,
          change_name TEXT,
          allow_json TEXT,
          whole_allow_json TEXT
        );
        CREATE TABLE IF NOT EXISTS automation_runs(
          id TEXT PRIMARY KEY,
          automation_id TEXT NOT NULL,
          automation_name TEXT NOT NULL,
          trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual', 'github', 'label', 'timer', 'webhook', 'board')),
          kind TEXT NOT NULL CHECK (kind IN ('message', 'start', 'notice')),
          event TEXT,
          subject_json TEXT,
          event_json TEXT,
          checks_json TEXT NOT NULL,
          start_json TEXT,
          state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'finished', 'skipped', 'failed')),
          workspace_id TEXT,
          target_name TEXT NOT NULL,
          message TEXT NOT NULL,
          outcome TEXT,
          timeline_json TEXT NOT NULL,
          scheduled_for INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          started_at INTEGER,
          finished_at INTEGER,
          submitted INTEGER NOT NULL DEFAULT 0,
          attempts INTEGER NOT NULL DEFAULT 0,
          retry_at INTEGER,
          phase TEXT,
          skip_reason TEXT,
          batch_key TEXT,
          events_json TEXT,
          deliver_at INTEGER,
          when_busy TEXT,
          head_sha TEXT,
          settle_json TEXT
        );
        CREATE INDEX IF NOT EXISTS automation_runs_automation ON automation_runs(automation_id, created_at);
        CREATE INDEX IF NOT EXISTS automation_runs_state ON automation_runs(state, created_at);
        CREATE INDEX IF NOT EXISTS automation_runs_batch ON automation_runs(batch_key);
        CREATE TABLE IF NOT EXISTS automation_links(
          subject_key TEXT PRIMARY KEY,
          subject_json TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('person', 'agent', 'started', 'branch', 'closes')),
          detail TEXT NOT NULL,
          linked_at INTEGER NOT NULL,
          activity_label TEXT,
          activity_at INTEGER,
          pull_request_json TEXT,
          repository TEXT,
          facts_json TEXT
        );
        CREATE TABLE IF NOT EXISTS automation_watches(
          automation_id TEXT PRIMARY KEY,
          trigger_json TEXT NOT NULL,
          repository TEXT,
          next_check_at INTEGER NOT NULL,
          baseline INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS automation_watch_seen(
          automation_id TEXT NOT NULL,
          key TEXT NOT NULL,
          seen_at INTEGER NOT NULL,
          PRIMARY KEY (automation_id, key)
        );
        CREATE TABLE IF NOT EXISTS automation_defaults_offered(key TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS automation_exceptions(
          automation_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          phase TEXT NOT NULL CHECK (phase IN ('plan', 'code', 'review', 'ship')),
          enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
          at INTEGER NOT NULL,
          by TEXT NOT NULL,
          PRIMARY KEY (automation_id, workspace_id, phase)
        );
      `);
      this.codemodeState.initTables();
      this.ctx.storage.sql.exec(`SELECT 1`);
      // codemode tables initialized above
    });
  }

  /** Objects written before GitHub events: their automations kept a schedule and a message target in columns, and their
   * runs table refused event triggers. Objects written before phases lack the automations' phases and the runs' phase;
   * those written before batches lack the runs' batch key, events and delivery time, those written before `when` the
   * runs' `when_busy`, and those written before settling the runs' head commit and settle record. Automations written
   * before the People and Bots conditions hold one `author` condition, which becomes them. */
  private migrate(): void {
    const sql = this.ctx.storage.sql;
    const columns = (table: string) => sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map(column => column.name);
    const settings = columns('automation_settings');
    if (settings.length > 0 && !settings.includes('defaults_added')) sql.exec('ALTER TABLE automation_settings ADD COLUMN defaults_added INTEGER NOT NULL DEFAULT 0');
    if (columns('automations').includes('instruction')) {
      this.ctx.storage.transactionSync(() => sql.exec(`
        ALTER TABLE automations ADD COLUMN trigger_json TEXT;
        ALTER TABLE automations ADD COLUMN conditions_json TEXT;
        ALTER TABLE automations ADD COLUMN action_json TEXT;
        ALTER TABLE automations ADD COLUMN default_key TEXT;
        UPDATE automations SET conditions_json='[]',
          trigger_json=CASE WHEN cron IS NULL THEN json_object('kind', 'manual') ELSE json_object('kind', 'schedule', 'cron', cron) END,
          action_json=CASE WHEN workspace_id IS NULL THEN json_object('kind', 'messageProjectAgent', 'instruction', instruction)
            ELSE json_object('kind', 'messageWorkspace', 'workspaceId', workspace_id, 'instruction', instruction) END;
        ALTER TABLE automations DROP COLUMN workspace_id;
        ALTER TABLE automations DROP COLUMN instruction;
      `));
    }
    const runs = columns('automation_runs');
    if (runs.length > 0 && !runs.includes('kind')) {
      this.ctx.storage.transactionSync(() => sql.exec(`
        DROP INDEX IF EXISTS automation_runs_automation;
        DROP INDEX IF EXISTS automation_runs_state;
        ALTER TABLE automation_runs RENAME TO automation_runs_schedules;
        CREATE TABLE automation_runs(
          id TEXT PRIMARY KEY, automation_id TEXT NOT NULL, automation_name TEXT NOT NULL,
          trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual', 'github', 'label')),
          kind TEXT NOT NULL CHECK (kind IN ('message', 'start', 'notice')),
          event TEXT, subject_json TEXT, event_json TEXT, checks_json TEXT NOT NULL, start_json TEXT,
          state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'finished', 'skipped', 'failed')),
          workspace_id TEXT, target_name TEXT NOT NULL, message TEXT NOT NULL, outcome TEXT, timeline_json TEXT NOT NULL,
          scheduled_for INTEGER NOT NULL, created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
          submitted INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER
        );
        INSERT INTO automation_runs(id, automation_id, automation_name, trigger, kind, checks_json, state, workspace_id, target_name, message, outcome, timeline_json, scheduled_for, created_at, started_at, finished_at, submitted, attempts, retry_at)
          SELECT id, automation_id, automation_name, trigger, 'message', '[]', state, workspace_id, target_name, message, outcome, timeline_json, scheduled_for, created_at, started_at, finished_at, submitted, attempts, retry_at FROM automation_runs_schedules;
        DROP TABLE automation_runs_schedules;
      `));
    }
    const automations = columns('automations');
    if (automations.length > 0 && !automations.includes('phases_json')) sql.exec('ALTER TABLE automations ADD COLUMN phases_json TEXT');
    // Objects written before Needs you lack who enabled each automation and whether it is failing.
    if (automations.length > 0 && !automations.includes('enabled_by')) sql.exec('ALTER TABLE automations ADD COLUMN enabled_by TEXT; ALTER TABLE automations ADD COLUMN enabled_by_name TEXT; ALTER TABLE automations ADD COLUMN failing INTEGER NOT NULL DEFAULT 0');
    // Objects written before people's leaving paused their automations lack whose leaving did.
    if (automations.length > 0 && !automations.includes('paused_for')) sql.exec('ALTER TABLE automations ADD COLUMN paused_for TEXT; ALTER TABLE automations ADD COLUMN paused_for_name TEXT');
    if (automations.length > 0 && !automations.includes('change_of')) sql.exec('ALTER TABLE automations ADD COLUMN change_of TEXT; ALTER TABLE automations ADD COLUMN change_base TEXT; ALTER TABLE automations ADD COLUMN change_name TEXT');
    if (automations.length > 0 && !automations.includes('allow_json')) sql.exec('ALTER TABLE automations ADD COLUMN allow_json TEXT');
    if (automations.length > 0 && !automations.includes('whole_allow_json')) sql.exec('ALTER TABLE automations ADD COLUMN whole_allow_json TEXT');
    // The release before knows no changes: one it switched on, or whose automation it deleted, is an automation of its own.
    if (automations.length > 0) sql.exec('UPDATE automations SET change_of=NULL, change_base=NULL, change_name=NULL WHERE change_of IS NOT NULL AND (proposal_json IS NULL OR change_of NOT IN (SELECT id FROM automations))');
    const recorded = columns('automation_runs');
    if (recorded.length > 0 && !recorded.includes('phase')) sql.exec('ALTER TABLE automation_runs ADD COLUMN phase TEXT');
    if (recorded.length > 0 && !recorded.includes('skip_reason')) sql.exec('ALTER TABLE automation_runs ADD COLUMN skip_reason TEXT');
    for (const [column, type] of [['batch_key', 'TEXT'], ['events_json', 'TEXT'], ['deliver_at', 'INTEGER'], ['when_busy', 'TEXT'], ['head_sha', 'TEXT'], ['settle_json', 'TEXT']]) {
      if (recorded.length > 0 && !recorded.includes(column)) sql.exec(`ALTER TABLE automation_runs ADD COLUMN ${column} ${type}`);
    }
    const runTableSql = sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='automation_runs'").toArray()[0]?.sql ?? '';
    // A runs table that refuses a trigger of today, `webhook` or `board`, is written again.
    if (runTableSql && !runTableSql.includes("'board'")) {
      this.ctx.storage.transactionSync(() => sql.exec(`
        DROP INDEX IF EXISTS automation_runs_automation;
        DROP INDEX IF EXISTS automation_runs_state;
        ALTER TABLE automation_runs RENAME TO automation_runs_pre_webhook;
        CREATE TABLE automation_runs(
          id TEXT PRIMARY KEY,
          automation_id TEXT NOT NULL,
          automation_name TEXT NOT NULL,
          trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual', 'github', 'label', 'timer', 'webhook', 'board')),
          kind TEXT NOT NULL CHECK (kind IN ('message', 'start', 'notice')),
          event TEXT,
          subject_json TEXT,
          event_json TEXT,
          checks_json TEXT NOT NULL,
          start_json TEXT,
          state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'finished', 'skipped', 'failed')),
          workspace_id TEXT,
          target_name TEXT NOT NULL,
          message TEXT NOT NULL,
          outcome TEXT,
          timeline_json TEXT NOT NULL,
          scheduled_for INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          started_at INTEGER,
          finished_at INTEGER,
          submitted INTEGER NOT NULL DEFAULT 0,
          attempts INTEGER NOT NULL DEFAULT 0,
          retry_at INTEGER,
          phase TEXT,
          skip_reason TEXT,
          batch_key TEXT,
          events_json TEXT,
          deliver_at INTEGER,
          when_busy TEXT,
          head_sha TEXT,
          settle_json TEXT
        );
        INSERT INTO automation_runs(id, automation_id, automation_name, trigger, kind, event, subject_json, event_json, checks_json, start_json, state, workspace_id, target_name, message, outcome, timeline_json, scheduled_for, created_at, started_at, finished_at, submitted, attempts, retry_at, phase, skip_reason, batch_key, events_json, deliver_at, when_busy, head_sha, settle_json)
          SELECT id, automation_id, automation_name, trigger, kind, event, subject_json, event_json, checks_json, start_json, state, workspace_id, target_name, message, outcome, timeline_json, scheduled_for, created_at, started_at, finished_at, submitted, attempts, retry_at, phase, skip_reason, batch_key, events_json, deliver_at, when_busy, head_sha, settle_json FROM automation_runs_pre_webhook;
        DROP TABLE automation_runs_pre_webhook;
        CREATE INDEX IF NOT EXISTS automation_runs_automation ON automation_runs(automation_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS automation_runs_state ON automation_runs(state, created_at);
      `));
    }
    if (automations.length > 0) {
      for (const row of sql.exec<{ id: string; conditions_json: string }>(`SELECT id, conditions_json FROM automations WHERE conditions_json LIKE '%"kind":"author"%'`).toArray()) {
        sql.exec('UPDATE automations SET conditions_json=? WHERE id=?', JSON.stringify(z.array(z.unknown()).parse(JSON.parse(row.conditions_json)).flatMap(entry => {
          const legacy = LegacyAuthorConditionSchema.safeParse(entry);
          return legacy.success ? peopleAndBots(legacy.data) : [entry];
        })), row.id);
      }
    }
    const links = columns('automation_links');
    if (links.length > 0 && !links.includes('pull_request_json')) sql.exec('ALTER TABLE automation_links ADD COLUMN pull_request_json TEXT');
    if (links.length > 0 && !links.includes('repository')) sql.exec('ALTER TABLE automation_links ADD COLUMN repository TEXT');
    if (links.length > 0 && !links.includes('facts_json')) sql.exec('ALTER TABLE automation_links ADD COLUMN facts_json TEXT');
  }

  /** The project's automations, the limits and trust list they run under, its subject links, and the model roles a
   * started workspace may run as. */
  async list(projectIdInput: string): Promise<{ automations: AutomationView[]; settings: AutomationSettings; links: AutomationLinkView[]; modelRoles: string[] }> {
    const projectId = this.ensureProject(projectIdInput);
    const repositories = await this.repositories(projectId);
    return {
      automations: this.rows<AutomationRow>('SELECT * FROM automations ORDER BY COALESCE(change_name, name), id').map(row => this.automationView(projectId, row)),
      settings: this.settings(),
      links: this.rows<LinkRow>('SELECT * FROM automation_links ORDER BY COALESCE(activity_at, linked_at) DESC, subject_key').map(row => linkView(row, repositories)),
      modelRoles: await this.modelRoles(projectId),
    };
  }

  /** Each pull request linked to a workspace with its state as last read, the newest link first: the project agent's
   * workspace board shows them, with their repository when the project has more than one. */
  async pullRequestLinks(projectIdInput: string): Promise<Array<{ workspaceId: string; number: number; repository?: string; state: PullRequestState | null }>> {
    const projectId = this.ensureProject(projectIdInput);
    const repositories = await this.repositories(projectId);
    return this.rows<LinkRow>("SELECT * FROM automation_links WHERE subject_key LIKE 'pr:%' ORDER BY linked_at DESC, subject_key").map(row => {
      const view = linkView(row, repositories);
      return { workspaceId: row.workspace_id, number: view.subject.number ?? 0, ...(view.repository === undefined ? {} : { repository: view.repository }), state: view.pullRequest };
    });
  }

  /** Each pull request, issue and branch linked to a workspace, by its title: a search of workspaces finds them by it. */
  subjectLinks(projectIdInput: string): SubjectLink[] {
    this.ensureProject(projectIdInput);
    return this.rows<LinkRow>('SELECT * FROM automation_links ORDER BY linked_at DESC, subject_key').map((row) => {
      const { kind, number, title, url } = AutomationSubjectSchema.parse(JSON.parse(row.subject_json));
      return { workspaceId: row.workspace_id, kind, number, title, url };
    });
  }

  /** The pull requests linked to one workspace, each with its repository as `owner/name`; one of a repository the project
   * no longer has is left out. What an agent may do on GitHub in its own pull requests is decided by these. */
  async workspacePullRequests(projectIdInput: string, workspaceId: string): Promise<Array<{ repository: string; number: number }>> {
    const repositories = await this.repositories(this.ensureProject(projectIdInput));
    return this.rows<LinkRow>("SELECT * FROM automation_links WHERE subject_key LIKE 'pr:%' AND workspace_id = ? ORDER BY linked_at DESC, subject_key", workspaceId).flatMap(row => {
      const { number } = AutomationSubjectSchema.parse(JSON.parse(row.subject_json));
      const repository = repositories[row.repository === null ? 0 : repositoryIndex(repositories, row.repository)];
      return repository && number !== null ? [{ repository, number }] : [];
    });
  }

  /** A person's automation (`by`): it takes effect at once. */
  async create(input: { projectId: string; draft: AutomationDraftInput; by: EnabledBy }): Promise<AutomationOutcome<AutomationView>> {
    return settled(async () => {
      const projectId = this.ensureProject(input.projectId);
      const draft = checkDraft(input.draft);
      const id = this.save({ id: null, draft, targetName: await this.targetName(projectId, draft), proposal: null, createdBy: 'person', defaultKey: null, enabledBy: input.by });
      await this.changed(projectId);
      return this.automationView(projectId, this.requiredAutomation(id));
    });
  }

  /** A person's change (`by`): it takes effect at once and clears a proposal; a proposed change goes over the automation
   * it changes. */
  async update(input: { projectId: string; automationId: string; draft: AutomationDraftInput; by: EnabledBy }): Promise<AutomationOutcome<AutomationView>> {
    return settled(async () => {
      const projectId = this.ensureProject(input.projectId);
      const current = this.requiredAutomation(input.automationId);
      const draft = checkDraft(input.draft);
      const targetName = await this.targetName(projectId, draft);
      let id = current.id;
      if (current.change_of === null || current.proposal_json === null) this.save({ id, draft, targetName, proposal: null, createdBy: 'person', defaultKey: current.default_key, enabledBy: input.by });
      else if (draft.enabled) id = this.applyChange(current, current.change_of, draft, targetName, input.by);
      // Saved off, by someone who may not switch it on: it stays a proposal, and the approved automation goes on.
      else this.save({
        id, draft, targetName, proposal: ProposalSchema.parse(JSON.parse(current.proposal_json)),
        createdBy: 'projectAgent', defaultKey: null, enabledBy: null, change: { of: current.change_of, base: current.change_base },
      });
      await this.changed(projectId);
      return this.automationView(projectId, this.requiredAutomation(id));
    });
  }

  /** The project agent's automation, new or a change to one: it is Proposed and does not run until a person approves
   * it. A change to an approved automation waits beside it, one at a time, and that automation goes on as it is. Its test
   * is kept with it: the coming schedule times, or what it would do with recent recorded events. */
  async propose(input: { projectId: string; automationId?: string; draft: AutomationDraftInput; conversationId: string; by?: StoredProposal['by']; asked: string; reason: string }): Promise<AutomationOutcome<AutomationView>> {
    return settled(async () => {
      const projectId = this.ensureProject(input.projectId);
      const named = input.automationId === undefined ? null : this.requiredAutomation(input.automationId);
      const original = named?.change_of ? this.requiredAutomation(named.change_of) : named?.proposal_json === null ? named : null;
      const draft = checkDraft({ ...input.draft, enabled: false });
      const targetName = await this.targetName(projectId, draft);
      const now = Date.now();
      const tested = draft.trigger.kind === 'schedule' || draft.trigger.kind === 'manual' || draft.trigger.kind === 'board' ? dryRun(draft, targetName, 'a person', now).results
        : [...(await this.eventTest(projectId, { ...draft, targetName, id: '' }, null).catch((error: unknown) => ({ results: [{ label: 'Recorded events', result: `Not tested: ${errorMessage(error)}`, runs: false }] }))).results];
      const proposal = { conversationId: input.conversationId, ...(input.by === undefined ? {} : { by: input.by }), asked: input.asked, reason: input.reason, tested, proposedAt: now };
      const id = original === null
        ? this.save({ id: named?.id ?? null, draft, targetName, proposal, createdBy: 'projectAgent', defaultKey: named?.default_key ?? null, enabledBy: null })
        : this.save({
          id: this.rows<{ id: string }>('SELECT id FROM automations WHERE change_of=?', original.id)[0]?.id ?? null, draft, targetName, proposal,
          createdBy: 'projectAgent', defaultKey: null, enabledBy: null, change: { of: original.id, base: definitionOf(original) },
        });
      await this.changed(projectId);
      return this.automationView(projectId, this.requiredAutomation(id));
    });
  }

  /** A person (`by`) switches on a proposal at the revision they reviewed; a later change refuses it. */
  async approve(input: { projectId: string; automationId: string; revision: number; by: EnabledBy }): Promise<AutomationOutcome<AutomationView>> {
    return settled(async () => {
      const projectId = this.ensureProject(input.projectId);
      const automation = this.requiredAutomation(input.automationId);
      if (automation.revision !== input.revision) refuse('revision', `This automation changed since revision ${input.revision}; review revision ${automation.revision} before approving it`);
      if (automation.change_of !== null) {
        const { name, trigger, conditions, action, phases } = this.automation(automation);
        const draft = checkDraft({ name, trigger, conditions, action, ...(phases === undefined ? {} : { phases }), enabled: true });
        const id = this.applyChange(automation, automation.change_of, draft, await this.targetName(projectId, draft), input.by);
        await this.changed(projectId);
        return this.automationView(projectId, this.requiredAutomation(id));
      }
      if (automation.proposal_json !== null) {
        this.ctx.storage.sql.exec("UPDATE automations SET proposal_json=NULL, allow_json=json_set(allow_json, '$.proposed', 0), whole_allow_json=json_set(whole_allow_json, '$.proposed', 0), enabled=1, next_run_at=?, updated_at=?, enabled_by=?, enabled_by_name=?, paused_for=NULL, paused_for_name=NULL WHERE id=?",
          firstRunAt(automation.cron, wholeGrant(automation), Date.now()), Date.now(), input.by.principalId, input.by.name, automation.id);
        await this.changed(projectId);
      }
      return this.automationView(projectId, this.requiredAutomation(automation.id));
    });
  }

  /** Somebody (`principalId`, `name` then) left the team or this project: every automation they turned on is off, waiting
   * for someone to decide it (`settlePaused`), and its queued runs are skipped; a run already working finishes. Answers
   * every automation paused for them, those of an earlier call included, so calling it again changes nothing. */
  async pauseEnabledBy(input: { projectId: string; principalId: string; name: string }): Promise<{ automationId: string; name: string }[]> {
    const projectId = this.ensureProject(input.projectId);
    const now = Date.now();
    const paused = this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql.exec<{ id: string }>('UPDATE automations SET enabled=0, next_run_at=NULL, updated_at=?, paused_for=?, paused_for_name=? WHERE enabled=1 AND enabled_by=? RETURNING id',
        now, input.principalId, input.name, input.principalId).toArray();
      for (const { id } of rows) {
        for (const run of this.rows<RunRow>("SELECT * FROM automation_runs WHERE automation_id=? AND state='queued'", id)) this.finish(run, 'skipped', `Skipped: ${input.name}, who turned it on, left`, now);
      }
      return rows.length;
    });
    if (paused > 0) await this.changed(projectId);
    return this.rows<{ id: string; name: string }>('SELECT id, name FROM automations WHERE paused_for=? ORDER BY name, id', input.principalId).map((row) => ({ automationId: row.id, name: row.name }));
  }

  /** The automations still paused for `principalId`, each with what starts it and what it does in one line. */
  pausedAutomations(input: { projectId: string; principalId: string }): { automationId: string; revision: number; name: string; when: string; does: string }[] {
    this.ensureProject(input.projectId);
    return this.rows<AutomationRow>('SELECT * FROM automations WHERE paused_for=? ORDER BY name, id', input.principalId).map((row) => {
      const automation = this.automation(row);
      return { automationId: row.id, revision: row.revision, name: row.name, when: describeAutomationTrigger(automation.trigger), does: describeAutomationAction(automation.action, row.target_name) };
    });
  }

  /** A person (`by`) decides an automation paused when whoever turned it on left, at the revision they reviewed: `keep`
   * turns it on in their own name; otherwise it stays off. A later change refuses it, and so does one not paused. */
  async settlePaused(input: { projectId: string; automationId: string; revision: number; keep: boolean; by: EnabledBy }): Promise<AutomationOutcome<AutomationView>> {
    return settled(async () => {
      const projectId = this.ensureProject(input.projectId);
      const automation = this.requiredAutomation(input.automationId);
      if (automation.revision !== input.revision) refuse('revision', `This automation changed since revision ${input.revision}; review revision ${automation.revision} before deciding it`);
      if (automation.paused_for === null) refuse('paused', 'This automation is not paused: someone decided it already');
      const now = Date.now();
      if (input.keep) {
        this.ctx.storage.sql.exec('UPDATE automations SET enabled=1, next_run_at=?, updated_at=?, enabled_by=?, enabled_by_name=?, paused_for=NULL, paused_for_name=NULL WHERE id=?',
          automation.cron === null ? null : nextAutomationRunAt(automation.cron, now), now, input.by.principalId, input.by.name, automation.id);
      } else this.ctx.storage.sql.exec('UPDATE automations SET updated_at=?, paused_for=NULL, paused_for_name=NULL WHERE id=?', now, automation.id);
      await this.changed(projectId);
      return this.automationView(projectId, this.requiredAutomation(automation.id));
    });
  }

  /** Switches an automation off at once; a proposal stays a proposal, and one paused by a leaving is decided: off. */
  async disable(input: { projectId: string; automationId: string }): Promise<AutomationOutcome<AutomationView>> {
    return settled(async () => {
      const projectId = this.ensureProject(input.projectId);
      const automation = this.requiredAutomation(input.automationId);
      this.ctx.storage.sql.exec('UPDATE automations SET enabled=0, next_run_at=NULL, updated_at=?, paused_for=NULL, paused_for_name=NULL WHERE id=?', Date.now(), automation.id);
      await this.changed(projectId);
      return this.automationView(projectId, this.requiredAutomation(automation.id));
    });
  }

  /** The model role `role` of the project's inference profile is called `to` now, or is deleted (null): the automations
   * that start a workspace with it, and their runs still queued, start with that, or with the main role. Answers how
   * many automations changed. */
  async renameRole(input: { projectId: string; role: string; to: string | null }): Promise<number> {
    const projectId = this.ensureProject(input.projectId);
    const changed = this.ctx.storage.transactionSync(() => {
      const { sql } = this.ctx.storage;
      sql.exec("UPDATE automation_runs SET start_json=json_set(start_json, '$.role', ?) WHERE state='queued' AND json_extract(start_json, '$.role')=?", input.to, input.role);
      return sql.exec("UPDATE automations SET revision=revision+1, updated_at=?, action_json=CASE WHEN ?2 IS NULL THEN json_remove(action_json, '$.role') ELSE json_set(action_json, '$.role', ?2) END WHERE json_extract(action_json, '$.role')=?3 RETURNING id", Date.now(), input.to, input.role).toArray().length;
    });
    if (changed > 0) await this.changed(projectId);
    return changed;
  }

  /** Dismisses a proposal from its card in the conversation; false when it was decided elsewhere meanwhile, and an
   * automation somebody approved stays. */
  async decline(input: { projectId: string; automationId: string }): Promise<boolean> {
    const projectId = this.ensureProject(input.projectId);
    if (this.rows('SELECT id FROM automations WHERE id=? AND proposal_json IS NOT NULL', input.automationId).length === 0) return false;
    this.ctx.storage.transactionSync(() => this.remove(input.automationId, Date.now()));
    await this.changed(projectId);
    return true;
  }

  /** Deletes an automation, or dismisses a proposal, with its workspace exceptions. Its queued runs are skipped; a run
   * already working finishes and its history stays. */
  async delete(input: { projectId: string; automationId: string }): Promise<AutomationOutcome<{ projectId: string; automationId: string; deleted: boolean }>> {
    return settled(async () => {
      const projectId = this.ensureProject(input.projectId);
      const automation = this.requiredAutomation(input.automationId);
      const now = Date.now();
      this.ctx.storage.transactionSync(() => this.remove(automation.id, now));
      await this.changed(projectId);
      return { projectId, automationId: automation.id, deleted: true };
    });
  }

  /** A person starts one run now of a schedule or manual automation, or of a watch on what its repository published
   * last; a proposal never runs. An automation that runs on GitHub events runs on one with `runOnEvent`. */
  async runNow(input: { projectId: string; automationId: string; requestedBy: string }): Promise<AutomationOutcome<AutomationRunView>> {
    return settled(async () => {
      const projectId = this.ensureProject(input.projectId);
      const row = this.requiredAutomation(input.automationId);
      if (row.proposal_json !== null) refuse('proposal', 'Approve this automation before it runs');
      const automation = this.automation(row);
      if (automation.trigger.kind === 'github' || automation.trigger.kind === 'label' || automation.trigger.kind === 'webhook') refuse('trigger', automation.trigger.kind === 'webhook' ? 'This automation runs on inbound HTTP POST webhooks to its webhook endpoint' : 'This automation runs on GitHub events: test it with a past event, then choose Run it');
      if (automation.trigger.kind === 'board') refuse('trigger', 'This automation runs when a workspace comes to what it watches for on the board');
      const active = this.activeRun(automation.id);
      if (active) throw new AutomationRefusal({ kind: 'alreadyRunning', automationId: automation.id, runId: active.id });
      const now = Date.now();
      let runId: string;
      if (automation.trigger.kind === 'watch') {
        const [event] = await this.watchedEvents(projectId, automation.trigger, 1);
        if (!event) refuse('trigger', `${await this.watchedRepository(projectId, automation.trigger)} has published no ${AUTOMATION_WATCH_LABEL[automation.trigger.on].toLowerCase()} yet`);
        const plan = await this.evaluate(projectId, automation, this.eventContext(projectId, event, await accountObject(this.env.GITHUB_APP, this.env.ACCOUNT_ID).botHandle()));
        runId = this.ctx.storage.transactionSync(() => this.recordRun(automation, { trigger: 'event', event, replayedBy: input.requestedBy }, plan, now));
      } else {
        const firing: Firing = { trigger: 'manual', requestedBy: input.requestedBy };
        const rawPlan = automation.action.kind === 'codemode'
          ? await this.runCodemodeAutomationStep(projectId, automation, 'manual', { kind: 'manual', requestedBy: input.requestedBy }, 'default', null, null, false)
          : this.messagePlan(projectId, automation, firing);
        const plan = await this.reach(projectId, automation, rawPlan);
        runId = this.ctx.storage.transactionSync(() => this.recordRun(automation, firing, plan, now));
      }
      await this.changed(projectId);
      return this.runView(projectId, this.requiredRun(runId));
    });
  }

  /** Run it: a saved automation acts once on a recorded delivery, its trust and conditions checked as on arrival. */
  async runOnEvent(input: { projectId: string; automationId: string; deliveryId: string; requestedBy: string }): Promise<AutomationOutcome<AutomationRunView>> {
    return settled(async () => {
      const projectId = this.ensureProject(input.projectId);
      const row = this.requiredAutomation(input.automationId);
      if (row.proposal_json !== null) refuse('proposal', 'Approve this automation before it runs');
      const automation = this.automation(row);
      const event = await this.recordedEvent(projectId, input.deliveryId);
      if (!triggerMatches(automation.trigger, event)) refuse('deliveryId', `${automation.name} does not run on ${automationEventName(event)}`);
      const context = this.eventContext(projectId, event, await accountObject(this.env.GITHUB_APP, this.env.ACCOUNT_ID).botHandle());
      const plan = await this.evaluate(projectId, automation, context);
      const runId = this.ctx.storage.transactionSync(() => this.recordRun(automation, { trigger: 'event', event, replayedBy: input.requestedBy }, plan, Date.now()));
      await this.changed(projectId);
      return this.runView(projectId, this.requiredRun(runId));
    });
  }

  /** A GitHub delivery: for this project's repository, or a release, tag or deployment of any repository (a watch may
   * name any). Links by branch first, and a push to a pull request drops the check results its waiting batches hold for
   * the commit before (`dropReplacedChecks`); then every switched-on automation whose trigger starts on it records a
   * run, skipped ones included; a watch records each release, tag or deployment it has seen, so one a check also finds
   * runs once. An event that reaches a workspace or the project agent joins its automation's batch for the subject when
   * one is open (`addToBatch`). Deliveries are taken one at a time, so two events never open two batches for one key.
   * Returns the number of automations the event matched. */
  async receive(input: { projectId: string; event: AutomationEvent; bot: string | null }): Promise<number> {
    const received = this.receiving.then(() => this.receiveOne(input));
    this.receiving = received.catch(() => undefined);
    return received;
  }

  /** The delivery `receive` takes now; the next waits for it. */
  private receiving: Promise<unknown> = Promise.resolve();

  private async receiveOne(input: { projectId: string; event: AutomationEvent; bot: string | null }): Promise<number> {
    const projectId = this.ensureProject(input.projectId);
    const event = AutomationEventSchema.parse(input.event);
    const context = this.eventContext(projectId, event, input.bot);
    const repositories = await context.repositories();
    const own = repositoryIndex(repositories, event.repository) >= 0;
    if (own && input.bot !== null) this.addDefaultAutomations(input.bot);
    if (own) {
      const qualifier = qualifierOf(repositories, event.repository);
      await this.linkFromEvent(projectId, event, qualifier);
      this.dropReplacedChecks(event, qualifier, repositories, Date.now());
    }
    const matching: Automation[] = [];
    for (const row of this.rows<AutomationRow>('SELECT * FROM automations WHERE enabled=1 AND proposal_json IS NULL ORDER BY default_key IS NOT NULL, name, id')) {
      const automation = this.automation(row);
      if (automation.trigger.kind === 'watch') {
        if (event.watchKey === null || !triggerMatches(automation.trigger, event, await this.watchedRepository(projectId, automation.trigger))) continue;
        if (!this.markSeen(automation.id, event.watchKey, Date.now())) continue;
      } else if (!own || !triggerMatches(automation.trigger, event)) continue;
      matching.push(automation);
    }
    if (!own && matching.length === 0) return 0;
    for (const automation of matching) {
      const plan = await this.evaluate(projectId, automation, context)
        .catch((error: unknown) => failedPlan(`Failed: ${errorMessage(error)}`));
      const subject = event.subjects[0];
      const batch = plan.ended === null && automation.trigger.kind === 'github' && plan.kind !== 'start' && plan.workspaceId !== null && subject
        ? `${automation.id} ${automationSubjectKey(subject, qualifierOf(repositories, event.repository))} ${plan.workspaceId}` : null;
      const joined = batch === null ? null : await this.addToBatch(projectId, automation, batch, event);
      const runId = joined ?? this.ctx.storage.transactionSync(() => this.recordRun(automation, { trigger: 'event', event, replayedBy: null }, plan, Date.now(), { batch }));
      const state = this.requiredRun(runId).state;
      if (plan.sendsTo !== null && (state === 'queued' || state === 'running')) context.sentTo.set(plan.sendsTo, automation.name);
    }
    await this.changed(projectId);
    return matching.length;
  }

  /**
   * Adds `event` to its automation's open batch for the subject and target, returning the batch's run; null when none
   * is open, so the event opens one. A batch is open while it waits to be delivered (each event moves its delivery to
   * 90 s later, at most 10 minutes after its first), and while its message waits in the workspace's inbox: then the
   * waiting message takes the new text, still one input. A queued message waits for the running turn to end; a steered
   * one only for that turn's next tool boundary, so later events start a new batch sooner. A message the workspace has
   * placed (or cannot update) no longer changes. A check result for another commit than the batch's opens a new batch.
   */
  private async addToBatch(projectId: string, automation: Automation, batch: string, event: AutomationEvent): Promise<string | null> {
    const open = this.rows<RunRow>("SELECT * FROM automation_runs WHERE batch_key=? AND (state='queued' OR (state='running' AND submitted=1 AND started_at IS NULL)) ORDER BY created_at DESC, rowid DESC LIMIT 1", batch)[0];
    if (!open || open.workspace_id === null) return null;
    const check = event.event === 'check_suite';
    if (check && open.head_sha !== null && event.headSha !== null && event.headSha !== open.head_sha) return null;
    const events = [...runEvents(open), event];
    // A check result joining a settled batch is listed as it came; a waiting batch reads the check suites again.
    const prior = settleOf(open);
    const settle: Settle | null = prior !== null && check ? { ...prior, suites: null } : prior;
    const message = eventMessage(open.id, automation, events, settle?.suites ?? null);
    if (open.state === 'running') {
      const updated = await accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${open.workspace_id}`)
        .runtimeAutomationUpdate({ projectId, workspaceId: open.workspace_id, requestId: `${AUTOMATION_REQUEST_PREFIX}${open.id}`, text: message })
        .catch((error: unknown) => {
          console.warn(JSON.stringify({ event: 'automation_batch_update_failed', projectId, runId: open.id, message: errorMessage(error) }));
          return false;
        });
      if (!updated) return null;
    }
    const now = Date.now();
    const current = this.requiredRun(open.id);
    const deliverAt = current.state === 'queued' ? Math.min(now + BATCH_QUIET_MS, current.created_at + BATCH_MAX_MS) : current.deliver_at;
    const waits = current.state === 'queued' ? 'it is delivered 90 s after the latest event'
      : current.when_busy === 'followUp' ? 'its message waits for the running turn to end' : 'its message waits for the running turn\'s next tool boundary';
    this.ctx.storage.sql.exec('UPDATE automation_runs SET events_json=?, message=?, deliver_at=?, head_sha=?, settle_json=?, timeline_json=? WHERE id=?', JSON.stringify(events), message, deliverAt,
      current.head_sha ?? (check ? event.headSha : null), settle === null ? null : JSON.stringify(settle),
      timelineWith(current, now, `${describeAutomationEvent(event)} joined the batch (${automationEventCount(messageEvents(events, settle?.suites ?? null))}); ${waits}`), current.id);
    return current.id;
  }

  /**
   * A pull request's batch, due for delivery, settles on GitHub first (docs/AUTOMATIONS-DESIGN.md §7). Check results
   * wait until every check suite GitHub lists for the head commit has completed; a suite still queued with no check runs
   * once the batch went quiet never started, and is not waited for. Reviews and comments wait while a review bot works
   * on the head commit. Check results for an earlier commit are dropped, and a batch left with none is skipped. A held
   * batch reads GitHub again `SETTLE_RECHECK_MS` later; `BATCH_MAX_MS` after its first event it is delivered as it
   * stands. A settled batch lists the check suites in place of its check results, and its delivery time is cleared, so
   * it is not read again while it waits for a slot. One GitHub cannot answer for is delivered without waiting. The
   * timeline says what it waited for.
   */
  private async settle(projectId: string, run: RunRow, now: number): Promise<void> {
    const events = runEvents(run);
    const first = events[0];
    const subject = run.subject_json === null ? null : AutomationSubjectSchema.parse(JSON.parse(run.subject_json));
    const checks = events.some(event => event.event === 'check_suite');
    if (!first || subject?.kind !== 'pullRequest' || subject.number === null || (!checks && !events.some(event => FEEDBACK_EVENTS[event.event]))) return;
    const named = automationSubjectName(subject);
    const authors = [...new Set(events.flatMap(event => FEEDBACK_EVENTS[event.event] && event.author !== null && isBotLogin(event.author) ? [event.author] : []))];
    const read: PullRequestSettling | { error: string } = await accountObject(this.env.GITHUB_APP, this.env.ACCOUNT_ID).pullRequestSettling(first.repository, subject.number, authors, projectId)
      .then(result => {
        // An RPC result holds its call's resources until disposed: keep a plain copy and free them now.
        const copy = structuredClone(result);
        result[Symbol.dispose]();
        return copy;
      }, (error: unknown) => ({ error: errorMessage(error) }));
    this.ctx.storage.transactionSync(() => {
      const current = this.run(run.id);
      // An event joined (and set the next delivery time), or the run ended, while GitHub was read.
      if (current?.state !== 'queued' || current.events_json !== run.events_json) return;
      if ('error' in read) {
        this.ctx.storage.sql.exec('UPDATE automation_runs SET deliver_at=NULL, timeline_json=? WHERE id=?', timelineWith(current, now, `Could not read ${named}'s checks on GitHub (${read.error}); delivered without waiting`), current.id);
        return;
      }
      const short = read.headSha.slice(0, 7);
      const kept = events.filter(event => event.event !== 'check_suite' || event.headSha === read.headSha);
      if (kept.length === 0) {
        this.finish(current, 'skipped', `Skipped: ${named} moved on to ${short}, a later commit than these checks ran on`, now);
        return;
      }
      const timeline = TimelineSchema.parse(JSON.parse(current.timeline_json));
      const dropped = events.length - kept.length;
      if (dropped > 0) timeline.push({ at: now, label: `Dropped ${dropped} check ${dropped === 1 ? 'result' : 'results'} for an earlier commit than ${named}'s head ${short}` });
      const suites = kept.some(event => event.event === 'check_suite') ? read.suites : null;
      const running = (suites ?? []).filter(suite => suite.status !== 'completed' && !neverStarted(suite));
      const bots = kept.some(event => FEEDBACK_EVENTS[event.event]) ? read.reviewBots : [];
      const prior = settleOf(current);
      const waited = [...new Set([...prior?.bots ?? [], ...bots])];
      const cap = current.created_at + BATCH_MAX_MS;
      let waiting: string | null = null;
      if (now < cap && (running.length > 0 || bots.length > 0)) {
        const suitesWaited = running.length > 0 ? [`${running.length} of ${suites?.length ?? 0} check suites on ${short} (${running.map(suite => suite.app).join(', ')})`] : [];
        waiting = `Waiting for ${[...suitesWaited, ...bots].join(' and ')}`;
        if (waiting !== prior?.waiting) timeline.push({ at: now, label: waiting });
      } else {
        if (suites !== null && suites.length > 0) {
          const done = suites.filter(suite => suite.status === 'completed').length;
          const never = suites.filter(neverStarted);
          timeline.push({ at: now, label: [
            running.length > 0 ? `Delivered at the 10-minute limit: ${done} of ${suites.length} check suites on ${short} completed; still running: ${running.map(suite => suite.app).join(', ')}` : `Waited for ${done} of ${suites.length} check suites on ${short}`,
            ...never.length > 0 ? [`never started: ${never.map(suite => suite.app).join(', ')}`] : [],
          ].join('; ') });
        }
        if (bots.length > 0) timeline.push({ at: now, label: `Delivered at the 10-minute limit; still working: ${bots.join(', ')}` });
        else if (waited.length > 0) timeline.push({ at: now, label: `Waited for ${waited.join(', ')}` });
      }
      const automation = this.automation(this.requiredAutomation(current.automation_id));
      const settle: Settle = { suites, bots: waited, waiting };
      this.ctx.storage.sql.exec('UPDATE automation_runs SET events_json=?, message=?, deliver_at=?, settle_json=?, timeline_json=? WHERE id=?', JSON.stringify(kept), eventMessage(current.id, automation, kept, suites),
        waiting === null ? null : Math.min(now + SETTLE_RECHECK_MS, cap), JSON.stringify(settle), JSON.stringify(timeline), current.id);
    });
  }

  /** A push to a pull request (`synchronize`, a new head commit) drops the check results its waiting batches hold for
   * earlier commits: a batch left with none is skipped, one with reviews or comments keeps them. A batch keeps its
   * commit, so check results for the new one open a batch of their own. */
  private dropReplacedChecks(event: AutomationEvent, qualifier: string | null, repositories: readonly string[], now: number): void {
    const subject = event.subjects[0];
    const sha = event.headSha;
    if (event.event !== 'pull_request' || event.action !== 'synchronize' || subject?.kind !== 'pullRequest' || sha === null) return;
    const key = automationSubjectKey(subject, qualifier);
    const named = automationSubjectName(subject);
    const short = sha.slice(0, 7);
    this.ctx.storage.transactionSync(() => {
      for (const run of this.rows<RunRow>("SELECT * FROM automation_runs WHERE state='queued' AND batch_key IS NOT NULL")) {
        if (runSubjectKey(run, repositories) !== key) continue;
        const events = runEvents(run);
        const kept = events.filter(item => item.event !== 'check_suite' || item.headSha === sha);
        const dropped = events.length - kept.length;
        if (dropped === 0) continue;
        if (kept.length === 0) {
          this.finish(run, 'skipped', `Skipped: a push to ${named} (${short}) replaced the commit these checks ran on`, now);
          continue;
        }
        const prior = settleOf(run);
        this.ctx.storage.sql.exec('UPDATE automation_runs SET events_json=?, message=?, settle_json=?, timeline_json=? WHERE id=?', JSON.stringify(kept),
          eventMessage(run.id, this.automation(this.requiredAutomation(run.automation_id)), kept, null), prior === null ? null : JSON.stringify({ ...prior, suites: null }),
          timelineWith(run, now, `A push to ${named} (${short}) dropped ${dropped} check ${dropped === 1 ? 'result' : 'results'} for the commit before it; the rest is kept`), run.id);
      }
    });
  }

  /** The default automations, each offered once per project (a person may delete or change them afterwards). */
  async addDefaults(input: { projectId: string; bot: string }): Promise<void> {
    const projectId = this.ensureProject(input.projectId);
    if (this.addDefaultAutomations(input.bot)) await this.changed(projectId);
  }

  /** The GitSpace project's release automation, added once (a person may change or delete it afterwards). */
  async addGitSpaceReleases(input: { projectId: string }): Promise<void> {
    const projectId = this.ensureProject(input.projectId);
    if (this.ctx.storage.sql.exec("INSERT OR IGNORE INTO automation_defaults_offered(key) VALUES('gitspace-releases')").rowsWritten === 0) return;
    if (this.rows('SELECT id FROM automations WHERE name=? OR default_key=?', GITSPACE_RELEASES_AUTOMATION.name, 'gitspace-releases').length === 0) {
      this.save({ id: null, draft: checkDraft(GITSPACE_RELEASES_AUTOMATION), targetName: 'the project agent', proposal: null, createdBy: 'person', defaultKey: 'gitspace-releases', enabledBy: null });
    }
    await this.changed(projectId);
  }

  /** A queued run, or one its workspace has not started, is skipped; one whose agent has started stops that agent. */
  async cancelRun(input: { projectId: string; runId: string }): Promise<AutomationOutcome<AutomationRunView>> {
    return settled(async () => {
      const projectId = this.ensureProject(input.projectId);
      const run = this.requiredRun(input.runId);
      const unstarted = run.kind === 'start' && !StartSchema.parse(JSON.parse(run.start_json ?? 'null')).created;
      if (run.state === 'queued' || (run.state === 'running' && unstarted)) this.finish(run, 'skipped', 'Cancelled', Date.now());
      else if (run.state === 'running' && run.workspace_id !== null) {
        const receipt = await accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${run.workspace_id}`)
          .runtimeAutomationCancel({ projectId, workspaceId: run.workspace_id, requestId: `${AUTOMATION_REQUEST_PREFIX}${run.id}` });
        // The workspace may have reported the turn while the cancel was on its way.
        const current = this.requiredRun(run.id);
        if (current.state === 'running') {
          if (receipt.state === 'withdrawn') this.finish(current, 'skipped', 'Cancelled', Date.now());
          else if (receipt.state === 'failed') this.finish(current, 'failed', 'Cancelled: the workspace agent was stopped', Date.now());
          else if (receipt.state === 'succeeded') this.finish(current, 'finished', 'Finished', Date.now());
        }
      }
      await this.changed(projectId);
      return this.runView(projectId, this.requiredRun(run.id));
    });
  }

  /** Run again: a GitHub event run that ended is recorded again with all its events and delivered at once, as one
   * message; trust, conditions and the target are checked again on its first event. */
  async retryRun(input: { projectId: string; runId: string; requestedBy: string }): Promise<AutomationOutcome<AutomationRunView>> {
    return settled(async () => {
      const projectId = this.ensureProject(input.projectId);
      const run = this.requiredRun(input.runId);
      if (run.state === 'queued' || run.state === 'running') refuse('runId', 'This run has not ended: cancel it, or wait for it to end');
      const events = runEvents(run);
      const first = events[0];
      if (!first) refuse('runId', 'Only a run on GitHub events runs again; start a schedule or manual automation with Run now');
      const row = this.requiredAutomation(run.automation_id);
      if (row.proposal_json !== null) refuse('proposal', 'Approve this automation before it runs');
      const automation = this.automation(row);
      const plan = await this.evaluate(projectId, automation, this.eventContext(projectId, first, await accountObject(this.env.GITHUB_APP, this.env.ACCOUNT_ID).botHandle()));
      const runId = this.ctx.storage.transactionSync(() => this.recordRun(automation, { trigger: 'event', event: first, replayedBy: input.requestedBy }, plan, Date.now(), { events }));
      await this.changed(projectId);
      return this.runView(projectId, this.requiredRun(runId));
    });
  }

  /** The project's runs, or one automation's, newest first. */
  async runs(input: { projectId: string; automationId?: string; limit?: number }): Promise<AutomationOutcome<AutomationRunView[]>> {
    return settled(() => {
      const projectId = this.ensureProject(input.projectId);
      const limit = input.limit ?? 50;
      if (input.automationId === undefined) return this.rows<RunRow>('SELECT * FROM automation_runs ORDER BY created_at DESC, rowid DESC LIMIT ?', limit).map(row => this.runView(projectId, row));
      const rows = this.rows<RunRow>('SELECT * FROM automation_runs WHERE automation_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?', input.automationId, limit);
      if (rows.length === 0) this.requiredAutomation(input.automationId);
      return rows.map(row => this.runView(projectId, row));
    });
  }

  /** What a draft would do, without saving or running it: a schedule's coming times; for GitHub events, what it would do
   * with recent recorded deliveries, or with one (`deliveryId`) its checks and instruction. Trust is checked as it would
   * be on arrival. (`test` names a Workers event handler; RPC cannot call it.) */
  async testDraft(input: { projectId: string; draft: AutomationDraftInput; requestedBy: string; deliveryId?: string }): Promise<AutomationOutcome<AutomationTest>> {
    return settled(async () => {
      const projectId = this.ensureProject(input.projectId);
      const draft = checkDraft(input.draft);
      const targetName = await this.targetName(projectId, draft);
      if (draft.trigger.kind === 'schedule' || draft.trigger.kind === 'manual' || draft.trigger.kind === 'board') return { ...dryRun(draft, targetName, input.requestedBy, Date.now()), checks: [] };
      return this.eventTest(projectId, { ...draft, targetName, id: '' }, draft.trigger.kind === 'watch' ? null : input.deliveryId ?? null);
    });
  }

  /** The repository's recorded deliveries, newest first, for Test with a past event. */
  async recordedEvents(input: { projectId: string; limit: number }): Promise<AutomationRecordedEvent[]> {
    const projectId = this.ensureProject(input.projectId);
    const repository = await this.repository(projectId);
    if (repository === null) return [];
    const events = await accountObject(this.env.GITHUB_APP, this.env.ACCOUNT_ID).recordedEvents(repository, input.limit, projectId);
    return events.map(event => ({ deliveryId: event.deliveryId, event: automationEventName(event), label: describeAutomationEvent(event), receivedAt: new Date(event.receivedAt) }));
  }

  /** The distinct authors of the repository's latest recorded deliveries of `events`, people apart from bots, each
   * newest first: the People and Bots conditions suggest them. */
  async recordedAuthors(input: { projectId: string; events: readonly AutomationAuthorEvent[] }): Promise<AutomationAuthors> {
    const projectId = this.ensureProject(input.projectId);
    const repository = await this.repository(projectId);
    if (repository === null) return { people: [], bots: [] };
    const recorded = await accountObject(this.env.GITHUB_APP, this.env.ACCOUNT_ID).recordedAuthors(repository, [...new Set(input.events)], SUGGESTED_AUTHOR_EVENTS, projectId);
    const seen = new Map<string, { login: string; count: number; lastSeenAt: Date }>();
    for (const { login, receivedAt } of recorded) {
      const known = seen.get(login.toLowerCase());
      if (known) known.count += 1;
      else seen.set(login.toLowerCase(), { login, count: 1, lastSeenAt: new Date(receivedAt) });
    }
    const authors: AutomationAuthor[] = [...seen.values()];
    return { people: authors.filter(author => !isBotLogin(author.login)), bots: authors.filter(author => isBotLogin(author.login)) };
  }

  /** Links a pull request, issue or branch to a workspace. Refuses silently stealing a link from another active
   * workspace unless `replace: true`, and posts a passive notice in the losing workspace when a link moves. A link to a
   * closed workspace reopens it. */
  async link(input: { projectId: string; subject: AutomationSubjectRef; workspaceId: string; source: 'person' | 'agent'; detail: string; replace?: boolean }): Promise<AutomationOutcome<AutomationLinkView>> {
    return settled(async () => {
      const projectId = this.ensureProject(input.projectId);
      const authority = accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`);
      const workspace = await authority.getWorkspace(input.workspaceId);
      if (!workspace || workspace.kind !== 'worktree' || workspace.lifecycle === 'deleting') refuse('workspaceId', `Workspace ${input.workspaceId} is not a workspace of this project`);
      if (workspace.lifecycle !== 'active' && workspace.lifecycle !== 'archived') refuse('workspaceId', `Workspace ${workspace.name} is ${workspace.lifecycle}; link an active or closed workspace`);
      const repositories = await this.repositories(projectId);
      const named = input.subject.kind === 'branch' ? undefined : input.subject.repository;
      const index = named === undefined ? 0 : repositoryIndex(repositories, named);
      if (index < 0) refuse('subject', `${named} is not a GitHub repository of this project`);
      const qualifier = named === undefined ? null : qualifierOf(repositories, named);
      const key = automationSubjectKey(input.subject, qualifier);
      const known = this.linkRow(key);
      const subject: AutomationSubject = known ? AutomationSubjectSchema.parse(JSON.parse(known.subject_json))
        : { kind: input.subject.kind, number: input.subject.kind === 'branch' ? null : input.subject.number, branch: input.subject.kind === 'branch' ? input.subject.branch : null, title: '', url: null };
      const subjectLabel = subject.kind === 'pullRequest' ? `PR #${subject.number}` : subject.kind === 'issue' ? `issue #${subject.number}` : `branch ${subject.branch}`;
      let displacedWorkspaceId: string | null = null;
      if (known && known.workspace_id !== workspace.id) {
        const previous = await authority.getWorkspace(known.workspace_id);
        if (previous && previous.kind === 'worktree' && previous.lifecycle === 'active') {
          if (!input.replace) {
            refuse('subject', `${subjectLabel} is already linked to active workspace "${previous.id}" (${previous.name}, phase: ${previous.phase ?? 'plan'}). Reuse that workspace instead${subject.kind === 'pullRequest' ? ' (it also merges the PR when told to)' : ''}, or pass replace: true to move the link to "${workspace.id}" (which notifies "${previous.id}").`);
          }
          displacedWorkspaceId = previous.id;
        }
      }
      if (workspace.lifecycle === 'archived') await this.reopen(projectId, workspace.id);
      this.putLink(subject, qualifier, workspace.id, input.source, input.detail, Date.now());
      if (subject.kind === 'pullRequest' && subject.number !== null) await this.readPullRequest(projectId, repositories[index] ?? '', qualifier, subject.number);
      await this.changed(projectId);
      if (displacedWorkspaceId) {
        const noticeText = `${subjectLabel} link moved to workspace "${workspace.name}" (${workspace.id}) by ${input.detail}.`;
        await acrossRelease(() => accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${displacedWorkspaceId}`)
          .runtimeWorkspaceNotice({ projectId, workspaceId: displacedWorkspaceId }, noticeText, 'Link moved'))
          .catch(() => {});
      }
      const row = this.linkRow(key);
      if (!row) throw new Error(`The link for ${key} was not stored`);
      return linkView(row, repositories);
    });
  }

  async unlink(input: { projectId: string; subject: AutomationSubjectRef }): Promise<boolean> {
    const projectId = this.ensureProject(input.projectId);
    const named = input.subject.kind === 'branch' ? undefined : input.subject.repository;
    const key = automationSubjectKey(input.subject, named === undefined ? null : qualifierOf(await this.repositories(projectId), named));
    const removed = this.ctx.storage.sql.exec('DELETE FROM automation_links WHERE subject_key=? RETURNING subject_key', key).toArray().length > 0;
    if (removed) await this.changed(projectId);
    return removed;
  }

  /** Only people change the limits and the trust list; every automation of the project runs under them. */
  async updateSettings(input: { projectId: string; settings: AutomationSettings }): Promise<AutomationSettings> {
    const projectId = this.ensureProject(input.projectId);
    const settings = SettingsSchema.parse(input.settings);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('INSERT INTO automation_settings(id, concurrency, daily_run_cap) VALUES(1, ?, ?) ON CONFLICT(id) DO UPDATE SET concurrency=excluded.concurrency, daily_run_cap=excluded.daily_run_cap', settings.concurrency, settings.dailyRunCap);
      this.ctx.storage.sql.exec('DELETE FROM automation_trusted');
      for (const login of settings.trusted) this.ctx.storage.sql.exec('INSERT OR IGNORE INTO automation_trusted(login) VALUES(?)', login);
    });
    await this.changed(projectId);
    return this.settings();
  }

  /** The project's exceptions: per automation, workspace and phase, whether a person turned it on or off there. */
  exceptions(projectIdInput: string): AutomationException[] {
    this.ensureProject(projectIdInput);
    return this.rows<ExceptionRow>('SELECT * FROM automation_exceptions ORDER BY automation_id, workspace_id, phase').map(exceptionView);
  }

  /** A person turns an automation on or off for one workspace in one phase, whatever its phases; `enabled` null removes
   * the exception. Returns the exception, or null once removed. */
  async setException(input: { projectId: string; automationId: string; workspaceId: string; phase: AutomationMode; enabled: boolean | null; by: string }): Promise<AutomationOutcome<AutomationException | null>> {
    return settled(async () => {
      const projectId = this.ensureProject(input.projectId);
      const automation = this.requiredAutomation(input.automationId);
      const phase = z.enum(AUTOMATION_MODES).parse(input.phase);
      if (input.enabled === null) {
        const removed = this.ctx.storage.sql.exec('DELETE FROM automation_exceptions WHERE automation_id=? AND workspace_id=? AND phase=?', automation.id, input.workspaceId, phase).rowsWritten > 0;
        if (removed) await this.changed(projectId);
        return null;
      }
      const workspace = await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).getWorkspace(input.workspaceId);
      if (!workspace || workspace.kind !== 'worktree' || workspace.lifecycle === 'deleting') refuse('workspaceId', `Workspace ${input.workspaceId} is not a workspace of this project`);
      const row = this.ctx.storage.sql.exec<ExceptionRow>(`
        INSERT INTO automation_exceptions(automation_id, workspace_id, phase, enabled, at, by) VALUES(?, ?, ?, ?, ?, ?)
        ON CONFLICT(automation_id, workspace_id, phase) DO UPDATE SET enabled=excluded.enabled, at=excluded.at, by=excluded.by
        RETURNING *
      `, automation.id, workspace.id, phase, input.enabled ? 1 : 0, Date.now(), input.by).one();
      await this.changed(projectId);
      return exceptionView(row);
    });
  }

  /** Who enabled the automation whose run `runId` is running in `workspaceId` (Q-V16: an automation runs approved scripts
   * with secrets as that person); null when nobody did, or no such run is running there. */
  runEnabledBy(input: { projectId: string; runId: string; workspaceId: string }): string | null {
    this.ensureProject(input.projectId);
    const run = this.run(input.runId);
    if (!run || run.workspace_id !== input.workspaceId || run.state !== 'running') return null;
    return this.rows<{ enabled_by: string | null }>('SELECT enabled_by FROM automations WHERE id=?', run.automation_id)[0]?.enabled_by ?? null;
  }

  /** The workspace's word on a run's turn. Idempotent: a report the workspace sends again changes nothing. */
  async runTurnChanged(raw: AutomationTurnReport): Promise<void> {
    const report = AutomationTurnReportSchema.parse(raw);
    const projectId = this.ensureProject(report.projectId);
    const run = report.requestId.startsWith(AUTOMATION_REQUEST_PREFIX) ? this.run(report.requestId.slice(AUTOMATION_REQUEST_PREFIX.length)) : undefined;
    if (!run || run.workspace_id !== report.workspaceId || run.state !== 'running') return;
    const now = Date.now();
    if (report.state === 'running') {
      if (run.started_at !== null) return;
      // A report proves the submission arrived, whatever became of the call that made it.
      this.ctx.storage.sql.exec('UPDATE automation_runs SET started_at=?, submitted=1, retry_at=NULL, timeline_json=? WHERE id=?', now, timelineWith(run, now, 'The agent started working'), run.id);
    } else {
      const end = TURN_END[report.outcome];
      this.finish(run, end.state, end.outcome(report.text), now, end.label);
    }
    await this.changed(projectId);
  }

  /** The project is deleted: its automations, runs, links and alarm go with it. */
  async erase(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  async alarm(): Promise<void> {
    const projectId = this.rows<{ project_id: string }>('SELECT project_id FROM automation_identity WHERE id=1')[0]?.project_id;
    if (projectId === undefined) return;
    await this.checkWatches(projectId);
    await this.fireCodemodeTimers(projectId, Date.now());
    const now = Date.now();
    // Each due schedule's plan reads its workspace's phase before the transaction records it.
    const due: Array<{ row: AutomationRow; cron: string; automation: Automation; firing: Firing; plan: RunPlan }> = [];
    for (const row of this.rows<AutomationRow>('SELECT * FROM automations WHERE next_run_at <= ? ORDER BY next_run_at, id', now)) {
      if (row.cron === null || row.next_run_at === null) continue;
      const automation = this.automation(row);
      const firing: Firing = { trigger: 'schedule', scheduledFor: row.next_run_at };
      const rawPlan = automation.action.kind === 'codemode'
        ? await this.runCodemodeAutomationStep(projectId, automation, 'schedule', { kind: 'schedule', scheduledFor: row.next_run_at }, 'default', null, null, false)
        : this.messagePlan(projectId, automation, firing);
      const plan = await this.reach(projectId, automation, rawPlan).catch((error: unknown) => failedPlan(`Failed: ${errorMessage(error)}`));
      due.push({ row, cron: row.cron, automation, firing, plan });
    }
    // A pull request's batch due for delivery settles first: it may wait longer for check suites or a review bot.
    await Promise.all(this.rows<RunRow>("SELECT * FROM automation_runs WHERE state='queued' AND batch_key IS NOT NULL AND deliver_at <= ?", now).map(run => this.settle(projectId, run, now)));
    this.ctx.storage.transactionSync(() => {
      for (const { row, cron, automation, firing, plan } of due) {
        // Changed while its plan was read: the next alarm plans it again.
        if (this.rows('SELECT id FROM automations WHERE id=? AND revision=? AND next_run_at=?', row.id, row.revision, row.next_run_at).length === 0) continue;
        this.recordRun(automation, firing, plan, now);
        this.ctx.storage.sql.exec('UPDATE automations SET next_run_at=? WHERE id=?', nextAutomationRunAt(cron, now), row.id);
      }
      for (const run of this.rows<RunRow>("SELECT * FROM automation_runs WHERE state='queued' AND created_at <= ?", now - AUTOMATION_MAX_QUEUE_MS)) {
        this.finish(run, 'skipped', 'Skipped: waited more than a day for a slot', now);
      }
      // A notice wakes no agent, so it takes no slot. A batch waits for its delivery time.
      for (const run of this.rows<RunRow>("SELECT * FROM automation_runs WHERE state='queued' AND kind='notice' AND (deliver_at IS NULL OR deliver_at <= ?)", now)) {
        this.ctx.storage.sql.exec("UPDATE automation_runs SET state='running' WHERE id=?", run.id);
      }
      const free = this.settings().concurrency - this.working();
      for (const run of free > 0 ? this.rows<RunRow>("SELECT * FROM automation_runs WHERE state='queued' AND (deliver_at IS NULL OR deliver_at <= ?) ORDER BY created_at, rowid LIMIT ?", now, free) : []) {
        const sent = run.batch_key === null ? `Sent to ${run.target_name}` : `Sent to ${run.target_name} as one message: ${automationEventCount(messageEvents(runEvents(run), settleOf(run)?.suites ?? null))}`;
        this.ctx.storage.sql.exec("UPDATE automation_runs SET state='running', timeline_json=? WHERE id=?", timelineWith(run, now, run.kind === 'start' ? `Starting workspace ${run.target_name}` : sent), run.id);
      }
    });
    await this.submit(projectId);
    await this.changed(projectId);
  }

  /** Delivers each run that holds a slot (and each notice) and has not reached its workspace: a `start` run first starts
   * its workspace and links it, a closed target workspace is reopened. The request id makes a submission whose reply
   * was lost, or one resumed after a restart, deliver its message once. */
  private async submit(projectId: string): Promise<void> {
    const due = this.rows<RunRow>("SELECT * FROM automation_runs WHERE state='running' AND submitted=0 AND (retry_at IS NULL OR retry_at <= ?)", Date.now());
    await Promise.all(due.map(async run => {
      const workspaceId = run.workspace_id;
      try {
        if (workspaceId === null) throw new Error('The run has no workspace');
        if (run.kind === 'start') await this.startWorkspace(projectId, run);
        else if (workspaceId !== projectId) await this.reopen(projectId, workspaceId, run);
        // Cancelled meanwhile: nothing is delivered.
        if (this.run(run.id)?.state !== 'running') return;
        const space = accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${workspaceId}`);
        const role = run.kind === 'start' ? StartSchema.parse(JSON.parse(run.start_json ?? 'null')).role : null;
        const delivery = { projectId, workspaceId, requestId: `${AUTOMATION_REQUEST_PREFIX}${run.id}`, text: run.message, ...(role === null ? {} : { role }) };
        if (run.kind === 'notice') {
          await space.runtimeAutomationNotice(delivery);
          const current = this.run(run.id);
          if (current?.state === 'running') this.finish(current, 'finished', 'Notice added; the agent stays asleep', Date.now());
          return;
        }
        // A started workspace's first message meets no running turn. What it leads the agent to ask, with nobody holding
        // the workspace, waits for whoever set the automation up.
        const automation = { name: run.automation_name.slice(0, 80), setUpBy: this.rows<{ enabled_by: string | null }>('SELECT enabled_by FROM automations WHERE id=?', run.automation_id)[0]?.enabled_by ?? null };
        await space.runtimeAutomationSubmit({ ...delivery, automation, ...run.kind === 'message' ? { whenBusy: run.when_busy ?? 'steer' } : {} });
        this.ctx.storage.sql.exec('UPDATE automation_runs SET submitted=1, retry_at=NULL WHERE id=?', run.id);
      } catch (error) {
        const current = this.run(run.id);
        if (current?.state !== 'running' || current.submitted === 1) return;
        const reason = errorMessage(error);
        const delay = SUBMIT_RETRY_MS[current.attempts];
        const now = Date.now();
        const unreached = current.kind === 'start' && !StartSchema.parse(JSON.parse(current.start_json ?? 'null')).created ? `Could not start workspace ${current.target_name}` : `Could not reach ${current.target_name}`;
        if (delay === undefined) this.finish(current, 'failed', `Failed: ${unreached.charAt(0).toLowerCase()}${unreached.slice(1)}: ${reason}`, now);
        else this.ctx.storage.sql.exec('UPDATE automation_runs SET attempts=attempts+1, retry_at=?, timeline_json=? WHERE id=?', now + delay, timelineWith(current, now, `${unreached} (${reason}); trying again`), current.id);
      }
    }));
  }

  /** A `start` run's workspace, created once under the id chosen when the run was recorded (a retried creation
   * resumes it), then linked to the run's subject. A model role the project's profile no longer offers fails the run
   * before the workspace exists. */
  private async startWorkspace(projectId: string, run: RunRow): Promise<void> {
    const start = StartSchema.parse(JSON.parse(run.start_json ?? 'null'));
    if (start.created || run.workspace_id === null) return;
    const workspaceId = run.workspace_id;
    if (start.role !== null) {
      const roles = await this.modelRoles(projectId);
      if (!roles.includes(start.role)) {
        const current = this.run(run.id);
        if (current?.state === 'running') this.finish(current, 'failed', `Failed: model role ${start.role} is no longer in the project's inference profile; it offers ${roles.join(', ')}`, Date.now());
        return;
      }
    }
    const refused = await phaseRefusal(this.env, { projectId, phase: start.mode, by: 'automation', workspaceId: null });
    if (refused !== null) {
      const current = this.run(run.id);
      if (current?.state === 'running') this.finish(current, 'failed', `Failed: ${refused}`, Date.now());
      return;
    }
    const existing = await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).getWorkspace(workspaceId);
    // The run sends its first turn next, so it waits for the creation to finish.
    if (!existing) await completedOperation(this.env, (await createCloudWorkspace(this.env, this.env.ACCOUNT_ID, { id: workspaceId, projectId, name: start.name, branch: start.name, phase: start.mode, sourceKind: start.sourceKind, sourceRef: start.sourceRef }, null)).operation);
    else if (existing.lifecycle === 'provisioning' || existing.lifecycle === 'failed') await completedOperation(this.env, (await retryCloudWorkspaceCreation(this.env, this.env.ACCOUNT_ID, workspaceId)).operation);
    else if (existing.lifecycle !== 'active') throw new Error(`Workspace ${existing.name} is ${existing.lifecycle}`);
    const now = Date.now();
    const current = this.run(run.id);
    if (current?.state !== 'running') return;
    // A link a person or agent made meanwhile stays; one found by branch gives way to the started workspace.
    const linked = this.putLink(start.subject, start.repository, workspaceId, 'started', start.detail, now);
    const timeline = [...TimelineSchema.parse(JSON.parse(current.timeline_json)), { at: now, label: `Started workspace ${start.name} in ${MODE_LABEL[start.mode]} with model role ${roleLabel(start.role ?? 'default')}` },
      { at: now, label: linked ? `Linked to ${automationSubjectName(start.subject)}` : `${automationSubjectName(start.subject)} stays linked to another workspace` }];
    this.ctx.storage.sql.exec('UPDATE automation_runs SET start_json=?, timeline_json=? WHERE id=?', JSON.stringify({ ...start, created: true }), JSON.stringify(timeline), run.id);
  }

  /** A closed (archived) workspace an automation sends to is reopened. */
  private async reopen(projectId: string, workspaceId: string, run?: RunRow): Promise<void> {
    const workspace = await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).getWorkspace(workspaceId);
    if (workspace?.lifecycle !== 'archived') return;
    const placement = await accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${workspaceId}`).get();
    await completedOperation(this.env, await restoreCloudWorkspace(this.env, this.env.ACCOUNT_ID, { spaceId: workspaceId, expectedGeneration: placement?.generation ?? 0 }));
    const current = run ? this.run(run.id) : undefined;
    if (current) this.ctx.storage.sql.exec('UPDATE automation_runs SET timeline_json=? WHERE id=?', timelineWith(current, Date.now(), `Reopened ${workspace.name}`), current.id);
  }

  /** What one event reads once for every automation it reaches: trust, the linked workspace, a pull request's files. */
  private eventContext(projectId: string, event: AutomationEvent, bot: string | null, dryRun = false): EventContext {
    const github = accountObject(this.env.GITHUB_APP, this.env.ACCOUNT_ID);
    const workspaces = once(() => accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).listWorkspaces());
    const repositories = once(() => this.repositories(projectId));
    return {
      event,
      bot,
      dryRun,
      sentTo: new Map(),
      repositories,
      ownLogins: once(async () => new Set((await acrossRelease(() => github.ownLogins())).map(login => login.toLowerCase()))),
      trust: once(async () => {
        const actor = event.actor;
        // Choosing to watch a repository trusts what its maintainers publish (docs/AUTOMATIONS-DESIGN.md §4a).
        if (event.watchKey !== null && (await this.repository(projectId))?.toLowerCase() !== event.repository.toLowerCase()) return { trusted: true, label: `You watch ${event.repository}; what it publishes reaches the agent as trusted` };
        if (actor === null) return { trusted: true, label: event.event === 'check_suite' ? 'A check suite carries only GitHub\'s result' : 'Only people with write access can tag the repository' };
        if (event.fromApp) return { trusted: true, label: 'Sent by this team\'s GitHub App' };
        // Only a GitHub App installed on the repository, or the repository's own workflows, comments as `<name>[bot]`.
        if (actor.endsWith('[bot]')) return { trusted: true, label: `@${actor} is an app on the repository` };
        if (this.rows('SELECT login FROM automation_trusted WHERE login=?', actor).length > 0) return { trusted: true, label: `@${actor} is on the trust list` };
        try {
          return await github.canWrite(event.repository, actor, projectId)
            ? { trusted: true, label: `@${actor} has write access` }
            : { trusted: false, label: `@${actor} has no write access and is not on the trust list` };
        } catch (error) {
          return { error: `could not check whether @${actor} may write to ${event.repository}: ${errorMessage(error)}` };
        }
      }),
      linked: once(async () => this.linkedWorkspace(event.subjects, qualifierOf(await repositories(), event.repository), workspaces)),
      changedFiles: once(async () => {
        if (event.changedFiles !== null) return event.changedFiles;
        const pull = event.subjects.find(subject => subject.kind === 'pullRequest');
        if (!pull?.number) return [];
        return github.pullRequestFiles(event.repository, pull.number, projectId);
      }),
    };
  }

  /** The workspace an event's subjects reach: a stored link (keyed with `qualifier`, the event repository's per
   * `automationSubjectKey`), else a workspace on the subject's branch (the one active most recently when several are).
   * A link whose workspace was deleted is removed. */
  private async linkedWorkspace(subjects: readonly AutomationSubject[], qualifier: string | null, workspaces: () => Promise<CloudWorkspaceDefinition[]>): Promise<LinkedTarget | null> {
    for (const subject of subjects) {
      const key = automationSubjectKey(subject, qualifier);
      const row = this.linkRow(key);
      if (row) {
        const workspace = (await workspaces()).find(entry => entry.id === row.workspace_id && entry.kind === 'worktree' && entry.lifecycle !== 'deleting');
        if (workspace) return { workspaceId: workspace.id, name: workspace.name, source: row.source, detail: row.detail };
        this.ctx.storage.sql.exec('DELETE FROM automation_links WHERE subject_key=?', key);
      }
      const branch = subject.branch;
      if (branch === null) continue;
      const onBranch = (await workspaces())
        .filter(entry => entry.kind === 'worktree' && entry.branch === branch && (entry.lifecycle === 'active' || entry.lifecycle === 'archived'))
        .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
      const [chosen, ...others] = onBranch;
      if (chosen) return { workspaceId: chosen.id, name: chosen.name, source: 'branch', detail: `branch ${branch}${others.length > 0 ? `; chosen over ${others.map(other => other.name).join(', ')} as the one active most recently` : ''}` };
    }
    return null;
  }

  /** Links an event makes by branch: a pull request whose head branch is a workspace's links to it, and so do the issues
   * its description closes. A linked subject records the event as its latest activity. `qualifier` keys the event
   * repository's subjects (`automationSubjectKey`). */
  private async linkFromEvent(projectId: string, event: AutomationEvent, qualifier: string | null): Promise<void> {
    const now = Date.now();
    const pull = event.event === 'pull_request' || event.event === 'pull_request_review' || event.event === 'pull_request_review_comment' ? event.subjects[0] : undefined;
    if (pull?.kind === 'pullRequest' && pull.branch !== null) {
      if (!this.linkRow(automationSubjectKey(pull, qualifier))) {
        const workspaces = once(() => accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).listWorkspaces());
        const target = await this.linkedWorkspace([{ ...pull, kind: 'branch' }], qualifier, workspaces);
        if (target) this.putLink(pull, qualifier, target.workspaceId, 'branch', `head branch ${pull.branch}`, now);
      }
      const linked = this.linkRow(automationSubjectKey(pull, qualifier));
      if (linked) {
        for (const number of event.closes) this.putLink({ kind: 'issue', number, branch: null, title: '', url: null }, qualifier, linked.workspace_id, 'closes', `${automationSubjectName(pull)} closes it`, now);
      }
    }
    const activity = describeAutomationEvent(event);
    for (const subject of event.subjects) {
      const row = this.linkRow(automationSubjectKey(subject, qualifier));
      if (!row) continue;
      const stored = AutomationSubjectSchema.parse(JSON.parse(row.subject_json));
      const updated = { ...stored, title: subject.title || stored.title, url: subject.url ?? stored.url };
      this.ctx.storage.sql.exec('UPDATE automation_links SET subject_json=?, activity_label=?, activity_at=? WHERE subject_key=?', JSON.stringify(updated), activity, now, row.subject_key);
    }
    let read = false;
    // A push to the branch open pull requests merge into can put them in conflict, and GitHub tells nobody. One whose
    // facts were never read, linked before they were kept, is read with any push.
    if (event.event === 'push' && event.branch !== null) {
      const onto = this.rows<LinkRow>("SELECT * FROM automation_links WHERE subject_key LIKE 'pr:%' AND json_extract(pull_request_json,'$.state') IN ('open','draft') AND (facts_json IS NULL OR json_extract(facts_json,'$.base')=?) AND repository IS ? ORDER BY linked_at DESC LIMIT ?", event.branch, qualifier, BASE_READS);
      const changed = await Promise.all(onto.map(({ subject_json }) => this.readPullRequest(projectId, event.repository, qualifier, AutomationSubjectSchema.parse(JSON.parse(subject_json)).number ?? 0)));
      if (changed.includes(true)) await this.changed(projectId);
      return;
    }
    // A pull request's state, checks and reviews change with its own deliveries and its check suites'.
    if (event.event !== 'pull_request' && event.event !== 'pull_request_review' && event.event !== 'check_suite') return;
    for (const subject of event.subjects) {
      if (subject.kind === 'pullRequest' && subject.number !== null && this.linkRow(automationSubjectKey(subject, qualifier))) read = await this.readPullRequest(projectId, event.repository, qualifier, subject.number) || read;
    }
    if (read) await this.changed(projectId);
  }

  /** Reads a linked pull request of `repository` (`owner/name`; `qualifier` keys its link) — its state, title and link —
   * from GitHub into its link; true when what is stored changed. A failed read is logged and keeps the state last read. */
  private async readPullRequest(projectId: string, repository: string, qualifier: string | null, number: number): Promise<boolean> {
    const key = automationSubjectKey({ kind: 'pullRequest', number }, qualifier);
    const row = this.linkRow(key);
    if (!row || repository === '') return false;
    try {
      const result = await accountObject(this.env.GITHUB_APP, this.env.ACCOUNT_ID).pullRequestState(repository, number, projectId);
      // An RPC result holds its call's resources until disposed: keep a plain copy and free them now.
      const read = structuredClone(result);
      result[Symbol.dispose]();
      const state: PullRequestState = { state: read.state, checks: read.checks, readAt: read.readAt };
      const stored = AutomationSubjectSchema.parse(JSON.parse(row.subject_json));
      const facts = read.facts === null ? null : JSON.stringify(read.facts);
      const before = row.pull_request_json === null ? null : PullRequestStateSchema.parse(JSON.parse(row.pull_request_json));
      this.ctx.storage.sql.exec('UPDATE automation_links SET subject_json=?, pull_request_json=?, facts_json=? WHERE subject_key=?', JSON.stringify({ ...stored, title: read.title, url: read.url }), JSON.stringify(state), facts, key);
      return before?.state !== state.state || before.checks !== state.checks || stored.title !== read.title || row.facts_json !== facts;
    } catch (error) {
      console.error(JSON.stringify({ event: 'pull_request_read_failed', projectId, repository, number, error: errorMessage(error) }));
      return false;
    }
  }

  /** Stores a link unless the subject has a stronger one; true when the subject is now linked to `workspaceId`.
   * `qualifier` is the subject's repository when it is not the project's first (`automationSubjectKey`). */
  private putLink(subject: AutomationSubject, qualifier: string | null, workspaceId: string, source: AutomationLinkSource, detail: string, now: number): boolean {
    const key = automationSubjectKey(subject, qualifier);
    const current = this.linkRow(key);
    if (current && current.workspace_id !== workspaceId && LINK_STRENGTH[current.source] > LINK_STRENGTH[source]) return false;
    const stored = current ? AutomationSubjectSchema.parse(JSON.parse(current.subject_json)) : null;
    const merged = { ...subject, title: subject.title || stored?.title || '', url: subject.url ?? stored?.url ?? null };
    this.ctx.storage.sql.exec(`
      INSERT INTO automation_links(subject_key, subject_json, workspace_id, source, detail, linked_at, repository) VALUES(?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(subject_key) DO UPDATE SET subject_json=excluded.subject_json, workspace_id=excluded.workspace_id, source=excluded.source, detail=excluded.detail, linked_at=excluded.linked_at
    `, key, JSON.stringify(merged), workspaceId, source, detail, now, subject.kind === 'branch' ? null : qualifier);
    return true;
  }

  /** What an automation does with an event, as far as the phase of the workspace it reaches lets it. */
  private async evaluate(projectId: string, automation: Automation, context: EventContext): Promise<RunPlan> {
    return this.reach(projectId, automation, await this.eventPlan(projectId, automation, context));
  }

  /** What an automation does with an event: one that would reach a workspace is skipped when the person's own login or
   * this account's GitHub App acted (an agent may have posted it), then trust, then its conditions in order (the first
   * that fails skips it), then its action's target. The run's message is written when it is recorded, from its events
   * (`eventMessage`). */
  private async eventPlan(projectId: string, automation: Automation, context: EventContext): Promise<RunPlan> {
    const { event } = context;
    const pending = automation.conditions.map(condition => ({ label: conditionLabel(condition, context.bot), passed: null }));
    if ((automation.action.kind === 'sendToLinked' || automation.action.kind === 'messageWorkspace') && event.actor !== null) {
      const own = event.fromApp ? `@${event.actor} is this team's GitHub App, which agents post as`
        : (await context.ownLogins()).has(event.actor.toLowerCase()) ? `@${event.actor} is the GitHub account of someone on this team, which agents post as` : null;
      if (own !== null) return { ...failedPlan(event.fromApp ? OWN_APP_SKIP : OWN_ACCOUNT_SKIP, 'skipped'), checks: [{ label: own, passed: false }, ...pending], timeline: [own] };
    }
    const trust = await context.trust();
    if ('error' in trust) return { ...failedPlan(`Failed: ${trust.error}`), checks: [{ label: 'The author\'s access', passed: null }, ...pending] };
    if (!trust.trusted) return { ...failedPlan(`Skipped: author not trusted (@${event.actor ?? 'unknown'})`, 'skipped'), checks: [{ label: trust.label, passed: false }, ...pending], timeline: [trust.label] };
    const checks: AutomationCheck[] = [{ label: trust.label, passed: true }];
    const timeline = [trust.label];
    for (const [index, condition] of automation.conditions.entries()) {
      const linked = condition.kind === 'linked' ? await context.linked() : null;
      const files = condition.kind === 'changedFiles' ? await context.changedFiles() : [];
      const result = checkCondition(condition, event, { linked, files, bot: context.bot });
      checks.push({ label: result.label, passed: result.passed });
      if (!result.passed) return { ...failedPlan(`Skipped: ${result.reason}`, 'skipped'), checks: [...checks, ...pending.slice(index + 1)], timeline };
    }
    if (automation.conditions.length > 0) timeline.push('Conditions passed');
    const subject = event.subjects[0];
    const summary = describeAutomationEvent(event);
    const plan = { checks, ended: null, message: '', start: null, timeline, sendsTo: null, phase: null };
    const { action } = automation;
    switch (action.kind) {
      case 'messageProjectAgent': return { ...plan, kind: 'message', workspaceId: projectId, targetName: 'the project agent', would: 'Would message the project agent' };
      case 'messageWorkspace': return { ...plan, kind: 'message', workspaceId: action.workspaceId, targetName: automation.targetName, would: `Would message ${automation.targetName}` };
      case 'startWorkspace': {
        // Saved before Ship stopped being a mode to start in.
        if (action.mode === 'ship') return { ...failedPlan(`Failed: ${AUTOMATION_SHIP_REFUSAL}`), checks, timeline };
        if (event.watchKey !== null && action.mode !== null) {
          // A release, tag or deployment names no pull request, issue or branch: the workspace starts from the base on a
          // new branch of its own, which is its subject.
          const label = (event.tag ?? event.environment ?? event.event).toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 40);
          const name = `${action.mode}-${label}`;
          const own: AutomationSubject = { kind: 'branch', number: null, branch: name, title: summary, url: event.fields['release.url'] ?? event.fields['tag.url'] ?? event.fields['deployment.url'] ?? null };
          const starting = this.rows<RunRow>("SELECT * FROM automation_runs WHERE kind='start' AND state IN ('queued', 'running') AND target_name=?", name)[0];
          if (starting || (await context.linked()) !== null || (await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).listWorkspaces()).some(workspace => workspace.branch === name && workspace.lifecycle !== 'deleting')) {
            return { ...failedPlan(`Skipped: workspace ${name} already exists`, 'skipped'), checks, timeline };
          }
          const start: Start = { name, mode: action.mode, role: action.role ?? null, subject: own, repository: null, created: false, sourceKind: 'base', sourceRef: '', detail: automation.name };
          return { ...plan, kind: 'start', start, workspaceId: cloudResourceId(name), targetName: name, would: `Would start workspace ${name} in ${MODE_LABEL[action.mode]} with model role ${roleLabel(start.role ?? 'default')}` };
        }
        if (!subject) return { ...failedPlan('Skipped: the event names no pull request, issue or branch', 'skipped'), checks, timeline };
        const linked = await context.linked();
        if (linked) return { ...failedPlan(`Skipped: ${automationSubjectName(subject)} already has workspace ${linked.name}`, 'skipped'), checks, timeline };
        // A workspace already starting for the subject (from this delivery or an earlier one) is its workspace.
        const repositories = await context.repositories();
        const qualifier = qualifierOf(repositories, event.repository);
        // A workspace's source is read from the project's first repository.
        if (qualifier !== null && subject.kind !== 'branch') return { ...failedPlan(`Skipped: starting a workspace for ${automationSubjectName(subject)} of ${event.repository} is not supported; link one instead`, 'skipped'), checks, timeline };
        const key = automationSubjectKey(subject, qualifier);
        const starting = this.rows<RunRow>("SELECT * FROM automation_runs WHERE kind='start' AND state IN ('queued', 'running') AND subject_json IS NOT NULL")
          .find(run => runSubjectKey(run, repositories) === key);
        if (starting) return { ...failedPlan(`Skipped: ${automationSubjectName(subject)} already has workspace ${starting.target_name} starting`, 'skipped'), checks, timeline };
        const mode = action.mode ?? (event.label === null ? undefined : AUTOMATION_START_LABELS[event.label]);
        if (mode === undefined) return { ...failedPlan('Skipped: the label names no mode', 'skipped'), checks, timeline };
        if (mode === 'ship') return { ...failedPlan(`Skipped: ${AUTOMATION_SHIP_REFUSAL}`, 'skipped'), checks, timeline };
        const number = subject.number ?? 0;
        const name = `${mode}-${subject.kind === 'pullRequest' ? `pr-${number}` : subject.kind === 'issue' ? `issue-${number}` : (subject.branch ?? 'branch').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 40)}`;
        const start: Start = {
          name, mode, role: action.role ?? null, subject, repository: qualifier, created: false,
          sourceKind: subject.kind === 'pullRequest' ? 'pull-request' : subject.kind === 'issue' ? 'base' : 'branch',
          sourceRef: subject.kind === 'pullRequest' ? String(number) : subject.kind === 'issue' ? '' : subject.branch ?? '',
          detail: event.label === null ? automation.name : `${automation.name} · ${event.label}`,
        };
        return { ...plan, kind: 'start', start, workspaceId: cloudResourceId(name), targetName: name, would: `Would start workspace ${name} in ${MODE_LABEL[mode]} with model role ${roleLabel(start.role ?? 'default')}, linked to ${automationSubjectName(subject)}` };
      }
      case 'sendToLinked': {
        const linked = await context.linked();
        if (linked) {
          const sender = context.sentTo.get(linked.workspaceId);
          if (sender !== undefined) return { ...failedPlan(`Skipped: already sent to ${linked.name} by ${sender}`, 'skipped'), checks, timeline };
          const how = action.wake ? 'wakes its agent' : 'a notice; the agent stays asleep';
          return {
            ...plan, kind: action.wake ? 'message' : 'notice', workspaceId: linked.workspaceId, targetName: linked.name, sendsTo: linked.workspaceId,
            timeline: [...timeline, `Linked to ${linked.name} (${LINK_LABEL[linked.source]})`, `${summary}: ${how}`],
            would: action.wake ? `Would wake the agent of ${linked.name}` : `Would add a notice to ${linked.name}`,
          };
        }
        const name = subject ? automationSubjectName(subject) : 'The event';
        if (!action.orProjectAgent) return { ...failedPlan('Skipped: no linked workspace', 'skipped'), checks, timeline };
        return { ...plan, kind: 'message', workspaceId: projectId, targetName: 'the project agent', timeline: [...timeline, `${name} has no linked workspace: sent to the project agent`], would: 'Would send it to the project agent: it has no linked workspace' };
      }
      case 'codemode': {
        const linked = await context.linked();
        const repositories = await context.repositories();
        const qualifier = qualifierOf(repositories, event.repository);
        const channel = subject ? automationSubjectKey(subject, qualifier) : 'default';
        return this.runCodemodeAutomationStep(
          projectId,
          automation,
          'github',
          { kind: 'github', event: automationEventName(event), deliveryId: event.deliveryId, actor: event.actor, repository: event.repository, headSha: event.headSha, subjects: event.subjects, fields: event.fields, receivedAt: event.receivedAt },
          channel,
          linked,
          event,
          context.dryRun === true,
          checks,
          timeline,
        );
      }
    }
  }

  /** A schedule or manual run's message to the project agent or a workspace. */
  private messagePlan(projectId: string, automation: Automation, firing: Firing): RunPlan {
    const when = firing.trigger === 'schedule' ? { label: 'Scheduled for', detail: utcLabel(firing.scheduledFor) } : { label: 'Started by', detail: firing.trigger === 'manual' ? firing.requestedBy : 'a person' };
    const values: Record<string, string> = firing.trigger === 'schedule'
      ? { 'automation.name': automation.name, scheduled_for: new Date(firing.scheduledFor).toISOString() }
      : { 'automation.name': automation.name, requested_by: when.detail };
    const workspaceId = automation.action.kind === 'messageWorkspace' ? automation.action.workspaceId : projectId;
    const instruction = automation.action.kind === 'codemode' ? '' : automation.action.instruction;
    return {
      checks: [], ended: null, kind: 'message', workspaceId, targetName: automation.targetName, start: null, timeline: [], would: '', sendsTo: null, phase: null,
      message: `Automation "${automation.name}" (${when.label.toLowerCase()} ${when.detail}):\n\n${renderAutomationInstruction(instruction, values)}`,
    };
  }

  /**
   * A plan that reaches a workspace records the workspace's phase, read from its Project Authority definition (one
   * written before phases is at the first phase). It runs in a phase the automation's phases name, or in every phase
   * when it names none; a person's exception for the automation, workspace and phase decides over both, and the check
   * says which decided. A started workspace's phase is the one it starts in; the project agent has none.
   */
  private async reach(projectId: string, automation: Automation, plan: RunPlan): Promise<RunPlan> {
    if (plan.start !== null) return { ...plan, phase: plan.start.mode };
    if (plan.ended !== null || plan.workspaceId === null || plan.workspaceId === projectId) return plan;
    const workspace = await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).getWorkspace(plan.workspaceId);
    if (!workspace) return plan;
    const phase = workspace.phase ?? 'plan';
    const exception = this.rows<ExceptionRow>('SELECT * FROM automation_exceptions WHERE automation_id=? AND workspace_id=? AND phase=?', automation.id, workspace.id, phase)[0];
    if (!exception && automation.phases === undefined) return { ...plan, phase };
    const passed = exception ? exception.enabled === 1 : automation.phases?.includes(phase) === true;
    const label = exception ? `a person switched it ${passed ? 'on' : 'off'} for ${workspace.name} in ${MODE_LABEL[phase]}`
      : `${workspace.name} is in ${MODE_LABEL[phase]}; it runs in ${(automation.phases ?? []).map(entry => MODE_LABEL[entry]).join(', ')}`;
    const checks = [...plan.checks, { label, passed }];
    return passed ? { ...plan, phase, checks } : { ...plan, phase, checks, ended: { state: 'skipped', outcome: `Skipped: ${label}`, skipReason: 'phase' } };
  }

  /** A draft's test against recorded deliveries: one, or the recent ones its trigger starts on. A watch is tested on
   * what its repository published lately, read now. */
  private async eventTest(projectId: string, automation: Automation, deliveryId: string | null): Promise<AutomationTest> {
    const github = accountObject(this.env.GITHUB_APP, this.env.ACCOUNT_ID);
    const bot = await github.botHandle();
    const { trigger } = automation;
    let events: AutomationEvent[];
    let source: string;
    if (trigger.kind === 'watch') {
      events = await this.watchedEvents(projectId, trigger, TESTED_EVENTS);
      source = `${await this.watchedRepository(projectId, trigger)} has published no ${AUTOMATION_WATCH_LABEL[trigger.on].toLowerCase()} yet`;
    } else {
      const repository = await this.repository(projectId);
      if (repository === null) refuse('trigger', 'This project has no GitHub repository, so it receives no GitHub events');
      if (deliveryId !== null) events = [await this.recordedEvent(projectId, deliveryId)];
      else {
        const recent = await github.recordedEvents(repository, TESTED_DELIVERIES, projectId);
        events = recent.map(event => AutomationEventSchema.parse(event)).filter(event => triggerMatches(trigger, event)).slice(0, TESTED_EVENTS);
      }
      source = `GitSpace has recorded no event for ${repository} that this trigger starts on`;
    }
    if (events.length === 0) return { results: [{ label: trigger.kind === 'watch' ? 'Published' : 'Recorded events', result: source, runs: false }], instruction: '', checks: [] };
    const watched = trigger.kind === 'watch' ? await this.watchedRepository(projectId, trigger) : null;
    const tested = await Promise.all(events.map(async event => {
      const label = `${describeAutomationEvent(event)} · ${automationEventName(event)} · ${utcLabel(event.receivedAt)}`;
      if (!triggerMatches(trigger, event, watched)) return { result: { label, result: `Would not run: this trigger does not start on ${automationEventName(event)}`, runs: false }, checks: [], event, planMessage: '' };
      const plan = await this.evaluate(projectId, automation, this.eventContext(projectId, event, bot, true)).catch((error: unknown) => failedPlan(`Failed: ${errorMessage(error)}`));
      return { result: { label, result: plan.ended?.outcome ?? plan.would, runs: plan.ended === null }, checks: plan.checks, event, planMessage: plan.message };
    }));
    const first = tested[0];
    return {
      results: tested.map(entry => entry.result),
      instruction: first ? (automation.action.kind === 'codemode' ? (first.planMessage || automation.action.explanation?.summary || automation.action.code) : renderAutomationInstruction(automation.action.instruction, { ...first.event.fields, 'automation.name': automation.name })) : '',
      checks: deliveryId !== null && first ? first.checks : [],
    };
  }

  /** Records a run: queued, or skipped (its plan skipped it, the automation's previous scheduled or manual run still
   * works, or the daily cap is reached), or failed. A GitHub event's run lists its events: the firing's, or `events`
   * (a run started again on a batch). `batch` opens a batch: the run waits `BATCH_QUIET_MS` for more events. */
  private recordRun(automation: Automation, firing: Firing, plan: RunPlan, now: number, options: { batch?: string | null; events?: readonly AutomationEvent[] } = {}): string {
    const id = crypto.randomUUID();
    const event = firing.trigger === 'event' ? firing.event : null;
    const events = event === null ? [] : options.events ?? [event];
    const batch = options.batch ?? null;
    const scheduledFor = firing.trigger === 'schedule' ? firing.scheduledFor : now;
    const first = firing.trigger === 'schedule' ? `Scheduled for ${utcLabel(scheduledFor)}`
      : firing.trigger === 'manual' ? `Started by ${firing.requestedBy}`
        : firing.trigger === 'webhook' ? `Webhook received (${firing.eventName}, ${firing.authKind}, delivery ${firing.deliveryId.slice(0, 16)})`
        : firing.trigger === 'board' ? `On the board: ${firing.workspace.name} ${firing.came}`
          : firing.replayedBy === null ? 'Delivery received' : `Run it by ${firing.replayedBy} on ${events.length > 1 ? `${events.length} events received from` : 'a delivery received'} ${utcLabel(firing.event.receivedAt)}`;
    // A check ("Checked: …") has no target: one every few minutes leaves the day's runs to those that reach an agent.
    const today = this.count("SELECT COUNT(*) AS count FROM automation_runs WHERE automation_id=? AND created_at >= ? AND state != 'skipped' AND NOT (state = 'finished' AND target_name = '')", automation.id, utcDay(now));
    const skippedFor = plan.ended === null && firing.trigger !== 'event' && firing.trigger !== 'webhook' && firing.trigger !== 'board' && this.activeRun(automation.id) ? 'Skipped: its previous run is still working'
      : plan.ended === null && today >= this.settings().dailyRunCap ? 'Skipped: daily run cap' : null;
    const ended: RunPlan['ended'] = plan.ended ?? (skippedFor === null ? null : { state: 'skipped', outcome: skippedFor });
    const subject = event?.subjects[0];
    const waiting = batch !== null && subject ? `Waiting for more events on ${automationSubjectName(subject)}: delivered 90 s after the latest, at most 10 minutes after this one` : 'Queued';
    const labels = [first, ...plan.timeline, ended?.outcome ?? waiting];
    const timeline: Timeline = labels.map(label => ({ at: now, label }));
    const trigger = firing.trigger === 'webhook' || firing.trigger === 'board' ? firing.trigger
      : event === null ? (firing.trigger === 'schedule' ? 'schedule' : 'manual')
        : automation.trigger.kind === 'label' ? 'label' : 'github';
    const message = ended === null
      ? (event !== null && automation.action.kind !== 'codemode'
          ? eventMessage(id, automation, events, null)
          : plan.kind !== 'notice' && plan.message.trim() !== ''
            ? automationMessage({
                run: id,
                name: automation.name,
                source: automation.action.kind === 'codemode' ? 'codemode' : trigger === 'webhook' || trigger === 'schedule' || trigger === 'board' ? trigger : 'manual',
                subject: subject ? automationSubjectName(subject) : null,
                trigger: firing.trigger === 'webhook' ? firing.eventName : firing.trigger === 'board' ? `${firing.workspace.name} ${firing.came}` : event !== null ? automationEventName(event) : firing.trigger,
                summary: plan.timeline.at(-1)?.slice(0, 180) ?? null,
                instruction: plan.message,
                events: messageEvents(events, null),
              })
            : plan.message)
      : plan.message;
    const whenBusy = plan.kind !== 'message' ? null : 'when' in automation.action && automation.action.when === 'queue' ? 'followUp' : 'steer';
    this.ctx.storage.sql.exec(`
      INSERT INTO automation_runs(id, automation_id, automation_name, trigger, kind, event, subject_json, event_json, checks_json, start_json, state, workspace_id, target_name, message, outcome, timeline_json, scheduled_for, created_at, finished_at, phase, skip_reason, batch_key, events_json, deliver_at, when_busy, head_sha)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, id, automation.id, automation.name, trigger, plan.kind, firing.trigger === 'webhook' ? firing.eventName : firing.trigger === 'board' ? `${firing.workspace.name} ${firing.came}` : event === null ? null : automationEventName(event), subject ? JSON.stringify(subject) : null,
    event === null ? null : JSON.stringify(event), JSON.stringify(plan.checks), plan.start === null ? null : JSON.stringify(plan.start), ended?.state ?? 'queued',
    plan.ended === null || plan.phase !== null ? plan.workspaceId : null, plan.targetName, message, ended?.outcome ?? null, JSON.stringify(timeline),
    scheduledFor, now, ended === null ? null : now, plan.phase, ended?.skipReason ?? null,
    ended === null ? batch : null, event === null ? null : JSON.stringify(events), ended === null && batch !== null ? now + BATCH_QUIET_MS : null, whenBusy,
    ended === null && batch !== null && event?.event === 'check_suite' ? event.headSha : null);
    if (ended !== null && ended.state !== 'skipped') this.reportToNeedsYou(automation.id, ended.state === 'failed' ? { state: 'failed', runId: id, name: automation.name, outcome: ended.outcome } : { state: 'finished', runId: id });
    this.ctx.storage.sql.exec(`
      DELETE FROM automation_runs WHERE automation_id=? AND state IN ('finished', 'skipped', 'failed')
        AND id NOT IN (SELECT id FROM automation_runs WHERE automation_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?)
    `, automation.id, automation.id, KEPT_RUNS);
    return id;
  }

  private finish(run: RunRow, state: 'finished' | 'skipped' | 'failed', outcome: string, now: number, label: string = outcome): void {
    this.ctx.storage.sql.exec('UPDATE automation_runs SET state=?, outcome=?, finished_at=?, retry_at=NULL, timeline_json=? WHERE id=?', state, outcome, now, timelineWith(run, now, label), run.id);
    if (state !== 'skipped') this.reportToNeedsYou(run.automation_id, state === 'failed' ? { state, runId: run.id, name: run.automation_name, outcome } : { state, runId: run.id });
  }

  /** Tells Needs you about an automation (TEAMS-DESIGN §4): a failed run raises its row, or updates the open one, for
   * the Owners, the Admins, the project's Leads and whoever last enabled it; a finished run after a failure, or
   * deleting it while failing, resolves the row. The vault is called after this write, and a failed call is only
   * logged: it never fails the run. */
  private reportToNeedsYou(automationId: string, end: { state: 'failed'; runId: string; name: string; outcome: string } | { state: 'finished'; runId: string } | { state: 'deleted' }): void {
    const projectId = this.rows<{ project_id: string }>('SELECT project_id FROM automation_identity WHERE id=1')[0]?.project_id;
    const automation = this.rows<{ enabled_by: string | null; failing: number }>('SELECT enabled_by, failing FROM automations WHERE id=?', automationId)[0];
    if (projectId === undefined || automation === undefined || (end.state !== 'failed' && automation.failing === 0)) return;
    this.ctx.storage.sql.exec('UPDATE automations SET failing=? WHERE id=?', end.state === 'failed' ? 1 : 0, automationId);
    const vault = accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID);
    const subjectKey = `automation:${projectId}:${automationId}`;
    const enabledBy = automation.enabled_by;
    const told = end.state === 'failed'
      ? acrossRelease(() => vault.raiseAttention({
        kind: 'automation', projectId, subjectKey, automation: { automationId, name: end.name, runId: end.runId, outcome: end.outcome, enabledBy },
        audience: { staff: true, leadsOf: projectId, principals: enabledBy === null ? [] : [enabledBy] },
      }))
      : acrossRelease(() => vault.resolveAttention({ subjectKey, by: end.state === 'finished' ? `automation-run:${end.runId}` : `automation:${automationId}`, resolution: end.state }));
    this.ctx.waitUntil(told.then(() => undefined, (error: unknown) => {
      console.error(JSON.stringify({ event: 'needs_you_report_failed', automationId, state: end.state, message: errorMessage(error) }));
    }));
  }

  /** Adds each default automation this project was not yet offered, brings each default no person changed (still at
   * revision 1) to its current definition, and deletes retired defaults no person changed; true when any changed. */
  private addDefaultAutomations(bot: string): boolean {
    const sql = this.ctx.storage.sql;
    if (this.rows<{ defaults_added: number }>('SELECT defaults_added FROM automation_settings WHERE id=1')[0]?.defaults_added === 1) {
      for (const key of FIRST_DEFAULT_KEYS) sql.exec('INSERT OR IGNORE INTO automation_defaults_offered(key) VALUES(?)', key);
    } else {
      const settings = this.settings();
      sql.exec('INSERT INTO automation_settings(id, concurrency, daily_run_cap, defaults_added) VALUES(1, ?, ?, 1) ON CONFLICT(id) DO UPDATE SET defaults_added=1', settings.concurrency, settings.dailyRunCap);
    }
    let changed = false;
    const now = Date.now();
    for (const entry of defaultAutomations(bot)) {
      if (sql.exec('INSERT OR IGNORE INTO automation_defaults_offered(key) VALUES(?)', entry.key).rowsWritten > 0) {
        changed = true;
        if (this.rows('SELECT id FROM automations WHERE name=? OR default_key=?', entry.draft.name, entry.key).length === 0) {
          this.save({ id: null, draft: checkDraft(entry.draft), targetName: 'the linked workspace', proposal: null, createdBy: 'person', defaultKey: entry.key, enabledBy: null });
          continue;
        }
      }
      const draft = checkDraft(entry.draft);
      const definition = [JSON.stringify(draft.trigger), JSON.stringify(draft.conditions), JSON.stringify(draft.action), draft.phases === undefined ? null : JSON.stringify(draft.phases)];
      const updated = sql.exec('UPDATE automations SET trigger_json=?, conditions_json=?, action_json=?, phases_json=?, updated_at=? WHERE default_key=? AND revision=1 AND (trigger_json IS NOT ? OR conditions_json IS NOT ? OR action_json IS NOT ? OR phases_json IS NOT ?)',
        ...definition, now, entry.key, ...definition);
      if (updated.rowsWritten > 0) changed = true;
    }
    for (const key of RETIRED_DEFAULT_KEYS) {
      for (const { id } of this.rows<{ id: string }>('SELECT id FROM automations WHERE default_key=? AND revision=1', key)) { this.remove(id, now); changed = true; }
    }
    return changed;
  }

  /** Deletes an automation with its workspace exceptions and the changes proposed to it; its queued runs are skipped, and
   * its Needs-you row resolves. */
  private remove(automationId: string, now: number): void {
    for (const run of this.rows<RunRow>("SELECT * FROM automation_runs WHERE automation_id=? AND state='queued'", automationId)) this.finish(run, 'skipped', 'Skipped: its automation was deleted', now);
    this.reportToNeedsYou(automationId, { state: 'deleted' });
    for (const change of this.rows<{ id: string }>('SELECT id FROM automations WHERE change_of=?', automationId)) this.remove(change.id, now);
    this.ctx.storage.sql.exec('DELETE FROM automations WHERE id=?', automationId);
    this.ctx.storage.sql.exec('DELETE FROM automation_exceptions WHERE automation_id=?', automationId);
    this.codemodeState.deleteUnit(automationId);
  }

  /** Writes a checked draft over automation `id`, or as a new automation; returns its id. Saved enabled by a person
   * (`enabledBy`), it records them as who enabled it; otherwise who did stays. With `change` it is a proposed change to
   * automation `of`, whose definition was `base`. */
  private save(input: { id: string | null; draft: AutomationDraft; targetName: string; proposal: StoredProposal | null; createdBy: 'person' | 'projectAgent'; defaultKey: string | null; enabledBy: EnabledBy | null; change?: { of: string; base: string | null } }): string {
    const { draft } = input;
    const now = Date.now();
    const cron = draft.trigger.kind === 'schedule' ? draft.trigger.cron : null;
    const enabled = input.proposal === null && draft.enabled;
    const nextRunAt = enabled ? firstRunAt(cron, draft.action.kind === 'codemode' ? draft.action.allow : null, now) : null;
    const proposal = input.proposal === null ? null : JSON.stringify(input.proposal);
    const action = storedAction(draft.action);
    const definition = [JSON.stringify(draft.trigger), JSON.stringify(draft.conditions), action.json, draft.phases === undefined ? null : JSON.stringify(draft.phases)];
    const by = enabled ? input.enabledBy : null;
    return this.ctx.storage.transactionSync(() => {
      if (this.rows('SELECT id FROM automations WHERE name=? AND id IS NOT ?', draft.name, input.change?.of ?? input.id).length > 0) refuse('name', `An automation named "${draft.name}" already exists`);
      const id = input.id ?? crypto.randomUUID();
      // A name belongs to one automation, so a change that waits is stored under a name of its own and keeps the one it proposes.
      const name = input.change ? `${draft.name} (change ${id.slice(0, 8)})` : draft.name;
      const change = [input.change?.of ?? null, input.change?.base ?? null, input.change ? draft.name : null];
      if (input.id === null) this.ctx.storage.sql.exec(`
        INSERT INTO automations(id, revision, name, trigger_json, conditions_json, action_json, phases_json, cron, target_name, enabled, created_by, default_key, proposal_json, next_run_at, created_at, updated_at, enabled_by, enabled_by_name, change_of, change_base, change_name)
        VALUES(?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, id, name, ...definition, cron, input.targetName, enabled ? 1 : 0, input.createdBy, input.defaultKey, proposal, nextRunAt, now, now, by?.principalId ?? null, by?.name ?? null, ...change);
      else this.ctx.storage.sql.exec(`
        UPDATE automations SET revision=revision+1, name=?, trigger_json=?, conditions_json=?, action_json=?, phases_json=?, cron=?, target_name=?, enabled=?, proposal_json=?, next_run_at=?, updated_at=?,
          enabled_by=COALESCE(?, enabled_by), enabled_by_name=COALESCE(?, enabled_by_name), paused_for=NULL, paused_for_name=NULL, change_of=?, change_base=?, change_name=?
        WHERE id=?
      `, name, ...definition, cron, input.targetName, enabled ? 1 : 0, proposal, nextRunAt, now, by?.principalId ?? null, by?.name ?? null, ...change, id);
      const beside = (json: string) => `CASE WHEN ${json} IS NULL THEN NULL ELSE json_object('revision', revision, 'proposed', proposal_json IS NOT NULL, 'allow', json(${json})) END`;
      this.ctx.storage.sql.exec(`UPDATE automations SET allow_json=${beside('?1')}, whole_allow_json=${beside('?2')} WHERE id=?3`, action.known, action.whole, id);
      return id;
    });
  }

  /** Writes a waiting change, as a person (`by`) approves or edits it, over the automation it changes, which keeps its
   * id and what its script remembers. Refused when that automation changed since the change was proposed. */
  private applyChange(change: AutomationRow, changes: string, draft: AutomationDraft, targetName: string, by: EnabledBy): string {
    const original = this.requiredAutomation(changes);
    if (definitionOf(original) !== change.change_base) refuse('revision', `"${original.name}" changed after this was proposed; dismiss it and ask for it again`);
    return this.ctx.storage.transactionSync(() => {
      this.remove(change.id, Date.now());
      return this.save({ id: original.id, draft, targetName, proposal: null, createdBy: 'person', defaultKey: original.default_key, enabledBy: by });
    });
  }

  /** The name runs show for an action's target; a named workspace must be an active workspace of the project, and a
   * started workspace's model role one its inference profile offers. The workspaces a `board` trigger names must be the
   * project's too. */
  private async targetName(projectId: string, { action, trigger }: AutomationDraft): Promise<string> {
    if (trigger.kind === 'board' && trigger.workspaceIds !== null) {
      const known = new Set((await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).listWorkspaces()).filter(workspace => workspace.kind === 'worktree').map(workspace => workspace.id));
      const unknown = trigger.workspaceIds.filter(id => !known.has(id));
      if (unknown.length > 0) refuse('trigger.workspaceIds', `${unknown.join(', ')} ${unknown.length === 1 ? 'is not a workspace' : 'are not workspaces'} of this project`);
    }
    switch (action.kind) {
      case 'messageProjectAgent': return 'the project agent';
      case 'startWorkspace': {
        if (action.role !== undefined) {
          const roles = await this.modelRoles(projectId);
          if (!roles.includes(action.role)) refuse('action.role', `${action.role} is not a model role of this project's inference profile; it offers ${roles.join(', ')}`);
        }
        return 'a new workspace';
      }
      case 'sendToLinked': return 'the linked workspace';
      case 'messageWorkspace': {
        const workspace = await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).getWorkspace(action.workspaceId);
        if (!workspace || workspace.kind !== 'worktree') refuse('action.workspaceId', `Workspace ${action.workspaceId} is not a workspace of this project`);
        if (workspace.lifecycle !== 'active') refuse('action.workspaceId', `Workspace ${workspace.name} is ${workspace.lifecycle}; choose an active workspace`);
        return workspace.name;
      }
      case 'codemode': {
        const { data, gitspace } = action.allow;
        if (gitspace?.show !== undefined || gitspace?.scripts !== undefined) refuse('action.allow', 'allow.gitspace.show and scripts are a Space API\'s: an automation has no routes and no buttons');
        if (data === undefined) return 'codemode reducer';
        if (data.show !== undefined) refuse('action.allow', 'allow.data.show is a Space API\'s: an automation has no routes');
        if (data.workspaceId === undefined) refuse('action.allow', 'Name the workspace whose values it uses in allow.data.workspaceId');
        const workspace = await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).getWorkspace(data.workspaceId);
        if (!workspace) refuse('action.allow', `Workspace ${data.workspaceId} is not a workspace of this project`);
        return 'codemode reducer';
      }
    }
  }

  /** The model roles the project's inference profile offers: those every profile has, and its own. */
  private async modelRoles(projectId: string): Promise<string[]> {
    const catalog = await accountObject(this.env.CREDENTIALS, this.env.ACCOUNT_ID).cloudInferenceCatalog(projectId);
    return [...new Set([...BUILT_IN_MODEL_ROLES, ...(catalog ? profileModelRoles(catalog.form.settings) : [])])];
  }

  /** The project's repositories as GitHub `owner/name`, first first; `''` for one not on GitHub. */
  private async repositories(projectId: string): Promise<string[]> {
    const project = await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).getProject();
    return project === null ? [] : projectRepositories(project).map(repository => repository.url === null ? '' : githubRepositoryOf(repository.url) ?? '');
  }

  /** The project's GitHub repository (`owner/name`), or null when its remote is not on GitHub. */
  private async repository(projectId: string): Promise<string | null> {
    const reference = (await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).getProject())?.repositoryReference ?? null;
    return reference === null ? null : githubRepositoryOf(reference);
  }

  /** Forks' upstream parents, as GitHub named them while this object ran. */
  private readonly upstreams = new Map<string, string | null>();

  /** The repository a watch reads: the one it names, else the project's own, or that one's upstream parent when the
   * project's repository is a fork. Null for a project with no GitHub repository. */
  private async watchedRepository(projectId: string, trigger: Extract<AutomationTrigger, { kind: 'watch' }>): Promise<string | null> {
    if (trigger.repository !== null) return trigger.repository;
    const own = await this.repository(projectId);
    if (own === null) return null;
    if (!this.upstreams.has(own.toLowerCase())) this.upstreams.set(own.toLowerCase(), await accountObject(this.env.GITHUB_APP, this.env.ACCOUNT_ID).upstreamOf(own, projectId));
    return this.upstreams.get(own.toLowerCase()) ?? own;
  }

  /** What a watch's repository published lately, newest first, as events (`limit` at most). */
  private async watchedEvents(projectId: string, trigger: Extract<AutomationTrigger, { kind: 'watch' }>, limit = Infinity): Promise<AutomationEvent[]> {
    const repository = await this.watchedRepository(projectId, trigger);
    if (repository === null) refuse('trigger.repository', 'This project has no GitHub repository: name the repository to watch');
    const own = (await this.repositories(projectId)).some(name => name.toLowerCase() === repository.toLowerCase());
    const items = await accountObject(this.env.GITHUB_APP, this.env.ACCOUNT_ID).watchedItems(repository, trigger.on, own ? projectId : null);
    return items.slice(0, limit).map(item => {
      const event = watchedEvent({ repository, item, deliveryId: `watch:${repository}`, receivedAt: Date.now(), fromApp: false });
      return { ...event, deliveryId: `watch:${repository}:${event.watchKey ?? ''}` };
    });
  }

  /** Records that a watch has seen `key`; false when it already had. A watch keeps its newest seen keys. */
  private markSeen(automationId: string, key: string, now: number): boolean {
    const added = this.ctx.storage.sql.exec('INSERT OR IGNORE INTO automation_watch_seen(automation_id, key, seen_at) VALUES(?, ?, ?)', automationId, key, now).rowsWritten > 0;
    if (added) this.ctx.storage.sql.exec(`DELETE FROM automation_watch_seen WHERE automation_id=? AND key NOT IN (
      SELECT key FROM automation_watch_seen WHERE automation_id=? ORDER BY seen_at DESC LIMIT ?)`, automationId, automationId, WATCH_SEEN_KEPT);
    return added;
  }

  /**
   * Checks each watch whose interval came: its repository's releases, tags or deployments. The first check of a watch
   * (created, switched on, or its trigger changed) records what exists, so it runs only on what comes after; later
   * checks run on what it has not seen, oldest first. A failed check is tried at the next interval.
   */
  private async checkWatches(projectId: string): Promise<void> {
    const now = Date.now();
    for (const watch of this.rows<{ automation_id: string; next_check_at: number; baseline: number }>('SELECT automation_id, next_check_at, baseline FROM automation_watches WHERE next_check_at <= ?', now)) {
      const row = this.rows<AutomationRow>('SELECT * FROM automations WHERE id=? AND enabled=1 AND proposal_json IS NULL', watch.automation_id)[0];
      const automation = row ? this.automation(row) : null;
      if (automation?.trigger.kind !== 'watch') continue;
      const trigger = automation.trigger;
      try {
        const events = await this.watchedEvents(projectId, trigger);
        const fresh = events.filter(event => event.watchKey !== null && this.markSeen(automation.id, event.watchKey, now)).reverse();
        if (watch.baseline === 1) {
          for (const event of fresh) {
            const plan = await this.evaluate(projectId, automation, this.eventContext(projectId, event, null)).catch((error: unknown) => failedPlan(`Failed: ${errorMessage(error)}`));
            this.ctx.storage.transactionSync(() => this.recordRun(automation, { trigger: 'event', event, replayedBy: null }, plan, Date.now()));
          }
        }
        this.ctx.storage.sql.exec('UPDATE automation_watches SET baseline=1, next_check_at=? WHERE automation_id=?', now + AUTOMATION_WATCH_EVERY_MS[trigger.every], automation.id);
      } catch (error) {
        console.warn(JSON.stringify({ event: 'automation_watch_check_failed', projectId, automationId: automation.id, message: errorMessage(error) }));
        this.ctx.storage.sql.exec('UPDATE automation_watches SET next_check_at=? WHERE automation_id=?', now + AUTOMATION_WATCH_EVERY_MS[trigger.every], automation.id);
      }
    }
  }

  /** A switched-on watch has a row, checked now when it is new or its trigger changed (what it had seen is forgotten);
   * any other automation has none. */
  private syncWatches(): void {
    const watches = new Map(this.rows<{ automation_id: string; trigger_json: string }>('SELECT automation_id, trigger_json FROM automation_watches').map(row => [row.automation_id, row.trigger_json]));
    for (const row of this.rows<AutomationRow>("SELECT * FROM automations WHERE enabled=1 AND proposal_json IS NULL AND json_extract(trigger_json, '$.kind')='watch'")) {
      const stored = watches.get(row.id);
      watches.delete(row.id);
      if (stored === row.trigger_json) continue;
      this.ctx.storage.sql.exec('DELETE FROM automation_watch_seen WHERE automation_id=?', row.id);
      this.ctx.storage.sql.exec('INSERT INTO automation_watches(automation_id, trigger_json, next_check_at, baseline) VALUES(?, ?, ?, 0) ON CONFLICT(automation_id) DO UPDATE SET trigger_json=excluded.trigger_json, next_check_at=excluded.next_check_at, baseline=0',
        row.id, row.trigger_json, Date.now());
    }
    for (const automationId of watches.keys()) {
      this.ctx.storage.sql.exec('DELETE FROM automation_watches WHERE automation_id=?', automationId);
      this.ctx.storage.sql.exec('DELETE FROM automation_watch_seen WHERE automation_id=?', automationId);
    }
  }

  private async recordedEvent(projectId: string, deliveryId: string): Promise<AutomationEvent> {
    const repository = await this.repository(projectId);
    const event = repository === null ? null : await accountObject(this.env.GITHUB_APP, this.env.ACCOUNT_ID).recordedEvent(repository, deliveryId, projectId);
    if (!event) refuse('deliveryId', `GitSpace has no recorded delivery ${deliveryId} for this project's repository`);
    return AutomationEventSchema.parse(event);
  }

  /** Sets the one alarm to the earliest deadline the work names (a waiting batch's delivery time among them), or now for
   * a run that holds a slot and has not been submitted (a restart resumes it), a due queued notice, or a due queued run
   * with a free slot. */
  private async reschedule(): Promise<void> {
    const now = Date.now();
    const immediate = this.count("SELECT COUNT(*) AS count FROM automation_runs WHERE state='running' AND submitted=0 AND retry_at IS NULL") > 0
      || this.count("SELECT COUNT(*) AS count FROM automation_runs WHERE state='queued' AND kind='notice' AND (deliver_at IS NULL OR deliver_at <= ?)", now) > 0
      || (this.working() < this.settings().concurrency && this.count("SELECT COUNT(*) AS count FROM automation_runs WHERE state='queued' AND (deliver_at IS NULL OR deliver_at <= ?)", now) > 0);
    const due = immediate ? now : this.rows<{ at: number | null }>(`
      SELECT MIN(at) AS at FROM (
        SELECT MIN(next_run_at) AS at FROM automations
        UNION ALL SELECT MIN(next_check_at) FROM automation_watches
        UNION ALL SELECT MIN(retry_at) FROM automation_runs WHERE state='running' AND submitted=0
        UNION ALL SELECT MIN(created_at) + ? FROM automation_runs WHERE state='queued'
        UNION ALL SELECT MIN(deliver_at) FROM automation_runs WHERE state='queued' AND deliver_at > ?
      )
    `, AUTOMATION_MAX_QUEUE_MS, now)[0]?.at ?? null;
    const nextTimer = this.codemodeState.nextTimerAt();
    const earliest = due === null ? nextTimer : nextTimer === null ? due : Math.min(due, nextTimer);
    if (earliest === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(earliest);
  }

  /** What this instance last told the account of the project's open pull requests. */
  private sentPulls: string | undefined;
  /** Sends the account each workspace's open pull requests with what GitHub says of them, all of the project's at once,
   * so that one unlinked, merged or linked elsewhere leaves its row. A failed send is logged and goes with the next
   * change. */
  private async sendPulls(projectId: string): Promise<void> {
    const repositories = await this.repositories(projectId), pulls: Record<string, WorkspacePull[]> = {};
    for (const row of this.rows<LinkRow>("SELECT * FROM automation_links WHERE subject_key LIKE 'pr:%' AND facts_json IS NOT NULL AND json_extract(pull_request_json,'$.state') IN ('open','draft') ORDER BY linked_at DESC, subject_key")) {
      const { subject, repository, pullRequest } = linkView(row, repositories), of = pulls[row.workspace_id] ??= [];
      if (of.length < WORKSPACE_PULLS_MAX) of.push(workspacePullSchema.parse({ ...JSON.parse(row.facts_json ?? '{}'), number: subject.number, ...(repository === undefined ? {} : { repository }), title: subject.title.slice(0, 200), draft: pullRequest?.state === 'draft' }));
    }
    const sent = JSON.stringify(pulls);
    if (sent === this.sentPulls) return;
    try {
      await acrossRelease(() => accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).setProjectPulls({ projectId, pulls }));
      this.sentPulls = sent;
    } catch (error) { console.error(JSON.stringify({ event: 'project_pulls_unsent', projectId, error: errorMessage(error) })); }
  }

  /** After every change: the alarm follows the work, the account index gets the project's counts and newest runs (the
   * overview reads only those) and its open pull requests, and open tabs refetch. */
  private async changed(projectId: string): Promise<void> {
    this.syncWatches();
    await this.syncBoard(projectId);
    await this.reschedule();
    const now = Date.now();
    const day = utcDay(now);
    const summary: AutomationProjectSummary = {
      projectId,
      total: this.count('SELECT COUNT(*) AS count FROM automations WHERE change_of IS NULL'),
      on: this.count('SELECT COUNT(*) AS count FROM automations WHERE enabled=1 AND proposal_json IS NULL'),
      proposed: this.count('SELECT COUNT(*) AS count FROM automations WHERE proposal_json IS NOT NULL'),
      working: this.working(),
      queued: this.count("SELECT COUNT(*) AS count FROM automation_runs WHERE state='queued'"),
      failedToday: this.count("SELECT COUNT(*) AS count FROM automation_runs WHERE state='failed' AND finished_at >= ?", day),
    };
    const runs = this.rows<RunRow>('SELECT * FROM automation_runs ORDER BY created_at DESC, rowid DESC LIMIT ?', INDEXED_RUNS).map(row => runRecord(projectId, row));
    const paused = this.rows<{ id: string; name: string; paused_for: string; paused_for_name: string | null }>('SELECT id, name, paused_for, paused_for_name FROM automations WHERE paused_for IS NOT NULL ORDER BY name, id')
      .map((row): PausedForLeaver => ({ automationId: row.id, name: row.name, principalId: row.paused_for, by: row.paused_for_name ?? row.paused_for }));
    try { await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).setAutomationSummary({ summary, day, runs, paused }); }
    catch (error) { console.error(JSON.stringify({ event: 'automation_summary_unsent', projectId, error: errorMessage(error) })); }
    await this.sendPulls(projectId);
    await notifyBrowsers(this.env, [{ ...accountLiveKey('automations'), version: now }]);
  }

  /** The board automations the account index was last sent; null until this object sent any. */
  private boardSent: string | null = null;
  /** Tells the account index, which receives every workspace's changes, which automations here start on the board. */
  private async syncBoard(projectId: string): Promise<void> {
    const automations = this.rows<AutomationRow>("SELECT * FROM automations WHERE enabled=1 AND proposal_json IS NULL AND json_extract(trigger_json, '$.kind')='board' ORDER BY id").flatMap((row): BoardAutomation[] => {
      const { trigger } = this.automation(row);
      return trigger.kind === 'board' ? [{ automationId: row.id, trigger }] : [];
    });
    const sent = JSON.stringify(automations);
    if (sent === this.boardSent) return;
    try {
      await acrossRelease(async () => { await accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).setBoardAutomations(projectId, automations); });
      this.boardSent = sent;
    } catch (error) { console.error(JSON.stringify({ event: 'board_automations_unset', projectId, error: errorMessage(error) })); }
  }

  /** Workspaces came to what `board` automations here watch for (`BoardWatches`). Taken one at a time with the GitHub
   * deliveries, so a run one change starts is recorded before the change it causes is read. */
  async boardChanged(input: { projectId: string; firings: readonly BoardFiring[] }): Promise<void> {
    const taken = this.receiving.then(async () => {
      const projectId = this.ensureProject(input.projectId);
      for (const { automationId, workspace, at } of input.firings) {
        const row = this.rows<AutomationRow>('SELECT * FROM automations WHERE id=? AND enabled=1 AND proposal_json IS NULL', automationId)[0];
        const automation = row ? this.automation(row) : null;
        if (automation?.trigger.kind !== 'board') continue;
        const came = describeBoardCondition(automation.trigger.on.kind === 'state' ? { kind: 'state', states: [workspace.state] } : { kind: 'phase', phases: workspace.phase === null ? [] : [workspace.phase] });
        const plan = await this.boardPlan(projectId, automation, workspace, came, at).then(planned => this.reach(projectId, automation, planned)).catch((error: unknown) => failedPlan(`Failed: ${errorMessage(error)}`));
        this.ctx.storage.transactionSync(() => this.recordRun(automation, { trigger: 'board', workspace, came }, plan, Date.now()));
      }
      await this.changed(projectId);
    });
    this.receiving = taken.catch(() => undefined);
    return taken;
  }

  /** What a `board` automation does about `workspace`. It never starts on what its own run did there, nor on what a run
   * the board started did (a second hop), and a wake is held to the loop guard's limits, counted per workspace. */
  private async boardPlan(projectId: string, automation: Automation, workspace: BoardRow, came: string, at: number): Promise<RunPlan> {
    const cause = await this.boardCause(automation.id, workspace.workspaceId, at);
    if (cause?.automationId === automation.id) return failedPlan(`Skipped: its own run is why ${workspace.name} ${came}`, 'skipped');
    const admit = () => this.boardWake(automation.id, workspace.workspaceId, cause === null ? 0 : cause.board ? 2 : 1);
    if (automation.action.kind === 'codemode') {
      return this.runCodemodeAutomationStep(projectId, automation, 'board', { kind: 'board', workspace, at }, workspace.workspaceId, null, null, false, [], [], admit);
    }
    const refused = await admit();
    if (refused !== null) return failedPlan(refused, 'skipped');
    const instruction = renderAutomationInstruction(automation.action.instruction, {
      'automation.name': automation.name, 'workspace.name': workspace.name, 'workspace.id': workspace.workspaceId, 'workspace.url': workspaceUrl(this.env, projectId, workspace.workspaceId),
      'workspace.state': workspace.stateText, 'workspace.phase': workspace.phase === null ? '' : MODE_LABEL[workspace.phase], 'workspace.waiting_on': workspace.waitingOn?.title ?? '',
    });
    return {
      ...failedPlan(''), ended: null, workspaceId: automation.action.kind === 'messageWorkspace' ? automation.action.workspaceId : projectId, targetName: automation.targetName,
      message: `Automation "${automation.name}" (on the board: ${workspace.name} ${came}):\n\n${instruction}`,
    };
  }

  /** Workspaces an automation's script moved to another phase, by workspace: the run that did is recorded only after. */
  private readonly movedBy = new Map<string, { automationId: string; board: boolean; at: number }>();
  /** The automation whose run brought a workspace to its state at `at`: one working there, or that ended there less than
   * a minute before, with no person prompting since it began. `automationId`'s own run is named before another's.
   * `board`: that run was itself started by the board. */
  private async boardCause(automationId: string, workspaceId: string, at: number): Promise<{ automationId: string; board: boolean } | null> {
    const moved = this.movedBy.get(workspaceId);
    if (moved && at - moved.at < BOARD_CAUSE_MS) return moved;
    const run = this.rows<RunRow>(`SELECT * FROM automation_runs WHERE workspace_id=? AND kind != 'notice' AND state IN ('running', 'finished', 'failed') AND created_at <= ? AND (finished_at IS NULL OR finished_at >= ?)
      ORDER BY automation_id=? DESC, created_at DESC LIMIT 1`, workspaceId, at, at - BOARD_CAUSE_MS, automationId)[0];
    if (!run) return null;
    const prompted = await accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${workspaceId}`).recentPrompters(run.started_at ?? run.created_at);
    return prompted.length > 0 ? null : { automationId: run.automation_id, board: run.trigger === 'board' };
  }

  /** Counts a wake by `workspaceId`'s change against the loop guard; answers why it may not wake, or null. The guard's
   * stop after wakes no person attended ends once a person has prompted that workspace since. */
  private async boardWake(automationId: string, workspaceId: string, hopDepth: number): Promise<string | null> {
    let guard = this.codemodeState.checkAndRecordWake(automationId, workspaceId, { ...BOARD_WAKE_LIMITS, hopDepth, now: Date.now() });
    if (!guard.allowed && guard.code === 'CIRCUIT_BREAKER_TRIPPED') {
      const prompted = await accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${workspaceId}`).recentPrompters(this.codemodeState.lastWakeAt(automationId, workspaceId));
      if (prompted.length > 0) {
        this.codemodeState.recordHumanInteraction(automationId, workspaceId);
        guard = this.codemodeState.checkAndRecordWake(automationId, workspaceId, { ...BOARD_WAKE_LIMITS, hopDepth, now: Date.now() });
      }
    }
    return guard.allowed ? null : `Loop guard (${guard.code}): ${guard.message}`;
  }

  /** Runs holding a slot: their agent works, or their workspace is being started. */
  private working(): number {
    return this.count("SELECT COUNT(*) AS count FROM automation_runs WHERE state='running' AND kind != 'notice'");
  }

  private ensureProject(projectIdInput: string): string {
    const projectId = z.string().regex(/^[A-Za-z0-9._:-]{1,160}$/u).parse(projectIdInput);
    const stored = this.rows<{ project_id: string }>('SELECT project_id FROM automation_identity WHERE id=1')[0];
    if (!stored) this.ctx.storage.sql.exec('INSERT INTO automation_identity(id, project_id) VALUES(1, ?)', projectId);
    else if (stored.project_id !== projectId) throw new Error(`These automations belong to project ${stored.project_id}, not ${projectId}`);
    return projectId;
  }

  private settings(): AutomationSettings {
    const row = this.rows<{ concurrency: number; daily_run_cap: number }>('SELECT concurrency, daily_run_cap FROM automation_settings WHERE id=1')[0];
    const trusted = this.rows<{ login: string }>('SELECT login FROM automation_trusted ORDER BY login').map(entry => entry.login);
    return row ? { concurrency: row.concurrency, dailyRunCap: row.daily_run_cap, trusted } : { ...AUTOMATION_DEFAULT_SETTINGS, trusted };
  }

  private automation(row: AutomationRow): Automation {
    const action = AutomationActionSchema.parse(JSON.parse(row.action_json)), grant = wholeGrant(row);
    return {
      id: row.id, name: row.change_name ?? row.name, targetName: row.target_name,
      trigger: AutomationTriggerSchema.parse(JSON.parse(row.trigger_json)),
      conditions: z.array(AutomationConditionSchema).parse(JSON.parse(row.conditions_json)),
      action: action.kind === 'codemode' && grant !== null ? { ...action, allow: grant } : action,
      ...(row.phases_json === null ? {} : { phases: AutomationPhasesSchema.parse(JSON.parse(row.phases_json)) }),
    };
  }

  private automationView(projectId: string, row: AutomationRow): AutomationView {
    const last = this.rows<{ state: AutomationRunState; at: number }>('SELECT state, COALESCE(finished_at, started_at, created_at) AS at FROM automation_runs WHERE automation_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1', row.id)[0];
    const proposal = row.proposal_json === null ? null : ProposalSchema.parse(JSON.parse(row.proposal_json));
    const automation = this.automation(row);
    return {
      id: row.id,
      projectId,
      revision: row.revision,
      name: automation.name,
      trigger: automation.trigger,
      conditions: automation.conditions,
      action: automation.action,
      enabled: row.enabled === 1,
      ...(automation.phases === undefined ? {} : { phases: automation.phases }),
      createdBy: row.created_by,
      enabledBy: row.enabled_by === null ? null : { principalId: row.enabled_by, name: row.enabled_by_name ?? row.enabled_by },
      ...(row.paused_for === null ? {} : { pausedFor: { principalId: row.paused_for, name: row.paused_for_name ?? row.paused_for } }),
      isDefault: row.default_key !== null,
      proposal: proposal === null ? null : { ...proposal, proposedAt: new Date(proposal.proposedAt) },
      ...(row.change_of === null ? {} : { changes: { automationId: row.change_of, name: this.requiredAutomation(row.change_of).name } }),
      nextRunAt: row.next_run_at === null ? null : new Date(row.next_run_at),
      lastRun: last ? { at: new Date(last.at), state: last.state } : null,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    };
  }

  private runView(projectId: string, row: RunRow): AutomationRunView {
    return automationRunView(runRecord(projectId, row));
  }

  private requiredAutomation(automationId: string): AutomationRow {
    const row = this.rows<AutomationRow>('SELECT * FROM automations WHERE id=?', automationId)[0];
    if (!row) throw new AutomationRefusal({ kind: 'notFound', automationId });
    return row;
  }

  private activeRun(automationId: string): RunRow | undefined {
    return this.rows<RunRow>("SELECT * FROM automation_runs WHERE automation_id=? AND state IN ('queued', 'running') ORDER BY created_at LIMIT 1", automationId)[0];
  }

  private run(runId: string): RunRow | undefined {
    return this.rows<RunRow>('SELECT * FROM automation_runs WHERE id=?', runId)[0];
  }

  private requiredRun(runId: string): RunRow {
    const row = this.run(runId);
    if (!row) throw new AutomationRefusal({ kind: 'runNotFound', runId });
    return row;
  }

  private linkRow(subjectKey: string): LinkRow | undefined {
    return this.rows<LinkRow>('SELECT * FROM automation_links WHERE subject_key=?', subjectKey)[0];
  }

  private count(query: string, ...bindings: SqlStorageValue[]): number {
    return this.rows<{ count: number }>(query, ...bindings)[0]?.count ?? 0;
  }

  private rows<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]): T[] {
    return this.ctx.storage.sql.exec<T>(query, ...bindings).toArray();
  }

  // ── Stateful Codemode Automations: execution, debounce timers, and inspection RPCs ──

  /** Lists live channel states and armed timers for one codemode automation. */
  codemodeChannels(input: { projectId: string; automationId: string }): CodemodeChannelView[] {
    this.ensureProject(input.projectId);
    this.requiredAutomation(input.automationId);
    return this.codemodeState.listChannels(input.automationId);
  }

  /** JSON-encoded live channel states for Cloudflare DO RPC callers (avoids recursive type expansion on Rpc.Stub). */
  codemodeChannelsJson(input: { projectId: string; automationId: string }): string {
    return JSON.stringify(this.codemodeChannels(input));
  }

  /** Lists recent codemode step receipts for one automation, newest first. */
  codemodeReceipts(input: { projectId: string; automationId: string; limit?: number }): CodemodeStepReceipt[] {
    this.ensureProject(input.projectId);
    this.requiredAutomation(input.automationId);
    return this.codemodeState.listReceipts(input.automationId, input.limit ?? 25);
  }

  /** Resets one channel's state and cancels its armed timers ("Reset state" escape hatch). */
  async resetCodemodeChannel(input: { projectId: string; automationId: string; channel: string }): Promise<boolean> {
    const projectId = this.ensureProject(input.projectId);
    this.requiredAutomation(input.automationId);
    const removed = this.codemodeState.resetChannel(input.automationId, input.channel);
    if (removed) await this.changed(projectId);
    return removed;
  }

  /** Fires an armed debounce/scheduled timer immediately ("Fire timer now" escape hatch). */
  async fireCodemodeTimerNow(input: { projectId: string; automationId: string; channel: string; key: string }): Promise<AutomationOutcome<CodemodeStepReceipt | null>> {
    return settled(async () => {
      const projectId = this.ensureProject(input.projectId);
      const row = this.requiredAutomation(input.automationId);
      if (row.proposal_json !== null) refuse('proposal', 'Approve this automation before firing its timer');
      const timer = this.codemodeState.getTimer(input.automationId, input.channel, input.key);
      if (!timer) return null;
      const receipt = await this.fireOneCodemodeTimer(projectId, this.automation(row), timer, Date.now());
      await this.changed(projectId);
      return receipt;
    });
  }

  /** Fires every due codemode timer whose `fire_at <= now`. Called inside `alarm()`. */
  private async fireCodemodeTimers(projectId: string, now: number): Promise<void> {
    const due = this.codemodeState.dueTimers(now);
    for (const timer of due) {
      const row = this.rows<AutomationRow>('SELECT * FROM automations WHERE id=? AND enabled=1 AND proposal_json IS NULL', timer.unitId)[0];
      if (!row) {
        this.codemodeState.deleteTimer(timer.unitId, timer.channel, timer.key);
        continue;
      }
      await this.fireOneCodemodeTimer(projectId, this.automation(row), timer, now);
    }
  }

  private async fireOneCodemodeTimer(projectId: string, automation: Automation, timer: DueCodemodeTimer, now: number): Promise<CodemodeStepReceipt | null> {
    this.codemodeState.deleteTimer(timer.unitId, timer.channel, timer.key);
    if (automation.action.kind !== 'codemode') return null;
    const linkRow = this.linkRow(timer.channel);
    let linked: LinkedTarget | null = null;
    if (linkRow) {
      const ws = await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).getWorkspace(linkRow.workspace_id);
      if (ws && ws.kind === 'worktree' && ws.lifecycle !== 'deleting') {
        linked = { workspaceId: ws.id, name: ws.name, source: linkRow.source, detail: linkRow.detail };
      }
    }
    const rawPlan = await this.runCodemodeAutomationStep(
      projectId,
      automation,
      'timer',
      { kind: 'timer', key: timer.key, channel: timer.channel, firedAt: now, payload: timer.payload },
      timer.channel,
      linked,
      null,
      false,
    );
    const plan = await this.reach(projectId, automation, rawPlan);
    if (plan.ended === null || plan.ended.state === 'failed') {
      this.ctx.storage.transactionSync(() => this.recordRun(automation, { trigger: 'schedule', scheduledFor: timer.fireAt }, plan, now));
    }
    return this.codemodeState.listReceipts(automation.id, 1)[0] ?? null;
  }

  /** Why a script can't use the workspace's values it was granted, as the plan its run ends with; null when it can. */
  private async withoutData(projectId: string, workspaceId: string | undefined): Promise<RunPlan | null> {
    if (workspaceId === undefined) return null;
    const workspace = await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).getWorkspace(workspaceId);
    if (!workspace || workspace.lifecycle === 'deleting') return failedPlan('Failed: the workspace whose values it uses is gone');
    return workspace.lifecycle === 'archived' || workspace.lifecycle === 'archiving' ? failedPlan(`Skipped: ${workspace.name} is archived`, 'skipped') : null;
  }

  /** Builds what one step of a script may use: read-only GitHub, the project's inference profile, its folder of the drive
   * and the values of the workspace its grant names. */
  private buildCodemodeServices(projectId: string, automation: Automation, event: AutomationEvent | null, linked: LinkedTarget | null): CodemodeHostServices {
    const automationId = automation.id, from = automation.action.kind === 'codemode' ? automation.action.allow.data?.workspaceId : undefined;
    const base = createProjectCodemodeServices(this.env, projectId, linked?.workspaceId ?? null);
    const githubApp = accountObject(this.env.GITHUB_APP, this.env.ACCOUNT_ID);
    const driveTarget = { projectId, workspaceId: linked?.workspaceId ?? projectId };
    // A watch may name a repository no project has.
    const reads = event === null || event.watchKey === null ? projectId : null;
    return {
      ...base,
      ...(from === undefined ? {} : { data: {
        read: async (names: readonly string[]) => JSON.parse(await accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${from}`).workspaceDataRead({ projectId, workspaceId: from }, names)),
        write: async (changes: readonly ValueChange[]) => JSON.parse(await accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${from}`).workspaceDataWrite(
          { projectId, workspaceId: from }, JSON.stringify(changes), { kind: 'automation', automationId, name: automation.name })),
      } }),
      artifacts: {
        read: async (path: string) => {
          const { workspaceDrive } = await import('./workspace-drive.js');
          const clean = path.replace(/^\/+/u, '');
          const obj = await workspaceDrive(this.env, driveTarget).read(`automations/${automationId}/${clean}`);
          return obj ? new TextDecoder().decode(obj) : null;
        },
        write: async (path: string, content: string, contentType?: string) => {
          const { workspaceDrive } = await import('./workspace-drive.js');
          const clean = path.replace(/^\/+/u, '');
          return workspaceDrive(this.env, driveTarget).write(`automations/${automationId}/${clean}`, contentType ?? 'application/json', new TextEncoder().encode(content));
        },
      },
      github: {
        prSnapshot: async (num?: number) => {
          const repo = event?.repository ?? await this.repository(projectId);
          const prNumber = num ?? event?.subjects.find(s => s.kind === 'pullRequest')?.number ?? null;
          if (!repo || prNumber === null) return null;
          const settling = await githubApp.pullRequestSettling(repo, prNumber, [], reads);
          const copy = structuredClone(settling);
          settling[Symbol.dispose]();
          const running = copy.suites.filter(s => s.status !== 'completed' && !neverStarted(s));
          const failed = copy.suites.filter(s => s.status === 'completed' && s.conclusion !== 'success' && s.conclusion !== 'skipped' && s.conclusion !== 'neutral');
          return {
            repository: repo,
            number: prNumber,
            headSha: copy.headSha,
            allGreen: running.length === 0 && failed.length === 0 && copy.suites.length > 0,
            suites: copy.suites,
            reviewBots: copy.reviewBots,
          };
        },
        listCommits: async (num?: number) => {
          const repo = event?.repository ?? await this.repository(projectId);
          const prNumber = num ?? event?.subjects.find(s => s.kind === 'pullRequest')?.number ?? null;
          if (!repo || prNumber === null) return [];
          return githubApp.pullRequestFiles(repo, prNumber, reads);
        },
        listCheckRuns: async () => {
          const repo = event?.repository ?? await this.repository(projectId);
          const prNumber = event?.subjects.find(s => s.kind === 'pullRequest')?.number ?? null;
          if (!repo || prNumber === null) return [];
          const settling = await githubApp.pullRequestSettling(repo, prNumber, [], reads);
          const suites = structuredClone(settling.suites);
          settling[Symbol.dispose]();
          return suites;
        },
      },
      board: async () => acrossRelease(async () => accountObject(this.env.USER_PROJECTS, this.env.ACCOUNT_ID).projectBoard(projectId)),
      // Everybody in the project sees what a script makes of them, so a person's own computers are read only for an
      // automation that person switched on.
      machines: async () => {
        const by = this.rows<{ enabled_by: string | null }>('SELECT enabled_by FROM automations WHERE id=?', automationId)[0]?.enabled_by ?? null;
        return (await accountObject(this.env.FLEET_CATALOG, this.env.ACCOUNT_ID).listMachines()).filter(({ owner, desiredState }) => desiredState !== 'removed' && (owner === undefined || owner === by))
          .map(({ id, label, state, telemetry }) => ({ id, label, state, measuredAt: telemetry?.measuredAt ?? null, cpu: telemetry?.cpu ?? null, memory: telemetry?.memory ?? null, disk: telemetry?.disk ?? null }));
      },
      workspaces: async (grant) => {
        const row = this.rows<{ enabled_by: string | null; enabled_by_name: string | null }>('SELECT enabled_by, enabled_by_name FROM automations WHERE id=?', automationId)[0];
        return sharedWorkspaces(this.env, row?.enabled_by ? { principalId: row.enabled_by, name: row.enabled_by_name ?? 'Whoever' } : null, projectId, grant);
      },
      act: async (act) => {
        const by = this.rows<{ enabled_by: string | null }>('SELECT enabled_by FROM automations WHERE id=?', automationId)[0]?.enabled_by ?? null;
        const member = by === null ? null : await teamMember(this.env, by);
        if (by === null || member === null) throw new Error('Whoever switched it on is no longer on the team');
        const allowed = automation.action.kind === 'codemode' ? automation.action.allow.gitspace?.act ?? [] : [];
        if ((act.act === 'message' || act.act === 'move') && act.workspaceId !== undefined && allowed.includes(act.act)) {
          // As any automation's: it reaches the workspace whoever holds it, and nobody comes to hold it.
          const { workspaceId } = act, refused = await principalRefusal(this.env, by, projectId, 'workspace.claim')
            ?? (act.act === 'move' ? await phaseRefusal(this.env, { projectId, phase: act.phase, by: 'automation', workspaceId }) : null);
          if (refused !== null) throw new Error(refused);
          if ((await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).getWorkspace(workspaceId))?.kind !== 'worktree') throw new Error('No workspace of this project has this id');
          const space = accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${workspaceId}`);
          if (act.act === 'move') { await space.setWorkspacePhase({ projectId, workspaceId }, act.phase); return {}; }
          // A message wakes an agent, so it is held to the limits of a wake.
          const held = await this.boardWake(automationId, workspaceId, 0);
          if (held !== null) throw new Error(held);
          await space.runtimeAutomationMessage({ projectId, workspaceId }, { text: `[Automation "${automation.name}"]\n${act.text}`, whenBusy: act.when === 'queue' ? 'followUp' : 'steer' });
          return {};
        }
        return performAct(this.env, automationCaller(automation, { principalId: by, accountRole: member.accountRole, bot: member.kind === 'bot' }), projectId, act, allowed);
      },
    };
  }

  /**
   * Executes one pure reducer step of a `kind: 'codemode'` automation inside a fresh `WorkerLoader` isolate.
   * - In `dryRun` mode (used by `testDraft`): never mutates SQLite state, timers, or workspace phases.
   * - In live mode: commits `{ state, timers }` atomically and maps any returned declarative `action`
   *   into a standard `RunPlan` (or executes `setPhase` directly when permitted by `allow.workspaces`).
   */
  private async runCodemodeAutomationStep(
    projectId: string,
    automation: Automation,
    trigger: 'github' | 'schedule' | 'manual' | 'timer' | 'board',
    input: unknown,
    defaultChannel: string,
    linked: LinkedTarget | null,
    event: AutomationEvent | null,
    dryRun: boolean,
    checks: AutomationCheck[] = [],
    timeline: string[] = [],
    /** Asked before a returned action is carried out; its word is why not, or null. */
    admit?: () => Promise<string | null>,
  ): Promise<RunPlan> {
    if (automation.action.kind !== 'codemode') return failedPlan('Internal: expected codemode action');
    const actionConfig = automation.action;
    const unitId = automation.id || 'dry-run';
    const priorState = automation.id ? this.codemodeState.getState(automation.id, defaultChannel) : {};
    const closed = await this.withoutData(projectId, actionConfig.allow.data?.workspaceId);
    if (closed !== null) return { ...closed, checks, timeline };
    const services = this.buildCodemodeServices(projectId, automation, event, linked);
    const entry = trigger === 'timer' ? 'onTimer' : 'onEvent';
    const result = await executeCodemodeUnit({
      loader: this.env.CODEMODE_LOADER,
      manifest: {
        code: actionConfig.code,
        allow: actionConfig.allow,
        maxModelCalls: actionConfig.maxModelCalls,
        timeoutMs: actionConfig.timeoutMs,
        ...(actionConfig.explanation ? { explanation: actionConfig.explanation } : {}),
      },
      entry,
      input,
      state: priorState,
      meta: {
        projectId,
        workspaceId: linked?.workspaceId ?? null,
        unitId,
        channel: defaultChannel,
        linked,
        dryRun,
      },
      services,
    });

    const now = Date.now();
    if (!result.ok) {
      const summary = `Failed: ${result.error}`;
      if (!dryRun && automation.id) {
        this.codemodeState.recordReceipt({
          id: crypto.randomUUID(), unitId: automation.id, channel: defaultChannel, trigger,
          outcome: 'failed', summary: summary.slice(0, 400), durationMs: result.durationMs,
          modelCalls: result.modelCalls, stateChanged: false, timerKey: null, actionKind: null,
          branchNodeId: null, calls: [...result.calls], at: now,
        });
      }
      return { ...failedPlan(summary), checks, timeline: [...timeline, summary] };
    }

    const parsed = CodemodeAutomationStepResultSchema.safeParse(result.value ?? {});
    if (!parsed.success) {
      const summary = `Failed: invalid codemode return value (${parsed.error.issues[0]?.message ?? 'schema mismatch'})`;
      return { ...failedPlan(summary), checks, timeline: [...timeline, summary] };
    }

    const step = parsed.data;
    const permError = codemodeActionPermitted(step.action, actionConfig.allow);
    if (permError !== null) {
      const summary = `Failed: ${permError}`;
      return { ...failedPlan(summary), checks, timeline: [...timeline, summary] };
    }

    const targetChannel = step.channel ?? defaultChannel;
    const directives = [...(step.timer ? [step.timer] : []), ...(step.timers ?? [])];
    // An event's or the board's script decides whether to act on it. One on a clock, or run by a person, that keeps data
    // and gives no reason for doing nothing did what it is for: it checked.
    const wrote = step.state !== undefined || result.calls.some(({ capability, ok }) => ok && capability === 'ctx.data.update');
    const kept = trigger !== 'github' && trigger !== 'board' && wrote && step.reason === undefined;
    const summary = step.summary ?? step.reason ?? (step.action ? `Codemode returned ${step.action.kind}` : directives.some(d => 'delayMs' in d) ? 'Debounced by codemode timer' : kept ? 'Kept its data' : 'Skipped by codemode');

    let stateChanged = false;
    let timerKey: string | null = null;
    if (!dryRun && automation.id) {
      this.ctx.storage.transactionSync(() => {
        if (step.state !== undefined) {
          stateChanged = this.codemodeState.setState(automation.id, targetChannel, step.state, summary, now);
        }
        if (directives.length > 0) {
          timerKey = this.codemodeState.applyTimers(automation.id, targetChannel, directives, now);
        }
      });
    } else {
      const armed = directives.find((d): d is Extract<typeof d, { delayMs: number }> => 'delayMs' in d);
      timerKey = armed?.key ?? null;
    }

    const outcome: CodemodeStepReceipt['outcome'] = step.action ? 'acted' : timerKey ? 'debounced' : 'skipped';
    if (!dryRun && automation.id) {
      this.codemodeState.recordReceipt({
        id: crypto.randomUUID(), unitId: automation.id, channel: targetChannel, trigger,
        outcome, summary: summary.slice(0, 400), durationMs: result.durationMs,
        modelCalls: result.modelCalls, stateChanged, timerKey, actionKind: step.action?.kind ?? null,
        branchNodeId: step.branchNodeId ?? null, calls: [...result.calls], at: now,
      });
    }

    if (!step.action) {
      if (kept && timerKey === null) return { ...failedPlan(`Checked: ${summary}`, 'finished'), checks, timeline };
      const label = timerKey ? `Debounced (${timerKey}): ${summary}` : `Skipped: ${summary}`;
      return { ...failedPlan(label, 'skipped'), checks, timeline: [...timeline, label] };
    }
    const refused = dryRun ? null : await admit?.() ?? null;
    if (refused !== null) return { ...failedPlan(refused, 'skipped'), checks, timeline: [...timeline, summary, refused] };

    return this.planFromCodemodeAction(projectId, automation, step.action, linked, event, dryRun, summary, checks, [...timeline, summary]);
  }

  private async planFromCodemodeAction(
    projectId: string,
    automation: Automation,
    action: CodemodeReturnedAction,
    linked: LinkedTarget | null,
    event: AutomationEvent | null,
    dryRun: boolean,
    summary: string,
    checks: AutomationCheck[],
    timeline: string[],
  ): Promise<RunPlan> {
    const base = { checks, ended: null, start: null, timeline, sendsTo: null, phase: null };
    switch (action.kind) {
      case 'messageProjectAgent':
        return { ...base, kind: 'message', workspaceId: projectId, targetName: 'the project agent', message: action.instruction, would: `Would message the project agent (${summary})` };
      case 'messageWorkspace': {
        const ws = await accountObject(this.env.PROJECT_AUTHORITY, `${this.env.ACCOUNT_ID}:${projectId}`).getWorkspace(action.workspaceId);
        const name = ws?.name ?? action.workspaceId;
        return { ...base, kind: 'message', workspaceId: action.workspaceId, targetName: name, message: action.instruction, would: `Would message ${name} (${summary})` };
      }
      case 'sendToLinked': {
        if (linked) {
          return {
            ...base,
            kind: action.wake ? 'message' : 'notice',
            workspaceId: linked.workspaceId,
            targetName: linked.name,
            message: action.instruction,
            sendsTo: linked.workspaceId,
            would: action.wake ? `Would wake ${linked.name} (${summary})` : `Would add a notice to ${linked.name} (${summary})`,
          };
        }
        if (!action.orProjectAgent) return { ...failedPlan('Skipped: no linked workspace', 'skipped'), checks, timeline };
        return { ...base, kind: 'message', workspaceId: projectId, targetName: 'the project agent', message: action.instruction, would: `Would send to the project agent (${summary})` };
      }
      case 'startWorkspace': {
        const subject = event?.subjects[0];
        const number = subject?.number ?? 0;
        const name = subject
          ? `${action.mode}-${subject.kind === 'pullRequest' ? `pr-${number}` : subject.kind === 'issue' ? `issue-${number}` : (subject.branch ?? 'branch').toLowerCase().replace(/[^a-z0-9]+/gu, '-').slice(0, 40)}`
          : `${action.mode}-${automation.name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').slice(0, 40)}`;
        const start: Start = {
          name,
          mode: action.mode,
          role: action.role ?? null,
          subject: subject ?? { kind: 'branch', number: null, branch: name, title: summary, url: null },
          repository: null,
          created: false,
          sourceKind: subject?.kind === 'pullRequest' ? 'pull-request' : subject?.kind === 'branch' ? 'branch' : 'base',
          sourceRef: subject?.kind === 'pullRequest' ? String(number) : subject?.kind === 'branch' ? (subject.branch ?? '') : '',
          detail: automation.name,
        };
        return { ...base, kind: 'start', start, workspaceId: cloudResourceId(name), targetName: name, message: action.instruction, would: `Would start workspace ${name} in ${MODE_LABEL[action.mode]} (${summary})` };
      }
      case 'setPhase': {
        const targetId = action.workspaceId ?? linked?.workspaceId ?? null;
        if (!targetId) return { ...failedPlan('Skipped: setPhase has no target workspace', 'skipped'), checks, timeline };
        const targetLabel = linked?.workspaceId === targetId ? linked.name : targetId;
        const refused = await phaseRefusal(this.env, { projectId, phase: action.phase, by: 'automation', workspaceId: targetId });
        if (refused !== null) return { ...failedPlan(`Failed: ${refused}`), checks, timeline };
        if (!dryRun) {
          this.movedBy.set(targetId, { automationId: automation.id, board: automation.trigger.kind === 'board', at: Date.now() });
          await accountObject(this.env.SPACE_AUTHORITY, `${this.env.ACCOUNT_ID}:${targetId}`).setWorkspacePhase({ projectId, workspaceId: targetId }, action.phase);
        }
        const outcome = dryRun ? `Would move ${targetLabel} to ${MODE_LABEL[action.phase]} (${summary})` : `Moved ${targetLabel} to ${MODE_LABEL[action.phase]} (${summary})`;
        if (dryRun) return { ...base, kind: 'notice', workspaceId: targetId, targetName: targetLabel, message: outcome, would: outcome, timeline: [...timeline, outcome] };
        return { ...failedPlan(outcome, 'finished'), checks, timeline: [...timeline, outcome], would: outcome, workspaceId: targetId, targetName: targetLabel };
      }
    }
  }

  /** Reads webhook trigger auth configuration for an enabled, approved webhook automation (null if absent or disabled). */
  getWebhookConfig(input: { projectId: string; automationId: string }): {
    id: string;
    name: string;
    auth: 'hmac-sha256' | 'oidc-or-hmac';
    secretName: string | null;
    signatureHeader: string;
  } | null {
    this.ensureProject(input.projectId);
    const row = this.rows<AutomationRow>('SELECT * FROM automations WHERE id=? AND enabled=1 AND proposal_json IS NULL', input.automationId)[0];
    if (!row) return null;
    const automation = this.automation(row);
    if (automation.trigger.kind !== 'webhook') return null;
    return {
      id: automation.id,
      name: automation.name,
      auth: automation.trigger.auth,
      secretName: automation.trigger.secretName ?? null,
      signatureHeader: automation.trigger.signatureHeader,
    };
  }

  /** The webhook automations on in the project whose deliveries a secret signs, each with that secret's name. */
  webhookSecrets(projectId: string): { id: string; name: string; secretName: string }[] {
    this.ensureProject(projectId);
    return this.rows<AutomationRow>('SELECT * FROM automations WHERE enabled=1 AND proposal_json IS NULL ORDER BY name').flatMap((row) => {
      const { id, name, trigger } = this.automation(row);
      return trigger.kind === 'webhook' && trigger.secretName ? [{ id, name, secretName: trigger.secretName }] : [];
    });
  }

  /** Delivers an edge-authenticated inbound HTTP webhook into one `trigger: webhook` automation.
   * Enforces 5-min delivery dedupe, causal hop-depth ≤ 1, 4-layer loop guard on wake actions,
   * `<untrusted_webhook_data>` framing, and optional synchronous codemode handshake responses (Slack/SharePoint). */
  async deliverWebhook(inputJson: string): Promise<string> {
    const input = JSON.parse(inputJson) as {
      projectId: string;
      automationId: string;
      deliveryId: string;
      eventName: string;
      authKind: string;
      hopDepth: number;
      channel: string;
      headers: Record<string, string>;
      query: Record<string, string>;
      body: unknown;
      bodyText: string;
    };
    const projectId = this.ensureProject(input.projectId);
    const row = this.rows<AutomationRow>('SELECT * FROM automations WHERE id=? AND enabled=1 AND proposal_json IS NULL', input.automationId)[0];
    if (!row) return JSON.stringify({ ok: false, status: 404, summary: 'Webhook automation not found or disabled' });
    const automation = this.automation(row);
    if (automation.trigger.kind !== 'webhook') return JSON.stringify({ ok: false, status: 404, summary: 'Automation is not a webhook trigger' });

    const now = Date.now();
    if (this.codemodeState.checkAndRecordWebhookDedupe(automation.id, input.deliveryId, now)) {
      return JSON.stringify({ ok: true, status: 200, deduplicated: true, summary: 'Duplicate webhook delivery ignored (5 min window)' });
    }

    const firing: Firing = {
      trigger: 'webhook',
      deliveryId: input.deliveryId,
      eventName: input.eventName,
      bodyText: input.bodyText,
      authKind: input.authKind,
    };
    const closed = automation.action.kind === 'codemode' ? await this.withoutData(projectId, automation.action.allow.data?.workspaceId) : null;
    if (closed !== null) {
      this.ctx.storage.transactionSync(() => this.recordRun(automation, firing, closed, now));
      await this.changed(projectId);
      return JSON.stringify({ ok: false, status: 409, summary: closed.ended?.outcome });
    }

    let plan: RunPlan;
    let syncStatus = 200;
    let syncResponse: unknown = undefined;

    if (automation.action.kind === 'codemode') {
      const actionConfig = automation.action;
      const priorState = this.codemodeState.getState(automation.id, input.channel);
      const services = this.buildCodemodeServices(projectId, automation, null, null);
      const result = await executeCodemodeUnit({
        loader: this.env.CODEMODE_LOADER,
        manifest: {
          code: actionConfig.code,
          allow: actionConfig.allow,
          maxModelCalls: actionConfig.maxModelCalls,
          timeoutMs: actionConfig.timeoutMs,
          ...(actionConfig.explanation ? { explanation: actionConfig.explanation } : {}),
        },
        entry: 'onEvent',
        input: {
          kind: 'webhook',
          deliveryId: input.deliveryId,
          event: input.eventName,
          auth: input.authKind,
          channel: input.channel,
          headers: input.headers,
          query: input.query,
          body: input.body,
        },
        state: priorState,
        meta: {
          projectId,
          workspaceId: null,
          unitId: automation.id,
          channel: input.channel,
          linked: null,
          dryRun: false,
        },
        services,
      });
      const finishedAt = Date.now();
      if (!result.ok) {
        const summary = `Failed: ${result.error}`;
        this.codemodeState.recordReceipt({
          id: crypto.randomUUID(), unitId: automation.id, channel: input.channel, trigger: `webhook:${input.eventName}`,
          outcome: 'failed', summary: summary.slice(0, 400), durationMs: result.durationMs,
          modelCalls: result.modelCalls, stateChanged: false, timerKey: null, actionKind: null,
          branchNodeId: null, calls: [...result.calls], at: finishedAt,
        });
        plan = failedPlan(summary);
        syncStatus = 500;
      } else {
        const parsed = CodemodeAutomationStepResultSchema.safeParse(result.value ?? {});
        if (!parsed.success) {
          plan = failedPlan(`Failed: invalid codemode return (${parsed.error.issues[0]?.message ?? 'schema mismatch'})`);
          syncStatus = 500;
        } else {
          const step = parsed.data;
          syncStatus = step.status ?? 200;
          syncResponse = step.response;
          const targetChannel = step.channel ?? input.channel;
          const directives = [...(step.timer ? [step.timer] : []), ...(step.timers ?? [])];
          const kept = (step.state !== undefined || result.calls.some(({ capability, ok }) => ok && capability === 'ctx.data.update')) && step.reason === undefined;
          let summary = step.summary ?? step.reason ?? (step.action ? `Webhook codemode returned ${step.action.kind}` : directives.length > 0 ? 'Debounced by codemode timer' : kept ? 'Kept its data' : 'Handled webhook');
          let stateChanged = false;
          let timerKey: string | null = null;
          this.ctx.storage.transactionSync(() => {
            if (step.state !== undefined) stateChanged = this.codemodeState.setState(automation.id, targetChannel, step.state, summary, finishedAt);
            if (directives.length > 0) timerKey = this.codemodeState.applyTimers(automation.id, targetChannel, directives, finishedAt);
          });
          const permError = codemodeActionPermitted(step.action, actionConfig.allow);
          if (permError !== null) {
            plan = failedPlan(`Failed: ${permError}`);
          } else if (!step.action) {
            const outcome: CodemodeStepReceipt['outcome'] = timerKey ? 'debounced' : syncResponse !== undefined ? 'responded' : 'skipped';
            this.codemodeState.recordReceipt({
              id: crypto.randomUUID(), unitId: automation.id, channel: targetChannel, trigger: `webhook:${input.eventName}`,
              outcome, summary: summary.slice(0, 400), durationMs: result.durationMs,
              modelCalls: result.modelCalls, stateChanged, timerKey, actionKind: null,
              branchNodeId: step.branchNodeId ?? null, calls: [...result.calls], at: finishedAt,
            });
            plan = kept && timerKey === null ? failedPlan(`Checked: ${summary}`, 'finished') : failedPlan(summary, 'skipped');
          } else {
            const guard = this.codemodeState.checkAndRecordWake(automation.id, targetChannel, {
              hopDepth: input.hopDepth,
              now: finishedAt,
              maxHopDepth: 1,
              cooldownMs: 30_000,
              maxPerHour: 20,
              maxUnattendedStreak: 5,
            });
            if (!guard.allowed) {
              summary = `Loop guard (${guard.code}): ${guard.message}`;
              this.codemodeState.recordReceipt({
                id: crypto.randomUUID(), unitId: automation.id, channel: targetChannel, trigger: `webhook:${input.eventName}`,
                outcome: 'skipped', summary: summary.slice(0, 400), durationMs: result.durationMs,
                modelCalls: result.modelCalls, stateChanged, timerKey, actionKind: null,
                branchNodeId: step.branchNodeId ?? null, calls: [...result.calls], at: finishedAt,
              });
              plan = failedPlan(summary, 'skipped');
            } else {
              const framedAction = 'instruction' in step.action
                ? { ...step.action, instruction: `[Webhook · ${automation.name} · ${input.eventName} · delivery ${input.deliveryId}]\n<untrusted_webhook_data>\n${step.action.instruction}\n</untrusted_webhook_data>` }
                : step.action;
              this.codemodeState.recordReceipt({
                id: crypto.randomUUID(), unitId: automation.id, channel: targetChannel, trigger: `webhook:${input.eventName}`,
                outcome: 'acted', summary: summary.slice(0, 400), durationMs: result.durationMs,
                modelCalls: result.modelCalls, stateChanged, timerKey, actionKind: step.action.kind,
                branchNodeId: step.branchNodeId ?? null, calls: [...result.calls], at: finishedAt,
              });
              plan = await this.planFromCodemodeAction(projectId, automation, framedAction, null, null, false, summary, [], [summary]);
            }
          }
        }
      }
    } else {
      const guard = this.codemodeState.checkAndRecordWake(automation.id, input.channel, {
        hopDepth: input.hopDepth,
        now,
        maxHopDepth: 1,
        cooldownMs: 30_000,
        maxPerHour: 20,
        maxUnattendedStreak: 5,
      });
      if (!guard.allowed) {
        plan = failedPlan(`Loop guard (${guard.code}): ${guard.message}`, 'skipped');
      } else {
        const rendered = renderAutomationInstruction(automation.action.instruction, {
          'automation.name': automation.name,
          'webhook.delivery_id': input.deliveryId,
          'webhook.event': input.eventName,
          'webhook.body': input.bodyText.slice(0, 12_000),
        });
        const framed = `[Webhook · ${automation.name} · ${input.eventName} · delivery ${input.deliveryId}]\n<untrusted_webhook_data>\n${rendered}\n</untrusted_webhook_data>`;
        if (automation.action.kind === 'messageProjectAgent') {
          plan = { checks: [], ended: null, kind: 'message', workspaceId: projectId, targetName: 'the project agent', message: framed, phase: null, start: null, sendsTo: null, timeline: [], would: 'Would message the project agent' };
        } else if (automation.action.kind === 'messageWorkspace') {
          plan = { checks: [], ended: null, kind: 'message', workspaceId: automation.action.workspaceId, targetName: automation.targetName, message: framed, phase: null, start: null, sendsTo: automation.action.workspaceId, timeline: [], would: `Would message ${automation.targetName}` };
        } else if (automation.action.kind === 'startWorkspace') {
          const mode = automation.action.mode ?? 'code';
          const name = `${mode}-wh-${input.deliveryId.toLowerCase().replace(/[^a-z0-9]+/gu, '').slice(0, 12) || 'event'}`;
          plan = {
            checks: [], ended: null, kind: 'start', workspaceId: cloudResourceId(name), targetName: name, message: framed, phase: mode, sendsTo: null,
            start: { name, mode, role: automation.action.role ?? null, subject: { kind: 'branch', number: null, branch: name, title: `Webhook ${input.eventName}`, url: null }, repository: null, created: false, sourceKind: 'base', sourceRef: '', detail: automation.name },
            timeline: [], would: `Would start ${name}`,
          };
        } else {
          plan = failedPlan('Skipped: unsupported action for webhook trigger', 'skipped');
        }
        if (plan.start?.mode === 'ship') plan = failedPlan(`Failed: ${AUTOMATION_SHIP_REFUSAL}`);
      }
    }

    const reached = await this.reach(projectId, automation, plan);
    const runId = this.ctx.storage.transactionSync(() => this.recordRun(automation, firing, reached, Date.now()));
    await this.changed(projectId);
    await this.reschedule();
    return JSON.stringify({
      ok: syncStatus < 500,
      status: syncStatus,
      runId,
      outcome: reached.ended?.state ?? 'queued',
      summary: reached.ended?.outcome ?? 'Queued',
      ...(syncResponse !== undefined ? { response: syncResponse } : {}),
    });
  }
}

function exceptionView(row: ExceptionRow): AutomationException {
  return { automationId: row.automation_id, workspaceId: row.workspace_id, phase: row.phase, enabled: row.enabled === 1, at: new Date(row.at).toISOString(), by: row.by };
}

/** A plan that does not run: skipped, failed, or done already, with `outcome`. */
function failedPlan(outcome: string, state: 'finished' | 'skipped' | 'failed' = 'failed'): RunPlan {
  return { checks: [], ended: { state, outcome }, kind: 'message', workspaceId: null, phase: null, targetName: '', message: '', start: null, timeline: [], would: '', sendsTo: null };
}

/** A condition as the run's checks read it ("base branch is main"), whether the event passes it, and why not. */
function checkCondition(condition: AutomationCondition, event: AutomationEvent, read: { linked: LinkedTarget | null; files: readonly string[]; bot: string | null }): { label: string; passed: boolean; reason: string } {
  const label = conditionLabel(condition, read.bot);
  const values = 'values' in condition ? condition.values : [];
  const any = values.join(' or ');
  switch (condition.kind) {
    case 'linked': return condition.linked
      ? { label, passed: read.linked !== null, reason: 'it has no linked workspace' }
      : { label, passed: read.linked === null, reason: `it is linked to ${read.linked?.name ?? 'a workspace'}` };
    case 'mentionsBot': return { label, passed: event.mentionsBot, reason: `it does not mention ${read.bot ?? 'the bot'}` };
    case 'baseBranch':
    case 'headBranch':
    case 'branch': {
      const value = condition.kind === 'baseBranch' ? event.baseBranch : condition.kind === 'headBranch' ? event.headBranch : event.branch;
      const matched = value !== null && values.some(pattern => globMatches(pattern, value, false));
      return { label, passed: condition.mode === 'oneOf' ? matched : !matched, reason: `${BRANCH_NAME[condition.kind]} is ${value ?? 'unknown'}` };
    }
    case 'people':
    case 'bots': {
      const author = event.author;
      if (author === null || isBotLogin(author) !== (condition.kind === 'bots')) return { label, passed: true, reason: '' };
      const matched = values.some(pattern => globMatches(pattern, author, true));
      return condition.mode === 'none'
        ? { label, passed: false, reason: `${author} is ${condition.kind === 'bots' ? 'a bot' : 'a person'}` }
        : { label, passed: condition.mode === 'oneOf' ? matched : !matched, reason: `the author is ${author}` };
    }
    case 'labels': {
      const matched = (event.labels ?? []).find(name => values.some(pattern => globMatches(pattern, name, true)));
      return condition.mode === 'oneOf'
        ? { label, passed: matched !== undefined, reason: `it has none of the labels ${values.join(', ')}` }
        : { label, passed: matched === undefined, reason: `it has the label ${matched ?? ''}` };
    }
    case 'changedFiles': {
      const matched = read.files.find(path => values.some(pattern => globMatches(pattern, path, false)));
      return condition.mode === 'oneOf'
        ? { label, passed: matched !== undefined, reason: `it changes no file matching ${any}` }
        : { label, passed: matched === undefined, reason: `it changes ${matched ?? ''}` };
    }
    case 'draft': return condition.draft
      ? { label, passed: event.draft === true, reason: 'the pull request is not a draft' }
      : { label, passed: event.draft !== true, reason: 'the pull request is a draft' };
    case 'pullRequest': {
      const onPullRequest = event.subjects[0]?.kind === 'pullRequest';
      return condition.pullRequest
        ? { label, passed: onPullRequest, reason: 'it is on an issue' }
        : { label, passed: !onPullRequest, reason: 'it is on a pull request' };
    }
    case 'conclusion': return { label, passed: event.conclusion !== null && values.includes(event.conclusion), reason: `the conclusion is ${event.conclusion ?? 'none yet'}` };
    case 'reviewState': return { label, passed: event.reviewState !== null && values.some(value => value.toLowerCase() === event.reviewState), reason: `the review is ${(event.reviewState ?? 'unknown').replaceAll('_', ' ')}` };
    case 'tag': {
      const matched = event.tag !== null && values.some(pattern => globMatches(pattern, event.tag ?? '', false));
      return { label, passed: condition.mode === 'oneOf' ? matched : !matched, reason: `the tag is ${event.tag ?? 'unknown'}` };
    }
    case 'prerelease': return condition.prerelease
      ? { label, passed: event.prerelease === true, reason: 'it is not a prerelease' }
      : { label, passed: event.prerelease !== true, reason: 'it is a prerelease' };
    case 'environment': {
      const matched = event.environment !== null && values.some(pattern => globMatches(pattern, event.environment ?? '', true));
      return { label, passed: condition.mode === 'oneOf' ? matched : !matched, reason: `the environment is ${event.environment ?? 'unknown'}` };
    }
    case 'deploymentState': return { label, passed: event.deploymentState !== null && values.some(value => value.toLowerCase() === event.deploymentState), reason: `the deployment is ${event.deploymentState ?? 'unknown'}` };
  }
}

const BRANCH_NAME: Record<'baseBranch' | 'headBranch' | 'branch', string> = { baseBranch: 'the base branch', headBranch: 'the head branch', branch: 'the branch' };

/** A condition as checks and tests read it: "base branch is main", "not a draft". */
function conditionLabel(condition: AutomationCondition, bot: string | null): string {
  const values = 'values' in condition ? condition.values.join(' or ') : '';
  const not = 'mode' in condition && condition.mode === 'noneOf' ? 'not ' : '';
  switch (condition.kind) {
    case 'linked': return condition.linked ? 'it is linked to a workspace' : 'it has no linked workspace';
    case 'mentionsBot': return `it mentions ${bot ?? 'the bot'}`;
    case 'baseBranch': return `base branch is ${not}${values}`;
    case 'headBranch': return `head branch is ${not}${values}`;
    case 'branch': return `branch is ${not}${values}`;
    case 'people':
    case 'bots': return condition.mode === 'none' ? `no ${condition.kind}` : `${condition.kind}: ${condition.mode === 'oneOf' ? 'only' : 'not'} ${values}`;
    case 'labels': return condition.mode === 'oneOf' ? `has the label ${values}` : `has no label ${values}`;
    case 'changedFiles': return condition.mode === 'oneOf' ? `changes files matching ${values}` : `changes no file matching ${values}`;
    case 'draft': return condition.draft ? 'a draft' : 'not a draft';
    case 'pullRequest': return condition.pullRequest ? 'on a pull request' : 'on an issue';
    case 'conclusion': return `conclusion is ${values}`;
    case 'reviewState': return `review is ${values.replaceAll('_', ' ')}`;
    case 'tag': return `tag is ${not}${values}`;
    case 'prerelease': return condition.prerelease ? 'a prerelease' : 'not a prerelease';
    case 'environment': return `environment is ${not}${values}`;
    case 'deploymentState': return `state is ${values}`;
  }
}

function timelineWith(run: RunRow, at: number, label: string): string {
  return JSON.stringify([...TimelineSchema.parse(JSON.parse(run.timeline_json)), { at, label }]);
}

/** A link as people and agents see it: a pull request's or issue's repository is named when the project has more than
 * one (`repositories`, as `ProjectAutomations.repositories` reads them). */
function linkView(row: LinkRow, repositories: readonly string[]): AutomationLinkView {
  const subject = AutomationSubjectSchema.parse(JSON.parse(row.subject_json));
  const repository = repositories.length > 1 && subject.kind !== 'branch'
    ? row.repository === null ? repositories[0] : repositories[repositoryIndex(repositories, row.repository)] ?? row.repository : undefined;
  return {
    subject,
    workspaceId: row.workspace_id,
    source: row.source,
    detail: row.detail,
    linkedAt: new Date(row.linked_at),
    lastActivity: row.activity_at === null || row.activity_label === null ? null : { at: new Date(row.activity_at), label: row.activity_label },
    pullRequest: row.pull_request_json === null ? null : PullRequestStateSchema.parse(JSON.parse(row.pull_request_json)),
    ...(repository ? { repository } : {}),
  };
}

/** How `automationSubjectKey` qualifies a subject of `repository` among the project's `repositories`: null for the
 * first repository's (and one not of the project), else its lower case `owner/name`. */
function qualifierOf(repositories: readonly string[], repository: string): string | null {
  return repositoryIndex(repositories, repository) > 0 ? repository.toLowerCase() : null;
}

/** Where `repository` (`owner/name`, any case) is among the project's `repositories`; -1 when it is not one. */
function repositoryIndex(repositories: readonly string[], repository: string): number {
  const named = repository.toLowerCase();
  return named === '' ? -1 : repositories.findIndex(entry => entry.toLowerCase() === named);
}

/** The key of a run's subject, qualified by its first event's repository; null for a run without a subject. */
function runSubjectKey(run: RunRow, repositories: readonly string[]): string | null {
  if (run.subject_json === null) return null;
  const repository = runEvents(run)[0]?.repository;
  return automationSubjectKey(AutomationSubjectSchema.parse(JSON.parse(run.subject_json)), repository === undefined ? null : qualifierOf(repositories, repository));
}

function runRecord(projectId: string, row: RunRow): AutomationRunRecord {
  const events = runEvents(row);
  return {
    id: row.id,
    projectId,
    automationId: row.automation_id,
    automationName: row.automation_name,
    trigger: row.trigger,
    event: row.event,
    subject: row.subject_json === null ? null : AutomationSubjectSchema.parse(JSON.parse(row.subject_json)),
    state: row.state,
    workspaceId: row.workspace_id,
    phase: row.phase,
    skipReason: row.skip_reason,
    outcome: row.outcome,
    checks: ChecksSchema.parse(JSON.parse(row.checks_json)),
    timeline: TimelineSchema.parse(JSON.parse(row.timeline_json)),
    scheduledFor: row.scheduled_for,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    events: events.map(event => ({ at: event.receivedAt, event: automationEventName(event), label: describeAutomationEvent(event), url: automationMessageEvent(event).url, folded: foldsIntoComments(event, events) })),
  };
}

/** A run's GitHub events, oldest first: its batch, or the one event of a run recorded before batches. */
function runEvents(row: RunRow): AutomationEvent[] {
  if (row.events_json !== null) return z.array(AutomationEventSchema).parse(JSON.parse(row.events_json));
  return row.event_json === null ? [] : [AutomationEventSchema.parse(JSON.parse(row.event_json))];
}

/** What a pull request's batch read from GitHub before delivery, or null before it was read. */
function settleOf(row: RunRow): Settle | null {
  return row.settle_json === null ? null : SettleSchema.parse(JSON.parse(row.settle_json));
}

/** A check suite GitHub created that no check run started: an app the repository has not set up for it. */
function neverStarted(suite: PullRequestCheckSuite): boolean {
  return suite.status === 'queued' && suite.runs === 0;
}

/** The events a run's message lists: all but the empty reviews that only wrap comments among them. A settled batch
 * lists its head commit's check suites, `suites`, in place of the check results it collected. */
function messageEvents(events: readonly AutomationEvent[], suites: readonly PullRequestCheckSuite[] | null): AutomationMessageEvent[] {
  const listed = events.filter(event => !foldsIntoComments(event, events) && (suites === null || event.event !== 'check_suite')).map(automationMessageEvent);
  return suites === null ? listed : [...listed, ...suites.map((suite): AutomationMessageEvent => ({
    kind: 'event', event: 'check_suite', author: null, path: null, line: null, state: null, url: null,
    text: `${suite.app}: ${suite.status === 'completed' ? suite.conclusion ?? 'completed' : neverStarted(suite) ? 'never started' : 'still running'}`,
  }))];
}

/** A GitHub event run's message: its automation's instruction filled in from the first event, and its events (with a
 * settled batch's check suites). */
function eventMessage(runId: string, automation: Automation, events: readonly AutomationEvent[], suites: readonly PullRequestCheckSuite[] | null): string {
  const first = events[0];
  const subject = first?.subjects[0];
  return automationMessage({
    run: runId, name: automation.name, source: 'github', subject: subject ? automationSubjectName(subject) : null,
    instruction: automation.action.kind === 'codemode' ? '' : renderAutomationInstruction(automation.action.instruction, { ...first?.fields, 'automation.name': automation.name }),
    events: messageEvents(events, suites),
  });
}

/** What a schedule or manual draft would do: for a schedule its next three run times, for manual that it runs only
 * when started; and its instruction rendered with sample values. */
function dryRun(draft: AutomationDraft, targetName: string, requestedBy: string, now: number): { results: AutomationTestResult[]; instruction: string } {
  const values: Record<string, string> = { 'automation.name': draft.name, requested_by: requestedBy };
  const render = (v: Record<string, string>) => draft.action.kind === 'codemode'
    ? (draft.action.explanation?.summary ?? draft.action.code)
    : renderAutomationInstruction(draft.action.instruction, v);
  if (draft.trigger.kind === 'board') {
    const watched = draft.trigger.workspaceIds === null ? 'a workspace' : `one of ${draft.trigger.workspaceIds.length} named workspaces`;
    return { results: [{ label: 'Board', result: `Runs each time ${watched} comes to where it ${describeBoardCondition(draft.trigger.on)}`, runs: false }], instruction: render(values) };
  }
  if (draft.trigger.kind !== 'schedule') {
    return { results: [{ label: 'Manual', result: 'Runs only when someone starts it', runs: false }], instruction: render(values) };
  }
  const times: number[] = [];
  for (let after = now; times.length < 3;) {
    after = nextAutomationRunAt(draft.trigger.cron, after);
    times.push(after);
  }
  return {
    results: times.map(at => ({ label: utcLabel(at), result: `Would ${draft.action.kind === 'codemode' ? 'run codemode reducer' : `message ${targetName}`}`, runs: true })),
    instruction: render({ 'automation.name': draft.name, scheduled_for: new Date(times[0] ?? now).toISOString() }),
  };
}
