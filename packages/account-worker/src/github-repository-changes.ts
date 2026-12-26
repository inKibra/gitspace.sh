import type { CloudProjectSummary } from '@gitspace/protocol';
import { githubRepositoryOf } from '@gitspace/protocol/github';
import type { RepositoryChangePreview, WaitingRepositoryChange } from '@gitspace/protocol/people-contract';
import { whyAccount } from '@gitspace/protocol/teams';
import { accountObject } from './account-objects.js';

/**
 * A change of a project's repository that waits for an Owner or Admin, the GitHub App object's half. Where people join with
 * GitHub, a project's repositories say who gets it. So when somebody who is no Owner or Admin points a project at another
 * repository, and people who are not on the team could then join it, the project keeps the repository it has, and everybody
 * their place, until an Owner or Admin says yes. It waits too while GitHub does not say who they would be. One change of a
 * project waits at a time: a newer one, or a repository set meanwhile, takes its place. One that was declined stays for the
 * project's own settings, until somebody there puts it away. Restoring an archived project can let people in the same way:
 * then only an Owner or Admin restores it (`restoring`).
 */
export const WAITING_REPOSITORY_CHANGES_TABLE = `
  CREATE TABLE IF NOT EXISTS waiting_repository_changes (project_id TEXT PRIMARY KEY, change_id TEXT NOT NULL, repository_url TEXT NOT NULL, people INTEGER, asked_by TEXT NOT NULL, asked_at INTEGER NOT NULL, declined_by TEXT);
`;
type ChangeRow = { project_id: string; change_id: string; repository_url: string; people: number | null; asked_by: string; asked_at: number; declined_by: string | null };

/** `waits`: with how many people could then join, null when GitHub did not say, and who may decide; null when the change is
 * free to be made, of the repository numbered `number`, null where that was not asked. */
export interface RepositoryChangeAnswer { number: number | null; waits: { people: number | null; deciders: string[] } | null }
/** What the App's object lends this module. */
export interface RepositoryChangesHost {
  env: Env;
  sql: SqlStorage;
  /** Who is not on the team and could join `project` with its repository at `repositoryUrl`, and can't as it is now
   * (`GitHubJoining.couldJoin`). Throws while GitHub does not say. */
  couldJoin(project: CloudProjectSummary, repositoryUrl: string | null): Promise<Pick<RepositoryChangePreview, 'number' | 'people'>>;
  changed(): void;
}

export class RepositoryChanges {
  constructor(private readonly host: RepositoryChangesHost) {}

  private async names(): Promise<{ of(principalId: string): string; deciders: string[] }> {
    const people = await accountObject(this.host.env.CREDENTIALS, this.host.env.ACCOUNT_ID).teamPeople();
    const nameOf = (person: (typeof people)[number]) => person.displayName?.trim() || person.email || 'Someone';
    return {
      of: (principalId) => { const person = people.find((candidate) => candidate.principalId === principalId); return person ? nameOf(person) : 'Someone who left'; },
      deciders: people.filter((person) => person.kind === 'person' && person.status === 'active' && whyAccount(person.accountRole, 'account.team') === null).map(nameOf),
    };
  }

  async preview(project: CloudProjectSummary, repositoryUrl: string): Promise<RepositoryChangePreview> {
    const [before, after] = [project.repositoryReference, repositoryUrl].map((url) => url === null ? null : githubRepositoryOf(url)?.toLowerCase() ?? null);
    // Another address of the same name is the repository the project has.
    return after === null || after === before ? { known: true, number: null, people: [] } : this.read(project, repositoryUrl);
  }

  private async read(project: CloudProjectSummary, repositoryUrl: string | null): Promise<RepositoryChangePreview> {
    try { return { known: true, ...await this.host.couldJoin(project, repositoryUrl) }; }
    catch (error) {
      console.error(JSON.stringify({ event: 'repository_change_unread', projectId: project.id, message: error instanceof Error ? error.message : String(error) }));
      return { known: false, number: null, people: [] };
    }
  }

  /** What keeps somebody who is no Owner or Admin from restoring `project`, which is archived: the people who are not on the
   * team and could join it then. Null when there are none. */
  async restoring(project: CloudProjectSummary): Promise<RepositoryChangeAnswer['waits']> {
    const { known, people } = await this.read(project, project.repositoryReference);
    return known && people.length === 0 ? null : { people: known ? people.length : null, deciders: (await this.names()).deciders };
  }

  /** `by`, who is no Owner or Admin, wants `project`'s repository at `repositoryUrl`: answers whether that waits, and
   * keeps it when it does. */
  async ask(project: CloudProjectSummary, repositoryUrl: string, by: string): Promise<RepositoryChangeAnswer> {
    const { known, number, people } = await this.preview(project, repositoryUrl);
    if (known && people.length === 0) return { number, waits: null };
    this.host.sql.exec('INSERT OR REPLACE INTO waiting_repository_changes(project_id, change_id, repository_url, people, asked_by, asked_at, declined_by) VALUES (?, ?, ?, ?, ?, ?, NULL)', project.id, crypto.randomUUID(), repositoryUrl, known ? people.length : null, by, Date.now());
    this.host.changed();
    return { number, waits: { people: known ? people.length : null, deciders: (await this.names()).deciders } };
  }

  /** The changes that wait, longest first. */
  async waiting(): Promise<WaitingRepositoryChange[]> {
    return this.shown(this.host.sql.exec<ChangeRow>('SELECT * FROM waiting_repository_changes WHERE declined_by IS NULL ORDER BY asked_at').toArray());
  }

  /** The change of one project that waits, or was declined, and who may decide. */
  async of(projectId: string): Promise<{ change: WaitingRepositoryChange | null; deciders: string[] }> {
    const [change = null] = await this.shown(this.host.sql.exec<ChangeRow>('SELECT * FROM waiting_repository_changes WHERE project_id = ?', projectId).toArray());
    return { change, deciders: change === null ? [] : (await this.names()).deciders };
  }

  private async shown(rows: readonly ChangeRow[]): Promise<WaitingRepositoryChange[]> {
    if (rows.length === 0) return [];
    const [projects, names] = await Promise.all([accountObject(this.host.env.USER_PROJECTS, this.host.env.ACCOUNT_ID).list('active'), this.names()]);
    return rows.flatMap((row) => {
      const project = projects.find((candidate) => candidate.id === row.project_id);
      return project ? [{
        changeId: row.change_id, projectId: project.id, project: project.name, repositoryUrl: row.repository_url, repository: githubRepositoryOf(row.repository_url) ?? row.repository_url, people: row.people,
        askedBy: names.of(row.asked_by), askedAt: new Date(row.asked_at).toISOString(), declinedBy: row.declined_by === null ? null : names.of(row.declined_by),
      }] : [];
    });
  }

  /** `by`, an Owner or Admin who was shown the repository numbered `number`, accepts or declines the change. Answers where
   * the repository is that is to be set now; null when they declined. */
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
    return { repositoryUrl: row.repository_url, number };
  }

  /** The project's repository is set, or somebody there took the change back or put it away. `changeId`: only that one. */
  end(projectId: string, changeId: string | null = null): void {
    const { rowsWritten } = this.host.sql.exec('DELETE FROM waiting_repository_changes WHERE project_id = ? AND (? IS NULL OR change_id = ?)', projectId, changeId, changeId);
    if (rowsWritten > 0) this.host.changed();
  }
}
