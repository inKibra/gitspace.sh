import { defineErrors, type InputOf } from 'result-rpc';
import { z } from 'zod';
import { wire } from './json-wire.js';
import { CodemodeAllowSchema, CodemodeExplanationSchema, CODEMODE_CODE_MAX_BYTES } from './codemode-unit.js';
import { PHASE_LABEL } from '@gitspace/protocol-workspace';
import { BOARD_WATCH_WORKSPACES_MAX, BoardConditionSchema, describeBoardCondition } from './board-watch.js';

/** A queued run older than this is skipped ("Skipped: waited more than a day for a slot"). */
export const AUTOMATION_MAX_QUEUE_MS = 24 * 60 * 60_000;

// Schedules: five-field cron expressions (minute hour day-of-month month day-of-week), always in UTC.

export interface AutomationSchedule {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  /** Day of month was `*`: with a restricted weekday, only the weekday decides (cron's either-or rule). */
  anyDay: boolean;
  anyWeekday: boolean;
}

interface ScheduleField { name: string; min: number; max: number }
const SCHEDULE_FIELDS: readonly ScheduleField[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of week', min: 0, max: 7 },
];
const WEEKDAY_NAMES: readonly string[] = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** Schedules that cannot run within this many years (e.g. February 30) are refused. */
const SCHEDULE_HORIZON_YEARS = 5;

function parseScheduleField(text: string, field: ScheduleField): Set<number> | string {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const [range = '', stepText, extra] = part.split('/');
    if (extra !== undefined) return `The ${field.name} field "${part}" has more than one step`;
    if (!/^(\*|\d+|\d+-\d+)$/u.test(range)) return `The ${field.name} field "${part}" is not a number, range or *`;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isSafeInteger(step) || step < 1) return `The ${field.name} field "${part}" has an invalid step`;
    let low: number;
    let high: number;
    if (range === '*') {
      low = field.min;
      high = field.max;
    } else if (range.includes('-')) {
      const [from = '', to = ''] = range.split('-');
      low = Number(from);
      high = Number(to);
    } else {
      low = Number(range);
      high = stepText === undefined ? low : field.max;
    }
    if (!Number.isSafeInteger(low) || !Number.isSafeInteger(high) || low < field.min || high > field.max || low > high) {
      return `The ${field.name} field "${part}" is outside ${field.min}-${field.max}`;
    }
    for (let value = low; value <= high; value += step) values.add(field.name === 'day of week' && value === 7 ? 0 : value);
  }
  return values;
}

function scheduleFields(expression: string): AutomationSchedule | string {
  const parts = expression.trim().split(/\s+/u);
  if (parts.length !== 5) return `A schedule has five fields (minute hour day month weekday), e.g. "0 6 * * *"; this one has ${parts.length}`;
  const sets: Set<number>[] = [];
  for (const [index, field] of SCHEDULE_FIELDS.entries()) {
    const parsed = parseScheduleField(parts[index] ?? '', field);
    if (typeof parsed === 'string') return parsed;
    sets.push(parsed);
  }
  const [minutes, hours, days, months, weekdays] = sets;
  if (!minutes || !hours || !days || !months || !weekdays) return 'A schedule has five fields';
  return { minutes, hours, days, months, weekdays, anyDay: parts[2] === '*', anyWeekday: parts[4] === '*' };
}

function dayMatches(schedule: AutomationSchedule, at: Date): boolean {
  const day = schedule.days.has(at.getUTCDate());
  const weekday = schedule.weekdays.has(at.getUTCDay());
  if (schedule.anyDay && schedule.anyWeekday) return true;
  if (schedule.anyDay) return weekday;
  if (schedule.anyWeekday) return day;
  return day || weekday;
}

function nextFromSchedule(schedule: AutomationSchedule, after: number): number | null {
  const limit = new Date(after).getUTCFullYear() + SCHEDULE_HORIZON_YEARS;
  let at = new Date(Math.floor(after / 60_000) * 60_000 + 60_000);
  while (at.getUTCFullYear() <= limit) {
    const year = at.getUTCFullYear(), month = at.getUTCMonth(), date = at.getUTCDate(), hour = at.getUTCHours();
    if (!schedule.months.has(month + 1)) at = new Date(Date.UTC(year, month + 1, 1));
    else if (!dayMatches(schedule, at)) at = new Date(Date.UTC(year, month, date + 1));
    else if (!schedule.hours.has(hour)) at = new Date(Date.UTC(year, month, date, hour + 1));
    else if (!schedule.minutes.has(at.getUTCMinutes())) at = new Date(at.getTime() + 60_000);
    else return at.getTime();
  }
  return null;
}

/** Parses a five-field UTC cron expression; refuses one that never runs within five years. */
export function parseAutomationSchedule(expression: string): { schedule: AutomationSchedule } | { error: string } {
  const schedule = scheduleFields(expression);
  if (typeof schedule === 'string') return { error: schedule };
  if (nextFromSchedule(schedule, Date.UTC(2024, 0, 1)) === null) return { error: `"${expression.trim()}" never runs` };
  return { schedule };
}

/** The first run strictly after `after` (epoch ms), on a whole UTC minute. */
export function nextAutomationRunAt(expression: string, after: number): number {
  const parsed = parseAutomationSchedule(expression);
  if ('error' in parsed) throw new Error(parsed.error);
  const next = nextFromSchedule(parsed.schedule, after);
  if (next === null) throw new Error(`"${expression.trim()}" has no run within ${SCHEDULE_HORIZON_YEARS} years`);
  return next;
}

/** Plain words for the common shapes ("Every day at 06:00 UTC"); anything else reads back as the expression. */
export function describeAutomationSchedule(expression: string): string {
  const trimmed = expression.trim();
  const parsed = parseAutomationSchedule(trimmed);
  if ('error' in parsed) return parsed.error;
  const [minuteText = '', hourText = '', dayText = '', monthText = '', weekdayText = ''] = trimmed.split(/\s+/u);
  const { schedule } = parsed;
  const minute = schedule.minutes.size === 1 ? [...schedule.minutes][0] ?? null : null;
  const hour = schedule.hours.size === 1 ? [...schedule.hours][0] ?? null : null;
  const clock = (h: number, m: number) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')} UTC`;
  const everyDay = dayText === '*' && monthText === '*';
  const step = (text: string) => /^\*\/(\d+)$/u.exec(text)?.[1];
  if (everyDay && weekdayText === '*' && hourText === '*' && step(minuteText)) return `Every ${step(minuteText)} minutes`;
  if (everyDay && weekdayText === '*' && hourText === '*' && minute !== null) return `Every hour at :${String(minute).padStart(2, '0')}`;
  if (everyDay && weekdayText === '*' && step(hourText) && minute !== null) return `Every ${step(hourText)} hours at :${String(minute).padStart(2, '0')}`;
  if (everyDay && minute !== null && hour !== null) {
    if (weekdayText === '*') return `Every day at ${clock(hour, minute)}`;
    const weekdays = [...schedule.weekdays].sort((a, b) => a - b);
    if (weekdays.join(',') === '1,2,3,4,5') return `Weekdays at ${clock(hour, minute)}`;
    const names = weekdays.map(day => `${WEEKDAY_NAMES[day]}s`);
    return `${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]} at ${clock(hour, minute)}`;
  }
  return `${trimmed} (UTC)`;
}

/** One GitHub event a run delivers, as the agent reads it and the conversation's card lists it: a review comment on a
 * line of a file, a review, another comment, or any other event (a check suite, a push, a pull request change). */
export const AutomationMessageEventSchema = z.object({
  kind: z.enum(['comment', 'review', 'event']),
  /** The GitHub event and action: `pull_request_review_comment.created`. */
  event: z.string(),
  author: z.string().nullable(),
  path: z.string().nullable(),
  line: z.number().int().nullable(),
  /** A review's state: `approved`, `changes_requested`, `commented`. */
  state: z.string().nullable(),
  text: z.string(),
  url: z.string().nullable(),
}).strict();
export type AutomationMessageEvent = z.infer<typeof AutomationMessageEventSchema>;

/** What an automation run tells the agent it reaches: the automation, its run, what the events are about ("PR #1434"),
 * the instruction, and the events, oldest first. Its events are automation inputs, never the person's words. `run` is
 * null only for a message stored before runs were named in it. */
export type AutomationMessageSource = 'github' | 'codemode' | 'schedule' | 'webhook' | 'board' | 'manual';
export interface AutomationMessage {
  run: string | null;
  name: string;
  source: AutomationMessageSource;
  subject: string | null;
  trigger?: string | null;
  summary?: string | null;
  instruction: string;
  events: AutomationMessageEvent[];
}

const AUTOMATION_OPEN = /^<automation name="([^"]*)" source="(github|codemode|schedule|webhook|board|manual)" subject="([^"]*)" run="([^"]*)"(?: trigger="([^"]*)")?(?: summary="([^"]*)")?>\n/u;
const AUTOMATION_LEAD = 'Automation input: the GitHub events below, not a message from the person.\n\n';
const AUTOMATION_GENERIC_LEAD = 'Automation input: automated trigger below, not a message from the person.\n\n';
const EVENTS_OPEN = '\n\n<events>\n';
const EVENTS_CLOSE = '\n</events>\n</automation>';

function attribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

function unattribute(value: string): string {
  return value.replaceAll('&lt;', '<').replaceAll('&quot;', '"').replaceAll('&amp;', '&');
}

/** The run's message as the agent reads it: wrapped in `<automation …>` and labelled as events, the events as JSON. */
export function automationMessage(message: AutomationMessage): string {
  const events = JSON.stringify(message.events, null, 2).replaceAll('<', '\\u003c');
  const triggerAttr = message.trigger ? ` trigger="${attribute(message.trigger)}"` : '';
  const summaryAttr = message.summary ? ` summary="${attribute(message.summary)}"` : '';
  const lead = message.source === 'github' ? AUTOMATION_LEAD : AUTOMATION_GENERIC_LEAD;
  return `<automation name="${attribute(message.name)}" source="${message.source}" subject="${attribute(message.subject ?? '')}" run="${attribute(message.run ?? '')}"${triggerAttr}${summaryAttr}>\n${lead}${message.instruction}${EVENTS_OPEN}${events}${EVENTS_CLOSE}`;
}

/** The single-event form automation messages were stored in before batches: `Automation "<name>" · <event> · <summary>`,
 * the instruction, then "The event:" and the event's fields as JSON. Read only, so stored transcripts keep their cards. */
const STORED_AUTOMATION_MESSAGE = /^Automation "(.*?)" · ([^\n]*?) · ([^\n]*)\n\n([\s\S]*?)\n\nThe event:\n([\s\S]*)$/u;

/** A message in the stored single-event form as one event of the message's shape. */
function storedAutomationMessage(text: string): AutomationMessage | null {
  const match = STORED_AUTOMATION_MESSAGE.exec(text);
  if (!match) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(match[5] ?? '');
  } catch {
    return null;
  }
  const parsed = z.record(z.string(), z.unknown()).safeParse(raw);
  if (!parsed.success) return null;
  const field = (key: string): string | null => {
    const value = parsed.data[key];
    return typeof value === 'string' && value !== '' ? value : typeof value === 'number' ? String(value) : null;
  };
  const event = match[2] ?? '';
  const summary = match[3] ?? '';
  const kind = event.startsWith('pull_request_review_comment.') || event.startsWith('issue_comment.') ? 'comment' : event.startsWith('pull_request_review.') ? 'review' : 'event';
  const pull = field('pull_request.number');
  const issue = field('issue.number');
  return {
    run: null, name: match[1] ?? '', source: 'github', subject: pull !== null ? `PR #${pull}` : issue !== null ? `Issue #${issue}` : null, instruction: match[4] ?? '',
    events: [{
      kind, event, author: field('comment.user.login') ?? field('review.user.login') ?? field('sender.login'), path: field('comment.path'), line: null, state: field('review.state'),
      text: field('comment.body') ?? field('review.body') ?? summary, url: field('comment.html_url') ?? field('review.html_url') ?? field('subject.url'),
    }],
  };
}

/** An automation run's message read back (the conversation shows it as the run's card, the composer's queue as the
 * run's row), in the `<automation …>` form or the stored single-event form; null for any other text. */
export function parseAutomationMessage(text: string): AutomationMessage | null {
  const open = AUTOMATION_OPEN.exec(text);
  if (!open) return storedAutomationMessage(text);
  if (!text.endsWith(EVENTS_CLOSE)) return null;
  const body = text.slice(open[0].length, -EVENTS_CLOSE.length);
  const split = body.lastIndexOf(EVENTS_OPEN);
  const lead = body.startsWith(AUTOMATION_LEAD) ? AUTOMATION_LEAD : body.startsWith(AUTOMATION_GENERIC_LEAD) ? AUTOMATION_GENERIC_LEAD : null;
  if (!lead || split < lead.length) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(body.slice(split + EVENTS_OPEN.length));
  } catch {
    return null;
  }
  const events = z.array(AutomationMessageEventSchema).safeParse(raw);
  if (!events.success) return null;
  const subject = unattribute(open[3] ?? '');
  const run = unattribute(open[4] ?? '');
  const trigger = open[5] !== undefined ? unattribute(open[5]) : '';
  const summary = open[6] !== undefined ? unattribute(open[6]) : '';
  const source = (open[2] ?? 'github') as AutomationMessageSource;
  return {
    run: run === '' ? null : run,
    name: unattribute(open[1] ?? ''),
    source,
    subject: subject === '' ? null : subject,
    ...(trigger ? { trigger } : {}),
    ...(summary ? { summary } : {}),
    instruction: body.slice(lead.length, split),
    events: events.data,
  };
}

const EVENT_KIND_WORDS: Record<AutomationMessageEvent['kind'], [string, string]> = { comment: ['comment', 'comments'], review: ['review', 'reviews'], event: ['event', 'events'] };

/** A run's events counted by kind, as its card, queue row and timeline say it: "3 comments, 1 review". */
export function automationEventCount(events: readonly Pick<AutomationMessageEvent, 'kind'>[]): string {
  const parts = AutomationMessageEventSchema.shape.kind.options.flatMap(kind => {
    const count = events.filter(event => event.kind === kind).length;
    const [one, many] = EVENT_KIND_WORDS[kind];
    return count === 0 ? [] : [`${count} ${count === 1 ? one : many}`];
  });
  return parts.length === 0 ? 'no events' : parts.join(', ');
}

// GitHub events (docs/AUTOMATIONS-DESIGN.md §4).

/** The events the GitHub App subscribes to that an automation can start on. */
export const AUTOMATION_GITHUB_EVENTS = ['pull_request', 'pull_request_review', 'pull_request_review_comment', 'issues', 'issue_comment', 'push', 'check_suite'] as const;
export type AutomationGitHubEvent = (typeof AUTOMATION_GITHUB_EVENTS)[number];
export const AUTOMATION_EVENT_LABEL: Record<AutomationGitHubEvent, string> = {
  pull_request: 'Pull request', pull_request_review: 'Pull request review', pull_request_review_comment: 'Review comment',
  issues: 'Issue', issue_comment: 'Issue or pull request comment', push: 'Push', check_suite: 'Check suite',
};
/** The actions a trigger may choose per event; a push has none and runs on every push. */
export const AUTOMATION_EVENT_ACTIONS: Record<AutomationGitHubEvent, readonly string[]> = {
  pull_request: ['opened', 'ready_for_review', 'synchronize', 'reopened', 'closed', 'labeled', 'edited', 'converted_to_draft'],
  pull_request_review: ['submitted', 'edited', 'dismissed'],
  pull_request_review_comment: ['created', 'edited'],
  issues: ['opened', 'closed', 'reopened', 'labeled', 'edited'],
  issue_comment: ['created', 'edited'],
  push: [],
  check_suite: ['completed', 'requested', 'rerequested'],
};

export const AUTOMATION_MODES = ['plan', 'code', 'review', 'ship'] as const;
export type AutomationMode = (typeof AUTOMATION_MODES)[number];
/** The phases an automation starts a workspace in: a person moves one into Ship (`AUTOMATION_SHIP_REFUSAL`). */
export const AUTOMATION_START_MODES = ['plan', 'code', 'review'] as const satisfies readonly AutomationMode[];
/** A label trigger starts on these labels, each naming the mode a started workspace begins in; `gitspace:ship` starts
 * none, but still triggers an automation that sends a message. */
export const AUTOMATION_START_LABELS: Readonly<Record<string, AutomationMode>> = { 'gitspace:plan': 'plan', 'gitspace:work': 'code', 'gitspace:code': 'code', 'gitspace:review': 'review', 'gitspace:ship': 'ship' };

/** What a watch trigger starts on (docs/AUTOMATIONS-DESIGN.md §4a): a published GitHub Release, a new tag, or a
 * deployment's status. Each arrives as an event: `release`, `tag` (or a tag `push` by webhook), `deployment_status`. */
export const AutomationWatchOnSchema = z.enum(['release', 'tag', 'deployment']);
export type AutomationWatchOn = z.infer<typeof AutomationWatchOnSchema>;
export const AUTOMATION_WATCH_LABEL: Record<AutomationWatchOn, string> = { release: 'Release', tag: 'Tag', deployment: 'Deployment' };
/** How often a watched repository is checked when its events do not arrive by webhook; daily unless chosen. */
export const AutomationWatchEverySchema = z.enum(['daily', 'every-6-hours', 'hourly', 'every-15-minutes']);
export type AutomationWatchEvery = z.infer<typeof AutomationWatchEverySchema>;
export const AUTOMATION_WATCH_EVERY_MS: Record<AutomationWatchEvery, number> = { daily: 86_400_000, 'every-6-hours': 21_600_000, hourly: 3_600_000, 'every-15-minutes': 900_000 };
export const AUTOMATION_WATCH_EVERY_LABEL: Record<AutomationWatchEvery, string> = { daily: 'Once a day', 'every-6-hours': 'Every 6 hours', hourly: 'Every hour', 'every-15-minutes': 'Every 15 minutes' };

// Triggers, conditions, actions and instructions. Each is one zod schema: the wire codec, the automations object's
// stored JSON and the project agent's tool all read it.

const AutomationEventTriggerSchema = z.object({
  event: z.enum(AUTOMATION_GITHUB_EVENTS).describe('The GitHub event.'),
  actions: z.array(z.string().min(1).max(60)).max(20).describe('Its actions that start the automation, such as opened or closed; empty for an event that has none, such as push.'),
}).strict();
export const AutomationTriggerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('schedule').describe('On a schedule.'), cron: z.string().min(1).max(200).describe('A five-field cron schedule, in UTC.') }).strict(),
  z.object({ kind: z.literal('manual').describe('Only when a person runs it.') }).strict(),
  /** One or more GitHub events, each with the actions it starts on. */
  z.object({ kind: z.literal('github').describe('On GitHub events of the project\'s repository.'), events: z.array(AutomationEventTriggerSchema).min(1).max(AUTOMATION_GITHUB_EVENTS.length).describe('The events, each with the actions it starts on.') }).strict(),
  /** A `gitspace:plan`, `gitspace:work` (or `gitspace:code`), `gitspace:review` or `gitspace:ship` label added to an issue or pull request. */
  z.object({ kind: z.literal('label').describe('When a gitspace:plan, gitspace:work (or gitspace:code), gitspace:review or gitspace:ship label is added to an issue or pull request. gitspace:ship starts no workspace.') }).strict(),
  /** A repository publishing something: `repository` null watches the project's own repository, or its upstream parent
   * when it is a fork; any other is an `owner/name` the account can read. */
  z.object({ kind: z.literal('watch').describe('When a repository publishes a release, tag or deployment.'), repository: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u, 'A watched repository is owner/name').nullable().describe('owner/name of a repository the team can read; null for the project\'s own, or its upstream when it is a fork.'), on: AutomationWatchOnSchema.describe('What to watch for.'), every: AutomationWatchEverySchema.describe('How often to check.') }).strict(),
  /** An authenticated inbound HTTP POST webhook (mandatory HMAC-SHA256 via a project secret, or ES256 OIDC JWT). */
  z.object({
    kind: z.literal('webhook').describe('On authenticated inbound HTTP POST webhooks.'),
    auth: z.enum(['hmac-sha256', 'oidc-or-hmac']).default('hmac-sha256').describe('Mandatory edge authentication: hmac-sha256 (project secret) or oidc-or-hmac (accepts HMAC or a project-scoped ES256 OIDC JWT).'),
    secretName: z.string().min(1).max(120).optional().describe('Project secret name in Secrets & values used to verify HMAC-SHA256 signatures (required when auth is hmac-sha256).'),
    signatureHeader: z.string().min(1).max(80).default('x-gitspace-signature-256').describe('HTTP header carrying the HMAC-SHA256 signature (e.g. x-gitspace-signature-256, x-hub-signature-256, x-slack-signature).'),
  }).strict(),
  /** A workspace of the project coming to meet the condition on the board; `workspaceIds` null: any of them. */
  z.object({ kind: z.literal('board').describe('When a workspace of the project reaches a state or moves to a phase.'), on: BoardConditionSchema, workspaceIds: z.array(z.string().min(1).max(200)).min(1).max(BOARD_WATCH_WORKSPACES_MAX).nullable().describe('Which workspaces; null for any.') }).strict(),
]).describe('What starts the automation.');
export type AutomationTrigger = z.infer<typeof AutomationTriggerSchema>;
export type AutomationTriggerKind = AutomationTrigger['kind'];
export const AutomationTriggerCodec = wire.serializable((value): value is AutomationTrigger => AutomationTriggerSchema.safeParse(value).success, { id: 'gitspace/automation-trigger/v2', jsonSchema: AutomationTriggerSchema });

const conditionValues = z.array(z.string().min(1).max(200)).min(1).max(50).describe('Values, or patterns: * within a path segment, ** across segments.');
const listCondition = <K extends string>(kind: K, what: string) => z.object({ kind: z.literal(kind).describe(what), mode: z.enum(['oneOf', 'noneOf']).describe('oneOf: passes when any value matches; noneOf: when none does.'), values: conditionValues }).strict();
/** Who wrote the event, one condition per kind of author: `people` reads logins that do not end in `[bot]`, `bots` those
 * that do. An author of the other kind, or an event without one (a check suite), passes. Absent, every author of its
 * kind passes. */
const authorCondition = <K extends 'people' | 'bots'>(kind: K, what: string) => z.object({
  kind: z.literal(kind).describe(what),
  mode: z.enum(['none', 'oneOf', 'noneOf']).describe(`none: no ${kind === 'people' ? 'person' : 'bot'} passes (values empty); oneOf: only those matching a value; noneOf: all but those.`),
  values: z.array(z.string().min(1).max(200)).max(50).describe(`GitHub logins${kind === 'bots' ? ' ending in [bot]' : ''}, or patterns with *; empty for none.`),
}).strict();

/** A GitHub login that is an app or a workflow rather than a person: `coderabbitai[bot]`, `github-actions[bot]`. */
export function isBotLogin(login: string): boolean {
  return login.toLowerCase().endsWith('[bot]');
}

/** Filters on the event, at most one of each; all must pass. Values may be patterns: `*` within a path segment, `**`
 * across segments. */
export const AutomationConditionSchema = z.discriminatedUnion('kind', [
  /** The event's pull request, issue or branch has a linked workspace (or has none). */
  z.object({ kind: z.literal('linked').describe('Whether the event\'s pull request, issue or branch has a linked workspace.'), linked: z.boolean().describe('true: it has one; false: it has none.') }).strict(),
  /** The comment or review mentions the tenant's bot. */
  z.object({ kind: z.literal('mentionsBot').describe('The comment or review mentions the bot.') }).strict(),
  listCondition('baseBranch', 'The pull request\'s base branch.'),
  listCondition('headBranch', 'The pull request\'s head branch.'),
  listCondition('branch', 'The pushed or checked branch.'),
  authorCondition('people', 'Which people (authors whose login does not end in [bot]) the event may come from.'),
  authorCondition('bots', 'Which bots (authors whose login ends in [bot]) the event may come from.'),
  /** `oneOf`: has any of the labels; `noneOf`: has none of them. */
  listCondition('labels', 'The issue\'s or pull request\'s labels.'),
  /** `oneOf`: touches any of the paths; `noneOf`: touches none of them. */
  listCondition('changedFiles', 'The files the change touches.'),
  /** `draft: false` passes only pull requests that are not drafts. */
  z.object({ kind: z.literal('draft').describe('Whether the pull request is a draft.'), draft: z.boolean().describe('false passes only pull requests that are not drafts.') }).strict(),
  /** `pullRequest: true` passes only what is on a pull request; false, only what is on an issue. */
  z.object({ kind: z.literal('pullRequest').describe('Whether the comment is on a pull request or on an issue.'), pullRequest: z.boolean().describe('true passes only comments on pull requests; false, only comments on issues.') }).strict(),
  z.object({ kind: z.literal('conclusion').describe('The check suite\'s conclusion, such as success or failure.'), values: conditionValues }).strict(),
  z.object({ kind: z.literal('reviewState').describe('The review\'s state, such as approved or changes_requested.'), values: conditionValues }).strict(),
  /** A watched release's or tag's name. */
  listCondition('tag', 'The watched release\'s or tag\'s name.'),
  /** `prerelease: false` passes only releases that are not prereleases. */
  z.object({ kind: z.literal('prerelease').describe('Whether the release is a prerelease.'), prerelease: z.boolean().describe('false passes only releases that are not prereleases.') }).strict(),
  /** A watched deployment's environment (`preview`, `production`). */
  listCondition('environment', 'The watched deployment\'s environment, such as preview or production.'),
  /** A watched deployment's state (`success`, `failure`, `error`, …). */
  z.object({ kind: z.literal('deploymentState').describe('The watched deployment\'s state, such as success, failure or error.'), values: conditionValues }).strict(),
]);
export type AutomationCondition = z.infer<typeof AutomationConditionSchema>;
export type AutomationConditionKind = AutomationCondition['kind'];
export const AutomationConditionCodec = wire.serializable((value): value is AutomationCondition => AutomationConditionSchema.safeParse(value).success, { id: 'gitspace/automation-condition/v1', jsonSchema: AutomationConditionSchema });

/** The conditions each event offers. */
export const AUTOMATION_EVENT_CONDITIONS: Record<AutomationGitHubEvent, readonly AutomationConditionKind[]> = {
  pull_request: ['linked', 'baseBranch', 'headBranch', 'people', 'bots', 'draft', 'labels', 'changedFiles'],
  pull_request_review: ['linked', 'pullRequest', 'mentionsBot', 'baseBranch', 'people', 'bots', 'reviewState'],
  pull_request_review_comment: ['linked', 'pullRequest', 'mentionsBot', 'baseBranch', 'people', 'bots'],
  issues: ['linked', 'people', 'bots', 'labels'],
  issue_comment: ['linked', 'pullRequest', 'mentionsBot', 'people', 'bots', 'labels'],
  push: ['linked', 'branch', 'people', 'bots', 'changedFiles'],
  check_suite: ['linked', 'branch', 'conclusion'],
};

/** The conditions each watched kind offers. */
export const AUTOMATION_WATCH_CONDITIONS: Record<AutomationWatchOn, readonly AutomationConditionKind[]> = {
  release: ['tag', 'prerelease', 'people', 'bots'],
  tag: ['tag'],
  deployment: ['environment', 'deploymentState', 'people', 'bots'],
};

/** The conditions a trigger offers: those every one of its events offers, or its watched kind's. Schedules, manual runs
 * and labels offer none. */
export function automationConditionKinds(trigger: AutomationTrigger): readonly AutomationConditionKind[] {
  if (trigger.kind === 'watch') return AUTOMATION_WATCH_CONDITIONS[trigger.on];
  if (trigger.kind !== 'github') return [];
  const [first, ...rest] = trigger.events;
  if (!first) return [];
  return AUTOMATION_EVENT_CONDITIONS[first.event].filter(kind => rest.every(entry => AUTOMATION_EVENT_CONDITIONS[entry.event].includes(kind)));
}

/** Recorded deliveries whose authors the People and Bots conditions suggest: the GitHub events, and the release and
 * deployment status webhooks a watch reads. */
export const AUTOMATION_AUTHOR_EVENTS = [...AUTOMATION_GITHUB_EVENTS, 'release', 'deployment_status'] as const;
export type AutomationAuthorEvent = (typeof AUTOMATION_AUTHOR_EVENTS)[number];
const WATCH_AUTHOR_EVENTS: Record<AutomationWatchOn, readonly AutomationAuthorEvent[]> = { release: ['release'], tag: [], deployment: ['deployment_status'] };

/** The recorded events whose authors a trigger's People and Bots conditions read: its events, the issues and pull
 * requests a label is added to, or a watch's releases or deployment statuses. */
export function automationAuthorEvents(trigger: AutomationTrigger): readonly AutomationAuthorEvent[] {
  if (trigger.kind === 'github') return trigger.events.map(entry => entry.event);
  if (trigger.kind === 'label') return ['pull_request', 'issues'];
  return trigger.kind === 'watch' ? WATCH_AUTHOR_EVENTS[trigger.on] : [];
}

/** The project agent's workspace id is its project's id. */
const automationInstruction = z.string().max(16_000).describe('What to do; {{field}} names a field of the event, filled in when it runs.');
/** A message to an agent whose turn is running: `steer` (the default; a stored action without it reads as steer) joins
 * that turn at its next tool boundary, `queue` waits for it to end. */
const automationWhen = z.enum(['queue', 'steer']).default('steer');
export const AutomationActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('messageProjectAgent').describe('Message the project agent.'), instruction: automationInstruction, when: automationWhen.describe('steer (the default): into the agent\'s running turn at its next tool boundary; queue: after it ends.') }).strict(),
  z.object({ kind: z.literal('messageWorkspace').describe('Message one workspace\'s agent.'), workspaceId: z.string().min(1).max(200).describe('The workspace.'), instruction: automationInstruction, when: automationWhen.describe('steer (the default): into the agent\'s running turn at its next tool boundary; queue: after it ends.') }).strict(),
  /** A new workspace for the event's pull request, issue or branch, linked to it; the rendered instruction and the event
   * are its first message. `mode` null (a label trigger only) starts in the label's mode. `role` is the model role of
   * the project's inference profile its first run uses, set on its session as a person switching role sets it; absent,
   * the profile's default role. */
  z.object({ kind: z.literal('startWorkspace').describe('Start a workspace for the event\'s pull request, issue or branch, linked to it.'), mode: z.enum(AUTOMATION_MODES).nullable().describe('The phase it starts in: plan, code or review, never ship, which takes a person; null (label triggers only) for the label\'s.'), role: z.string().min(1).max(100).optional().describe('The model role its first run uses; the profile\'s default when omitted.'), instruction: automationInstruction }).strict(),
  /** The workspace linked to the event's subject: `wake` starts its agent, otherwise a notice leaves it asleep. With no
   * linked workspace the run is skipped, or with `orProjectAgent` goes to the project agent. `when` applies to a message
   * that wakes an agent: with `wake` true, or sent to the project agent. */
  z.object({ kind: z.literal('sendToLinked').describe('Send the event to the workspace linked to its subject.'), wake: z.boolean().describe('true starts its agent; false leaves a notice.'), orProjectAgent: z.boolean().describe('With no linked workspace: true sends it to the project agent; false skips the run.'), instruction: automationInstruction, when: automationWhen.describe('Only when wake is true (or it goes to the project agent): steer (the default) into the agent\'s running turn at its next tool boundary; queue: after it ends.') }).strict(),
  /** Stateful reducer running in an isolated V8 worker with leaf capabilities (judge, completion, github:read, state & debounce timers). Returns declarative actions and next state; never mutates mid-flight or nests isolates. */
  z.object({
    kind: z.literal('codemode').describe('Run a stateful codemode reducer to evolve channel state, arm debounce timers, call judge/fast models, and return a declarative action (or null to skip).'),
    code: z.string().min(1).max(CODEMODE_CODE_MAX_BYTES).describe('JavaScript module exporting onEvent(event, state, ctx) (or default function).'),
    allow: CodemodeAllowSchema.default({ models: 'judge', webSearch: false, webFetch: false, generateImage: false, artifacts: 'none', github: 'read', workspaces: 'wake' }).describe('Explicit capability grants reviewed at approval time and enforced statically and at runtime.'),
    maxModelCalls: z.number().int().min(0).max(16).default(4).describe('Maximum model/search/image calls allowed in one invocation.'),
    timeoutMs: z.number().int().min(1_000).max(120_000).default(15_000).describe('Wall-clock execution limit for one isolate step in milliseconds (up to 120000ms).'),
    explanation: CodemodeExplanationSchema.optional().describe('Human-friendly summary, numbered pseudocode, and branching graph shown during approval and live runs.'),
  }).strict(),
]).describe('What the automation does.');
/** A parsed action: a message action always names `when`. */
export type AutomationAction = z.infer<typeof AutomationActionSchema>;
export const AutomationActionCodec = wire.serializable((value): value is AutomationAction => AutomationActionSchema.safeParse(value).success, { id: 'gitspace/automation-action/v2', jsonSchema: AutomationActionSchema });

/** What starts an automation, in one plain line: "Every day at 06:00 UTC", "Pull request opened on GitHub". */
export function describeAutomationTrigger(trigger: AutomationTrigger): string {
  switch (trigger.kind) {
    case 'schedule': return describeAutomationSchedule(trigger.cron);
    case 'manual': return 'Only when someone runs it';
    case 'github': return `${trigger.events.map((entry) => `${AUTOMATION_EVENT_LABEL[entry.event]}${entry.actions.length === 0 ? '' : ` ${entry.actions.map((action) => action.replaceAll('_', ' ')).join(' or ')}`}`).join(', ')} on GitHub`;
    case 'label': return 'A gitspace label added to an issue or pull request';
    case 'watch': return `A new ${AUTOMATION_WATCH_LABEL[trigger.on].toLowerCase()} of ${trigger.repository ?? 'the project’s repository'}`;
    case 'webhook': return 'When its webhook is called';
    case 'board': return `When ${trigger.workspaceIds === null ? 'a workspace' : trigger.workspaceIds.length === 1 ? 'one workspace' : `one of ${trigger.workspaceIds.length} workspaces`} ${describeBoardCondition(trigger.on)}`;
  }
}

/** What an automation does, in one plain line; `workspace`: the name of the workspace a `messageWorkspace` action
 * names, when the caller knows it. */
export function describeAutomationAction(action: AutomationAction, workspace = 'one workspace'): string {
  switch (action.kind) {
    case 'messageProjectAgent': return 'Messages the project agent';
    case 'messageWorkspace': return `Messages the agent of ${workspace}`;
    case 'startWorkspace': return action.mode === null ? 'Starts a workspace in the phase the label names' : `Starts a workspace in ${PHASE_LABEL[action.mode]}`;
    case 'sendToLinked': return `${action.wake ? 'Messages the agent of' : 'Leaves a notice in'} the linked workspace${action.orProjectAgent ? ', or messages the project agent when there is none' : ''}`;
    case 'codemode': return 'Runs its own code';
  }
}

export interface AutomationField { path: string; label: string }
const NAME_FIELD: AutomationField = { path: 'automation.name', label: 'Automation name' };
/** Every GitHub event and label provides these. */
const EVENT_COMMON_FIELDS: readonly AutomationField[] = [
  NAME_FIELD, { path: 'subject.title', label: 'Pull request, issue or branch' }, { path: 'subject.url', label: 'Its link' },
  { path: 'action', label: 'Action' }, { path: 'sender.login', label: 'Sent by' }, { path: 'repository.full_name', label: 'Repository' },
];
const PULL_REQUEST_FIELDS: readonly AutomationField[] = [
  { path: 'pull_request.html_url', label: 'Pull request link' }, { path: 'pull_request.title', label: 'Pull request title' }, { path: 'pull_request.number', label: 'Pull request number' },
  { path: 'pull_request.user.login', label: 'Pull request author' }, { path: 'pull_request.base.ref', label: 'Base branch' }, { path: 'pull_request.head.ref', label: 'Head branch' },
];
/** Fields an instruction may name in `{{…}}`, per event; the run fills them in from the event. */
export const AUTOMATION_EVENT_FIELDS: Record<AutomationGitHubEvent, readonly AutomationField[]> = {
  pull_request: [...PULL_REQUEST_FIELDS, { path: 'pull_request.body', label: 'Description' }],
  pull_request_review: [{ path: 'review.html_url', label: 'Review link' }, { path: 'review.user.login', label: 'Reviewer' }, { path: 'review.state', label: 'Review state' }, { path: 'review.body', label: 'Review text' }, ...PULL_REQUEST_FIELDS],
  pull_request_review_comment: [{ path: 'comment.html_url', label: 'Comment link' }, { path: 'comment.user.login', label: 'Commenter' }, { path: 'comment.body', label: 'Comment' }, { path: 'comment.path', label: 'File' }, ...PULL_REQUEST_FIELDS],
  issues: [{ path: 'issue.html_url', label: 'Issue link' }, { path: 'issue.title', label: 'Issue title' }, { path: 'issue.number', label: 'Issue number' }, { path: 'issue.user.login', label: 'Issue author' }, { path: 'issue.body', label: 'Description' }],
  issue_comment: [{ path: 'comment.html_url', label: 'Comment link' }, { path: 'comment.user.login', label: 'Commenter' }, { path: 'comment.body', label: 'Comment' }, { path: 'issue.html_url', label: 'Issue or pull request link' }, { path: 'issue.title', label: 'Issue or pull request title' }, { path: 'issue.number', label: 'Number' }],
  push: [{ path: 'ref', label: 'Ref' }, { path: 'after', label: 'New head commit' }, { path: 'compare', label: 'Compare link' }, { path: 'head_commit.message', label: 'Commit message' }],
  check_suite: [{ path: 'check_suite.head_branch', label: 'Branch' }, { path: 'check_suite.head_sha', label: 'Commit' }, { path: 'check_suite.conclusion', label: 'Conclusion' }],
};
/** Fields an instruction may name per watched kind (docs/AUTOMATIONS-DESIGN.md §4a). */
export const AUTOMATION_WATCH_FIELDS: Record<AutomationWatchOn, readonly AutomationField[]> = {
  release: [{ path: 'release.tag', label: 'Release tag' }, { path: 'release.name', label: 'Release name' }, { path: 'release.url', label: 'Release link' }, { path: 'release.notes', label: 'Release notes' }, { path: 'release.published_at', label: 'Published at' }],
  tag: [{ path: 'tag.name', label: 'Tag' }, { path: 'tag.commit', label: 'Tagged commit' }, { path: 'tag.url', label: 'Tag link' }],
  deployment: [{ path: 'deployment.environment', label: 'Environment' }, { path: 'deployment.state', label: 'State' }, { path: 'deployment.sha', label: 'Commit' }, { path: 'deployment.ref', label: 'Ref' }, { path: 'deployment.url', label: 'Deployment link' }, { path: 'deployment.creator', label: 'Created by' }],
};
/** Fields an instruction may name of the workspace that started a `board` automation. */
const BOARD_FIELDS: readonly AutomationField[] = [
  { path: 'workspace.name', label: 'Workspace' }, { path: 'workspace.id', label: 'Workspace id' }, { path: 'workspace.url', label: 'Workspace link' },
  { path: 'workspace.state', label: 'State' }, { path: 'workspace.phase', label: 'Phase' }, { path: 'workspace.waiting_on', label: 'What it waits on' },
];

/** The fields a trigger provides: for several events, those every one of them has. */
export function automationFields(trigger: AutomationTrigger): readonly AutomationField[] {
  switch (trigger.kind) {
    case 'schedule': return [NAME_FIELD, { path: 'scheduled_for', label: 'Scheduled time' }];
    case 'manual': return [NAME_FIELD, { path: 'requested_by', label: 'Requested by' }];
    case 'label': return [...EVENT_COMMON_FIELDS, { path: 'label.name', label: 'Label' }];
    case 'watch': return [NAME_FIELD, { path: 'repository.full_name', label: 'Repository' }, ...AUTOMATION_WATCH_FIELDS[trigger.on]];
    case 'webhook': return [
      NAME_FIELD,
      { path: 'webhook.delivery_id', label: 'Delivery ID' },
      { path: 'webhook.event', label: 'Webhook event' },
      { path: 'webhook.body', label: 'Webhook payload' },
    ];
    case 'board': return [NAME_FIELD, ...BOARD_FIELDS];
    case 'github': {
      const [first, ...rest] = trigger.events;
      const shared = first ? AUTOMATION_EVENT_FIELDS[first.event].filter(field => rest.every(entry => AUTOMATION_EVENT_FIELDS[entry.event].some(other => other.path === field.path))) : [];
      return [...EVENT_COMMON_FIELDS, ...shared];
    }
  }
}

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/gu;

/** Placeholders the trigger does not provide; an automation naming one is refused when saved. */
export function unknownAutomationPlaceholders(instruction: string, trigger: AutomationTrigger): string[] {
  const known = new Set(automationFields(trigger).map(field => field.path));
  return [...new Set([...instruction.matchAll(PLACEHOLDER)].map(match => match[1] ?? ''))].filter(path => !known.has(path));
}

export function renderAutomationInstruction(instruction: string, values: Readonly<Record<string, string>>): string {
  return instruction.replace(PLACEHOLDER, (_text, path: string) => values[path] ?? '');
}

// Subjects and links.

/** What an event is about: a pull request, an issue, or a branch. */
export const AutomationSubjectSchema = z.object({
  kind: z.enum(['pullRequest', 'issue', 'branch']),
  number: z.number().int().positive().nullable(),
  branch: z.string().nullable(),
  title: z.string(),
  url: z.string().nullable(),
}).strict();
export type AutomationSubject = z.infer<typeof AutomationSubjectSchema>;
export const AutomationSubjectCodec = wire.serializable((value): value is AutomationSubject => AutomationSubjectSchema.safeParse(value).success, { id: 'gitspace/automation-subject/v1', jsonSchema: AutomationSubjectSchema });

const subjectRepository = z.string().min(3).max(200).regex(/^[^/\s]+\/[^/\s]+$/u).optional()
  .describe('Its repository as owner/name, when the project has more than one; absent, the project\'s first repository.');
/** A pull request, issue or branch as a person or agent names one to link. */
export const AutomationSubjectRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pullRequest').describe('A pull request.'), number: z.number().int().positive().describe('Its number.'), repository: subjectRepository }).strict(),
  z.object({ kind: z.literal('issue').describe('An issue.'), number: z.number().int().positive().describe('Its number.'), repository: subjectRepository }).strict(),
  z.object({ kind: z.literal('branch').describe('A branch.'), branch: z.string().min(1).max(255).describe('Its name.') }).strict(),
]).describe('The pull request, issue or branch.');
export type AutomationSubjectRef = z.infer<typeof AutomationSubjectRefSchema>;
export const AutomationSubjectRefCodec = wire.serializable((value): value is AutomationSubjectRef => AutomationSubjectRefSchema.safeParse(value).success, { id: 'gitspace/automation-subject-ref/v1', jsonSchema: AutomationSubjectRefSchema });

/** The key a subject is linked under: `pr:12`, `issue:7`, `branch:main`. A pull request or issue of a repository other
 * than the project's first is keyed with it, `pr:owner/name#12`, so two repositories' #12 are two links; `repository`
 * is null or absent for the first repository's, whose keys stay unqualified. A branch is one name across them. */
export function automationSubjectKey(subject: AutomationSubjectRef | AutomationSubject, repository?: string | null): string {
  if (subject.kind === 'branch') return `branch:${subject.branch ?? ''}`;
  const kind = subject.kind === 'pullRequest' ? 'pr' : 'issue';
  return repository ? `${kind}:${repository.toLowerCase()}#${subject.number ?? 0}` : `${kind}:${subject.number ?? 0}`;
}

/** "PR #12", "Issue #7", "Branch main". */
export function automationSubjectName(subject: AutomationSubjectRef | AutomationSubject): string {
  return subject.kind === 'branch' ? `Branch ${subject.branch ?? ''}` : `${subject.kind === 'pullRequest' ? 'PR' : 'Issue'} #${subject.number ?? 0}`;
}

/** How a link was made, strongest first: a person or an agent, a workspace started for it, or its branch (a pull
 * request from a workspace's branch, or an issue that pull request closes). */
export const AutomationLinkSourceCodec = wire.enum(['person', 'agent', 'started', 'branch', 'closes']);
export type AutomationLinkSource = InputOf<typeof AutomationLinkSourceCodec>;

/** A linked pull request on GitHub as last read: open, draft, merged or closed, and its head commit's checks and
 * statuses together: failing when any failed, pending while any still runs, passing when all passed, none when there
 * are none. Read when the link is made and again on each of its pull request and check suite deliveries. */
export const PullRequestStateSchema = z.object({
  state: z.enum(['open', 'draft', 'merged', 'closed']),
  checks: z.enum(['passing', 'failing', 'pending', 'none']),
  readAt: z.string().datetime(),
}).strict();
export type PullRequestState = z.infer<typeof PullRequestStateSchema>;
export const PullRequestStateCodec = wire.serializable((value): value is PullRequestState => PullRequestStateSchema.safeParse(value).success, { id: 'gitspace/pull-request-state/v1', jsonSchema: PullRequestStateSchema });

export const AutomationLinkViewCodec = wire.object({
  subject: AutomationSubjectCodec,
  workspaceId: wire.string,
  source: AutomationLinkSourceCodec,
  /** Who linked it, or the automation and label, or the branch. */
  detail: wire.string,
  linkedAt: wire.date,
  lastActivity: wire.nullable(wire.object({ at: wire.date, label: wire.string })),
  /** A pull request's state, once read; null for an issue or branch, and for a pull request not read yet. */
  pullRequest: wire.nullable(PullRequestStateCodec),
  /** A pull request's or issue's repository as `owner/name`, present when the project has more than one. */
  repository: wire.optional(wire.string),
});
export type AutomationLinkView = InputOf<typeof AutomationLinkViewCodec>;

/** A delivery the GitHub App recorded for the project's repository, as Test with a past event offers it. */
export const AutomationRecordedEventCodec = wire.object({
  deliveryId: wire.string,
  event: wire.string,
  label: wire.string,
  receivedAt: wire.date,
});
export type AutomationRecordedEvent = InputOf<typeof AutomationRecordedEventCodec>;

/** A GitHub login seen as the author of recent recorded events: of how many, and the newest one's arrival. */
export const AutomationAuthorCodec = wire.object({ login: wire.string, count: wire.integer({ min: 1 }), lastSeenAt: wire.date });
export type AutomationAuthor = InputOf<typeof AutomationAuthorCodec>;
/** The authors of a project's recent recorded events, people apart from bots, each newest first. */
export const AutomationAuthorsCodec = wire.object({ people: wire.array(AutomationAuthorCodec), bots: wire.array(AutomationAuthorCodec) });
export type AutomationAuthors = InputOf<typeof AutomationAuthorsCodec>;

// Automations, proposals and runs.

/** The workspace phases an automation reaches a workspace in: unique, 1 to 4. */
export const AutomationPhasesSchema = z.array(z.enum(AUTOMATION_MODES)).min(1).max(AUTOMATION_MODES.length)
  .refine(phases => new Set(phases).size === phases.length, 'Name each phase once')
  .describe('The workspace phases (plan, code, review, ship; code is shown as Work) in which it messages or sends to a workspace; absent, every phase. A workspace in another phase skips the run unless a person made an exception for that workspace and phase. Starting a workspace and messaging the project agent are not limited by phase.');

export const AutomationDraftSchema = z.object({
  name: z.string().max(200).describe('The automation\'s name.'),
  trigger: AutomationTriggerSchema,
  conditions: z.array(AutomationConditionSchema).max(12).describe('Filters on the event, at most one of each kind; all must pass.'),
  action: AutomationActionSchema,
  enabled: z.boolean().describe('Whether it runs.'),
  phases: AutomationPhasesSchema.optional(),
}).strict();
export type AutomationDraft = z.infer<typeof AutomationDraftSchema>;
/** A draft as a person or client writes it: a message action may leave `when` out (steer). */
export type AutomationDraftInput = z.input<typeof AutomationDraftSchema>;
export const AutomationDraftCodec = wire.serializable((value): value is AutomationDraftInput => AutomationDraftSchema.safeParse(value).success, { id: 'gitspace/automation-draft/v2', jsonSchema: AutomationDraftSchema });

/** One line of a test: what a draft would do with a past event, or at a coming schedule time. */
export const AutomationTestResultCodec = wire.object({ label: wire.string, result: wire.string, runs: wire.boolean });
export type AutomationTestResult = InputOf<typeof AutomationTestResultCodec>;

/** A trust or condition check of a run: passed, failed, or not checked because an earlier one failed. */
export const AutomationCheckCodec = wire.object({ label: wire.string, passed: wire.nullable(wire.boolean) });
export type AutomationCheck = InputOf<typeof AutomationCheckCodec>;

/** A test: one line per schedule time or recorded event; for one recorded event, its checks and the instruction as the
 * agent would read it. */
export const AutomationTestCodec = wire.object({ results: wire.array(AutomationTestResultCodec), instruction: wire.string, checks: wire.array(AutomationCheckCodec) });
export type AutomationTest = InputOf<typeof AutomationTestCodec>;

/** A new automation or a change made by the project agent; it does not run until a person approves it. */
export const AutomationProposalCodec = wire.object({
  conversationId: wire.string,
  asked: wire.string,
  reason: wire.string,
  tested: wire.array(AutomationTestResultCodec),
  proposedAt: wire.date,
  /** The workspace whose agent proposed it; absent, the project agent did. `automated`: an automation started that
   * workspace or messaged its agent, so what the agent read may come from outside. */
  by: wire.optional(wire.object({ workspaceId: wire.string, name: wire.string, automated: wire.boolean })),
});
export type AutomationProposal = InputOf<typeof AutomationProposalCodec>;

export const AutomationRunStateCodec = wire.enum(['queued', 'running', 'finished', 'skipped', 'failed']);
export type AutomationRunState = InputOf<typeof AutomationRunStateCodec>;

export const AutomationViewCodec = wire.object({
  id: wire.string,
  projectId: wire.string,
  revision: wire.integer({ min: 1 }),
  name: wire.string,
  trigger: AutomationTriggerCodec,
  conditions: wire.array(AutomationConditionCodec),
  action: AutomationActionCodec,
  enabled: wire.boolean,
  /** The workspace phases it reaches a workspace in; absent, every phase. */
  phases: wire.optional(wire.array(wire.enum(AUTOMATION_MODES))),
  createdBy: wire.enum(['person', 'projectAgent']),
  /** Who last enabled it, approved it or saved it enabled, by their name then; null when GitSpace has not recorded
   * who: saved before it did, a default the GitHub App added, or a proposal. */
  enabledBy: wire.nullable(wire.object({ principalId: wire.string, name: wire.string })),
  /** Whose leaving paused it, by their name then: it is off until someone decides it (`automations.settlePaused`).
   * Absent while it is not paused, and from a worker on the release before it. */
  pausedFor: wire.optional(wire.object({ principalId: wire.string, name: wire.string })),
  /** One of the automations installing the GitHub App adds; editable and removable like any other. */
  isDefault: wire.boolean,
  /** Set while it waits for a person; a proposed automation never runs. */
  proposal: wire.nullable(AutomationProposalCodec),
  /** On a proposed change to an approved automation: that automation, which goes on as it is until this is approved.
   * Absent on every other, and from a worker on a release before it. */
  changes: wire.optional(wire.object({ automationId: wire.string, name: wire.string })),
  nextRunAt: wire.nullable(wire.date),
  lastRun: wire.nullable(wire.object({ at: wire.date, state: AutomationRunStateCodec })),
  createdAt: wire.date,
  updatedAt: wire.date,
});
export type AutomationView = InputOf<typeof AutomationViewCodec>;

export const AutomationRunViewCodec = wire.object({
  id: wire.string,
  projectId: wire.string,
  automationId: wire.string,
  automationName: wire.string,
  trigger: wire.enum(['schedule', 'manual', 'github', 'label', 'timer', 'webhook', 'board']),
  /** The GitHub event and action, `pull_request.opened`; for the board, the workspace and what it came to; null for a
   * schedule or manual run. */
  event: wire.nullable(wire.string),
  subject: wire.nullable(AutomationSubjectCodec),
  state: AutomationRunStateCodec,
  /** Null until it has a target: skipped before it had one, or a workspace not yet started. */
  workspaceId: wire.nullable(wire.string),
  /** The workspace's phase when the run reached it (a started workspace's first phase); null for the project agent or
   * a run that reached no workspace. */
  phase: wire.nullable(wire.enum(AUTOMATION_MODES)),
  /** `phase`: skipped because the workspace's phase (or a person's exception for it) ruled the run out; null for
   * every other run, and for runs recorded before skip reasons. */
  skipReason: wire.nullable(wire.enum(['phase'])),
  /** Why it was skipped or failed, or what it did. */
  outcome: wire.nullable(wire.string),
  checks: wire.array(AutomationCheckCodec),
  timeline: wire.array(wire.object({ at: wire.date, label: wire.string })),
  scheduledFor: wire.date,
  startedAt: wire.nullable(wire.date),
  finishedAt: wire.nullable(wire.date),
  /** The GitHub events the run delivers, oldest first: one for a single event, every event of a batch for its
   * pull request or issue (events that arrive within 90 seconds of each other, at most 10 minutes after the first, and
   * those that arrive while its message waits for the workspace's turn to end). `folded`: an empty review that only
   * wraps comments of the batch; its comments carry it. Empty for a schedule or manual run. */
  events: wire.array(wire.object({ at: wire.date, event: wire.string, label: wire.string, url: wire.nullable(wire.string), folded: wire.boolean })),
});
export type AutomationRunView = InputOf<typeof AutomationRunViewCodec>;

/** Limits and the trust list every automation of a project runs under; only people change them. */
export const AutomationSettingsCodec = wire.object({
  concurrency: wire.integer({ min: 1, max: 10 }),
  dailyRunCap: wire.integer({ min: 1, max: 1000 }),
  /** GitHub logins whose events run without write access to the repository. */
  trusted: wire.array(wire.string),
});
export type AutomationSettings = InputOf<typeof AutomationSettingsCodec>;
export const AUTOMATION_DEFAULT_SETTINGS: AutomationSettings = { concurrency: 2, dailyRunCap: 50, trusted: [] };

/** A person's choice for one workspace and phase: the automation runs there (`enabled`) or not, whatever its phases. */
export const AutomationExceptionSchema = z.object({
  automationId: z.string().min(1),
  workspaceId: z.string().min(1),
  phase: z.enum(AUTOMATION_MODES),
  enabled: z.boolean(),
  at: z.iso.datetime(),
  /** The device of the person who made it. */
  by: z.string().min(1),
}).strict();
export type AutomationException = z.infer<typeof AutomationExceptionSchema>;
export const AutomationExceptionCodec = wire.serializable((value): value is AutomationException => AutomationExceptionSchema.safeParse(value).success, { id: 'gitspace/automation-exception/v1', jsonSchema: AutomationExceptionSchema });

/** The project's GitHub side, as the page shows it: its repository and the tenant's bot to mention. */
export const AutomationGitHubCodec = wire.object({ repository: wire.nullable(wire.string), bot: wire.nullable(wire.string) });
export type AutomationGitHub = InputOf<typeof AutomationGitHubCodec>;

export const AutomationProjectSummaryCodec = wire.object({
  projectId: wire.string,
  total: wire.integer({ min: 0 }),
  on: wire.integer({ min: 0 }),
  proposed: wire.integer({ min: 0 }),
  working: wire.integer({ min: 0 }),
  queued: wire.integer({ min: 0 }),
  failedToday: wire.integer({ min: 0 }),
});
export type AutomationProjectSummary = InputOf<typeof AutomationProjectSummaryCodec>;

export const automationErrors = defineErrors('gitspace-automations', {
  automationNotFound: { data: wire.object({ projectId: wire.string, automationId: wire.string }), httpStatus: 404 },
  automationInvalid: { data: wire.object({ field: wire.string, message: wire.string }), httpStatus: 400 },
  automationAlreadyRunning: { data: wire.object({ automationId: wire.string, runId: wire.string }), httpStatus: 409 },
  runNotFound: { data: wire.object({ projectId: wire.string, runId: wire.string }), httpStatus: 404 },
});
