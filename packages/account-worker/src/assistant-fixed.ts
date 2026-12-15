// The assistant's fixed answers (map §4a): what is waiting on the asker, one workspace, one project, or an overview,
// each written here from GitSpace's records, in Slack's mrkdwn or in Markdown over MCP. No model writes any of it.
import type { AccountDirectorySnapshot, WorkspaceStatusRow } from '@gitspace/protocol/account-directory';
import type { NeedsYouItem } from '@gitspace/protocol/rpc-contract';
import { PHASE_LABEL, type WaitingItem, type WorkspaceStatusColor } from '@gitspace/protocol-workspace';
import type { AssistantSubject } from './assistant-thread.js';
import { escaped } from './slack-app.js';

/** Lines one answer lists before saying how many more there are. */
const ANSWER_LINES = 10;
const TITLE_CHARACTERS = 120;

/** How an answer is written on its surface: names as text, names in bold, and links. */
export interface AnswerFormat { text(value: string): string; bold(value: string): string; link(url: string, label: string): string }
/** Slack's mrkdwn: `&`, `<` and `>` escaped, `*bold*`, `<url|label>`. */
export const SLACK_FORMAT: AnswerFormat = { text: escaped, bold: (value) => `*${escaped(value)}*`, link: (url, label) => `<${escaped(url)}|${escaped(label)}>` };
/** Markdown, for an MCP client. */
export const MARKDOWN_FORMAT: AnswerFormat = { text: (value) => value, bold: (value) => `**${value}**`, link: (url, label) => `[${label}](${url})` };

const ITEM_LABEL: Readonly<Record<WaitingItem['kind'], string>> = {
  ask: 'question', plan: 'plan to review', approval: 'approval', 'lifecycle-approval': 'scripts to approve', takeover: 'takeover',
  'secure-input': 'value to enter', 'mcp-elicitation': 'MCP request', script: 'script to approve', failed: 'failed', 'setup-failed': 'setup failed', conflict: 'conflict',
};
/** What a workspace's status color says its agents are doing (`WorkspaceStatusSummarySchema`). */
const STATE_LABEL: Readonly<Record<WorkspaceStatusColor, string>> = {
  green: 'working', blue: 'waiting for a person', orange: 'waiting for an approval', red: 'failed', dim: 'idle',
};

/** One open item addressed to the asker, in a live project. */
export interface Waiting { row: WorkspaceStatusRow; item: WaitingItem }

/** The sentences of one answer, from the asker's directory, status rows, addressed items and Needs-you rows, written in
 * `format`. */
export class FixedAnswer {
  constructor(
    private readonly format: AnswerFormat,
    private readonly directory: AccountDirectorySnapshot,
    private readonly projectNames: ReadonlyMap<string, string>,
    private readonly workspaces: AccountDirectorySnapshot['workspaces'],
    private readonly rows: readonly WorkspaceStatusRow[],
    private readonly items: readonly Waiting[],
    private readonly needs: readonly NeedsYouItem[],
  ) {}

  /** Everything waiting on the asker: their open items, then their Needs-you rows. */
  waiting(): string {
    const { text, bold } = this.format;
    const lines = [
      ...this.items.map(({ row, item }) => `• ${this.place(row.projectId, row.workspaceId)}: ${ITEM_LABEL[item.kind]} “${text(item.title.slice(0, TITLE_CHARACTERS))}”`),
      ...this.needs.map((need) => need.kind === 'automation'
        ? `• ${bold(this.projectNames.get(need.projectId) ?? 'A project')} · automation “${text(need.automation.name)}” failed`
        : need.kind === 'bot'
          ? `• ${text(need.bot.name)} is blocked: its sponsor ${text(need.bot.formerSponsor.name)} ${need.bot.reason === 'left' ? 'left the team' : 'lost Admin'}`
          : need.kind === 'api-clients'
            ? `• API clients ${text(need.apiClients.clients.map((client) => client.label).join(', '))} are revoked ${need.apiClients.revokesAt.slice(0, 10)}: make a bot for each`
            : '• Update GitSpace’s Slack app: paste the new manifest into its settings, then reinstall it from Settings › Plugins'),
    ];
    return lines.length === 0 ? 'Nothing is waiting on you in GitSpace.' : `Waiting on you:\n${capped(lines)}`;
  }

  /** How one workspace or project is going. */
  subject(subject: AssistantSubject): string {
    return subject.kind === 'workspace' ? this.workspace(subject.id) : this.project(subject.id);
  }

  /** One workspace: its phase, what its agents are doing, how many items wait on the asker, and its last message. */
  private workspace(workspaceId: string): string {
    const row = this.rows.find((candidate) => candidate.workspaceId === workspaceId);
    const preview = row?.preview ? `\nLast message: “${this.format.text(row.preview)}”` : '';
    return `${this.line(workspaceId)}${preview}`;
  }

  /** One project's live workspaces. */
  private project(projectId: string): string {
    const lines = this.workspaces.filter((workspace) => workspace.projectId === projectId).map((workspace) => `• ${this.line(workspace.id)}`);
    return lines.length === 0 ? `${this.format.bold(this.projectNames.get(projectId) ?? '')} has no workspaces.` : capped(lines);
  }

  /** Every live project the asker sees, with its workspaces. */
  overview(): string {
    const lines = [...this.projectNames].map(([projectId, name]) => {
      const workspaces = this.workspaces.filter((workspace) => workspace.projectId === projectId).map((workspace) => `${this.format.text(workspace.name)} (${this.state(workspace.id)})`);
      return `• ${this.format.bold(name)}: ${workspaces.length === 0 ? 'no workspaces' : workspaces.join(', ')}`;
    });
    return lines.length === 0 ? 'You see no projects in GitSpace yet.' : `Your projects:\n${capped(lines)}`;
  }

  /** "*Crumb* · slot-holds: Work, working · 1 waiting on you". */
  private line(workspaceId: string): string {
    const workspace = this.workspaces.find((candidate) => candidate.id === workspaceId);
    const waiting = this.items.filter((entry) => entry.row.workspaceId === workspaceId).length;
    return `${this.place(workspace?.projectId ?? '', workspaceId)}: ${this.state(workspaceId)}${waiting === 0 ? '' : ` · ${waiting} waiting on you`}`;
  }

  /** A workspace's phase and what its agents are doing. */
  private state(workspaceId: string): string {
    const phase = this.workspaces.find((candidate) => candidate.id === workspaceId)?.phase ?? null;
    const color = this.rows.find((row) => row.workspaceId === workspaceId)?.status.primaryColor ?? 'dim';
    return `${phase === null ? 'no phase' : PHASE_LABEL[phase]}, ${STATE_LABEL[color]}`;
  }

  /** "*Crumb* · slot-holds"; a project's own workspace is the project alone. */
  private place(projectId: string, workspaceId: string): string {
    const name = this.directory.workspaces.find((workspace) => workspace.id === workspaceId);
    const project = this.format.bold(this.projectNames.get(projectId) ?? 'A project');
    return name === undefined || name.kind === 'base' ? project : `${project} · ${this.format.text(name.name)}`;
  }
}

/** At most ANSWER_LINES lines, then how many more there are. */
function capped(lines: readonly string[]): string {
  const shown = lines.slice(0, ANSWER_LINES).join('\n');
  return lines.length > ANSWER_LINES ? `${shown}\n…and ${lines.length - ANSWER_LINES} more in GitSpace` : shown;
}
