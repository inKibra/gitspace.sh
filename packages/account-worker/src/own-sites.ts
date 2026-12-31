// The sites a person lets agents open in their own Chromes, kept with their settings. Each project whose sites they were
// offered has a row: whether what it allows later goes on the list by itself (`always`), and which of its sites they have
// been given or offered (`seen`), so that one they took off doesn't come back.
import type { OwnSitesChange } from '@gitspace/protocol/browser-sites';
import { browserOriginCovers } from '@gitspace/protocol-environment/browser-origin';
import { z } from 'zod';
import type { ProjectAllows } from './chrome-sites.js';

const MOST_SITES = 512;
const Seen = z.array(z.string());
interface ProjectRow { always: boolean; seen: string[] }
/** `projects`: those whose sites the person has said what to do with. */
export interface OwnSitesView { patterns: string[]; projects: Partial<Record<string, { always: boolean }>> }

export class OwnSites {
  constructor(private readonly storage: DurableObjectStorage, private readonly changed: () => void) {
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS own_sites(pattern TEXT PRIMARY KEY, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS own_site_projects(project_id TEXT PRIMARY KEY, always INTEGER NOT NULL, seen_json TEXT NOT NULL);
    `);
  }

  /** The list as `projects` meet it: what one has allowed since goes on it first where the person always wants that. */
  view(projects: readonly ProjectAllows[]): OwnSitesView {
    const answered: OwnSitesView['projects'] = {};
    for (const { projectId, allowed } of projects) {
      const project = this.project(projectId);
      if (project === null) continue;
      answered[projectId] = { always: project.always };
      const fresh = project.always ? allowed.filter((pattern) => !project.seen.includes(pattern)) : [];
      if (fresh.length > 0) this.answer({ projectId, allowed }, true, fresh);
    }
    return { patterns: this.patterns(), projects: answered };
  }
  /** The person's answer about a project's sites: `add` goes on the list. */
  answer({ projectId, allowed }: ProjectAllows, always: boolean, add: readonly string[]): void {
    const seen = [...new Set([...(this.project(projectId)?.seen ?? []), ...allowed])];
    this.storage.transactionSync(() => {
      this.add(add);
      this.storage.sql.exec('INSERT INTO own_site_projects(project_id,always,seen_json) VALUES(?,?,?) ON CONFLICT(project_id) DO UPDATE SET always=excluded.always,seen_json=excluded.seen_json', projectId, always ? 1 : 0, JSON.stringify(seen));
    });
    this.changed();
  }
  /** `allowed`: what the project the change names allows now. */
  change(change: OwnSitesChange, allowed: readonly string[]): void {
    switch (change.kind) {
      case 'add':
        if (change.project) return this.answer({ projectId: change.project.id, allowed }, change.project.always, change.patterns);
        this.add(change.patterns);
        break;
      case 'remove': this.storage.sql.exec('DELETE FROM own_sites WHERE pattern=?', change.pattern); break;
      case 'always': return this.answer({ projectId: change.projectId, allowed }, change.on, []);
      case 'later': return this.answer({ projectId: change.projectId, allowed }, this.project(change.projectId)?.always ?? false, []);
    }
    this.changed();
  }
  private patterns(): string[] {
    return this.storage.sql.exec<{ pattern: string }>('SELECT pattern FROM own_sites ORDER BY pattern').toArray().map(({ pattern }) => pattern);
  }
  /** One the list covers already is not added. */
  private add(patterns: readonly string[]): void {
    for (const pattern of patterns) {
      const own = this.patterns();
      if (own.some((entry) => browserOriginCovers(entry, pattern))) continue;
      if (own.length >= MOST_SITES) throw new Error(`Your list has at most ${MOST_SITES} sites`);
      this.storage.sql.exec('INSERT INTO own_sites(pattern,at) VALUES(?,?)', pattern, new Date().toISOString());
    }
  }
  private project(projectId: string): ProjectRow | null {
    const row = this.storage.sql.exec<{ always: number; seen_json: string }>('SELECT always,seen_json FROM own_site_projects WHERE project_id=?', projectId).toArray()[0];
    return row ? { always: row.always === 1, seen: Seen.parse(JSON.parse(row.seen_json)) } : null;
  }
}
