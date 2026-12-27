// A workspace's review, in the workspace's own object beside its notes: its versions (sets of commits), who is asked, and
// what each person said of which version. A mark is never changed; the same person's next one replaces it. An LGTM stands
// over the next versions while the files it was for read the same (`reviewStanding`).
// Whether a file's change is somebody's own is kept with the version: who held the handle while it became what it is.
// For that, `review_hands` records the commits each time the handle changes hands, until the next version has read them.
import type { ReviewDecision, WorkspaceReview } from '@gitspace/protocol/rpc-contract';
import { z } from 'zod';
import type { OwnersRule } from './codeowners.js';

type Version = NonNullable<WorkspaceReview['version']>;
/** Each repository's head and the base it is compared with, by repository id. `began`: that base is where the workspace
 * began, since the branch can't be compared with its base branch. */
export type ReviewCommits = Record<string, { path: string; head: string; base: string; began?: true }>;
/** A file's change against its base. `before`, `after`: its blob and mode on each side, null where it isn't there.
 * `fingerprint`: the same for as long as the change reads the same, wherever in the file it stands
 * (`cloudReviewChanges`). */
export interface ReviewChange {
  path: string; repoId: string; status: Version['files'][number]['status']; before: string | null; after: string | null;
  additions: number | null; deletions: number | null; fingerprint: string;
}
/** `heldBy`: who held the handle while the file's change became what it is; nobody, while the workspace was free. `rule`:
 * the line of the base branch's CODEOWNERS that decides about it, as the file was when the version was made. */
export interface ReviewFile extends ReviewChange { heldBy: readonly string[]; rule: OwnersRule | null }
/** A repository's CODEOWNERS file (`path`, in the workspace). `problem`: why it wasn't read; `skipped`: its lines that
 * GitHub skips too. */
export interface ReviewOwnersFile { repoId: string; path: string; problem: string | null; skipped: readonly { line: number; text: string; why: string }[] }
/** The handle changed hands at `heads`; `before`: who held it until then. */
export interface ReviewHand { seq: number; before: readonly string[]; heads: Readonly<Record<string, string>> }
/** `n`: the version it was said of; `repositories`: that version's commits. `changed`: the newest version's files whose
 * change isn't what it was then. */
export interface ReviewMark {
  principalId: string; decision: ReviewDecision; note: string | null; noteId: string | null; via: string | null; at: string;
  n: number; repositories: ReviewCommits; changed: readonly string[];
}
export interface StoredReview {
  version: { n: number; at: string; by: string; repositories: ReviewCommits; files: readonly ReviewFile[]; codeowners: readonly ReviewOwnersFile[] } | null;
  asked: readonly string[]; marks: readonly ReviewMark[]; hands: readonly ReviewHand[];
}
/** The review beside each repository's HEAD now. */
export interface ReviewNow extends StoredReview { heads: Readonly<Record<string, string>> }
/** `people` are asked in place of whoever was. `version`: the commits and files of a new one, read from the review as it
 * was at `seen` (its number, 0 before the first) and its changes of hands up to `lastHand`; null when what is asked about
 * is that version still. */
export interface ReviewAsk { seen: number; people: readonly string[]; by: string; version: { repositories: ReviewCommits; files: readonly ReviewFile[]; codeowners: readonly ReviewOwnersFile[]; lastHand: number } | null }
/** The fingerprints the files had when the handle left `before`; null when those commits can't be read any more. */
export interface ReviewPoint { before: readonly string[]; fingerprints: ReadonlyMap<string, string> | null }
/** The team, as CODEOWNERS names it. `names`: whoever each `@login` and email (in small letters) is; `leads`: who may
 * move work into Ship in the project. */
export interface ReviewTeam { names: ReadonlyMap<string, string>; leads: readonly string[] }
/** Whose LGTM a file with owners needs, any one of `people`; `outside`: owners as they are written who are nobody here, a
 * team among them. An owner who made the change himself isn't among them, with one exception: when no other is left, his
 * own counts if he may move work into Ship, else any Lead's (`byLead`). Null for a file nobody owns. */
export interface FileOwners { people: readonly string[]; outside: readonly string[]; byLead: boolean }
export function fileOwners({ rule, heldBy }: Pick<ReviewFile, 'rule' | 'heldBy'>, { names, leads }: ReviewTeam): FileOwners | null {
  if (!rule?.owners.length) return null;
  const known = [...new Set(rule.owners.flatMap((owner) => names.get(owner.toLowerCase()) ?? []))], outside = rule.owners.filter((owner) => !names.has(owner.toLowerCase()));
  const others = known.filter((principalId) => !heldBy.includes(principalId));
  if (others.length || outside.length) return { people: others, outside, byLead: false };
  const own = known.filter((principalId) => leads.includes(principalId));
  return own.length ? { people: own, outside, byLead: false } : { people: leads, outside, byLead: true };
}
/** Where one person is with the newest version. `own`: files that became what they are while they held the handle, and
 * for which their word doesn't count; they aren't asked about them. `left`: those they still have to look at. `said`:
 * their word, if it stands; else `before` is the last thing they said. */
export interface ReviewStanding { own: readonly string[]; left: readonly string[]; said: ReviewMark | null; before: ReviewMark | null }
/** An owner looks at what they own, and when the holder asks them, at files whose owners are nobody here, for which their
 * word counts then too; anybody else at every file. An LGTM stands while none of the person's files changed since: a
 * change taken back leaves nothing to look at. That something has to change is said of one version, and the person looks
 * at the next one again, whatever changed. */
export function reviewStanding({ version, asked, marks }: Pick<StoredReview, 'version' | 'asked' | 'marks'>, principalId: string, team: ReviewTeam): ReviewStanding {
  if (version === null) return { own: [], left: [], said: null, before: null };
  const owned: string[] = [], own: string[] = [], unspoken: string[] = [], others: string[] = [];
  for (const file of version.files) {
    const owners = fileOwners(file, team);
    if (owners?.people.includes(principalId)) owned.push(file.path);
    else if (file.heldBy.includes(principalId)) own.push(file.path);
    else if (owners && !owners.people.length && asked.includes(principalId)) unspoken.push(file.path);
    else others.push(file.path);
  }
  const mine = new Set([...owned, ...unspoken, ...owned.length ? [] : others]), mark = marks.find((one) => one.principalId === principalId) ?? null;
  const left = (mark ? mark.changed : version.files.map(({ path }) => path)).filter((path) => mine.has(path));
  const stands = mark !== null && (mark.n === version.n || mark.decision === 'lgtm' && left.length === 0);
  return { own, left, said: stands ? mark : null, before: stands ? null : mark };
}
/** What one line of a CODEOWNERS file asks for: its files, and whether somebody it takes said LGTM of each, or that
 * something has to change. */
export interface ReviewNeed extends FileOwners { repoId: string; rule: OwnersRule; files: readonly string[]; state: 'waiting' | 'lgtm' | 'changes' }
/** When nobody the line names is here, the word of whoever the holder asked counts, unless they made the change. */
export function reviewNeeds({ version, asked, marks }: Pick<StoredReview, 'version' | 'asked' | 'marks'>, team: ReviewTeam): ReviewNeed[] {
  const needs = new Map<string, ReviewNeed>();
  for (const file of version?.files ?? []) {
    const owners = fileOwners(file, team);
    if (!owners || !file.rule || !version) continue;
    const counts = ({ principalId }: ReviewMark): boolean => owners.people.length ? owners.people.includes(principalId) : asked.includes(principalId) && !file.heldBy.includes(principalId);
    const state = marks.some((mark) => mark.decision === 'changes' && mark.n === version.n && counts(mark)) ? 'changes'
      : marks.some((mark) => mark.decision === 'lgtm' && !mark.changed.includes(file.path) && counts(mark)) ? 'lgtm' : 'waiting';
    // Files of one line can want different people, when one of them made some of the changes.
    const key = JSON.stringify([file.repoId, file.rule.line, owners.people]), need = needs.get(key);
    const both = !need || need.state === state ? state : [need.state, state].includes('changes') ? 'changes' : 'waiting';
    needs.set(key, { ...owners, repoId: file.repoId, rule: file.rule, files: [...need?.files ?? [], file.path], state: both });
  }
  return [...needs.values()].sort((left, right) => right.files.length - left.files.length);
}
/** A review as the lists of those asked and of the workspace's holders show it, kept in the project index. `people`: who
 * is asked, and whoever else has a word that stands; `toLook`: how many files they still have to look at, `again` when
 * they said something of an earlier version. */
export const ReviewSummarySchema = z.object({
  version: z.number().int().positive(), askedBy: z.string(), askedAt: z.string(),
  people: z.array(z.object({ principalId: z.string(), said: z.enum(['lgtm', 'changes']).nullable(), toLook: z.number().int().nonnegative(), again: z.boolean() })),
});
export type ReviewSummary = z.infer<typeof ReviewSummarySchema>;
export function reviewSummary(review: Pick<StoredReview, 'version' | 'asked' | 'marks'>, team: ReviewTeam): ReviewSummary | null {
  const { version, asked, marks } = review;
  if (version === null) return null;
  return {
    version: version.n, askedBy: version.by, askedAt: version.at,
    people: [...new Set([...asked, ...marks.map(({ principalId }) => principalId)])].flatMap((principalId) => {
      const { said, before, left } = reviewStanding(review, principalId, team);
      return said || asked.includes(principalId) ? [{ principalId, said: said?.decision ?? null, toLook: left.length, again: before !== null }] : [];
    }),
  };
}

const CommitsSchema = z.record(z.string(), z.object({ path: z.string(), head: z.string(), base: z.string(), began: z.literal(true).optional() }));
const HeadsSchema = z.record(z.string(), z.string());
const PeopleSchema = z.array(z.string());
const RuleSchema = z.object({ line: z.number().int(), pattern: z.string(), owners: z.array(z.string()) }).nullable();
const OwnersFilesSchema = z.array(z.object({ repoId: z.string(), path: z.string(), problem: z.string().nullable(), skipped: z.array(z.object({ line: z.number().int(), text: z.string(), why: z.string() })) }));
/** Changes of hands kept: the oldest are forgotten, and what changed then counts as the next holders'. */
const HANDS_MAX = 50;

export function createReviewTables(storage: DurableObjectStorage): void {
  storage.sql.exec('CREATE TABLE IF NOT EXISTS review_versions(n INTEGER PRIMARY KEY, at TEXT NOT NULL, by TEXT NOT NULL, repositories_json TEXT NOT NULL, codeowners_json TEXT NOT NULL)');
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS review_files(n INTEGER NOT NULL, path TEXT NOT NULL, repo_id TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('added','modified','deleted')),
    before TEXT, after TEXT, additions INTEGER, deletions INTEGER, fingerprint TEXT NOT NULL, held_by_json TEXT NOT NULL, rule_json TEXT NOT NULL, PRIMARY KEY(n, path))`);
  storage.sql.exec('CREATE TABLE IF NOT EXISTS review_asked(principal_id TEXT PRIMARY KEY, position INTEGER NOT NULL)');
  storage.sql.exec(`CREATE TABLE IF NOT EXISTS review_marks(mark INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER NOT NULL, principal_id TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('lgtm','changes')), note TEXT, note_id TEXT, via TEXT, at TEXT NOT NULL)`);
  storage.sql.exec('CREATE TABLE IF NOT EXISTS review_hands(seq INTEGER PRIMARY KEY AUTOINCREMENT, before_json TEXT NOT NULL, heads_json TEXT NOT NULL)');
}

/** The newest version with its files, who is asked, each person's last word, and the changes of hands since. */
export function readReview(storage: DurableObjectStorage): StoredReview {
  const { sql } = storage;
  const version = sql.exec<{ n: number; at: string; by: string; repositories_json: string; codeowners_json: string }>('SELECT n, at, by, repositories_json, codeowners_json FROM review_versions ORDER BY n DESC LIMIT 1').toArray()[0];
  const hands = sql.exec<{ seq: number; before_json: string; heads_json: string }>('SELECT seq, before_json, heads_json FROM review_hands ORDER BY seq').toArray()
    .map((row) => ({ seq: row.seq, before: PeopleSchema.parse(JSON.parse(row.before_json)), heads: HeadsSchema.parse(JSON.parse(row.heads_json)) }));
  if (!version) return { version: null, asked: [], marks: [], hands };
  type FileRow = { path: string; repo_id: string; status: ReviewChange['status']; before: string | null; after: string | null; additions: number | null; deletions: number | null; fingerprint: string; held_by_json: string; rule_json: string };
  type MarkRow = { n: number; principal_id: string; decision: ReviewDecision; note: string | null; note_id: string | null; via: string | null; at: string; repositories_json: string };
  return {
    version: {
      n: version.n, at: version.at, by: version.by, repositories: CommitsSchema.parse(JSON.parse(version.repositories_json)), codeowners: OwnersFilesSchema.parse(JSON.parse(version.codeowners_json)),
      files: sql.exec<FileRow>('SELECT path, repo_id, status, before, after, additions, deletions, fingerprint, held_by_json, rule_json FROM review_files WHERE n=? ORDER BY path', version.n).toArray()
        .map(({ repo_id: repoId, held_by_json: heldBy, rule_json: rule, ...file }) => ({ ...file, repoId, heldBy: PeopleSchema.parse(JSON.parse(heldBy)), rule: RuleSchema.parse(JSON.parse(rule)) })),
    },
    asked: sql.exec<{ principal_id: string }>('SELECT principal_id FROM review_asked ORDER BY position').toArray().map((row) => row.principal_id),
    marks: sql.exec<MarkRow>('SELECT m.n, m.principal_id, m.decision, m.note, m.note_id, m.via, m.at, v.repositories_json FROM review_marks m JOIN review_versions v ON v.n=m.n WHERE m.mark IN (SELECT MAX(mark) FROM review_marks GROUP BY principal_id) ORDER BY m.mark').toArray()
      .map(({ principal_id: principalId, note_id: noteId, repositories_json: repositories, ...mark }) => ({
        ...mark, principalId, noteId, repositories: CommitsSchema.parse(JSON.parse(repositories)),
        changed: sql.exec<{ path: string }>('SELECT f.path FROM review_files f LEFT JOIN review_files e ON e.n=? AND e.path=f.path WHERE f.n=? AND e.fingerprint IS NOT f.fingerprint ORDER BY f.path', mark.n, version.n).toArray().map(({ path }) => path),
      })),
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
      sql.exec('INSERT INTO review_versions(n, at, by, repositories_json, codeowners_json) VALUES (?, ?, ?, ?, ?)', n, new Date().toISOString(), input.by, JSON.stringify(input.version.repositories), JSON.stringify(input.version.codeowners));
      for (const file of input.version.files) {
        sql.exec('INSERT INTO review_files(n, path, repo_id, status, before, after, additions, deletions, fingerprint, held_by_json, rule_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          n, file.path, file.repoId, file.status, file.before, file.after, file.additions, file.deletions, file.fingerprint, JSON.stringify(file.heldBy), JSON.stringify(file.rule));
      }
      sql.exec('DELETE FROM review_hands WHERE seq <= ?', input.version.lastHand);
      // An earlier version's files are read only for who last spoke of it.
      sql.exec('DELETE FROM review_files WHERE n<>? AND n NOT IN (SELECT n FROM review_marks WHERE mark IN (SELECT MAX(mark) FROM review_marks GROUP BY principal_id))', n);
    } else if (newest === 0) throw new Error('Nobody asked for a review here yet');
    sql.exec('DELETE FROM review_asked');
    input.people.forEach((principalId, position) => { sql.exec('INSERT INTO review_asked(principal_id, position) VALUES (?, ?)', principalId, position); });
  });
}

/** What `principalId` says of version `n`, which has to be the newest. */
export function markReview(storage: DurableObjectStorage, n: number, mark: Omit<ReviewMark, 'at' | 'n' | 'repositories' | 'changed'>): void {
  const newest = storage.sql.exec<{ n: number }>('SELECT COALESCE(MAX(n), 0) AS n FROM review_versions').one().n;
  if (newest === 0) throw new Error('Nobody asked for a review here yet');
  if (n !== newest) throw new Error(`Version ${newest} is out: look at what changed since version ${n} first`);
  storage.sql.exec('INSERT INTO review_marks(n, principal_id, decision, note, note_id, via, at) VALUES (?, ?, ?, ?, ?, ?, ?)', n, mark.principalId, mark.decision, mark.note, mark.noteId, mark.via, new Date().toISOString());
}

/** `changes` with who held the handle while each became what it is: as in `previous` where it reads the same, else
 * whoever held it when it last came to read so. `points`: each change of hands, oldest first (at one that can't be read,
 * both sides of it count); `holders`: who holds it now. */
export function heldFiles(changes: readonly ReviewChange[], previous: readonly ReviewFile[], points: readonly ReviewPoint[], holders: readonly string[]): Omit<ReviewFile, 'rule'>[] {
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
