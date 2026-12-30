// Clicks on GitSpace's Slack buttons (`POST /slack/interactivity`, map §4d, A6), signed by Slack like its events and
// refused once older than five minutes. Slack is answered at once; the click is handled after the response and its
// outcome replaces the clicked message through the click's `response_url`. The one button, Share to channel (`gs.share`),
// posts an answer GitSpace wrote in the clicker's own thread to the channel for everyone, attributed to them, once.
import { waitUntil } from 'cloudflare:workers';
import { z } from 'zod';
import { accountObject } from './account-objects.js';
import { assistantThread, type AssistantThreadKey } from './assistant-thread.js';
import { readWebhookBody } from './github-app.js';
import { acrossRelease } from './release-worker.js';

/** Characters of one Block Kit section's text (Slack's limit is 3,000). */
const SECTION_CHARACTERS = 3_000;

/** An answer as Block Kit: its mrkdwn lines in sections, and a Share to channel button when `share` (a message only the
 * asker sees in a channel or group DM). */
export function slackAnswerBlocks(input: { threadTs: string; text: string; answerId: string; share: boolean }): unknown[] {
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
  // Do it buttons of a release until 2026-12 are still in Slack; what they carried is no longer kept.
  const handled = !click.success || action?.value === undefined ? null
    : action.action_id === 'gs.share' ? share(env, click.data, action.value)
      : action.action_id === 'gs.do' || action.action_id === 'gs.do_all' ? respond(click.data, 'This button is from before GitSpace was updated. Ask @GitSpace again: it makes the change itself now.', false)
        : null;
  if (handled !== null) waitUntil(handled.catch((error: unknown) => {
    console.error(JSON.stringify({ event: 'slack_click_failed', action: action?.action_id, message: error instanceof Error ? error.message : String(error) }));
  }));
  return new Response(null, { status: 200, headers });
}

/** Posts an outcome through the click's `response_url` (Slack's hooks host only), in place of the clicked message or, with
 * `replaceOriginal` false, to the clicker alone beside it. */
async function respond(click: Click, text: string, replaceOriginal = true): Promise<void> {
  const url = new URL(click.response_url);
  if (url.protocol !== 'https:' || url.hostname !== 'hooks.slack.com') throw new Error('The click names a response URL that is not Slack\'s');
  const body = { replace_original: replaceOriginal, ...replaceOriginal ? {} : { response_type: 'ephemeral' }, text };
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`Slack answered the response URL with HTTP ${response.status}`);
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
