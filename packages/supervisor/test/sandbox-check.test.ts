import { expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCommandSandbox, describeSandboxCheck } from '../src/sandbox-check.js';
import { measureCommandSandbox, sandboxLevel } from '../src/command-sandbox.js';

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
