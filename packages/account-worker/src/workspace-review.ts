// A workspace's review, in the workspace's own object beside its notes: its versions (sets of commits), who is asked, and
// what each person said of which version. A mark is never changed; the same person's next one of a version replaces it.
// Whether a file's change is somebody's own is kept with the version: who held the handle while it became what it is.
// For that, `review_hands` records the commits each time the handle changes hands, until the next version has read them.
import type { ReviewDecision, WorkspaceReview } from '@gitspace/protocol/rpc-contract';
import { z } from 'zod';

type Version = NonNullable<WorkspaceReview['version']>;
/** Each repository's head and the base it is compared with, by repository id. */
export type ReviewCommits = Record<string, { path: string; head: string; base: string }>;
/** A file's change against its base. `before`, `after`: its blob and mode on each side, null where it isn't there.
 * `fingerprint`: the same for as long as the change reads the same, wherever in the file it stands
 * (`cloudReviewChanges`). */
export interface ReviewChange {
  path: string; repoId: string; status: Version['files'][number]['status']; before: string | null; after: string | null;
  additions: number | null; deletions: number | null; fingerprint: string;
}
/** `heldBy`: who held the handle while the file's change became what it is; nobody, while the workspace was free. */
export interface ReviewFile extends ReviewChange { heldBy: readonly string[] }
/** The handle changed hands at `heads`; `before`: who held it until then. */
export interface ReviewHand { seq: number; before: readonly string[]; heads: Readonly<Record<string, string>> }
export interface ReviewMark { principalId: string; decision: ReviewDecision; note: string | null; noteId: string | null; via: string | null; at: string }
export interface StoredReview {
  version: { n: number; at: string; by: string; repositories: ReviewCommits; files: readonly ReviewFile[] } | null;
  asked: readonly string[]; marks: readonly ReviewMark[]; hands: readonly ReviewHand[];
}
/** The review beside each repository's HEAD now. */
export interface ReviewNow extends StoredReview { heads: Readonly<Record<string, string>> }
/** `people` are asked in place of whoever was. `version`: the commits and files of a new one, read from the review as it
 * was at `seen` (its number, 0 before the first) and its changes of hands up to `lastHand`; null when what is asked about
 * is that version still. */
export interface ReviewAsk { seen: number; people: readonly string[]; by: string; version: { repositories: ReviewCommits; files: readonly ReviewFile[]; lastHand: number } | null }
/** The fingerprints the files had when the handle left `before`; null when those commits can't be read any more. */
export interface ReviewPoint { before: readonly string[]; fingerprints: ReadonlyMap<string, string> | null }
/** A review as the lists of those asked and of the workspace's holders show it, kept in the project index. `people`: who
 * is asked, and whoever else said something of this version. */
export const ReviewSummarySchema = z.object({
  version: z.number().int().positive(), askedBy: z.string(), askedAt: z.string(), fileCount: z.number().int().positive(),
  people: z.array(z.object({ principalId: z.string(), said: z.enum(['lgtm', 'changes']).nullable() })),
});
export type ReviewSummary = z.infer<typeof ReviewSummarySchema>;
export function reviewSummary({ version, asked, marks }: Pick<StoredReview, 'version' | 'asked' | 'marks'>): ReviewSummary | null {
  if (version === null) return null;
  const said = new Map(marks.map((mark) => [mark.principalId, mark.decision]));
  return { version: version.n, askedBy: version.by, askedAt: version.at, fileCount: version.files.length, people: [...new Set([...asked, ...said.keys()])].map((principalId) => ({ principalId, said: said.get(principalId) ?? null })) };
}

const CommitsSchema = z.record(z.string(), z.object({ path: z.string(), head: z.string(), base: z.string() }));
const HeadsSchema = z.record(z.string(), z.string());
const PeopleSchema = z.array(z.string());
/** Changes of hands kept: the oldest are forgotten, and what changed then counts as the next holders'. */
const HANDS_MAX = 50;

export function createReviewTables(storage: DurableObjectStorage): void {
  storage.sql.exec('CREATE TABLE IF NOT EXISTS review_versions(n INTEGER PRIMARY KEY, at TEXT NOT NULL, by TEXT NOT NULL, repositories_json TEXT NOT NULL)');
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS review_files(n INTEGER NOT NULL, path TEXT NOT NULL, repo_id TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('added','modified','deleted')),
    before TEXT, after TEXT, additions INTEGER, deletions INTEGER, fingerprint TEXT NOT NULL, held_by_json TEXT NOT NULL, PRIMARY KEY(n, path))`);
  storage.sql.exec('CREATE TABLE IF NOT EXISTS review_asked(principal_id TEXT PRIMARY KEY, position INTEGER NOT NULL)');
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS review_marks(mark INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER NOT NULL, principal_id TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('lgtm','changes')), note TEXT, note_id TEXT, via TEXT, at TEXT NOT NULL)`);
  storage.sql.exec('CREATE TABLE IF NOT EXISTS review_hands(seq INTEGER PRIMARY KEY AUTOINCREMENT, before_json TEXT NOT NULL, heads_json TEXT NOT NULL)');
}

/** The newest version with its files, who is asked, what was said of it (each person's last word), and the changes of
 * hands since. */
export function readReview(storage: DurableObjectStorage): StoredReview {
  const { sql } = storage;
  const version = sql.exec<{ n: number; at: string; by: string; repositories_json: string }>('SELECT n, at, by, repositories_json FROM review_versions ORDER BY n DESC LIMIT 1').toArray()[0];
  const hands = sql.exec<{ seq: number; before_json: string; heads_json: string }>('SELECT seq, before_json, heads_json FROM review_hands ORDER BY seq').toArray()
    .map((row) => ({ seq: row.seq, before: PeopleSchema.parse(JSON.parse(row.before_json)), heads: HeadsSchema.parse(JSON.parse(row.heads_json)) }));
  if (!version) return { version: null, asked: [], marks: [], hands };
  type FileRow = { path: string; repo_id: string; status: ReviewChange['status']; before: string | null; after: string | null; additions: number | null; deletions: number | null; fingerprint: string; held_by_json: string };
  type MarkRow = { principal_id: string; decision: ReviewDecision; note: string | null; note_id: string | null; via: string | null; at: string };
  return {
    version: {
      n: version.n, at: version.at, by: version.by, repositories: CommitsSchema.parse(JSON.parse(version.repositories_json)),
      files: sql.exec<FileRow>('SELECT path, repo_id, status, before, after, additions, deletions, fingerprint, held_by_json FROM review_files WHERE n=? ORDER BY path', version.n).toArray()
        .map(({ repo_id: repoId, held_by_json: heldBy, ...file }) => ({ ...file, repoId, heldBy: PeopleSchema.parse(JSON.parse(heldBy)) })),
    },
    asked: sql.exec<{ principal_id: string }>('SELECT principal_id FROM review_asked ORDER BY position').toArray().map((row) => row.principal_id),
    marks: sql.exec<MarkRow>('SELECT principal_id, decision, note, note_id, via, at FROM review_marks WHERE mark IN (SELECT MAX(mark) FROM review_marks WHERE n=? GROUP BY principal_id) ORDER BY mark', version.n).toArray()
      .map(({ principal_id: principalId, note_id: noteId, ...mark }) => ({ ...mark, principalId, noteId })),
    hands,
  };
}

/** The handle changes hands with the repositories at `heads`. While no commit was made, the next holders' own is still
 * nothing, so only the first of several changes at the same commits is kept. */
export function recordHand(storage: DurableObjectStorage, before: readonly string[], heads: Readonly<Record<string, string>>): void {
  const last = storage.sql.exec<{ heads_json: string }>('SELECT heads_json FROM review_hands ORDER BY seq DESC LIMIT 1').toArray()[0];
  const now = JSON.stringify(Object.fromEntries(Object.entries(heads).sort(([left], [right]) => left < right ? -1 : 1)));
  if (last?.heads_json === now) return;
  storage.sql.exec('INSERT INTO review_hands(before_json, heads_json) VALUES (?, ?)', JSON.stringify(before), now);
  storage.sql.exec('DELETE FROM review_hands WHERE seq <= (SELECT MAX(seq) FROM review_hands) - ?', HANDS_MAX);
}

/** Asks `people` in place of whoever was asked. `version`: the commits and files of a new one, read from the review as
 * it was at `seen` (its number, 0 before the first), or null when what is asked about is that version still. */
export function askReview(storage: DurableObjectStorage, input: ReviewAsk): void {
  const { sql } = storage;
  storage.transactionSync(() => {
    const newest = sql.exec<{ n: number }>('SELECT COALESCE(MAX(n), 0) AS n FROM review_versions').one().n;
    if (newest !== input.seen) throw new Error('Somebody asked at the same time: look at the review again');
    if (input.version) {
      const n = newest + 1;
      sql.exec('INSERT INTO review_versions(n, at, by, repositories_json) VALUES (?, ?, ?, ?)', n, new Date().toISOString(), input.by, JSON.stringify(input.version.repositories));
      for (const file of input.version.files) {
        sql.exec('INSERT INTO review_files(n, path, repo_id, status, before, after, additions, deletions, fingerprint, held_by_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          n, file.path, file.repoId, file.status, file.before, file.after, file.additions, file.deletions, file.fingerprint, JSON.stringify(file.heldBy));
      }
      sql.exec('DELETE FROM review_hands WHERE seq <= ?', input.version.lastHand);
    } else if (newest === 0) throw new Error('Nobody asked for a review here yet');
    sql.exec('DELETE FROM review_asked');
    input.people.forEach((principalId, position) => { sql.exec('INSERT INTO review_asked(principal_id, position) VALUES (?, ?)', principalId, position); });
  });
}

/** What `principalId` says of version `n`, which has to be the newest. */
export function markReview(storage: DurableObjectStorage, n: number, mark: Omit<ReviewMark, 'at'>): void {
  const newest = storage.sql.exec<{ n: number }>('SELECT COALESCE(MAX(n), 0) AS n FROM review_versions').one().n;
  if (newest === 0) throw new Error('Nobody asked for a review here yet');
  if (n !== newest) throw new Error(`Version ${newest} is out: look at what changed since version ${n} first`);
  storage.sql.exec('INSERT INTO review_marks(n, principal_id, decision, note, note_id, via, at) VALUES (?, ?, ?, ?, ?, ?, ?)', n, mark.principalId, mark.decision, mark.note, mark.noteId, mark.via, new Date().toISOString());
}

/** `changes` with who held the handle while each became what it is: as in `previous` where it reads the same, else
 * whoever held it when it last came to read so. `points`: each change of hands, oldest first (at one that can't be read,
 * both sides of it count); `holders`: who holds it now. */
export function heldFiles(changes: readonly ReviewChange[], previous: readonly ReviewFile[], points: readonly ReviewPoint[], holders: readonly string[]): ReviewFile[] {
  const known = new Map(previous.map((file) => [file.path, file]));
  return changes.map((change) => {
    const same = known.get(change.path);
    if (same?.fingerprint === change.fingerprint) return { ...change, heldBy: same.heldBy };
    let heldBy = holders;
    for (const hand of points.toReversed()) {
      if (hand.fingerprints !== null && hand.fingerprints.get(change.path) !== change.fingerprint) break;
      heldBy = hand.fingerprints === null ? [...new Set([...heldBy, ...hand.before])] : hand.before;
    }
    return { ...change, heldBy };
  });
}
