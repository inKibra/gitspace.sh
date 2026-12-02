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
  if (input.share) {
    blocks.push({ type: 'actions', elements: [{
      type: 'button', action_id: 'gs.share', text: { type: 'plain_text', text: 'Share to channel' },
      value: JSON.stringify({ v: 1, threadTs: input.threadTs, answerId: input.answerId }),
      confirm: { title: { type: 'plain_text', text: 'Share to channel?' }, text: { type: 'plain_text', text: 'Everyone in this conversation will see this answer, shared by you.' }, confirm: { type: 'plain_text', text: 'Share' }, deny: { type: 'plain_text', text: 'Cancel' } },
    }] });
  }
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
  if (click.success && action?.value !== undefined && (action.action_id === 'gs.do' || action.action_id === 'gs.share')) {
    const handled = action.action_id === 'gs.do' ? doIt(env, click.data, action.value) : share(env, click.data, action.value);
    waitUntil(handled.catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'slack_click_failed', action: action.action_id, message: error instanceof Error ? error.message : String(error) }));
    }));
  }
  return new Response(null, { status: 200, headers });
}

/** Replaces the clicked message with `text`, through the click's `response_url` (Slack's hooks host only). */
async function respond(click: Click, text: string): Promise<void> {
  const url = new URL(click.response_url);
  if (url.protocol !== 'https:' || url.hostname !== 'hooks.slack.com') throw new Error('The click names a response URL that is not Slack\'s');
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ replace_original: true, text }) });
  if (!response.ok) throw new Error(`Slack answered the response URL with HTTP ${response.status}`);
}

/** Runs a Do it click's suggestion once, as its asker, and tells them how it went. */
async function doIt(env: Env, click: Click, value: string): Promise<void> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const action: SlackAction | null = await vault.slackVerifyAction(value);
  if (action === null || action.team !== click.team.id) return respond(click, 'This button was not signed by GitSpace, so nothing was done.');
  if (action.exp <= Date.now()) return respond(click, 'This suggestion expired: suggestions last 15 minutes. Ask @GitSpace again.');
  const clicker = await vault.slackLinkedPerson(click.team.id, click.user.id);
  if (clicker?.principalId !== action.asker) {
    if (click.user.id !== action.user) return respond(click, `This was suggested for <@${action.user}>; only they can do it.`);
    const linkUrl = await vault.slackLinkOfferUrl(click.team.id, click.user.id);
    const link = linkUrl === null ? 'Link it in GitSpace' : `<${escaped(linkUrl)}|Link this Slack account> to yourself in GitSpace (the link works once, for ${SLACK_LINK_TTL_MS / 60_000} minutes)`;
    return respond(click, `GitSpace makes changes from Slack only for a Slack account you linked to yourself in GitSpace. ${link}, then ask again.`);
  }
  const key: AssistantThreadKey = { surface: 'slack', teamId: action.team, channelId: action.channel, threadTs: action.threadTs, principalId: action.asker };
  let suggestion;
  try {
    suggestion = await acrossRelease(async () => (await assistantThread(env, key)).useSuggestion(action.asker, action.nonce));
  } catch {
    return respond(click, 'This suggestion expired or was already used, so nothing was done.');
  }
  const settle = (outcome: { failed: boolean; confirmationId: string | null }) => acrossRelease(async () => (await assistantThread(env, key)).settleSuggestion(action.asker, action.nonce, outcome));
  const title = escaped(suggestion.title);
  const representation = procedureJsonRepresentation(suggestion.tool);
  let input: unknown;
  try { input = representation.decodeInput(JSON.parse(suggestion.argsJson)); } catch {
    await settle({ failed: true, confirmationId: null });
    return respond(click, `${title} was not made: its arguments no longer match the change.`);
  }
  const actor: AssistantActor = { surface: 'slack', teamId: action.team, slackUserId: click.user.id };
  const call = await assistantTaskCall(key, action.nonce, { path: suggestion.tool, input });
  const outcome = await runAssistantCalls(env, actor, [call]);
  if (outcome.status === 'refused') {
    await settle({ failed: true, confirmationId: null });
    return respond(click, `${title} was not made: ${escaped(outcome.message.slice(0, REASON_CHARACTERS))}`);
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
    return respond(click, `${escaped(confirmation.change)} needs your passkey: <${escaped(confirmation.url)}|confirm it in GitSpace> by <!date^${until}^{time}|${confirmation.expiresAt}>. I'll say here how it went.`);
  }
  const text = await outcome.response.text();
  let failure: string | null = null;
  if (outcome.response.headers.get('content-type')?.startsWith('application/json')) {
    const refused = RefusedSchema.safeParse(JSON.parse(text));
    failure = refused.success ? refused.data.error.message : 'GitSpace refused it';
  } else {
    const answered = AnsweredSchema.parse(parse(text));
    if (answered.status === 'error') {
      let detail: string;
      try { detail = JSON.stringify(representation.encodeError(answered.error)); } catch { detail = String(answered.error); }
      failure = detail;
    }
  }
  if (failure !== null) {
    await settle({ failed: true, confirmationId: null });
    return respond(click, `${title} failed: ${escaped(failure.slice(0, REASON_CHARACTERS))}`);
  }
  await respond(click, `Done: ${title}.`);
  await assistantTaskStarted(env, { key, actor, call });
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
