// What a question to the GitSpace assistant is about (map §4a): a workspace or project the question names exactly, else
// the ones offered to the team's Decisions service, in the order the asker most likely means, else the thread's stored
// subject, else the channel's project (K1). Names are compared by their words: case, spaces, hyphens, underscores and
// other punctuation do not count.
import type { AccountDirectorySnapshot, WorkspaceStatusRow } from '@gitspace/protocol/account-directory';
import { z } from 'zod';

/** What a thread or an answer is about: one workspace or one project. */
export const AssistantSubjectSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('workspace'), id: z.string().min(1) }),
  z.object({ kind: z.literal('project'), id: z.string().min(1) }),
]);
export type AssistantSubject = z.infer<typeof AssistantSubjectSchema>;

/** Workspaces and projects offered by name to the Decisions service. */
const OFFERED_WORKSPACES = 40;
const OFFERED_PROJECTS = 20;

type Project = AccountDirectorySnapshot['projects'][number];
type Workspace = AccountDirectorySnapshot['workspaces'][number];

/** The asker's live projects and workspaces, their status rows, who they are, and what the thread and channel say. */
export interface SubjectContext {
  projects: readonly Project[];
  workspaces: readonly Workspace[];
  rows: readonly WorkspaceStatusRow[];
  principalId: string;
  /** The thread's stored subject, when it is still one the asker sees. */
  thread: AssistantSubject | null;
  /** The one project the channel posts, if it posts exactly one. */
  channelProject: string | null;
}

/** A name matched in a question: the subject, and whether the question is nothing but that name. Several workspaces
 * or projects of one name that the thread, the channel and holding could not tell apart are `several`. */
export type ExactMatch =
  | { kind: 'one'; subject: AssistantSubject; bare: boolean }
  | { kind: 'several'; workspaces: readonly Workspace[]; projects: readonly Project[] }
  | { kind: 'none' };

const words = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '');

/** Where `name`'s words appear in a row in `question`'s words. */
function named(question: readonly string[], name: readonly string[]): boolean {
  if (name.length === 0 || name.length > question.length) return false;
  for (let start = 0; start + name.length <= question.length; start++) {
    if (name.every((word, index) => question[start + index] === word)) return true;
  }
  return false;
}

/** The entries the question names with the most words, so "slot-holds" beats "slot". */
function longest<T extends { name: string }>(question: readonly string[], entries: readonly T[]): T[] {
  const found = entries.filter((entry) => named(question, words(entry.name)));
  const most = Math.max(0, ...found.map((entry) => words(entry.name).length));
  return found.filter((entry) => words(entry.name).length === most);
}

/** The project a subject is in. */
export function subjectProject(context: SubjectContext, subject: AssistantSubject | null): string | null {
  if (subject === null) return null;
  return subject.kind === 'project' ? subject.id : context.workspaces.find((workspace) => workspace.id === subject.id)?.projectId ?? null;
}

/** Whether the asker holds the workspace's handle. */
function held(context: SubjectContext, workspaceId: string): boolean {
  return context.rows.some((row) => row.workspaceId === workspaceId && row.holders?.includes(context.principalId) === true);
}

/** The workspace or project `question` names, matched against every name the asker sees. A name several workspaces
 * share is narrowed to the thread's project, then the channel's project, then the ones the asker holds. */
export function exactSubject(question: string, context: SubjectContext): ExactMatch {
  const asked = words(question);
  const projects = longest(asked, context.projects);
  let workspaces = longest(asked, context.workspaces);
  const only = projects.length === 1 ? projects[0] : undefined;
  if (only !== undefined && workspaces.some((workspace) => workspace.projectId === only.id)) workspaces = workspaces.filter((workspace) => workspace.projectId === only.id);
  const threadProject = subjectProject(context, context.thread);
  for (const keep of [
    (workspace: Workspace) => workspace.projectId === threadProject,
    (workspace: Workspace) => workspace.projectId === context.channelProject,
    (workspace: Workspace) => held(context, workspace.id),
  ]) {
    if (workspaces.length <= 1) break;
    const kept = workspaces.filter(keep);
    if (kept.length > 0) workspaces = kept;
  }
  const bare = (name: string) => words(name).join(' ') === asked.join(' ');
  const workspace = workspaces.length === 1 ? workspaces[0] : undefined;
  if (workspace !== undefined) return { kind: 'one', subject: { kind: 'workspace', id: workspace.id }, bare: bare(workspace.name) };
  if (workspaces.length > 1) return { kind: 'several', workspaces, projects };
  if (only !== undefined) return { kind: 'one', subject: { kind: 'project', id: only.id }, bare: bare(only.name) };
  if (projects.length > 1) return { kind: 'several', workspaces: [], projects };
  return { kind: 'none' };
}

/** The workspaces and projects offered to the Decisions service: the matched candidates and the thread's subject
 * first, then the workspaces the asker holds, then the most recently active, then the rest, up to 40 and 20. */
export function offered(context: SubjectContext, match: ExactMatch): { workspaces: Workspace[]; projects: Project[] } {
  const since = new Map(context.rows.map((row) => [row.workspaceId, row.since === null ? 0 : Date.parse(row.since)]));
  const ordered = context.workspaces.map((workspace, index) => ({ workspace, index, held: held(context, workspace.id), since: since.get(workspace.id) ?? 0 }))
    .sort((left, right) => Number(right.held) - Number(left.held) || right.since - left.since || left.index - right.index)
    .map((entry) => entry.workspace);
  const several = match.kind === 'several' ? match : { workspaces: [], projects: [] };
  const threadWorkspace = context.thread?.kind === 'workspace' ? context.workspaces.filter((workspace) => workspace.id === context.thread?.id) : [];
  const threadProject = subjectProject(context, context.thread);
  const firstProjects = context.projects.filter((project) => project.id === threadProject || project.id === context.channelProject);
  return {
    workspaces: [...new Set([...several.workspaces, ...threadWorkspace, ...ordered])].slice(0, OFFERED_WORKSPACES),
    projects: [...new Set([...several.projects, ...firstProjects, ...context.projects])].slice(0, OFFERED_PROJECTS),
  };
}

/** What a question that names nothing is about: the thread's subject, else the channel's project. */
export function defaultSubject(context: SubjectContext): AssistantSubject | null {
  return context.thread ?? (context.channelProject === null ? null : { kind: 'project', id: context.channelProject });
}
