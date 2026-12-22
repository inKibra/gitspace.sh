// Clicks on GitSpace's Slack buttons (`POST /slack/interactivity`, map §4d, A6), signed by Slack like its events and
// refused once older than five minutes. Slack is answered at once; the click is handled after the response and its
// outcome replaces the clicked message through the click's `response_url`.
// - Do it (`gs.do`): the button's value is a SlackAction signed with the app's action key (`SlackApp.actionValue`): the
//   thread, the suggestion's nonce, the asker and the expiry (ASSISTANT_SUGGESTION_TTL_MS). Only the asker may click it,
//   and only from a Slack account they linked to themselves in GitSpace (an email match is offered the link). The
//   suggestion is taken once from the asker's thread and run as them (`runAssistantCalls`): their procedure policy, and
//   a passkey confirmation for a step-up change, whose outcome is told in the same Slack thread once it ran.
// - Share to channel (`gs.share`): posts an answer GitSpace wrote in the clicker's own thread to the channel for
//   everyone, attributed to them, once.
import { waitUntil } from 'cloudflare:workers';
import { parse } from 'devalue';
import { z } from 'zod';
import { normalizeToolInput } from '@gitspace/mcp-server/catalog';
import { procedureJsonRepresentation } from '@gitspace/protocol/json-representation';
import { SLACK_LINK_TTL_MS } from '@gitspace/protocol/slack';
import { accountObject } from './account-objects.js';
import { runAssistantCalls, type AssistantActor } from './assistant-caller.js';
import type { AssistantSuggested } from './assistant-agent.js';
import { assistantTaskCall, assistantTaskStarted } from './assistant-tasks.js';
import { assistantThread, ASSISTANT_SUGGESTION_TTL_MS, type AssistantThreadKey } from './assistant-thread.js';
import { readWebhookBody } from './github-app.js';
import { acrossRelease } from './release-worker.js';
import { escaped, type SlackAction } from './slack-app.js';

/** Characters of a refusal or failure the clicker is told. */
const REASON_CHARACTERS = 300;
/** Characters of one Block Kit section's text (Slack's limit is 3,000). */
const SECTION_CHARACTERS = 3_000;

/** An answer as Block Kit: its mrkdwn lines in sections, each suggestion with its Do it button (signed for the asker,
 * `SlackApp.actionValue`; one that cannot be signed is shown without a button, to make in GitSpace), and a Share to
 * channel button when `share` (channels and group DMs: the answer is a message only the asker sees). */
export async function slackAnswerBlocks(env: Env, input: {
  teamId: string; channelId: string; threadTs: string; principalId: string; slackUserId: string; text: string; answerId: string;
  suggestions: readonly AssistantSuggested[]; share: boolean;
}): Promise<unknown[]> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const blocks: unknown[] = [];
  let section = '';
  for (const line of input.text.split('\n')) {
    if (section !== '' && section.length + line.length + 1 > SECTION_CHARACTERS) {
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: section } });
      section = '';
    }
    section = section === '' ? line.slice(0, SECTION_CHARACTERS) : `${section}\n${line.slice(0, SECTION_CHARACTERS)}`;
  }
  if (section !== '') blocks.push({ type: 'section', text: { type: 'mrkdwn', text: section } });
  for (const suggestion of input.suggestions) {
    const value = await vault.slackActionValue({
      teamId: input.teamId, channelId: input.channelId, threadTs: input.threadTs, principalId: input.principalId, slackUserId: input.slackUserId,
      nonce: suggestion.nonce, tool: suggestion.tool, argumentsJson: suggestion.argumentsJson, expiresAt: Date.now() + ASSISTANT_SUGGESTION_TTL_MS,
    });
    const text = `*${escaped(suggestion.title)}*\n${escaped(suggestion.why)}`;
    blocks.push(value === null
      ? { type: 'section', text: { type: 'mrkdwn', text: `${text}\nMake it in <${env.ACCOUNT_URL}|GitSpace>.` } }
      : { type: 'section', text: { type: 'mrkdwn', text }, accessory: { type: 'button', action_id: 'gs.do', text: { type: 'plain_text', text: 'Do it' }, style: 'primary', value } });
  }
  const actionElements: unknown[] = [];
  if (input.suggestions.length > 1) {
    const allValue = await vault.slackActionValue({
      teamId: input.teamId, channelId: input.channelId, threadTs: input.threadTs, principalId: input.principalId, slackUserId: input.slackUserId,
      nonce: input.suggestions.map((suggestion) => suggestion.nonce).join(','), tool: 'batch', argumentsJson: '{}', expiresAt: Date.now() + ASSISTANT_SUGGESTION_TTL_MS,
    });
    if (allValue !== null) {
      actionElements.push({ type: 'button', action_id: 'gs.do_all', text: { type: 'plain_text', text: `Do all (${input.suggestions.length})` }, style: 'primary', value: allValue });
    }
  }
  if (input.share) {
    actionElements.push({
      type: 'button', action_id: 'gs.share', text: { type: 'plain_text', text: 'Share to channel' },
      value: JSON.stringify({ v: 1, threadTs: input.threadTs, answerId: input.answerId }),
      confirm: { title: { type: 'plain_text', text: 'Share to channel?' }, text: { type: 'plain_text', text: 'Everyone in this conversation will see this answer, shared by you.' }, confirm: { type: 'plain_text', text: 'Share' }, deny: { type: 'plain_text', text: 'Cancel' } },
    });
  }
  if (actionElements.length > 0) blocks.push({ type: 'actions', elements: actionElements });
  return blocks;
}

/** What Slack posts for a button click (`block_actions`); other interaction kinds are acknowledged and ignored. */
const ClickSchema = z.object({
  type: z.literal('block_actions'),
  team: z.object({ id: z.string().min(1) }),
  user: z.object({ id: z.string().min(1) }),
  channel: z.object({ id: z.string().min(1) }).optional(),
  response_url: z.url(),
  actions: z.array(z.object({ action_id: z.string(), value: z.string().max(2_000).optional() })).min(1),
});
type Click = z.infer<typeof ClickSchema>;
/** A Share to channel button's value: the Slack thread and the answer in the clicker's thread. */
const ShareSchema = z.strictObject({ v: z.literal(1), threadTs: z.string().min(1), answerId: z.string().min(1) });
const RefusedSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const AnsweredSchema = z.discriminatedUnion('status', [z.object({ status: z.literal('ok'), value: z.unknown() }), z.object({ status: z.literal('error'), error: z.unknown() })]);

/** `POST /slack/interactivity`: verifies Slack's signature and window, acknowledges at once and handles the click after
 * the response (Slack waits 3 seconds). */
export async function slackInteractivity(request: Request, env: Env): Promise<Response> {
  const headers = { 'cache-control': 'no-store' };
  const body = await readWebhookBody(request);
  if (!body) return new Response('Slack interaction is too large', { status: 413, headers });
  const verdict = await acrossRelease(() => accountObject(env.CREDENTIALS, env.ACCOUNT_ID).verifySlackEvent(body,
    request.headers.get('x-slack-request-timestamp') ?? '', request.headers.get('x-slack-signature') ?? ''));
  if (verdict === 'refused') return new Response('Slack interaction signature rejected', { status: 401, headers });
  if (verdict === 'stale') return new Response('Slack interaction is more than 5 minutes old', { status: 401, headers });
  let raw: unknown = null;
  try { raw = JSON.parse(new URLSearchParams(new TextDecoder().decode(body)).get('payload') ?? 'null'); } catch { /* ignored below */ }
  const click = ClickSchema.safeParse(raw);
  const action = click.success ? click.data.actions[0] : undefined;
  if (click.success && action?.value !== undefined && (action.action_id === 'gs.do' || action.action_id === 'gs.do_all' || action.action_id === 'gs.share')) {
    const handled = action.action_id === 'gs.do' ? doIt(env, click.data, action.value)
      : action.action_id === 'gs.do_all' ? doAll(env, click.data, action.value)
        : share(env, click.data, action.value);
    waitUntil(handled.catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'slack_click_failed', action: action.action_id, message: error instanceof Error ? error.message : String(error) }));
    }));
  }
  return new Response(null, { status: 200, headers });
}

/** Posts an outcome through the click's `response_url` (Slack's hooks host only). When `replaceOriginal` is false,
 * Slack posts an ephemeral reply visible only to the clicker without overwriting a public channel message. */
async function respond(click: Click, text: string, options?: { blocks?: readonly unknown[]; replaceOriginal?: boolean }): Promise<void> {
  const url = new URL(click.response_url);
  if (url.protocol !== 'https:' || url.hostname !== 'hooks.slack.com') throw new Error('The click names a response URL that is not Slack\'s');
  const replaceOriginal = options?.replaceOriginal ?? true;
  const body = replaceOriginal
    ? { replace_original: true, text, ...(options?.blocks ? { blocks: options.blocks } : {}) }
    : { replace_original: false, response_type: 'ephemeral', text };
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`Slack answered the response URL with HTTP ${response.status}`);
}

/** Extracts `{ projectId, workspaceId }` from an RPC result when it created or named a workspace. */
function workspaceRef(value: unknown): { projectId: string; workspaceId: string } | null {
  if (value === null || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const nested = record.workspace !== null && typeof record.workspace === 'object' ? record.workspace as Record<string, unknown> : null;
  const projectId = typeof nested?.projectId === 'string' ? nested.projectId : typeof record.projectId === 'string' ? record.projectId : null;
  const workspaceId = typeof nested?.id === 'string' ? nested.id : typeof record.workspaceId === 'string' ? record.workspaceId : null;
  if (projectId === null || workspaceId === null) return null;
  return { projectId, workspaceId };
}

/** Extracts a clickable GitSpace workspace link from an RPC result when it created or named a workspace. */
function workspaceLink(accountUrl: string, value: unknown): string | null {
  const ref = workspaceRef(value);
  if (ref === null) return null;
  const url = new URL('/', accountUrl);
  url.searchParams.set('project', ref.projectId);
  url.searchParams.set('workspace', ref.workspaceId);
  return `<${escaped(url.href)}|Open in GitSpace>`;
}
type ExecutedSuggestion =
  | { status: 'done'; title: string; line: string; link: string | null }
  | { status: 'confirm' | 'refused' | 'failed' | 'spent'; line: string };

/** Verifies a signed Do-it / Do-all click belongs to the installed team, is unexpired, and comes from a linked
 * GitSpace user (in a DM, the DM's asker; in a channel or group DM, any linked teammate, whose own GitSpace
 * permissions are then checked by `runAssistantCalls`). */
async function verifyClicker(env: Env, click: Click, value: string): Promise<SlackAction | null> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const action: SlackAction | null = await vault.slackVerifyAction(value);
  const publicChannel = click.channel?.id !== undefined && !click.channel.id.startsWith('D');
  if (action === null || action.team !== click.team.id) {
    await respond(click, 'This button was not signed by GitSpace, so nothing was done.', { replaceOriginal: !publicChannel });
    return null;
  }
  const isChannel = !action.channel.startsWith('D');
  if (action.exp <= Date.now()) {
    await respond(click, 'This suggestion expired: suggestions last 15 minutes. Ask @GitSpace again.');
    return null;
  }
  const clicker = await vault.slackLinkedPerson(click.team.id, click.user.id);
  if (clicker === null) {
    const linkUrl = await vault.slackLinkOfferUrl(click.team.id, click.user.id);
    const link = linkUrl === null ? 'Link it in GitSpace' : `<${escaped(linkUrl)}|Link this Slack account> to yourself in GitSpace (the link works once, for ${SLACK_LINK_TTL_MS / 60_000} minutes)`;
    await respond(click, `GitSpace makes changes from Slack only for a Slack account you linked to yourself in GitSpace. ${link}, then click again.`, { replaceOriginal: !isChannel });
    return null;
  }
  if (!isChannel && clicker.principalId !== action.asker) {
    await respond(click, `This was suggested for <@${action.user}>; only they can do it.`, { replaceOriginal: false });
    return null;
  }
  return action;
}

/** Executes one open suggestion nonce as the asker, returning its status line and optional GitSpace workspace link. */
async function executeSuggestion(env: Env, key: AssistantThreadKey, action: SlackAction, click: Click, nonce: string): Promise<ExecutedSuggestion> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  let suggestion;
  try {
    suggestion = await acrossRelease(async () => (await assistantThread(env, key)).useSuggestion(action.asker, nonce));
  } catch {
    return { status: 'spent', line: 'This suggestion expired or was already used, so nothing was done.' };
  }
  const settle = (outcome: { failed: boolean; confirmationId: string | null }) => acrossRelease(async () => (await assistantThread(env, key)).settleSuggestion(action.asker, nonce, outcome));
  const title = escaped(suggestion.title);
  const representation = procedureJsonRepresentation(suggestion.tool);
  let input: unknown;
  try {
    const parsedArgs = JSON.parse(suggestion.argsJson) as Record<string, unknown>;
    input = representation.decodeInput(normalizeToolInput(suggestion.tool, parsedArgs, representation.inputSchema));
  } catch {
    await settle({ failed: true, confirmationId: null });
    return { status: 'failed', line: `${title} was not made: its arguments no longer match the change.` };
  }
  const actor: AssistantActor = { surface: 'slack', teamId: action.team, slackUserId: click.user.id };
  const call = await assistantTaskCall(key, nonce, { path: suggestion.tool, input });
  const outcome = await runAssistantCalls(env, actor, [call]);
  if (outcome.status === 'refused') {
    if (!action.channel.startsWith('D')) await acrossRelease(async () => (await assistantThread(env, key)).reopenSuggestion(action.asker, nonce));
    else await settle({ failed: true, confirmationId: null });
    return { status: 'refused', line: `${title} was not made: ${escaped(outcome.message.slice(0, REASON_CHARACTERS))}` };
  }
  if (outcome.status === 'confirm') {
    const { confirmation } = outcome;
    await vault.slackRememberConfirmation({
      confirmationId: confirmation.id, channel: action.channel, threadTs: action.threadTs, slackUserId: click.user.id,
      // A direct message gets normal messages; a channel or group DM, messages only the asker sees.
      ephemeral: !action.channel.startsWith('D'), expiresAt: Date.parse(confirmation.expiresAt) + 60 * 60_000,
    });
    await settle({ failed: false, confirmationId: confirmation.id });
    const until = Math.floor(Date.parse(confirmation.expiresAt) / 1000);
    return { status: 'confirm', line: `${escaped(confirmation.change)} needs your passkey: <${escaped(confirmation.url)}|confirm it in GitSpace> by <!date^${until}^{time}|${confirmation.expiresAt}>. I'll say here how it went.` };
  }
  const text = await outcome.response.text();
  let failure: string | null = null;
  let refused = false;
  let link: string | null = null;
  if (outcome.response.headers.get('content-type')?.startsWith('application/json')) {
    const parsedRefusal = RefusedSchema.safeParse(JSON.parse(text));
    failure = parsedRefusal.success ? parsedRefusal.data.error.message : 'GitSpace refused it';
    refused = outcome.response.status === 403 || (parsedRefusal.success && /FORBIDDEN|DENIED|UNAUTHORIZED/iu.test(parsedRefusal.data.error.code));
  } else {
    const answered = AnsweredSchema.parse(parse(text));
    if (answered.status === 'error') {
      const err = answered.error as { code?: unknown; message?: unknown; data?: { message?: unknown; code?: unknown } } | null;
      const code = typeof err?.code === 'string' ? err.code : typeof err?.data?.code === 'string' ? err.data.code : '';
      let detail: string;
      if (typeof err?.data?.message === 'string' && err.data.message.trim() !== '') {
        detail = err.data.message;
      } else if (typeof err?.message === 'string' && err.message.trim() !== '') {
        detail = err.message;
      } else {
        try { detail = JSON.stringify(representation.encodeError(answered.error)); }
        catch { detail = typeof answered.error === 'object' && answered.error !== null ? JSON.stringify(answered.error) : String(answered.error); }
      }
      failure = detail;
      refused = /FORBIDDEN|DENIED|UNAUTHORIZED/iu.test(code) || /not allowed|permission|forbidden|only a |does not belong to this account|not a member|not visible/iu.test(detail);
    } else {
      const ref = workspaceRef(answered.value);
      link = workspaceLink(env.ACCOUNT_URL, answered.value);
      if (ref !== null && !action.channel.startsWith('D')) {
        await vault.slackSubscribeThread({ channelId: action.channel, threadTs: action.threadTs, projectId: ref.projectId, workspaceIds: [ref.workspaceId] }).catch(() => undefined);
      }
    }
  }
  if (failure !== null) {
    if (refused) {
      if (!action.channel.startsWith('D')) await acrossRelease(async () => (await assistantThread(env, key)).reopenSuggestion(action.asker, nonce));
      else await settle({ failed: true, confirmationId: null });
      return { status: 'refused', line: `${title} was not made: ${escaped(failure.slice(0, REASON_CHARACTERS))}` };
    }
    await settle({ failed: true, confirmationId: null });
    return { status: 'failed', line: `${title} failed: ${escaped(failure.slice(0, REASON_CHARACTERS))}` };
  }
  await assistantTaskStarted(env, { key, actor, call });
  return { status: 'done', title, link, line: link === null ? `Done: ${title}.` : `Done: ${title} (${link}).` };
}

/** Rebuilds blocks showing `statusText` plus any still-open suggestions in the thread so remaining buttons stay clickable. */
async function remainingBlocks(env: Env, key: AssistantThreadKey, action: SlackAction, statusText: string): Promise<unknown[] | undefined> {
  const open = await acrossRelease(async () => (await assistantThread(env, key)).openSuggestions(action.asker));
  if (open.length === 0) return undefined;
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const blocks: unknown[] = [{ type: 'section', text: { type: 'mrkdwn', text: statusText } }];
  for (const item of open) {
    const value = await vault.slackActionValue({
      teamId: action.team, channelId: action.channel, threadTs: action.threadTs, principalId: action.asker, slackUserId: action.user,
      nonce: item.nonce, tool: item.tool, argumentsJson: item.argsJson, expiresAt: item.expiresAt,
    });
    const text = `*${escaped(item.title)}*`;
    blocks.push(value === null
      ? { type: 'section', text: { type: 'mrkdwn', text: `${text}\nMake it in <${env.ACCOUNT_URL}|GitSpace>.` } }
      : { type: 'section', text: { type: 'mrkdwn', text }, accessory: { type: 'button', action_id: 'gs.do', text: { type: 'plain_text', text: 'Do it' }, style: 'primary', value } });
  }
  if (open.length > 1) {
    const allValue = await vault.slackActionValue({
      teamId: action.team, channelId: action.channel, threadTs: action.threadTs, principalId: action.asker, slackUserId: action.user,
      nonce: open.map((item) => item.nonce).join(','), tool: 'batch', argumentsJson: '{}', expiresAt: Math.min(...open.map((item) => item.expiresAt)),
    });
    if (allValue !== null) {
      blocks.push({ type: 'actions', elements: [{ type: 'button', action_id: 'gs.do_all', text: { type: 'plain_text', text: `Do all (${open.length})` }, style: 'primary', value: allValue }] });
    }
  }
  return blocks;
}

/** Posts a short public confirmation to the channel thread so others see what GitSpace ran; DMs skip it. */
async function announceChannel(env: Env, action: SlackAction, click: Click, completed: ReadonlyArray<{ title: string; link: string | null }>): Promise<void> {
  if (action.channel.startsWith('D') || completed.length === 0) return;
  const text = completed.length === 1
    ? `<@${click.user.id}> ran via GitSpace: ${completed[0]!.title}.${completed[0]!.link === null ? '' : ` ${completed[0]!.link}`}`
    : `<@${click.user.id}> ran via GitSpace:\n${completed.map((item) => `• ${item.title}${item.link === null ? '' : ` — ${item.link}`}`).join('\n')}`;
  await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).slackAnnounce({ channel: action.channel, threadTs: action.threadTs, text }).catch((error: unknown) => {
    console.error(JSON.stringify({ event: 'slack_announce_failed', channel: action.channel, message: error instanceof Error ? error.message : String(error) }));
  });
}

/** Runs a Do it click's suggestion once, as the clicker, keeps remaining suggestions clickable, and tells the channel. */
async function doIt(env: Env, click: Click, value: string): Promise<void> {
  const action = await verifyClicker(env, click, value);
  if (action === null) return;
  const isChannel = !action.channel.startsWith('D');
  const key: AssistantThreadKey = { surface: 'slack', teamId: action.team, channelId: action.channel, threadTs: action.threadTs, principalId: action.asker };
  const result = await executeSuggestion(env, key, action, click, action.nonce);
  if (isChannel && (result.status === 'refused' || result.status === 'confirm')) {
    // Never overwrite a public channel message with one clicker's refusal or personal passkey URL.
    await respond(click, result.line, { replaceOriginal: false });
    return;
  }
  const blocks = await remainingBlocks(env, key, action, result.line);
  await respond(click, result.line, { blocks });
  if (result.status === 'done') await announceChannel(env, action, click, [{ title: result.title, link: result.link }]);
}

/** Runs every open suggestion named in a Do all click, as the clicker, and tells the channel once. */
async function doAll(env: Env, click: Click, value: string): Promise<void> {
  const action = await verifyClicker(env, click, value);
  if (action === null) return;
  const isChannel = !action.channel.startsWith('D');
  const key: AssistantThreadKey = { surface: 'slack', teamId: action.team, channelId: action.channel, threadTs: action.threadTs, principalId: action.asker };
  const nonces = action.nonce.split(',').filter((nonce) => nonce !== '');
  const lines: string[] = [];
  const privateLines: string[] = [];
  const completed: Array<{ title: string; link: string | null }> = [];
  for (const nonce of nonces) {
    const result = await executeSuggestion(env, key, action, click, nonce);
    if (isChannel && (result.status === 'refused' || result.status === 'confirm')) privateLines.push(result.line);
    else lines.push(result.line);
    if (result.status === 'done') completed.push({ title: result.title, link: result.link });
  }
  if (privateLines.length > 0 && lines.length === 0) {
    await respond(click, privateLines.join('\n'), { replaceOriginal: false });
    return;
  }
  const summary = lines.length === 0 ? 'Nothing left to run.' : lines.join('\n');
  const blocks = await remainingBlocks(env, key, action, summary);
  await respond(click, summary, { blocks });
  if (privateLines.length > 0) await respond(click, privateLines.join('\n'), { replaceOriginal: false });
  await announceChannel(env, action, click, completed);
}

/** Posts the clicker's own answer to the channel, once; a click on an answer not in the clicker's thread is refused. */
async function share(env: Env, click: Click, value: string): Promise<void> {
  let raw: unknown = null;
  try { raw = JSON.parse(value); } catch { /* refused below */ }
  const shared = ShareSchema.safeParse(raw);
  const channel = click.channel?.id;
  if (!shared.success || channel === undefined) return;
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const asker = await vault.slackAsker(click.team.id, click.user.id);
  if (asker.status !== 'mapped') return respond(click, 'Only the person GitSpace answered can share this answer.');
  const key: AssistantThreadKey = { surface: 'slack', teamId: click.team.id, channelId: channel, threadTs: shared.data.threadTs, principalId: asker.viewer.principalId };
  let text: string;
  try {
    text = await acrossRelease(async () => (await assistantThread(env, key)).shareAnswer(asker.viewer.principalId, shared.data.answerId));
  } catch {
    return respond(click, 'Only the person GitSpace answered can share this answer, once.');
  }
  await vault.slackShare({ channel, threadTs: shared.data.threadTs, slackUserId: click.user.id, text });
}
