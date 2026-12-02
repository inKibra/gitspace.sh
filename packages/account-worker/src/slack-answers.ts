// @GitSpace's answers in Slack (TEAMS-DESIGN §7, Q-K3, Q-K4). A mention is answered to the asker alone, with what the
// person they are in GitSpace sees (`assistant.ts`): what is waiting on them, one workspace, one project or an
// overview, in sentences GitSpace writes from its records. Slack does not run the assistant's agent yet: anything else
// is told what @GitSpace answers. Nothing is changed and no prompt is sent. Each asker's thread keeps its subject and
// GitSpace's answers (`assistant-thread.ts`), never the question. A Slack user GitSpace does not know is sent the link
// that lets them confirm who they are, or told to use GitSpace.
import { SLACK_LINK_TTL_MS } from '@gitspace/protocol/slack';
import { accountObject } from './account-objects.js';
import { askAssistant } from './assistant.js';
import { escaped, type SlackAsker } from './slack-app.js';

/** One mention of the bot: the Slack workspace, who wrote it, where, its text, its timestamp and the thread it is in. */
export interface SlackMention { teamId: string; user: string; channel: string; text: string; ts: string; threadTs: string | null }

/** Answers a mention to its asker alone; a mention from a Slack workspace the app is not installed in is ignored. A
 * known asker's thread (theirs alone in that Slack thread) gives the question its subject and keeps the new one. */
export async function answerSlackMention(env: Env, mention: SlackMention): Promise<void> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const asker: SlackAsker = await vault.slackAsker(mention.teamId, mention.user);
  if (asker.status === 'foreign') return;
  let text: string;
  if (asker.status === 'mapped') {
    const channelProjects = await vault.slackChannelProjects(mention.channel);
    text = (await askAssistant(env, {
      actor: { surface: 'slack', teamId: mention.teamId, slackUserId: mention.user },
      viewer: asker.viewer,
      key: { surface: 'slack', teamId: mention.teamId, channelId: mention.channel, threadTs: mention.threadTs ?? mention.ts, principalId: asker.viewer.principalId },
      question: mention.text.replace(/<@[A-Z0-9]+>/gu, '').trim(),
      channelProject: channelProjects.length === 1 ? channelProjects[0] ?? null : null,
      agent: false,
    })).text;
  } else {
    text = unknownAsker(env, asker.email, asker.linkUrl);
  }
  await vault.slackReply({ channel: mention.channel, user: mention.user, threadTs: mention.threadTs, text });
}

/** What a Slack user GitSpace does not know is told: why, the link to confirm who they are, and GitSpace itself. */
function unknownAsker(env: Env, email: string | null, linkUrl: string): string {
  const why = email === null ? 'Slack shares no confirmed email of yours' : `no one on this team has the email ${escaped(email)}`;
  return `GitSpace doesn't know who you are: ${why}. <${escaped(linkUrl)}|Link your Slack account> to yourself in GitSpace (the link works once, for ${SLACK_LINK_TTL_MS / 60_000} minutes), or use GitSpace at <${env.ACCOUNT_URL}|${new URL(env.ACCOUNT_URL).host}>.`;
}
