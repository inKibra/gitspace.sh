import { projectRepositories, type CloudProjectSummary } from '@gitspace/protocol';
import { githubRepositoryOf } from '@gitspace/protocol/github';
import type { RepositoryChangePreview, WaitingRepositoryChange } from '@gitspace/protocol/people-contract';
import { whyAccount } from '@gitspace/protocol/teams';
import { accountObject } from './account-objects.js';

/**
 * By which repositories people may join a project with GitHub, the GitHub App object's half. Whoever runs a repository on
 * GitHub says who can use it, now and later. So where an organization's members can join, a repository of that organization
 * lets nobody into a project before an Owner or Admin accepted it for that project, by GitHub's number of it
 * (`repositories_let_in`): as they let the organization's members join and saw its projects, made the project, changed its
 * repository themselves, or said yes to one that waits (`waiting_repository_changes`).
 *
 * One waits when somebody who is no Owner or Admin asks for it, whoever could join by it then: the project keeps the
 * repository it has. And one waits that the project has already when it came into the organization, such as by a transfer
 * on GitHub: until somebody decides, nobody joins the project by it or loses their place. One of a project waits at a time:
 * a newer one, or a repository set meanwhile, takes its place. A declined one stays for the project's own settings until
 * somebody there puts it away.
 */
export const REPOSITORY_CHANGES_TABLES = `
  CREATE TABLE IF NOT EXISTS repositories_let_in (
    project_id TEXT NOT NULL, number INTEGER NOT NULL, accepted_by TEXT NOT NULL, accepted_at INTEGER NOT NULL, PRIMARY KEY (project_id, number)
  );
  -- organization: whose the repository is; null while GitHub does not say. asked_by: null for one the project has already.
  CREATE TABLE IF NOT EXISTS waiting_repository_changes (
    project_id TEXT PRIMARY KEY, change_id TEXT NOT NULL, repository_url TEXT NOT NULL, organization TEXT, people INTEGER,
    asked_by TEXT, asked_at INTEGER NOT NULL, declined_by TEXT
  );
`;
type ChangeRow = { project_id: string; change_id: string; repository_url: string; organization: string | null; people: number | null; asked_by: string | null; asked_at: number; declined_by: string | null };

/** Why somebody who is no Owner or Admin can't do something alone: the repository belongs to `organization`, whose members
 * can join (null: GitHub did not say whose it is), how many could join by it now (null: GitHub did not say), and who may
 * decide, by name. */
export interface WaitsForDeciders { organization: string | null; people: number | null; deciders: string[] }
/** What the App's object lends this module. */
export interface RepositoryChangesHost {
  env: Env;
  sql: SqlStorage;
  /** The organization that is let in and has one of `project`'s repositories, with its first at `repositoryUrl`; null when
   * none has (`GitHubJoining.letInBy`). Throws while GitHub does not say. */
  letInBy(project: CloudProjectSummary, repositoryUrl: string | null): Promise<string | null>;
  /** Who is not on the team and could join `project` with its repository at `repositoryUrl`, and can't as it is now
   * (`GitHubJoining.couldJoin`). Throws while GitHub does not say. */
  couldJoin(project: CloudProjectSummary, repositoryUrl: string | null): Promise<Pick<RepositoryChangePreview, 'number' | 'people'>>;
  changed(): void;
}

/** The GitHub names of a project's repositories, in lowercase. */
function namesOf(project: CloudProjectSummary): string[] {
  return projectRepositories(project).flatMap((entry) => (entry.url === null ? null : githubRepositoryOf(entry.url))?.toLowerCase() ?? []);
}

export class RepositoryChanges {
  constructor(private readonly host: RepositoryChangesHost) {}

  private get index() {
    return accountObject(this.host.env.USER_PROJECTS, this.host.env.ACCOUNT_ID);
  }

  private async names(): Promise<{ of(principalId: string): string; deciders: string[] }> {
    const people = await accountObject(this.host.env.CREDENTIALS, this.host.env.ACCOUNT_ID).teamPeople();
    const nameOf = (person: (typeof people)[number]) => person.displayName?.trim() || person.email || 'Someone';
    return {
      of: (principalId) => { const person = people.find((candidate) => candidate.principalId === principalId); return person ? nameOf(person) : 'Someone who left'; },
      deciders: people.filter((person) => person.kind === 'person' && person.status === 'active' && whyAccount(person.accountRole, 'account.team') === null).map(nameOf),
    };
  }

  // ── What was accepted ──

  /** Whether an Owner or Admin accepted that people join the project by the repository numbered `number`. */
  accepted(projectId: string, number: number): boolean {
    return this.host.sql.exec('SELECT 1 FROM repositories_let_in WHERE project_id = ? AND number = ?', projectId, number).toArray().length > 0;
  }

  /** `by`, an Owner or Admin, accepts the repositories `projectIds` have now. One GitSpace has no number for yet waits for
   * them once it is known. */
  async accept(projectIds: readonly string[], by: string): Promise<void> {
    const [projects, numbers] = await Promise.all([this.index.list(), this.index.repositoryNumbers()]);
    for (const project of projects) {
      if (!projectIds.includes(project.id)) continue;
      const names = namesOf(project);
      for (const kept of numbers) {
        if (kept.projectId === project.id && names.includes(kept.repository)) this.host.sql.exec('INSERT OR IGNORE INTO repositories_let_in(project_id, number, accepted_by, accepted_at) VALUES (?, ?, ?, ?)', project.id, kept.number, by, Date.now());
      }
      if (this.host.sql.exec('DELETE FROM waiting_repository_changes WHERE project_id = ? AND asked_by IS NULL', project.id).rowsWritten > 0) this.host.changed();
    }
  }

  private async allAccepted(project: CloudProjectSummary): Promise<boolean> {
    const kept = (await this.index.repositoryNumbers()).filter((entry) => entry.projectId === project.id);
    return namesOf(project).every((name) => kept.some((entry) => entry.repository === name && this.accepted(project.id, entry.number)));
  }

  /** A repository the project has, at `url`, belongs to `organization`, whose members can join, and nobody accepted it. */
  entered(projectId: string, url: string, organization: string): void {
    const { rowsWritten } = this.host.sql.exec('INSERT OR IGNORE INTO waiting_repository_changes(project_id, change_id, repository_url, organization, people, asked_by, asked_at, declined_by) VALUES (?, ?, ?, ?, NULL, NULL, ?, NULL)', projectId, crypto.randomUUID(), url, organization, Date.now());
    if (rowsWritten > 0) this.host.changed();
  }

  /** `organization`'s members can't join any more: nothing waits that only mattered for them. */
  stopped(organization: string): void {
    if (this.host.sql.exec('DELETE FROM waiting_repository_changes WHERE asked_by IS NULL AND lower(organization) = lower(?)', organization).rowsWritten > 0) this.host.changed();
  }

  // ── Changing a repository ──

  async preview(project: CloudProjectSummary, repositoryUrl: string): Promise<RepositoryChangePreview> {
    const [before, after] = [project.repositoryReference, repositoryUrl].map((url) => url === null ? null : githubRepositoryOf(url)?.toLowerCase() ?? null);
    // Another address of the same name is the repository the project has.
    if (after === null || after === before && await this.allAccepted(project)) return { known: true, number: null, people: [] };
    return this.read(project, repositoryUrl);
  }

  private async read(project: CloudProjectSummary, repositoryUrl: string | null): Promise<RepositoryChangePreview> {
    try { return { known: true, ...await this.host.couldJoin(project, repositoryUrl) }; }
    catch (error) {
      console.error(JSON.stringify({ event: 'repository_change_unread', projectId: project.id, message: error instanceof Error ? error.message : String(error) }));
      return { known: false, number: null, people: [] };
    }
  }

  /** `letInBy`; undefined when GitHub does not say. */
  private letInBy(project: CloudProjectSummary, repositoryUrl: string | null): Promise<string | null | undefined> {
    return this.host.letInBy(project, repositoryUrl).catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'repository_owner_unread', projectId: project.id, message: error instanceof Error ? error.message : String(error) }));
      return undefined;
    });
  }

  /** What keeps somebody who is no Owner or Admin from restoring `project`, which is archived: its repository lets people
   * join, and nobody accepted it for the project, or people who are not on the team could join by it right then. Null when
   * nothing does. */
  async restoring(project: CloudProjectSummary): Promise<WaitsForDeciders | null> {
    const organization = await this.letInBy(project, project.repositoryReference);
    if (organization === null) return null;
    const { known, people } = await this.read(project, project.repositoryReference);
    if (organization !== undefined && known && people.length === 0 && await this.allAccepted(project)) return null;
    return { organization: organization ?? null, people: known ? people.length : null, deciders: (await this.names()).deciders };
  }

  /** `by`, who is no Owner or Admin, wants `project`'s repository at `repositoryUrl`: null when they may set it, else it is
   * kept and waits. It waits for every repository of an organization that is let in, whoever could join by it now: whoever
   * runs it on GitHub adds others whenever they like. */
  async ask(project: CloudProjectSummary, repositoryUrl: string, by: string): Promise<WaitsForDeciders | null> {
    const after = githubRepositoryOf(repositoryUrl)?.toLowerCase() ?? null;
    if (after === null || after === (project.repositoryReference === null ? null : githubRepositoryOf(project.repositoryReference)?.toLowerCase())) return null;
    const organization = await this.letInBy(project, repositoryUrl);
    if (organization === null) return null;
    const { known, people } = await this.read(project, repositoryUrl);
    const count = known ? people.length : null;
    this.host.sql.exec('INSERT OR REPLACE INTO waiting_repository_changes(project_id, change_id, repository_url, organization, people, asked_by, asked_at, declined_by) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)', project.id, crypto.randomUUID(), repositoryUrl, organization ?? null, count, by, Date.now());
    this.host.changed();
    return { organization: organization ?? null, people: count, deciders: (await this.names()).deciders };
  }

  /** What waits, longest first. */
  async waiting(): Promise<WaitingRepositoryChange[]> {
    return this.shown(this.host.sql.exec<ChangeRow>('SELECT * FROM waiting_repository_changes WHERE declined_by IS NULL ORDER BY asked_at').toArray());
  }

  /** What waits for one project, or was declined, and who may decide. */
  async of(projectId: string): Promise<{ change: WaitingRepositoryChange | null; deciders: string[] }> {
    const [change = null] = await this.shown(this.host.sql.exec<ChangeRow>('SELECT * FROM waiting_repository_changes WHERE project_id = ?', projectId).toArray());
    return { change, deciders: change === null ? [] : (await this.names()).deciders };
  }

  private async shown(rows: readonly ChangeRow[]): Promise<WaitingRepositoryChange[]> {
    if (rows.length === 0) return [];
    const [projects, names] = await Promise.all([this.index.list('active'), this.names()]);
    return rows.flatMap((row) => {
      const project = projects.find((candidate) => candidate.id === row.project_id);
      return project ? [{
        changeId: row.change_id, projectId: project.id, project: project.name, repositoryUrl: row.repository_url, repository: githubRepositoryOf(row.repository_url) ?? row.repository_url, people: row.people, organization: row.organization,
        askedBy: row.asked_by === null ? null : names.of(row.asked_by), askedAt: new Date(row.asked_at).toISOString(), declinedBy: row.declined_by === null ? null : names.of(row.declined_by),
      }] : [];
    });
  }

  /** `by`, an Owner or Admin who was shown the repository numbered `number`, accepts or declines what waits. GitHub is asked
   * again before it is accepted. Answers where the repository is that is to be set now; null when they declined, or the
   * project has it already. */
  async decide(project: CloudProjectSummary, input: { changeId: string; accept: boolean; number: number | null }, by: string): Promise<{ repositoryUrl: string; number: number | null } | null> {
    const row = this.host.sql.exec<ChangeRow>('SELECT * FROM waiting_repository_changes WHERE project_id = ? AND change_id = ? AND declined_by IS NULL', project.id, input.changeId).toArray()[0];
    if (!row) throw new Error('This change does not wait any more. Look again at what does.');
    if (!input.accept) {
      this.host.sql.exec('UPDATE waiting_repository_changes SET declined_by = ? WHERE change_id = ?', by, row.change_id);
      this.host.changed();
      return null;
    }
    const { number } = await this.preview(project, row.repository_url);
    if (number !== input.number) throw new Error('What GitHub says about this repository changed since you looked. Look again before you accept.');
    if (row.asked_by !== null) return { repositoryUrl: row.repository_url, number };
    await this.accept([project.id], by);
    return null;
  }

  /** The project's repository is set, or somebody there took the change back or put it away. `changeId`: only that one, and
   * not the project's own repository that came into an organization, which Owners and Admins decide. */
  end(projectId: string, changeId: string | null = null): void {
    const { rowsWritten } = this.host.sql.exec('DELETE FROM waiting_repository_changes WHERE project_id = ? AND (? IS NULL OR change_id = ? AND asked_by IS NOT NULL)', projectId, changeId, changeId);
    if (rowsWritten > 0) this.host.changed();
  }
}
