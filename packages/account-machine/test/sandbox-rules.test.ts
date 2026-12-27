import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hasOtherRules, isBehind, RULES_BUILD, TIGHTENED } from '@gitspace/supervisor';

const packages = join(import.meta.dir, '../..');
/** The code of `path` from the line `from` matches to the next that is `to`, without its comments. */
async function code(path: string, from: RegExp, to: string): Promise<string> {
  const lines = (await readFile(join(packages, path), 'utf8')).split('\n'), start = lines.findIndex(line => from.test(line)), end = lines.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`${path} has no part that starts with ${from} any more: name where the rules are now`);
  return lines.slice(start, end + 1).filter(line => !/^\s*(?:\/\/|\/?\*)/u.test(line)).join('\n');
}

test('a change of the sandbox’s rules says whether it has to reach what already runs', async () => {
  // The launcher as it is built, for each architecture, and every place that says what it is to apply.
  const parts = [
    ...[...(await readFile(join(packages, 'supervisor/src/launcher-binaries.ts'), 'utf8')).matchAll(/ sha256: '([0-9a-f]{64})'/gu)].map(([, digest]) => digest),
    await code('supervisor/src/seatbelt.ts', /^(?:export )?(?:const|function) /u, '}'),
    await code('supervisor/src/command-sandbox.ts', /^const LINUX_SYSTEM = /u, ''),
    await code('supervisor/src/command-sandbox.ts', /^ {2}async grants\(/u, '  }'),
    await code('supervisor/src/command-sandbox.ts', /^ {2}private async policy\(/u, '  }'),
    await code('account-machine/src/container-engines.ts', /^const SYSTEM = /u, 'const IDLE_SECONDS = 15 * 60;'),
    await code('account-machine/src/container-engines.ts', /^ {4}const settings = /u, '    ];'),
  ];
  expect(parts.length).toBe(8);
  const now = createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
  if (now !== RULES_BUILD) throw new Error(`The rules of the command sandbox changed. Decide, in supervisor/src/rules.ts: if this closes a hole, add a line to TIGHTENED, and machines end what runs by the old rules; if not, add none. Then set RULES_BUILD to '${now}'.`);
  expect(TIGHTENED.every(reason => reason.length > 20 && reason.endsWith('.'))).toBe(true);
});

test('only rules that keep in less are behind; others of an earlier release are merely older', () => {
  const now = { level: 'full', rules: 2, build: 'now' } as const;
  const held = [null, { level: 'full', rules: 1, build: 'then' }, { level: 'partial', rules: 2, build: 'now' }, { level: 'full', rules: 2, build: 'then' }, { level: 'full', rules: 2 }, now] as const;
  expect(held.map(each => isBehind(each, now))).toEqual([true, true, true, false, false, false]);
  expect(held.map(each => hasOtherRules(each, now))).toEqual([true, true, true, true, true, false]);
});
