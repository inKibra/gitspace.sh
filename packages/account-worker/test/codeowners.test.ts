// CODEOWNERS is read as GitHub's documentation says ("About code owners"): its example file is here line by line.
import { describe, expect, it } from 'vitest';
import { readCodeOwners } from '../src/codeowners.js';

const ownersOf = (text: string, path: string): readonly string[] | null => readCodeOwners(text).ruleFor(path)?.owners ?? null;

describe('GitHub’s documented examples', () => {
  const EXAMPLE = [
    '# This is a comment.', '',
    '*       @global-owner1 @global-owner2',
    '*.js    @js-owner #This is an inline comment.',
    '*.go docs@example.com',
    '*.txt @octo-org/octocats',
    '/build/logs/ @doctocat',
    'docs/* docs@example.com',
    'apps/ @octocat',
    '/docs/ @doctocat',
    '/scripts/ @doctocat @octocat',
    '**/logs @octocat',
  ];
  const upTo = (line: string): string => EXAMPLE.slice(0, EXAMPLE.findIndex((one) => one.startsWith(line)) + 1).join('\n');

  it('gives everything to the default owners until a later line matches, which then decides alone', () => {
    const text = EXAMPLE.join('\n');
    expect(ownersOf(text, 'README.md')).toEqual(['@global-owner1', '@global-owner2']);
    expect(ownersOf(text, 'src/deep/app.js')).toEqual(['@js-owner']);
    expect(ownersOf(text, 'main.go')).toEqual(['docs@example.com']);
    expect(ownersOf(text, 'notes/list.txt')).toEqual(['@octo-org/octocats']);
    expect(ownersOf(text, 'scripts/build/run.js')).toEqual(['@doctocat', '@octocat']);
    expect(readCodeOwners(text)).toMatchObject({ skipped: [], rules: expect.arrayContaining([{ line: 4, pattern: '*.js', owners: ['@js-owner'] }]) });
  });

  it.each([
    // [the last line that counts, a path, whether that line decides about it]
    ['/build/logs/', 'build/logs/today.log', true], ['/build/logs/', 'build/logs/2026/today.log', true], ['/build/logs/', 'app/build/logs/today.log', false], ['/build/logs/', 'build/logs', false],
    ['docs/*', 'docs/getting-started.md', true], ['docs/*', 'docs/build-app/troubleshooting.md', false], ['docs/*', 'site/docs/index.md', false],
    ['apps/', 'apps/shop/index.ts', true], ['apps/', 'tools/apps/cli.ts', true], ['apps/', 'apps', false], ['apps/', 'myapps/cli.ts', false],
    ['/docs/', 'docs/build-app/troubleshooting.md', true], ['/docs/', 'site/docs/index.md', false],
    ['**/logs', 'build/logs/a.md', true], ['**/logs', 'scripts/logs/a.md', true], ['**/logs', 'deeply/nested/logs/a.md', true], ['**/logs', 'logs/a.md', true], ['**/logs', 'deeply/logs.md', false],
  ])('%s and %s: %s', (line, path, decides) => {
    expect(readCodeOwners(upTo(line)).ruleFor(path)?.pattern === line).toBe(decides);
  });

  it('takes the owners away where a line names none, or gives that place its own', () => {
    expect(ownersOf('/apps/ @octocat\n/apps/github', 'apps/github/index.ts')).toEqual([]);
    expect(ownersOf('/apps/ @octocat\n/apps/github', 'apps/shop.ts')).toEqual(['@octocat']);
    expect(ownersOf('/apps/ @octocat\n/apps/github @doctocat', 'apps/github/index.ts')).toEqual(['@doctocat']);
  });

  it('skips what gitignore knows and CODEOWNERS doesn’t, and the lines with a mistake, and says which', () => {
    const read = readCodeOwners(['* @ada', '\\#notes.md @bo', '!src/ @bo', 'src/[ab].ts @bo', 'src/ @bo oven', 'my recipes/ @bo', 'src/*** @bo', 'docs/ @-bo', 'docs/ @bo/'].join('\n'));
    expect(read.skipped.map(({ line }) => line)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    expect(read.skipped[3]).toEqual({ line: 5, text: 'src/ @bo oven', why: 'oven isn’t a person, a team or an email' });
    // A skipped line decides nothing: the one before it still does.
    for (const path of ['#notes.md', 'src/a.ts', 'docs/index.md']) expect(read.ruleFor(path)).toMatchObject({ line: 1 });
  });
});

it('reads spaces, umlauts, capitals and signs in names as they are written', () => {
  const text = ['/Rezepte\\ für\\ Weihnachten/ @ada', '/Bäckerei/Öfen/*.md @bo', '/menu(old).ts @cy', '/a+b/v1.2/ @dee', 'price?.csv @eli', '/😀?.md @fay'].join('\r\n');
  expect(ownersOf(text, 'Rezepte für Weihnachten/Stollen.md')).toEqual(['@ada']);
  expect(ownersOf(text, 'Bäckerei/Öfen/Steinofen.md')).toEqual(['@bo']);
  expect(ownersOf(text, 'bäckerei/Öfen/Steinofen.md')).toBeNull();
  expect(ownersOf(text, 'menu(old).ts')).toEqual(['@cy']);
  expect(ownersOf(text, 'a+b/v1.2/x')).toEqual(['@dee']);
  expect(ownersOf(text, 'a+b/v1x2/x')).toBeNull();
  expect(ownersOf(text, 'shop/price1.csv')).toEqual(['@eli']);
  expect(ownersOf(text, 'shop/price.csv')).toBeNull();
  expect(ownersOf(text, '😀🥐.md')).toEqual(['@fay']);
});

it.each([
  ['/src/**/test.ts', 'src/test.ts', true], ['/src/**/test.ts', 'src/a/b/test.ts', true], ['/src/**/test.ts', 'lib/src/test.ts', false],
  ['logs/**', 'logs/a/b.md', true], ['logs/**', 'logs', false], ['/*', 'README.md', true], ['/*', 'src/a.ts', false],
  ['src/a*', 'src/api/index.ts', true], ['src/a**z', 'src/abcz', true], ['src/a**z', 'src/a/b/z', false], ['a/**/b/**/c/', 'a/x/b/c/d', true], ['a/**/b/**/c/', 'a/x/b/c', false],
])('%s takes %s: %s', (pattern, path, taken) => {
  expect(readCodeOwners(`${pattern} @ada`).ruleFor(path) !== null).toBe(taken);
});

// A test here can't take the time, since a Worker's clock stands still: a matcher that is held up doesn't come back.
it('reads the file of a large company, and isn’t held up by a pattern made to', () => {
  const lines = ['* @riverbend/bakers'];
  for (let shop = 0; shop < 400; shop++) for (let team = 0; team < 20; team++) lines.push(team % 10 === 9 ? `/shops/shop-${shop}/team-${team}/` : `/shops/shop-${shop}/team-${team}/**/*.${team % 2 ? 'ts' : 'css'} @riverbend/team-${team} @person-${shop}`);
  const owners = readCodeOwners(lines.join('\n')), paths = Array.from({ length: 500 }, (_, file) => `shops/shop-${file % 400}/team-${file % 20}/src/pages/page-${file}.${file % 2 ? 'ts' : 'css'}`);
  expect(owners.rules).toHaveLength(8_001);
  const found = paths.map((path) => owners.ruleFor(path));
  expect(found[0]?.owners).toEqual(['@riverbend/team-0', '@person-0']);
  expect(found[9]?.owners).toEqual([]);

  const slow = readCodeOwners(`${'*a'.repeat(60)}*b @ada\n${'**/a/'.repeat(30)}b @ada`);
  expect(slow.ruleFor('a'.repeat(3_000))).toBeNull();
  expect(slow.ruleFor('a/'.repeat(1_000))).toBeNull();
});
