import { accountObject } from './account-objects.js';
import type { CloudWorkspaceDefinition } from '@gitspace/protocol';
import type { BoardPullRequest, WorkspaceBoardRow, WorkspaceJournalLine } from '@gitspace/protocol-runtime';
import { askedItem, emptyRelations, questionHead, stackTree, type WorkspaceRelations } from '@gitspace/protocol-workspace';

/** Whether a workspace is on a board or in an answer: a branch workspace that is not archived or being deleted. */
export function openWorktree(workspace: Pick<CloudWorkspaceDefinition, 'kind' | 'lifecycle'>): boolean {
  return workspace.kind === 'worktree' && !['archiving', 'archived', 'deleting'].includes(workspace.lifecycle);
}

/** A project's pull requests by the workspace each is linked to, newest link first, with their state as last read from
 * GitHub: the project's stored links, no request to GitHub. */
export async function projectPullRequests(env: Env, projectId: string): Promise<Map<string, BoardPullRequest[]>> {
  const byWorkspace = new Map<string, BoardPullRequest[]>();
  for (const link of await accountObject(env.PROJECT_AUTOMATIONS, `${env.ACCOUNT_ID}:${projectId}`).pullRequestLinks(projectId)) {
    const pulls = byWorkspace.get(link.workspaceId) ?? [];
    pulls.push({ number: link.number, ...(link.repository === undefined ? {} : { repository: link.repository }), state: link.state?.state ?? null, checks: link.state?.checks ?? null });
    byWorkspace.set(link.workspaceId, pulls);
  }
  return byWorkspace;
}

/** The project's workspaces with their board rows and relations, from five stored sources read once each: the project's
 * definitions and relations, the account's status rows (each with its main agent's latest message) and journal rows,
 * and the project's pull-request links. No workspace object is read or woken. A failed read of definitions, relations
 * or statuses fails the whole call with its reason; journal entries and pull-request numbers are only extra, so a failed
 * read of either (an object still on an earlier release) leaves them out and is logged. In the sidebar's order: stack by
 * stack, each workspace stacked on nothing followed by its stack depth-first (`stackTree` over the open workspaces,
 * listed by kind and name), then the archived and deleting ones. */
export async function readProjectWorkspaces(env: Env, projectId: string): Promise<Array<{ definition: CloudWorkspaceDefinition; board: WorkspaceBoardRow; relations: WorkspaceRelations }>> {
  const index = accountObject(env.USER_PROJECTS, env.ACCOUNT_ID);
  const authority = accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`);
  const optional = <T>(source: string, fallback: T) => (error: unknown): T => {
    console.warn(JSON.stringify({ event: 'workspace_board_source_failed', projectId, source, error: error instanceof Error ? error.message : String(error) }));
    return fallback;
  };
  const [definitions, relations, statuses, journals, pullRequests] = await Promise.all([
    authority.listWorkspaces(),
    authority.listWorkspaceRelations(),
    index.projectWorkspaceStatuses(projectId),
    index.projectWorkspaceJournals(projectId).catch(optional<Record<string, WorkspaceJournalLine[]>>('journals', {})),
    projectPullRequests(env, projectId).catch(optional('pull requests', new Map<string, BoardPullRequest[]>())),
  ]);
  const entries = definitions.map(definition => {
    const stored = statuses[definition.id];
    const asked = stored ? askedItem(stored.waiting) : null;
    const related = relations[definition.id] ?? emptyRelations();
    return { definition, relations: related, id: definition.id, name: definition.name, phase: definition.phase ?? null, stackedOn: related.stackedOn, board: {
      workspaceId: definition.id, name: definition.name, phase: definition.phase ?? null, lifecycle: definition.lifecycle,
      status: stored?.status ?? null, waitingOn: asked && questionHead(asked), since: stored?.since ?? null,
      pullRequests: pullRequests.get(definition.id) ?? [],
      lastReply: stored?.lastReply ?? null, lastReplySource: stored?.lastReplySource ?? null, journal: journals[definition.id] ?? [],
    } };
  });
  const open = entries.filter(entry => entry.definition.lifecycle !== 'archived' && entry.definition.lifecycle !== 'deleting');
  return [...stackTree(open).map(({ item }) => item), ...entries.filter(entry => !open.includes(entry))]
    .map(({ definition, board, relations: related }) => ({ definition, board, relations: related }));
}
