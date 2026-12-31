// The assistant's fixed answers (map §4a): what is waiting on the asker, one workspace, one project, or an overview,
// each written here from GitSpace's records, in Slack's mrkdwn or in Markdown over MCP. No model writes any of it.
import type { AccountDirectorySnapshot, WorkspaceStatusRow } from '@gitspace/protocol/account-directory';
import type { NeedsYouItem } from '@gitspace/protocol/rpc-contract';
import { WORKSPACE_STATE_TEXT, workspaceState } from '@gitspace/protocol-runtime/workspace-board';
import { askedItem, emptyWaiting, PHASE_LABEL, questionHead, type WaitingItem } from '@gitspace/protocol-workspace';
import type { AssistantSubject } from './assistant-subject.js';
import type { BoardEntry } from './board-rows.js';
import { escaped } from './slack-app.js';

/** Lines one answer lists before saying how many more there are. */
const ANSWER_LINES = 10;
const TITLE_CHARACTERS = 120;
/** Finished agents an answer names, and workspaces of each project an overview does, before saying how many more. */
const TURNS_NAMED = 5;
const OVERVIEW_WORKSPACES = 3;

/** How an answer is written on its surface: names as text, names in bold, links, a workspace's name, what starts a list's
 * item, and what sets a line apart from the one or the list above it. */
export interface AnswerFormat {
  text(value: string): string; bold(value: string): string; link(url: string, label: string): string;
  workspace(projectId: string, workspaceId: string, name: string): string;
  item: string; apart: string;
}
/** Slack's mrkdwn: `&`, `<` and `>` escaped, `*bold*`, `<url|label>`. */
export const SLACK_FORMAT: AnswerFormat = { text: escaped, bold: (value) => `*${escaped(value)}*`, link: (url, label) => `<${escaped(url)}|${escaped(label)}>`, workspace: (_project, _workspace, name) => escaped(name), item: '• ', apart: '\n' };
/** Markdown, for an MCP client. */
export const MARKDOWN_FORMAT: AnswerFormat = { text: (value) => value, bold: (value) => `**${value}**`, link: (url, label) => `[${label}](${url})`, workspace: (_project, _workspace, name) => name, item: '• ', apart: '\n' };
/** Markdown as GitSpace draws it in a person's chat: real lists, names that keep their asterisks and brackets, and each
 * workspace a link that opens it. */
export function chatFormat(accountUrl: string): AnswerFormat {
  const text = (value: string) => value.replace(/[\\`*_[\]<>#|~]/gu, '\\$&');
  const link = (url: string, label: string) => `[${text(label)}](${url})`;
  return {
    text, link, bold: (value) => `**${text(value)}**`, item: '- ', apart: '\n\n',
    workspace(projectId, workspaceId, name) {
      const url = new URL('/', accountUrl);
      url.search = new URLSearchParams({ project: projectId, workspace: workspaceId }).toString();
      return link(url.href, name);
    },
  };
}

const ITEM_LABEL: Readonly<Record<WaitingItem['kind'], string>> = {
  ask: 'question', plan: 'plan to review', approval: 'approval', 'lifecycle-approval': 'scripts to approve', takeover: 'takeover',
  'secure-input': 'value to enter', 'mcp-elicitation': 'MCP request', script: 'script to approve', failed: 'failed', 'setup-failed': 'setup failed', conflict: 'conflict',
};

/** One open item addressed to the asker, in a live project. */
export interface Waiting { row: WorkspaceStatusRow; item: WaitingItem }

/** The sentences of one answer, from the asker's directory, status rows, addressed items, Needs-you rows and Board,
 * written in `format`. */
export class FixedAnswer {
  constructor(
    private readonly format: AnswerFormat,
    private readonly directory: AccountDirectorySnapshot,
    private readonly projectNames: ReadonlyMap<string, string>,
    private readonly workspaces: AccountDirectorySnapshot['workspaces'],
    private readonly rows: readonly WorkspaceStatusRow[],
    private readonly items: readonly Waiting[],
    private readonly needs: readonly NeedsYouItem[],
    private readonly board: readonly BoardEntry[],
  ) {}

  /** Everything waiting on the asker: their open items, their Needs-you rows, then the agents that finished. */
  waiting(): string {
    const { text, bold, item: start } = this.format;
    const lines = [
      ...this.items.map(({ row, item }) => `${start}${this.place(row.projectId, row.workspaceId)}: ${ITEM_LABEL[item.kind]} “${text(item.title.slice(0, TITLE_CHARACTERS))}”`),
      ...this.needs.map((need) => need.kind === 'automation'
        ? `${start}${bold(this.projectNames.get(need.projectId) ?? 'A project')} · automation “${text(need.automation.name)}” failed`
        : need.kind === 'bot'
          ? `${start}${text(need.bot.name)} is blocked: its sponsor ${text(need.bot.formerSponsor.name)} ${need.bot.reason === 'left' ? 'left the team' : 'lost Admin'}`
          : need.kind === 'api-clients'
            ? `${start}API clients ${text(need.apiClients.clients.map((client) => client.label).join(', '))} are revoked ${need.apiClients.revokesAt.slice(0, 10)}: make a bot for each`
            : `${start}Update GitSpace’s Slack app: paste the new manifest into its settings, then reinstall it from Settings › Slack`),
    ];
    // A finished agent waits as well, as on the Board, but asks nothing: those stand together, after what does.
    const turns = this.board.filter(({ needsYou, state }) => needsYou && state === 'person_turn'), more = turns.length - TURNS_NAMED;
    const turn = turns.length === 0 ? [] : [`${turns.length === 1 ? 'An agent' : `${turns.length} agents`} finished, so it is your turn: ${turns.slice(0, TURNS_NAMED).map(({ project, workspace }) => this.place(project.id, workspace.id)).join(', ')}${more > 0 ? ` and ${more} more` : ''}.`];
    const asked = lines.length === 0 ? [] : [`Waiting on you:\n${this.capped(lines)}`];
    return asked.length + turn.length === 0 ? 'Nothing is waiting on you in GitSpace.' : [...asked, ...turn].join(this.format.apart);
  }

  /** How one workspace or project is going. */
  subject(subject: AssistantSubject): string {
    return subject.kind === 'workspace' ? this.workspace(subject.id) : this.project(subject.id);
  }

  /** One workspace: its phase, what its agents are doing, how many items wait on the asker, and its last message. */
  private workspace(workspaceId: string): string {
    const row = this.rows.find((candidate) => candidate.workspaceId === workspaceId);
    const preview = row?.preview ? `${this.format.apart}Last message: “${this.format.text(row.preview)}”` : '';
    return `${this.line(workspaceId)}${preview}`;
  }

  /** One project's live workspaces, those that need the asker first. */
  private project(projectId: string): string {
    const lines = this.ranked(projectId).map(({ workspace }) => `${this.format.item}${this.line(workspace.id)}`);
    return lines.length === 0 ? `${this.format.bold(this.projectNames.get(projectId) ?? '')} has no workspaces.` : this.capped(lines);
  }

  /** Every live project the asker sees: its workspaces, or how many it has and the ones that matter most. */
  overview(): string {
    const lines = [...this.projectNames].map(([projectId, name]) => {
      const all = this.ranked(projectId), more = all.length - OVERVIEW_WORKSPACES;
      const named = all.slice(0, OVERVIEW_WORKSPACES).map(({ workspace }) => `${this.format.workspace(projectId, workspace.id, workspace.name)} (${this.state(workspace.id)})`).join(', ');
      const counts = `${all.length} workspaces, ${all.filter(({ needsYou }) => needsYou).length} need you, ${all.filter(({ state }) => state === 'working').length} working: `;
      return `${this.format.item}${this.format.bold(name)}: ${all.length === 0 ? 'no workspaces' : more > 0 ? `${counts}${named} and ${more} more` : named}`;
    });
    return lines.length === 0 ? 'You see no projects in GitSpace yet.' : `Your projects:\n${this.capped(lines)}`;
  }

  /** The open workspaces of a project: those that need the asker, then those at work, then the others. */
  private ranked(projectId: string): BoardEntry[] {
    const rank = ({ needsYou, state }: BoardEntry) => needsYou ? 2 : state === 'working' ? 1 : 0;
    return this.board.filter(({ project }) => project.id === projectId).sort((left, right) => rank(right) - rank(left));
  }

  /** "*Crumb* · slot-holds: Work, working · 1 waiting on you". */
  private line(workspaceId: string): string {
    const workspace = this.workspaces.find((candidate) => candidate.id === workspaceId);
    const waiting = this.items.filter((entry) => entry.row.workspaceId === workspaceId).length;
    return `${this.place(workspace?.projectId ?? '', workspaceId)}: ${this.state(workspaceId)}${waiting === 0 ? '' : ` · ${waiting} waiting on you`}`;
  }

  /** A workspace's phase and its state (`workspaceState`). */
  private state(workspaceId: string): string {
    const phase = this.workspaces.find((candidate) => candidate.id === workspaceId)?.phase ?? null;
    const row = this.rows.find((candidate) => candidate.workspaceId === workspaceId);
    const asked = askedItem(row?.waiting ?? emptyWaiting);
    return `${phase === null ? 'no phase' : PHASE_LABEL[phase]}, ${WORKSPACE_STATE_TEXT[workspaceState(row?.status ?? null, asked && questionHead(asked).kind)]}`;
  }

  /** "*Crumb* · slot-holds"; a project's own workspace is the project alone. */
  private place(projectId: string, workspaceId: string): string {
    const name = this.directory.workspaces.find((workspace) => workspace.id === workspaceId);
    const project = this.format.bold(this.projectNames.get(projectId) ?? 'A project');
    return name === undefined || name.kind === 'base' ? project : `${project} · ${this.format.workspace(projectId, workspaceId, name.name)}`;
  }

  /** At most ANSWER_LINES lines, then how many more there are. */
  private capped(lines: readonly string[]): string {
    const shown = lines.slice(0, ANSWER_LINES).join('\n');
    return lines.length > ANSWER_LINES ? `${shown}${this.format.apart}…and ${lines.length - ANSWER_LINES} more in GitSpace` : shown;
  }
}
