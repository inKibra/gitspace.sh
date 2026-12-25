#!/usr/bin/env bun
// Fails when a private name (a customer, a company's domain, a real project) is in a tracked file, in a file name, or in
// a commit that no remote has yet. This repository is public and the names are not in it: they come from
// `.private-names` at the root, which Git ignores, or from the variable PRIVATE_NAMES, one name per line; `#` starts a
// comment.
//
// Case doesn't matter, and neither do spaces, `-` and `_` between words: `Crumb Co` also finds `crumb-co` and
// `statusCrumbCo`. A name of up to four characters is found only as a whole word.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const listFile = join(root, '.private-names');
const WHOLE_WORD_MAX = 4;

function git(...args: string[]): string {
  const run = Bun.spawnSync(['git', ...args], { cwd: root, maxBuffer: 1024 * 1024 * 1024 });
  if (run.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${run.stderr.toString().trim()}`);
  return run.stdout.toString();
}

const listed = [existsSync(listFile) ? readFileSync(listFile, 'utf8') : '', process.env.PRIVATE_NAMES ?? ''].join('\n');
const names = [...new Set(listed.split('\n').map((line) => line.replace(/#.*/u, '').trim().toLowerCase()).filter(Boolean))];
if (names.length === 0) {
  console.error('No names to look for. Put them in .private-names at the root, one per line (Git ignores that file), or in the variable PRIVATE_NAMES.');
  process.exit(2);
}

const patterns = names.map((name) => {
  const words = name.split(/[\s_-]+/u).filter(Boolean).map((word) => word.replace(/[\\^$.*+?()[\]{}|/]/gu, '\\$&'));
  const text = words.join('[\\s_-]*');
  return { name, pattern: new RegExp(name.length <= WHOLE_WORD_MAX ? `(?<![a-z0-9])${text}(?![a-z0-9])` : text, 'iu') };
});

const found: string[] = [];
function look(where: string, text: string): void {
  for (const { name, pattern } of patterns) if (pattern.test(text)) found.push(`${where}: ${name}`);
}

for (const path of git('ls-files', '-z').split('\0').filter(Boolean)) {
  look(`${path} (file name)`, path);
  const file = join(root, path);
  if (!existsSync(file) || !statSync(file).isFile()) continue;
  const source = readFileSync(file);
  if (source.includes(0)) continue;
  source.toString('utf8').split('\n').forEach((line, index) => look(`${path}:${index + 1}`, line));
}

const unpushed = git('rev-list', 'HEAD', '--not', '--remotes').split('\n').filter(Boolean);
for (const commit of unpushed) {
  const short = commit.slice(0, 8);
  look(`commit ${short}, message`, git('log', '-1', '--format=%B', commit));
  let path = '';
  for (const line of git('show', '--format=', '--unified=0', '--no-color', '--no-ext-diff', commit).split('\n')) {
    if (line.startsWith('+++ ')) path = line.slice(4).replace(/^b\//u, '');
    else if (line.startsWith('+')) look(`commit ${short}, ${path}`, line.slice(1));
  }
}

if (found.length > 0) {
  console.error([...new Set(found)].join('\n'));
  console.error('\nReplace these with invented names (Crumb & Co, Riverbend Bakery, Maya). A name in a commit stays public after a later commit removes it: rewrite that commit before pushing.');
  process.exit(1);
}
console.log(`None of the ${names.length} private names is in the repository or in the ${unpushed.length} commits not pushed yet.`);
