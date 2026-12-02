// The assistant's fixed answers (map §4a): what is waiting on the asker, one workspace, one project, or an overview,
// each written here from GitSpace's records, in Slack's mrkdwn. No model writes any of it.
import type { AccountDirectorySnapshot, WorkspaceStatusRow } from '@gitspace/protocol/account-directory';
import type { NeedsYouItem } from '@gitspace/protocol/rpc-contract';
import { PHASE_LABEL, type WaitingItem, type WorkspaceStatusColor } from '@gitspace/protocol-workspace';
import type { AssistantSubject } from './assistant-thread.js';
import { escaped } from './slack-app.js';

/** Lines one answer lists before saying how many more there are. */
const ANSWER_LINES = 10;
const TITLE_CHARACTERS = 120;

const ITEM_LABEL: Readonly<Record<WaitingItem['kind'], string>> = {
  ask: 'question', plan: 'plan to review', approval: 'approval', 'lifecycle-approval': 'scripts to approve', takeover: 'takeover',
  'secure-input': 'value to enter', 'mcp-elicitation': 'MCP request', failed: 'failed', 'setup-failed': 'setup failed', conflict: 'conflict',
};
/** What a workspace's status color says its agents are doing (`WorkspaceStatusSummarySchema`). */
const STATE_LABEL: Readonly<Record<WorkspaceStatusColor, string>> = {
  green: 'working', blue: 'waiting for a person', orange: 'waiting for an approval', red: 'failed', dim: 'idle',
};

/** One open item addressed to the asker, in a live project. */
export interface Waiting { row: WorkspaceStatusRow; item: WaitingItem }

/** The sentences of one answer, from the asker's directory, status rows, addressed items and Needs-you rows. */
export class SlackAnswer {
  constructor(
    private readonly directory: AccountDirectorySnapshot,
    private readonly projectNames: ReadonlyMap<string, string>,
    private readonly workspaces: AccountDirectorySnapshot['workspaces'],
    private readonly rows: readonly WorkspaceStatusRow[],
    private readonly items: readonly Waiting[],
    private readonly needs: readonly NeedsYouItem[],
  ) {}

  /** Everything waiting on the asker: their open items, then their Needs-you rows. */
  waiting(): string {
    const lines = [
      ...this.items.map(({ row, item }) => `• ${this.place(row.projectId, row.workspaceId)}: ${ITEM_LABEL[item.kind]} “${escaped(item.title.slice(0, TITLE_CHARACTERS))}”`),
      ...this.needs.map((need) => need.kind === 'automation'
        ? `• *${escaped(this.projectNames.get(need.projectId) ?? 'A project')}* · automation “${escaped(need.automation.name)}” failed`
        : need.kind === 'bot'
          ? `• ${escaped(need.bot.name)} is blocked: its sponsor ${escaped(need.bot.formerSponsor.name)} ${need.bot.reason === 'left' ? 'left the team' : 'lost Admin'}`
          : `• API clients ${escaped(need.apiClients.clients.map((client) => client.label).join(', '))} are revoked ${need.apiClients.revokesAt.slice(0, 10)}: make a bot for each`),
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
    const preview = row?.preview ? `\nLast message: “${escaped(row.preview)}”` : '';
    return `${this.line(workspaceId)}${preview}`;
  }

  /** One project's live workspaces. */
  private project(projectId: string): string {
    const lines = this.workspaces.filter((workspace) => workspace.projectId === projectId).map((workspace) => `• ${this.line(workspace.id)}`);
    return lines.length === 0 ? `*${escaped(this.projectNames.get(projectId) ?? '')}* has no workspaces.` : capped(lines);
  }

  /** Every live project the asker sees, with its workspaces. */
  overview(): string {
    const lines = [...this.projectNames].map(([projectId, name]) => {
      const workspaces = this.workspaces.filter((workspace) => workspace.projectId === projectId).map((workspace) => `${escaped(workspace.name)} (${this.state(workspace.id)})`);
      return `• *${escaped(name)}*: ${workspaces.length === 0 ? 'no workspaces' : workspaces.join(', ')}`;
    });
    return lines.length === 0 ? 'You see no projects in GitSpace yet.' : `Your projects:\n${capped(lines)}`;
  }

  /** "*Crumb* · slot-holds: Code, working · 1 waiting on you". */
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
    const project = `*${escaped(this.projectNames.get(projectId) ?? 'A project')}*`;
    return name === undefined || name.kind === 'base' ? project : `${project} · ${escaped(name.name)}`;
  }
}

/** At most ANSWER_LINES lines, then how many more there are. */
function capped(lines: readonly string[]): string {
  const shown = lines.slice(0, ANSWER_LINES).join('\n');
  return lines.length > ANSWER_LINES ? `${shown}\n…and ${lines.length - ANSWER_LINES} more in GitSpace` : shown;
}
