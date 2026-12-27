// Logins of the computer's user that a project's workspaces may use (`machine-logins.ts` in `protocol`), with real
// commands inside each boundary this computer can apply. The logins are made up, in a home folder of the test's own.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, readlink, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CommandSandbox, commandSandbox, configureCommandSandbox, confinedCommand, daemonClientForProject, foundLogins, type ToolLogin } from '@gitspace/supervisor';
import { BoundaryRenewal, LOGIN_ENDED, LOGIN_WITHHELD } from '../src/boundary-renewal.js';
import { allInside, applyCommandSandboxSetting, commandSandboxReport, loginsHere, startCommandSandbox } from '../src/command-sandbox.js';
import { WorkspaceHubTerminalCoordinator } from '../src/workspace-hub.js';
import { boundaries, boundaryFixture, removeBoundaryFixtures } from './boundary-fixture.js';

afterAll(removeBoundaryFixtures);

describe.each(boundaries)('%s boundary', (name, applied) => {
  const { root, state, storefront, ledger, checkouts, sandbox, bash, open, close } = boundaryFixture(`logins ${name}`, applied);
  // Never this computer's own home: whoever runs the tests has real logins there.
  const maya = join(root, 'maya'), home = sandbox.privateFolder('storefront');
  /** Lets the storefront's project use `logins`, and nobody else. */
  const allow = (...logins: ToolLogin[]) => configureCommandSandbox(new CommandSandbox({
    ...sandbox.options, loginHome: maya,
    workspaceOf: path => { const workspace = sandbox.options.workspaceOf(path); return workspace && { ...workspace, logins: workspace.workspaceId === 'storefront' ? logins : [] }; },
  }));
  const hub = new WorkspaceHubTerminalCoordinator('machine', { path: () => storefront.rootPath, rootFiles: () => storefront.rootPath, projectId: () => 'riverbend-bakery', list: () => ['storefront'], use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null });
  const renewal = new BoundaryRenewal({
    environmentRoot: state, terminals: hub, endBrowsers: async () => {}, changed: () => {}, services: { start: async () => {}, startAttached: async () => {} },
    checkouts: () => checkouts.map(local => ({ workspaceId: local.attachment.workspaceId, rootPath: local.rootPath })),
  });

  beforeAll(async () => {
    await open();
    for (const folder of ['.aws/sso/cache', '.aws/cli', '.config/.wrangler/config', '.pulumi/plugins', '.ssh', 'elsewhere']) await mkdir(join(maya, folder), { recursive: true });
    await writeFile(join(maya, '.aws/credentials'), 'aws-login\n');
    await writeFile(join(maya, '.aws/config'), 'region = eu-west-1\n');
    await writeFile(join(maya, '.aws/sso/cache/session.json'), 'old-session\n');
    // Whatever such a link names is no part of the login.
    await symlink(join(maya, 'elsewhere'), join(maya, '.aws/cli/cache'));
    await writeFile(join(maya, 'elsewhere/diary'), 'maya-diary\n');
    await writeFile(join(maya, '.config/.wrangler/config/default.toml'), 'cloudflare-login\n');
    await writeFile(join(maya, '.config/other-login'), 'other-login\n');
    await writeFile(join(maya, '.pulumi/credentials.json'), 'pulumi-login\n');
    await writeFile(join(maya, '.ssh/id_ed25519'), 'maya-key\n');
  });
  afterAll(close);

  test('are found by name, and none is there until its project may use it', async () => {
    expect(await foundLogins(maya)).toEqual(['aws', 'wrangler', 'pulumi']);
    allow();
    expect(await bash(`cat ~/.aws/credentials ~/.config/.wrangler/config/default.toml ${maya}/.aws/credentials ${maya}/.pulumi/credentials.json`)).not.toContain('-login\n');
    // A tool's own words get the reason, and who can change it.
    expect(await bash('echo "Unable to locate credentials"; exit 1')).toContain('AWS has no login here');
    expect(await bash(`echo 'Please run \`wrangler login\`.'; exit 1`)).toContain('Whoever decides on this computer’s logins can also let this project use the one there');
  });

  test('are read where the tool looks, renewed in place, and lead to nothing else', async () => {
    allow('aws', 'pulumi');
    expect(await bash('cat ~/.aws/credentials ~/.aws/config ~/.aws/sso/cache/session.json ~/.pulumi/credentials.json')).toBe('Exit code: 0\naws-login\nregion = eu-west-1\nold-session\npulumi-login\n');
    expect(await bash(`cat ~/.aws/cli/cache/diary ${maya}/elsewhere/diary ${maya}/.ssh/id_ed25519 ${maya}/.config/other-login ~/.config/.wrangler/config/default.toml; ls ${maya}/.pulumi/plugins && echo LISTED`)).not.toMatch(/diary\n|maya-key|-login\n|LISTED/u);
    // What names a command its owner's own tool runs is not the workspace's to write.
    await bash('echo "credential_process = /bin/false" >> ~/.aws/config; echo planted > ~/.aws/credentials');
    expect([await readFile(join(maya, '.aws/config'), 'utf8'), await readFile(join(maya, '.aws/credentials'), 'utf8')]).toEqual(['region = eu-west-1\n', 'aws-login\n']);
    await bash('echo new-session > ~/.aws/sso/cache/next && mv ~/.aws/sso/cache/next ~/.aws/sso/cache/session.json; ln -s /etc/hostname ~/.aws/sso/cache/link; ln -s /etc/hostname ~/link; mv ~/link ~/.aws/sso/cache/moved; mkfifo ~/.aws/sso/cache/pipe');
    expect(await readdir(join(maya, '.aws/sso/cache'))).toEqual(['session.json']);
    // Without Landlock a link there can't be kept from the workspace, so nothing is written.
    expect(await readFile(join(maya, '.aws/sso/cache/session.json'), 'utf8')).toBe(applied.landlock ? 'new-session\n' : 'old-session\n');
    // A second name of a file would go on showing the login as it is renewed, after it was taken back.
    await bash(`ln ${maya}/.aws/sso/cache/session.json ~/kept; ln ${maya}/.aws/credentials ~/kept-too; ln ${maya}/.pulumi/credentials.json ~/.pulumi/kept; ln ${maya}/.aws/sso/cache/session.json ./kept`);
    expect(await Promise.all(['.aws/sso/cache/session.json', '.aws/credentials', '.pulumi/credentials.json'].map(async path => (await stat(join(maya, path))).nlink))).toEqual([1, 1, 1]);
    // Another project's workspace, and what GitSpace starts beside the agent's commands, have none.
    expect(await bash(`cat ~/.aws/credentials ${maya}/.aws/credentials`, ledger)).not.toContain('aws-login');
    const beside = Bun.spawn(await confinedCommand(storefront.rootPath, ['/bin/cat', join(maya, '.aws/credentials')]), { cwd: storefront.rootPath, stdout: 'pipe', stderr: 'ignore' });
    expect(await new Response(beside.stdout).text()).toBe('');
  });

  test('are gone once taken back, with what ran and what a tool wrote in their place', async () => {
    allow('pulumi');
    // As Pulumi saves it: a new file in the place of the old.
    await bash('cp ~/.pulumi/credentials.json ~/.pulumi/next && mv ~/.pulumi/next ~/.pulumi/credentials.json');
    const broker = await daemonClientForProject(storefront.rootPath);
    await broker.request({ op: 'start', owner: 'workspace:riverbend-bakery:storefront', spec: { name: 'dev', application: '/bin/sleep', args: ['60'], cwd: storefront.rootPath, env: { PATH: '/usr/bin:/bin', GITSPACE_WORKSPACE_ID: 'storefront' }, inheritEnv: false, pty: false, restart: 'no', persist: true, detached: false } });
    const waiting = bash('echo begun; exec sleep 60');
    for (let running = false; !running;) { const listed = await broker.request({ op: 'list' }); running = listed.op === 'list' && listed.daemons.some(({ name: is, state: now }) => is.startsWith('exec-') && now === 'ready'); if (!running) await Bun.sleep(20); }
    // Nothing is ended while the login stays.
    await renewal.endLogins();
    expect(await broker.request({ op: 'describe', name: 'dev' })).toMatchObject({ daemon: { state: 'ready' } });
    allow();
    await renewal.endLogins();
    expect(await waiting).toContain(`begun\n[${LOGIN_ENDED}]`);
    expect(await bash(`cat ~/.pulumi/credentials.json ${maya}/.pulumi/credentials.json; ls ~/.pulumi`)).not.toContain('pulumi-login');
    expect(existsSync(join(home, 'home/.pulumi/credentials.json'))).toBe(false);
    expect(await readFile(join(maya, '.pulumi/credentials.json'), 'utf8')).toBe('pulumi-login\n');
    const now = await daemonClientForProject(storefront.rootPath), listed = await now.request({ op: 'list' });
    expect(listed.op === 'list' && listed.daemons.filter(({ state: is }) => is === 'ready')).toEqual([]);
  }, 60_000);

  test('are not found behind a link to a folder of another name', async () => {
    await symlink(join(maya, '.ssh'), join(maya, '.config/planetscale'));
    await writeFile(join(maya, '.ssh/access-token'), 'maya-key\n');
    expect(await foundLogins(maya)).not.toContain('pscale');
    allow('pscale');
    expect(await bash('cat ~/.config/planetscale/access-token')).not.toContain('maya-key');
    await expect(readlink(join(home, 'home/.config/planetscale/access-token'))).rejects.toThrow('ENOENT');
  });

  test.skipIf(name !== 'full')('are held back while the machine isn’t Full, with what ran ended and the reason said, and are there again after', async () => {
    await startCommandSandbox({
      ...sandbox.options, loginHome: maya,
      workspaceOf: path => { const workspace = sandbox.options.workspaceOf(path); return workspace && { ...workspace, ...loginsHere(workspace.workspaceId === 'storefront' ? ['aws'] : []) }; },
    }, async () => applied, { platform: 'linux' });
    const everythingIsInside = async () => { const strength = commandSandbox()?.strength; if (strength) await allInside(strength); };
    const read = () => bash('cat ~/.aws/credentials || { echo "Unable to locate credentials"; exit 1; }');
    await everythingIsInside();
    expect([commandSandboxReport(), await read()]).toEqual(['full', 'Exit code: 0\naws-login\n']);
    const broker = await daemonClientForProject(storefront.rootPath), waiting = bash('echo begun; exec sleep 60');
    for (let running = false; !running;) { const listed = await broker.request({ op: 'list' }); running = listed.op === 'list' && listed.daemons.some(({ name: is, state: now }) => is.startsWith('exec-') && now === 'ready'); if (!running) await Bun.sleep(20); }
    // It ran without a sandbox since the computer started, so it isn't Full until that restarts.
    await applyCommandSandboxSetting('off');
    await applyCommandSandboxSetting('on');
    await everythingIsInside();
    expect(commandSandboxReport()).toBe('restart');
    await renewal.endLogins();
    expect(await waiting).toContain(`begun\n[${LOGIN_WITHHELD}]`);
    const refused = await read();
    expect(refused).not.toContain('aws-login');
    expect(refused).toContain('This project may use the AWS login of this computer, but only while the command sandbox there is Full, and it says “Full once this computer restarts” now. Restarting the computer makes it Full.');
    await writeFile(join(state, 'command-sandbox-bare'), 'an earlier start of the computer');
    const { measured: _measured, setting: _setting, expected: _expected, ...options } = commandSandbox()?.options ?? sandbox.options;
    await startCommandSandbox(options, async () => applied, { platform: 'linux' });
    await everythingIsInside();
    expect([commandSandboxReport(), await read()]).toEqual(['full', 'Exit code: 0\naws-login\n']);
  }, 60_000);
});
