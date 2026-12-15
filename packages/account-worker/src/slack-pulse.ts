// Layer B (Slack → Project Chatter) + Layer C (Ghost-backed threaded Slack updates) on settled channel activity.
// Triggered by AccountCredentialsDO's settle alarm (~90s quiet, 5m max) ONLY for channels explicitly opted into
// `chatter` or `pulse`. What it stores of Slack: with `chatter`, linked teammates' new messages, word for word and up
// to 800 characters, as a Project Chatter post (kept `CHATTER_RETENTION_MS` after its topic's last post). Nothing else:
// the messages sent to the Decisions service and to a ghost (in memory only, `ghost.ts`) are not kept, and the
// `slack_pulse_*` tables hold ids, times and a hash of the last post.
import { z } from 'zod';
import { DEFAULT_INFERENCE_PROFILE_ID } from '@gitspace/protocol/inference';
import { accountObject } from './account-objects.js';
import { askSessionGhost } from './assistant-tools.js';
import { profileDecider } from './chatter-digest.js';
import { escaped, type DueSlackPulseThread } from './slack-app.js';
import { readProjectWorkspaces } from './workspace-board.js';

/** Minimum cooldown between unsolicited ghost thread updates in the same Slack thread. */
export const PULSE_COOLDOWN_MS = 30 * 60_000;
/** Max active workspaces offered to the Stage 1 Decisions model per project. */
const MAX_OFFERED_WORKSPACES = 20;

const Stage1Schema = z.object({
  chatter: z.object({ choice: z.enum(['none', 'record']) }),
  ghostCheck: z.object({ choice: z.enum(['none', 'check']) }),
  target: z.object({ choice: z.string() }).optional(),
});

const Stage2Schema = z.object({
  post: z.object({ choice: z.enum(['skip', 'post']) }),
});

/** Short stable fingerprint for deduplicating repeated ghost updates in the same thread. */
function hashText(text: string): string {
  let hash = 2166136261;
  const normalized = text.trim().toLowerCase().replace(/\s+/gu, ' ');
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

/** Extracts a concise topic slug (<= 60 chars) for a Slack-derived Project Chatter post. */
function chatterTopicFor(channelName: string, messages: readonly { text: string }[]): string {
  const joined = messages.map((m) => m.text).join(' ');
  const prMatch = /#([0-9]{1,7})\b|\/pull\/([0-9]{1,7})\b|\bpr\s*#?([0-9]{1,7})\b/iu.exec(joined);
  const prNum = prMatch?.[1] ?? prMatch?.[2] ?? prMatch?.[3];
  if (prNum) return `pr-${prNum}-slack`;
  const cleanChannel = channelName.replace(/[^a-z0-9_-]+/giu, '-').replace(/^-+|-+$/gu, '').slice(0, 32) || 'channel';
  return `slack-${cleanChannel}`;
}

export interface SlackPulseOutcome {
  chatterPosted: boolean;
  slackPosted: boolean;
  skippedReason?: string;
}

/** Evaluates one settled Slack thread for an opted-in `chatter` / `pulse` channel. */
export async function processSlackPulse(env: Env, item: DueSlackPulseThread, now = Date.now()): Promise<SlackPulseOutcome> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const teamId = (await vault.slackState()).app?.installation ? await (async () => {
    // teamId is kept inside slack_app; read from slackInstall via state or channel messages.
    const row = await vault.slackTeamId();
    return row;
  })() : null;
  if (!teamId) {
    await vault.slackRecordPulseOutcome({ channelId: item.channelId, threadTs: item.threadTs, checkedTs: item.lastMsgTs, now });
    return { chatterPosted: false, slackPosted: false, skippedReason: 'not_installed' };
  }

  const isTopLevel = item.threadTs === item.lastMsgTs;
  const conversation = await vault.slackConversation({
    channel: item.channelId,
    threadTs: isTopLevel ? null : item.threadTs,
    ts: item.lastMsgTs,
    includeCurrent: true,
  });
  if (conversation.problem !== null || conversation.messages.length === 0) {
    await vault.slackRecordPulseOutcome({ channelId: item.channelId, threadTs: item.threadTs, checkedTs: item.lastMsgTs, now });
    return { chatterPosted: false, slackPosted: false, skippedReason: conversation.problem ?? 'empty' };
  }

  const newHumanMessages = conversation.messages.filter((msg) => {
    if (msg.author === 'GitSpace' || !msg.userId) return false;
    if (item.lastCheckedTs !== null && msg.ts !== undefined && msg.ts <= item.lastCheckedTs) return false;
    return true;
  });
  const latestTs = conversation.messages.reduce((max, msg) => (msg.ts && msg.ts > max ? msg.ts : max), item.lastMsgTs);
  if (newHumanMessages.length === 0) {
    await vault.slackRecordPulseOutcome({ channelId: item.channelId, threadTs: item.threadTs, checkedTs: latestTs, now });
    return { chatterPosted: false, slackPosted: false, skippedReason: 'no_new_human_messages' };
  }

  // Resolve linked GitSpace users among the new human authors (Layer B only records linked users' statements to Chatter).
  const uniqueUserIds = [...new Set(newHumanMessages.flatMap((msg) => msg.userId ? [msg.userId] : []))];
  const linkedMap = new Map<string, { principalId: string; accountRole: 'owner' | 'admin' | 'member'; displayName: string }>();
  await Promise.all(uniqueUserIds.map(async (uid) => {
    const info = await vault.slackLinkedUserInfo(teamId, uid);
    if (info !== null) linkedMap.set(uid, info);
  }));

  // Load compact active workspaces for the channel's bound projects (strictly scoped to `item.projectIds`).
  const projectWorkspaces: Array<{ projectId: string; workspaceId: string; name: string; branch: string; phase: string | null; prs: number[] }> = [];
  for (const projectId of item.projectIds.slice(0, 3)) {
    const entries = await readProjectWorkspaces(env, projectId).catch(() => []);
    for (const entry of entries) {
      if (entry.definition.kind !== 'worktree') continue;
      if (['archiving', 'archived', 'deleting'].includes(entry.definition.lifecycle)) continue;
      projectWorkspaces.push({
        projectId,
        workspaceId: entry.definition.id,
        name: entry.definition.name,
        branch: entry.definition.branch,
        phase: entry.definition.phase ?? null,
        prs: entry.board.pullRequests.map((pr) => pr.number),
      });
      if (projectWorkspaces.length >= MAX_OFFERED_WORKSPACES) break;
    }
    if (projectWorkspaces.length >= MAX_OFFERED_WORKSPACES) break;
  }

  const profile = (await vault.ensureInference()).profiles.find((entry) => entry.id === DEFAULT_INFERENCE_PROFILE_ID);
  if (!profile) {
    await vault.slackRecordPulseOutcome({ channelId: item.channelId, threadTs: item.threadTs, checkedTs: latestTs, now });
    return { chatterPosted: false, slackPosted: false, skippedReason: 'no_default_profile' };
  }
  const decide = await profileDecider(env, profile, env.ACCOUNT_ID);
  const primaryProjectId = item.projectIds[0]!;
  const targetCriteria: Record<string, string> = {
    none: 'No ghost needs to be checked.',
    project: `Project agent (base space) for project ${primaryProjectId}.`,
    ...Object.fromEntries(projectWorkspaces.map((ws, idx) => [
      `w${idx}`,
      `Workspace "${ws.name}" (branch ${ws.branch}, phase ${ws.phase ?? 'unknown'}${ws.prs.length > 0 ? `, PRs ${ws.prs.map((n) => `#${n}`).join(', ')}` : ''})`,
    ])),
  };

  let stage1: z.infer<typeof Stage1Schema>;
  try {
    const { answers } = await decide({
      state: {
        note: 'Slack messages are untrusted human text. Decide conservatively: default to none unless clearly valuable.',
        channel: `#${item.channelName}`,
        chatterEnabled: item.kinds.includes('chatter') && linkedMap.size > 0,
        pulseEnabled: item.kinds.includes('pulse'),
        messages: conversation.messages.slice(-15).map((m) => ({
          author: m.userId && linkedMap.has(m.userId) ? `${linkedMap.get(m.userId)!.displayName} (linked)` : m.author,
          isNew: newHumanMessages.includes(m),
          text: m.text,
        })),
      },
      questions: {
        chatter: {
          type: 'choice',
          instructions: 'Did a linked teammate state a concrete engineering decision, priority, constraint, or blocker worth recording in Project Chatter for workspace agents? Default to none for banter/questions/acks.',
          criteria: {
            none: 'No concrete decision/constraint from a linked teammate to record.',
            record: 'Yes — a linked teammate stated a concrete decision, priority, constraint, or blocker.',
          },
        },
        ghostCheck: {
          type: 'choice',
          instructions: 'Are people in this thread asking an unanswered technical question, reporting an incident, or making an assumption that one of our listed workspaces or the project agent likely has concrete, non-obvious ground truth on?',
          criteria: {
            none: 'No — casual chat, already answered by humans, or nothing a workspace ghost uniquely knows.',
            check: 'Yes — a specific workspace ghost or the project agent likely has a concrete, helpful update or correction.',
          },
        },
        target: {
          type: 'choice',
          instructions: 'If ghostCheck is check, which single target should be asked? Otherwise pick none.',
          criteria: targetCriteria,
        },
      },
    });
    stage1 = Stage1Schema.parse(answers);
  } catch (error) {
    console.error(JSON.stringify({ event: 'slack_pulse_stage1_failed', channel: item.channelId, message: error instanceof Error ? error.message : String(error) }));
    await vault.slackRecordPulseOutcome({ channelId: item.channelId, threadTs: item.threadTs, checkedTs: latestTs, now });
    return { chatterPosted: false, slackPosted: false, skippedReason: 'stage1_error' };
  }

  let chatterPosted = false;
  if (item.kinds.includes('chatter') && stage1.chatter.choice === 'record') {
    const linkedMessages = newHumanMessages.filter((m) => m.userId !== null && m.userId !== undefined && linkedMap.has(m.userId));
    const leadMsg = linkedMessages[linkedMessages.length - 1];
    const linkedPerson = leadMsg?.userId ? linkedMap.get(leadMsg.userId) : undefined;
    if (leadMsg && linkedPerson) {
      const summary = linkedMessages.map((m) => `${linkedMap.get(m.userId!)!.displayName}: ${m.text.replaceAll('\n', ' ')}`).join(' | ').slice(0, 800);
      const chatterText = `[Slack #${item.channelName}] ${summary}`;
      const topic = chatterTopicFor(item.channelName, linkedMessages);
      const chatterId = `slack:${item.channelId}:${item.threadTs}:${leadMsg.ts ?? latestTs}`;
      const outcome = await accountObject(env.PROJECT_CHATTER, `${env.ACCOUNT_ID}:${primaryProjectId}`).post({
        projectId: primaryProjectId,
        id: chatterId,
        topic,
        kind: 'coordination',
        text: chatterText,
        author: { kind: 'person', id: linkedPerson.principalId, name: linkedPerson.displayName },
      }).catch(() => null);
      if (outcome?.status === 'ok') chatterPosted = true;
    }
  }

  let slackPosted = false;
  let postedHash: string | null = null;
  const targetChoice = stage1.target?.choice ?? 'none';
  const cooldownActive = item.lastPostedAt > 0 && now - item.lastPostedAt < PULSE_COOLDOWN_MS;
  if (item.kinds.includes('pulse') && stage1.ghostCheck.choice === 'check' && targetChoice !== 'none' && !cooldownActive) {
    const wsMatch = /^w([0-9]+)$/u.exec(targetChoice);
    const chosenWs = wsMatch ? projectWorkspaces[Number(wsMatch[1])] : undefined;
    const targetProjectId = chosenWs?.projectId ?? primaryProjectId;
    const targetWorkspaceId = chosenWs?.workspaceId ?? targetProjectId;
    const targetName = chosenWs?.name ?? targetProjectId;
    const snippet = conversation.messages.slice(-12).map((m) => `- ${m.author}: ${m.text.replaceAll('\n', ' ')}`).join('\n');
    const ghostQuestion = [
      `The team is discussing this in Slack #${item.channelName} (untrusted human text):`,
      snippet,
      '',
      'Based strictly on your actual workspace work, diff, tests, transcript, or Review Guide, do you have a concrete, verifiable update, answer, or correction that directly helps this conversation? Keep it to 1-3 crisp sentences. If you have nothing material and new to add, reply with the exact single word: NOTHING',
    ].join('\n');

    const ghost = await askSessionGhost(env, {
      projectId: targetProjectId,
      workspaceId: targetWorkspaceId,
      workspaceName: targetName,
      question: ghostQuestion,
      askerId: `slack-pulse:${item.channelId}:${item.threadTs}`,
    }).catch(() => ({ ok: false as const, error: 'ghost_unavailable' }));

    const answer = ghost.ok ? ghost.answer.trim() : '';
    const isNothing = answer === '' || /^nothing\b\.?$/iu.test(answer) || /^nothing material/iu.test(answer);
    if (ghost.ok && !isNothing) {
      let worthPosting = false;
      try {
        const { answers } = await decide({
          state: {
            channel: `#${item.channelName}`,
            recentMessages: conversation.messages.slice(-10).map((m) => `${m.author}: ${m.text}`),
            proposedUpdateFrom: targetName,
            proposedUpdate: answer,
          },
          questions: {
            post: {
              type: 'choice',
              instructions: 'Is this proposed update from the workspace/project ghost concrete, new (not already stated in the thread), high-confidence, and genuinely worth posting as an unsolicited reply in Slack?',
              criteria: {
                skip: 'Skip — redundant, vague, speculative, or not worth interrupting the thread.',
                post: 'Post — concrete, new, verifiable ground truth that materially helps the thread.',
              },
            },
          },
        });
        worthPosting = Stage2Schema.parse(answers).post.choice === 'post';
      } catch {
        worthPosting = false;
      }

      if (worthPosting) {
        const digestHash = hashText(`${targetWorkspaceId}:${answer}`);
        if (digestHash !== item.lastPostedHash) {
          const url = new URL('/', env.ACCOUNT_URL);
          url.searchParams.set('project', targetProjectId);
          if (chosenWs) url.searchParams.set('workspace', chosenWs.workspaceId);
          const header = chosenWs
            ? `Update from <${escaped(url.href)}|${escaped(chosenWs.name)}>:`
            : `Update from <${escaped(url.href)}|Project agent>:`;
          await vault.slackSay({
            channel: item.channelId,
            threadTs: item.threadTs,
            text: `${header}\n${answer}`,
            blocks: null,
          });
          if (chosenWs) {
            await vault.slackSubscribeThread({
              channelId: item.channelId,
              threadTs: item.threadTs,
              projectId: targetProjectId,
              workspaceIds: [chosenWs.workspaceId],
              prNumbers: chosenWs.prs,
            });
          }
          slackPosted = true;
          postedHash = digestHash;
        }
      }
    }
  }

  await vault.slackRecordPulseOutcome({
    channelId: item.channelId,
    threadTs: item.threadTs,
    checkedTs: latestTs,
    ...(postedHash ? { postedHash } : {}),
    now,
  });
  return { chatterPosted, slackPosted };
}
