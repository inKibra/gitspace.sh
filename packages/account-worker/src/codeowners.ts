// A repository's CODEOWNERS file, read as GitHub reads it: who has to look at which path. Its patterns are gitignore's
// without escapes for `#`, without `!` and without `[ ]`; the last line that matches a path decides, also when it names
// nobody. A line GitHub can't read is skipped, and said.

/** Where GitHub looks, in this order: the first one there is the one that counts. */
export const CODEOWNERS_PATHS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'] as const;
/** GitHub doesn't load a file of 3 MB or more. */
export const CODEOWNERS_MAX_BYTES = 3 * 1024 * 1024;

/** `line`: its number in the file, from 1. `owners`: as written, `@login`, `@org/team` or an email; none, when the line
 * takes the owners away from what it matches. */
export interface OwnersRule { line: number; pattern: string; owners: readonly string[] }
export interface SkippedLine { line: number; text: string; why: string }
export interface CodeOwners {
  rules: readonly OwnersRule[];
  skipped: readonly SkippedLine[];
  /** The line that decides about a path; null when none matches it. */
  ruleFor(path: string): OwnersRule | null;
}

const OWNER = /^(?:@[a-z\d](?:[a-z\d-]*[a-z\d])?(?:_[a-z\d]+)?(?:\/[a-z\d](?:[\w.-]*[a-z\d_])?)?|[^\s@]+@[^\s@]+\.[^\s@]+)$/iu;

/** The words of a line up to its comment. A backslash keeps the space after it in the word; `#` begins a comment only at
 * the start of a word. */
function wordsOf(line: string): string[] {
  const words: string[] = [];
  let word = '';
  for (let at = 0; at < line.length; at++) {
    const char = line[at]!;
    if (char === '\\' && at + 1 < line.length) { word += char + line[++at]!; continue; }
    if (char === ' ' || char === '\t') { if (word) words.push(word); word = ''; continue; }
    if (char === '#' && !word) return words;
    word += char;
  }
  if (word) words.push(word);
  return words;
}

/** Why GitHub skips a line with this pattern; null when it reads it. */
function patternRefusal(pattern: string): string | null {
  if (pattern.startsWith('!')) return 'A pattern can’t begin with !';
  if (pattern.startsWith('\\#')) return 'A pattern can’t begin with #';
  if (/(?<!\\)[[\]]/u.test(pattern)) return 'A pattern can’t have [ or ]';
  if (/(?<!\\)(?:\\\\)*\\$/u.test(pattern)) return 'A pattern can’t end with \\';
  if (/\*{3}/u.test(pattern)) return 'A pattern can’t have ***';
  return null;
}

const MANY = 0, ONE = 1;
/** A folder or file name of a pattern: a word, or its characters with any number of them (`MANY`) or any one (`ONE`).
 * `MANY` alone is `**`: any folders. */
type Name = string | readonly (string | typeof MANY | typeof ONE)[] | typeof MANY;
/** A folder's or file's name in a path, and its characters. */
interface PathName { word: string; chars: readonly string[] }
/** What a pattern takes at its end: the files under a folder of that name, only a file itself, or either. */
interface Matcher { names: readonly Name[]; end: 'under' | 'itself' | 'either' }

/** The pattern begins at the root when it has a slash before its end, else it may stand anywhere. What it names may be a
 * folder, whose files it then takes, unless it ends in `/*`, which takes only what is directly there. */
function matcherOf(pattern: string): Matcher {
  const body = pattern.replace(/^\//u, '').replace(/\/$/u, ''), rooted = pattern.startsWith('/') || body.includes('/');
  const names = body.split('/').map((name): Name => {
    if (name === '**') return MANY;
    const pieces: (string | typeof MANY | typeof ONE)[] = [], chars = [...name];
    for (let at = 0; at < chars.length; at++) {
      const char = chars[at]!;
      if (char === '\\') pieces.push(chars[++at] ?? char);
      else if (char !== '*') pieces.push(char === '?' ? ONE : char);
      else if (pieces.at(-1) !== MANY) pieces.push(MANY);
    }
    return pieces.every((piece) => typeof piece === 'string') ? pieces.join('') : pieces;
  });
  return { names: rooted ? names : [MANY, ...names], end: pattern.endsWith('/') ? 'under' : rooted && body.split('/').at(-1) === '*' ? 'itself' : 'either' };
}

/** Goes back only to the last `MANY`, so the time grows with the two lengths, whatever the pattern. */
function nameMatches(name: readonly (string | typeof MANY | typeof ONE)[], text: readonly string[]): boolean {
  let at = 0, char = 0, many = -1, from = 0;
  while (char < text.length) {
    if (at < name.length && (name[at] === ONE || name[at] === text[char])) { at++; char++; }
    else if (name[at] === MANY) { many = at++; from = char; }
    else if (many >= 0) { at = many + 1; char = ++from; }
    else return false;
  }
  while (name[at] === MANY) at++;
  return at === name.length;
}

function matches({ names, end }: Matcher, path: readonly PathName[]): boolean {
  // Most lines begin with a folder's name and aren't about this path: those are over here.
  let plain = 0;
  for (; typeof names[plain] === 'string'; plain++) if (names[plain] !== path[plain]?.word) return false;
  // How many of the path's names the pattern's names so far may have taken, smallest first.
  let taken: number[] = [plain];
  for (const name of plain ? names.slice(plain) : names) {
    const least = taken[0]!;
    if (name === MANY) taken = Array.from({ length: path.length - least + 1 }, (_, more) => least + more);
    else taken = taken.filter((count) => count < path.length && (typeof name === 'string' ? name === path[count]!.word : nameMatches(name, path[count]!.chars))).map((count) => count + 1);
    if (!taken.length) return false;
  }
  switch (end) {
    case 'under': return taken[0]! < path.length;
    case 'itself': return taken.at(-1) === path.length;
    // `logs/**` takes what is in the folder, not a file called logs.
    case 'either': return names.at(-1) !== MANY || taken[0]! < path.length;
  }
}

export function readCodeOwners(text: string): CodeOwners {
  const rules: (OwnersRule & { matcher: Matcher })[] = [], skipped: SkippedLine[] = [];
  for (const [index, raw] of text.replace(/^\uFEFF/u, '').split(/\r\n|\n|\r/u).entries()) {
    const [pattern, ...owners] = wordsOf(raw), line = index + 1;
    if (pattern === undefined) continue;
    const wrong = owners.find((owner) => !OWNER.test(owner));
    const why = patternRefusal(pattern) ?? (wrong === undefined ? null : `${wrong} isn’t a person, a team or an email`);
    if (why !== null) skipped.push({ line, text: raw.trim(), why });
    else rules.push({ line, pattern, owners, matcher: matcherOf(pattern) });
  }
  return {
    rules: rules.map(({ line, pattern, owners }) => ({ line, pattern, owners })), skipped,
    ruleFor(path) {
      const names = path.split('/').map((word) => ({ word, chars: [...word] })), rule = rules.findLast(({ matcher }) => matches(matcher, names));
      return rule ? { line: rule.line, pattern: rule.pattern, owners: rule.owners } : null;
    },
  };
}
