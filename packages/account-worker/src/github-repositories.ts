import { projectRepositories } from '@gitspace/protocol';
import { githubRepositoryOf } from '@gitspace/protocol/github';
import type { ChangedRepository } from '@gitspace/protocol/people-contract';
import { z } from 'zod';
import { accountObject } from './account-objects.js';
import { GitHubApiError, githubRequest } from './github-api.js';

/**
 * Which repository on GitHub a project means, the GitHub App object's half. A project knows its repositories by name, and
 * GitHub gives a name to somebody else once it is free, so the project index keeps GitHub's number of each
 * (`project_repository_numbers`), and whatever is decided by a repository asks for that number. A renamed or moved
 * repository keeps it. Where a name answers with another number, GitSpace does nothing by it for the project: nobody joins
 * or loses a place, no token and no share, until an Owner or Admin points the project at the right repository or confirms
 * this one (`changed_repositories`, on People & roles).
 *
 * A repository gets its number when it is set. Projects from before get theirs once, on the object's alarm
 * (`repository_number_reads`), or when one is first used. Until then nobody is let in by it: nobody joins, and a share by
 * GitHub access waits for the number.
 */
export const CHANGED_REPOSITORIES_TABLE = `
  CREATE TABLE IF NOT EXISTS changed_repositories (project_id TEXT NOT NULL, repository TEXT NOT NULL, number INTEGER NOT NULL, since INTEGER NOT NULL, PRIMARY KEY (project_id, repository));
`;
const DAY_MS = 24 * 60 * 60_000;
/** The first repeat after GitHub did not answer; each later one waits twice as long, up to a day. */
const RETRY_MS = 5 * 60_000;
/** A repository GitSpace could not read is asked for again after this long, when it is used. */
const UNREAD_MS = 10 * 60_000;

/** A GitHub repository of a project: its name in lowercase, and its number as far as it is known. */
export interface ProjectRepositoryNumber { projectId: string; repository: string; number: number | null }
/** What a repository that answers to a project's name is to it: its `own`, `another`, or `unknown` while GitSpace does not
 * know which one the project means. */
export type RepositoryIdentity = 'own' | 'another' | 'unknown';
/** What the App's object lends this module. */
export interface RepositoryNumbersHost {
  env: Env;
  sql: SqlStorage;
  /** The number GitHub last listed for a repository an installation covers; null for one none covers, or listed before
   * GitSpace kept numbers. */
  listed(repository: string): number | null;
  /** A token that reads `repository`, if there is one. */
  token(repository: string): Promise<string | undefined>;
  /** Reads the installations listed before GitSpace kept numbers. */
  listAgain(): Promise<void>;
  /** The changed repositories are others now. */
  changed(): void;
  armAlarm(): Promise<void>;
}

export class RepositoryNumbers {
  /** Repositories GitSpace could not read, by project and name, until when; memory only. */
  private readonly unread = new Map<string, number>();
  constructor(private readonly host: RepositoryNumbersHost) {}

  private get index() {
    return accountObject(this.host.env.USER_PROJECTS, this.host.env.ACCOUNT_ID);
  }

  /** The number of the repository GitHub answers `repository` with now, as last listed, or asked now (`fresh`); null when
   * GitSpace can't see one. */
  private async now(repository: string, fresh = false): Promise<number | null> {
    const listed = this.host.listed(repository);
    if (listed !== null && !fresh) return listed;
    try { return (await githubRequest(`/repos/${repository}`, { token: await this.host.token(repository), schema: z.object({ id: z.number().int().positive() }) })).id; }
    catch (error) {
      if (error instanceof GitHubApiError && (error.status === 404 || error.status === 403)) return null;
      if (listed !== null) return listed;
      throw error;
    }
  }

  /** The number of a project's repository: the one kept, else GitHub's now, else `found`, what else answered to the name,
   * and kept from here on. Null while GitSpace can't tell. */
  private async of(projectId: string, repository: string, found: number | null): Promise<number | null> {
    const kept = await this.index.repositoryNumber(projectId, repository);
    if (kept !== null) return kept;
    const key = `${projectId}:${repository.toLowerCase()}`;
    let number: number | null = null;
    if ((this.unread.get(key) ?? 0) <= Date.now()) {
      number = await this.now(repository).catch((error: unknown) => {
        console.error(JSON.stringify({ event: 'github_repository_number_unread', projectId, repository, message: error instanceof Error ? error.message : String(error) }));
        return null;
      });
      if (number === null) this.unread.set(key, Date.now() + UNREAD_MS);
    }
    number ??= found;
    return number === null ? null : this.index.keepRepositoryNumber(projectId, repository, number);
  }

  /** The number of the repository a project calls `repository`, null while it is unknown; refused when that name answers
   * with another one, `found`. */
  async check(projectId: string, repository: string, found: number | null): Promise<number | null> {
    const number = await this.of(projectId, repository, found);
    if (number === null || found === null) return number;
    this.compared(projectId, repository, number, found);
    if (number !== found) throw new Error(`On GitHub, ${repository} is a different repository now from the one this project was connected to, so GitSpace does not use it. An Owner or Admin says which is right in Settings › People & roles.`);
    return number;
  }

  /** Whether the repository numbered `found` that answers to a name is the one the project means by it. */
  async whose(projectId: string, repository: string, found: number): Promise<RepositoryIdentity> {
    const number = await this.of(projectId, repository, null);
    if (number === null) return 'unknown';
    this.compared(projectId, repository, number, found);
    return number === found ? 'own' : 'another';
  }

  /** `check` against what GitHub says now, for what gives people outside the team access: null where it can't be given. */
  async checkNow(projectId: string, repository: string): Promise<number | null> {
    const found = await this.now(repository, true).catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'github_repository_number_unread', projectId, repository, message: error instanceof Error ? error.message : String(error) }));
      return null;
    });
    return this.check(projectId, repository, found);
  }

  /** Records whether a project's repository name answers with its own number. */
  compared(projectId: string, repository: string, number: number, found: number): void {
    const name = repository.toLowerCase();
    const { rowsWritten } = number === found
      ? this.host.sql.exec('DELETE FROM changed_repositories WHERE project_id = ? AND repository = ?', projectId, name)
      : this.host.sql.exec('INSERT INTO changed_repositories(project_id, repository, number, since) VALUES (?, ?, ?, ?) ON CONFLICT(project_id, repository) DO UPDATE SET number = excluded.number WHERE number <> excluded.number', projectId, name, found, Date.now());
    if (rowsWritten > 0) this.host.changed();
  }

  /** After the installations' repositories were listed: a repository without a number gets the listed one, and each of the
   * others is compared with it. For a name kept as another's that no installation lists any more, GitHub is asked. */
  async settle(repositories: readonly ProjectRepositoryNumber[]): Promise<void> {
    for (const { projectId, repository, number } of repositories) {
      const found = this.host.listed(repository);
      if (found === null) {
        if (number === null || this.host.sql.exec('SELECT 1 FROM changed_repositories WHERE project_id = ? AND repository = ?', projectId, repository).toArray().length === 0) continue;
        // Nobody has the name any more, or the project's repository answers to it again.
        const now = await this.now(repository).then((answer) => answer ?? number, () => null);
        if (now !== null) this.compared(projectId, repository, number, now);
        continue;
      }
      const kept = number ?? await this.index.keepRepositoryNumber(projectId, repository, found);
      if (kept !== null) this.compared(projectId, repository, kept, found);
    }
  }

  /** Numbers the repositories somebody set for a project just now: `number`, where one was decided by it, else each as GitHub
   * answers its name now. */
  async set(projectId: string, repositories: readonly string[], number: number | null = null): Promise<void> {
    for (const repository of repositories) {
      try {
        const found = number ?? await this.now(repository, true);
        if (found !== null) await this.confirm(projectId, repository, found);
      } catch (error) {
        console.error(JSON.stringify({ event: 'github_repository_number_unread', projectId, repository, message: error instanceof Error ? error.message : String(error) }));
        await this.read(Date.now() + RETRY_MS);
      }
    }
  }

  /** The project means the repository numbered `number` by this name from now on. */
  async confirm(projectId: string, repository: string, number: number): Promise<void> {
    await this.index.keepRepositoryNumber(projectId, repository, number, true);
    this.compared(projectId, repository, number, number);
  }

  /** An Owner or Admin says the repository they were shown, `number`, is the right one. */
  async confirmShown(projectId: string, repository: string, number: number): Promise<void> {
    if (!(await this.changed()).some((row) => row.projectId === projectId && row.repository.toLowerCase() === repository.toLowerCase() && row.number === number) || await this.now(repository, true) !== number) {
      throw new Error(`${repository} answers with another repository now than the one shown. Look again before you confirm it.`);
    }
    await this.confirm(projectId, repository, number);
  }

  /** The repositories projects have now whose names another one has on GitHub, longest first. */
  async changed(): Promise<ChangedRepository[]> {
    const rows = this.host.sql.exec<{ project_id: string; repository: string; number: number; since: number }>('SELECT project_id, repository, number, since FROM changed_repositories ORDER BY since').toArray();
    if (rows.length === 0) return [];
    const projects = await this.index.list('active');
    return rows.flatMap((row) => {
      const project = projects.find((candidate) => candidate.id === row.project_id);
      const name = projectRepositories(project ?? { repositoryReference: null, baseBranch: '' }).map((entry) => entry.url === null ? null : githubRepositoryOf(entry.url)).find((entry) => entry?.toLowerCase() === row.repository);
      return project && name ? [{ projectId: project.id, project: project.name, repository: name, number: row.number, since: new Date(row.since).toISOString() }] : [];
    });
  }

  // ── Projects from before GitSpace kept numbers ──

  /** Asks GitHub for the numbers that are missing, by `dueAt` at the latest. */
  async read(dueAt: number): Promise<void> {
    this.host.sql.exec('INSERT INTO repository_number_reads(id, due_at, failures) VALUES (1, ?, 0) ON CONFLICT(id) DO UPDATE SET due_at = MIN(due_at, excluded.due_at)', dueAt);
    await this.host.armAlarm();
  }

  nextRead(): number | null {
    return this.host.sql.exec<{ due_at: number }>('SELECT due_at FROM repository_number_reads').toArray()[0]?.due_at ?? null;
  }

  /** Numbers every repository that has none, when that is due, for the object's alarm; true when one got its number. One
   * GitSpace can't see stays without until it can, or it is used. */
  async runDue(): Promise<boolean> {
    const due = this.host.sql.exec<{ failures: number }>('SELECT failures FROM repository_number_reads WHERE due_at <= ?', Date.now()).toArray()[0];
    if (!due) return false;
    this.host.sql.exec('DELETE FROM repository_number_reads');
    let numbered = false;
    try {
      await this.host.listAgain();
      const [projects, numbers] = await Promise.all([this.index.list(), this.index.repositoryNumbers()]);
      const kept = new Set(numbers.map((entry) => `${entry.projectId}:${entry.repository}`));
      for (const project of projects) {
        if (project.lifecycle === 'deleting') continue;
        for (const entry of projectRepositories(project)) {
          const repository = entry.url === null ? null : githubRepositoryOf(entry.url);
          if (repository === null || kept.has(`${project.id}:${repository.toLowerCase()}`)) continue;
          const number = await this.now(repository);
          if (number === null) continue;
          await this.index.keepRepositoryNumber(project.id, repository, number);
          numbered = true;
        }
      }
    } catch (error) {
      console.error(JSON.stringify({ event: 'github_repository_numbers_unread', failures: due.failures + 1, message: error instanceof Error ? error.message : String(error) }));
      this.host.sql.exec('INSERT INTO repository_number_reads(id, due_at, failures) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET failures = excluded.failures', Date.now() + Math.min(DAY_MS, RETRY_MS * 2 ** due.failures), due.failures + 1);
    }
    return numbered;
  }
}
