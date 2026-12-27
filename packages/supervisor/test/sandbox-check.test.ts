import { expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkCommandSandbox, checkCommandSandboxApart, describeSandboxCheck } from '../src/sandbox-check.js';
import { commandSandbox, measureCommandSandbox, sandboxLevel } from '../src/command-sandbox.js';

test('the check tries the whole boundary with the launcher from the folder it is given', async () => {
  const launchers = await mkdtemp(join(tmpdir(), 'gitspace-launchers-'));
  try {
    const level = sandboxLevel(await measureCommandSandbox(launchers));
    const check = await checkCommandSandbox({ programs: null, launchers });
    expect(check.level).toBe(level);
    expect(check.results.filter(result => !result.held && !result.network && !result.gap)).toEqual([]);
    expect(describeSandboxCheck(check).text).toContain(level === 'full' ? 'Command sandbox: Full' : level === 'partial' ? 'Partial' : 'Not sandboxed');
    expect((await readdir(launchers)).every(name => name.startsWith('launcher-'))).toBe(true);
  } finally { await rm(launchers, { recursive: true, force: true }); }
}, 60_000);

test('a machine runs it in a process of its own and stays as it is', async () => {
  const programs = [join(import.meta.dir, '../../..'), dirname(process.execPath)], home = process.env.GITSPACE_SUPERVISOR_HOME;
  const { results } = await checkCommandSandboxApart({ programs });
  if (sandboxLevel(await measureCommandSandbox(await mkdtemp(join(homedir(), '.launchers-')))) === 'none') { expect(results).toEqual([]); return; }
  expect(results.filter(result => !result.held && !result.network && !result.gap)).toEqual([]);
  // A process supervisor and its worker start inside too.
  expect(results.map(({ name }) => name)).toContain('A supervisor inside starts, watches and stops a terminal');
  expect([commandSandbox(), process.env.GITSPACE_SUPERVISOR_HOME]).toEqual([null, home]);
}, 60_000);
