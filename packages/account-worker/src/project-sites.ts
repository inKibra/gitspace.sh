// The sites a project's agents may open in a Chrome, kept by the project's object. A site is allowed, waits for a Lead
// (`proposed`), or was declined or taken off: that is remembered, so that an Environment which still names it doesn't
// propose it again.
import { browserOriginLevel, type BrowserSiteLevel, type LifecycleState } from '@gitspace/protocol-environment';
import { BROWSER_SITE_LEVELS } from '@gitspace/protocol-environment/browser-site-level';
import { z } from 'zod';

const MOST_SITES = 256;
/** An agent's open question that a Lead's decision answers. */
const SiteAsks = z.array(z.strictObject({ workspaceId: z.string(), questionId: z.string() }));
export type SiteAsk = z.infer<typeof SiteAsks>[number];
const SiteRow = z.object({ pattern: z.string(), level: z.enum(BROWSER_SITE_LEVELS), app: z.number(), state: z.enum(['allowed', 'proposed']), added_by: z.string().nullable(), asks_json: z.string() });
/** `by`: who added or proposed it; null when it came from the project's Environment. */
export interface StoredSite { pattern: string; level: BrowserSiteLevel; app: boolean; by: string | null; proposed: boolean; asks: SiteAsk[] }

/** What was decided of a proposed site: its level, and the questions that waited for it. */
export interface SiteDecision { level: BrowserSiteLevel; asks: SiteAsk[] }

export class ProjectSites {
  /** `changed` runs after every write that changes what somebody reads. */
  constructor(private readonly storage: DurableObjectStorage, private readonly changed: () => void) {
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS project_sites(
        pattern TEXT PRIMARY KEY, level TEXT NOT NULL, app INTEGER NOT NULL, state TEXT NOT NULL, added_by TEXT, decided_by TEXT, at TEXT NOT NULL, asks_json TEXT NOT NULL DEFAULT '[]'
      );
      -- adopted_at: when the project first took over what its Environment declared.
      CREATE TABLE IF NOT EXISTS project_sites_adopted(id INTEGER PRIMARY KEY CHECK(id=1), at TEXT NOT NULL);
    `);
  }

  list(): StoredSite[] {
    return this.storage.sql.exec("SELECT * FROM project_sites WHERE state IN ('allowed','proposed') ORDER BY pattern").toArray().map((row) => {
      const { pattern, level, app, state, added_by, asks_json } = SiteRow.parse(row);
      return { pattern, level, app: app === 1, by: added_by, proposed: state === 'proposed', asks: SiteAsks.parse(JSON.parse(asks_json)) };
    });
  }
  adopted(): boolean {
    return this.storage.sql.exec('SELECT id FROM project_sites_adopted').toArray().length > 0;
  }
  /** What an Environment declares: a site approved for the whole project (`approvals`) is allowed as it was approved, any
   * other is proposed. One the project has decided on before stays as it is. */
  adopt(declared: LifecycleState['browserOrigins'], approvals: LifecycleState['approvals']): StoredSite[] {
    const known = new Set(this.storage.sql.exec<{ pattern: string }>('SELECT pattern FROM project_sites').toArray().map(({ pattern }) => pattern));
    const fresh = declared.filter(({ pattern }) => !known.has(pattern)).slice(0, Math.max(0, MOST_SITES - known.size));
    const at = new Date().toISOString();
    this.storage.transactionSync(() => {
      for (const { pattern, hash } of fresh) {
        const level = browserOriginLevel({ approvals }, hash);
        this.storage.sql.exec('INSERT INTO project_sites(pattern,level,app,state,at) VALUES(?,?,0,?,?)', pattern, level ?? 'read', level === null ? 'proposed' : 'allowed', at);
      }
      this.storage.sql.exec('INSERT OR IGNORE INTO project_sites_adopted(id,at) VALUES(1,?)', at);
    });
    if (fresh.length > 0) this.changed();
    return this.list();
  }
  /** Allows a site (`allowed`), whose waiting questions it returns, or proposes it for `ask`. A proposal changes no site
   * that is allowed already. */
  put({ pattern, level, app, by, allowed, ask = null }: { pattern: string; level: BrowserSiteLevel; app: boolean; by: string; allowed: boolean; ask?: SiteAsk | null }): SiteAsk[] {
    const sites = this.list(), current = sites.find((site) => site.pattern === pattern);
    if (current === undefined && sites.length >= MOST_SITES) throw new Error(`A project has at most ${MOST_SITES} sites`);
    if (!allowed && current?.proposed === false) return [];
    const waiting = [...(current?.asks ?? []).filter((entry) => entry.questionId !== ask?.questionId), ...(ask ? [ask] : [])];
    this.storage.sql.exec(`INSERT INTO project_sites(pattern,level,app,state,added_by,decided_by,at,asks_json) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(pattern) DO UPDATE SET level=excluded.level,app=excluded.app,state=excluded.state,added_by=excluded.added_by,decided_by=excluded.decided_by,at=excluded.at,asks_json=excluded.asks_json`,
    pattern, level, app ? 1 : 0, allowed ? 'allowed' : 'proposed', current ? current.by : by, allowed ? by : null, new Date().toISOString(), JSON.stringify(allowed ? [] : waiting));
    this.changed();
    return allowed ? waiting : [];
  }
  /** Allows or declines what waits, and returns the questions that wait for it; null when it no longer waits. */
  decide(pattern: string, allow: boolean, by: string): SiteDecision | null {
    const site = this.list().find((entry) => entry.pattern === pattern && entry.proposed);
    if (!site) return null;
    this.end(pattern, allow ? 'allowed' : 'declined', by);
    return { level: site.level, asks: site.asks };
  }
  /** Takes a site off, whatever it was, and returns the questions that waited for it. */
  remove(pattern: string, by: string): SiteAsk[] {
    const site = this.list().find((entry) => entry.pattern === pattern);
    if (!site) return [];
    this.end(pattern, 'declined', by);
    return site.asks;
  }
  private end(pattern: string, state: 'allowed' | 'declined', by: string): void {
    this.storage.sql.exec("UPDATE project_sites SET state=?,decided_by=?,at=?,asks_json='[]' WHERE pattern=?", state, by, new Date().toISOString(), pattern);
    this.changed();
  }
}
