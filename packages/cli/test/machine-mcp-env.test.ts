import { afterAll, expect, it } from 'bun:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(import.meta.dir, '..', 'src', 'index.ts');
const homes: string[] = [];
afterAll(async () => { for (const home of homes) await rm(home, { recursive: true, force: true }); });

async function gitspace(home: string, args: string[], stdin = ''): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn([process.execPath, CLI, 'machine', 'mcp', 'env', ...args], {
    stdin: new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, HOME: home, GITSPACE_CONFIG_HOME: join(home, 'config') },
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}

it('sets a value from stdin into ~/.gitspace/mcp/<connection>.env, lists names only, and unset removes it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gitspace-mcp-env-cli-'));
  homes.push(home);
  const value = `ledger-${crypto.randomUUID()}`;
  const file = join(home, '.gitspace', 'mcp', 'ledger.env');

  expect(await gitspace(home, ['set', 'ledger', 'LEDGER_KEY'], `${value}\n`)).toEqual({ code: 0, out: 'Set LEDGER_KEY for ledger. The server gets it at its next start.\n', err: '' });
  expect(await readFile(file, 'utf8')).toBe(`LEDGER_KEY=${value}\n`);
  expect((await stat(file)).mode & 0o777).toBe(0o600);

  const listed = await gitspace(home, ['list', 'ledger']);
  expect(listed).toEqual({ code: 0, out: 'LEDGER_KEY\n', err: '' });

  expect((await gitspace(home, ['unset', 'ledger', 'LEDGER_KEY'])).out).toBe('Removed LEDGER_KEY for ledger\n');
  expect((await gitspace(home, ['list', 'ledger'])).out).toBe('No values are set for ledger on this computer\n');
  expect((await gitspace(home, ['unset', 'ledger', 'LEDGER_KEY'])).out).toBe('LEDGER_KEY was not set for ledger\n');
});

it('refuses a connection id that is not a file name and a value name that is not a variable', async () => {
  const home = await mkdtemp(join(tmpdir(), 'gitspace-mcp-env-cli-'));
  homes.push(home);
  const escape = await gitspace(home, ['set', '../config', 'LEDGER_KEY'], 'x');
  expect(escape.code).toBe(1);
  expect(escape.err).toContain('"../config" is not a connection id');
  const lower = await gitspace(home, ['set', 'ledger', 'ledger_key'], 'x');
  expect(lower.err).toContain('"ledger_key" is not a value name');
});
