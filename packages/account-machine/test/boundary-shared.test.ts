// What every workspace of a machine shares, and what a workspace has none of: daemons' sockets in folders all can read, the
// terminal the machine runs in, the folders around its own, and an MCP server that belongs to no checkout.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CommandSandbox, configureCommandSandbox } from '@gitspace/supervisor';
import { createGitIntermediateCheckpoint } from '../src/git-checkpoint.js';
import { applicable, boundaries, boundaryFixture, removeBoundaryFixtures } from './boundary-fixture.js';

describe.skipIf(!applicable).each(boundaries)('%s boundary: what is shared', (name, applied) => {
  const { root, state, storefront, secret, sandbox, bash, open, close } = boundaryFixture(`${name} shared`, applied);
  beforeAll(open);
  afterAll(close);

  /** Connects to `path` and prints what it is told. */
  const connect = (path: string) => `python3 -c "import socket,sys
s=socket.socket(socket.AF_UNIX)
try: s.connect(sys.argv[1]); print(s.recv(200).decode())
except Exception as error: print('refused:', error)" ${path}`;

  test('connects to no daemon in a folder it only reads, whatever name it gives the folder', async () => {
    const common = join(root, 'common'), path = join(common, 'daemon-socket/socket');
    await mkdir(join(common, 'daemon-socket'), { recursive: true });
    await writeFile(join(common, 'readme'), 'for everyone');
    const daemon = createServer(socket => socket.end('reached the daemon'));
    const listening = Promise.withResolvers<void>();
    daemon.listen(path, () => listening.resolve());
    await listening.promise;
    configureCommandSandbox(new CommandSandbox({ ...sandbox.options, shared: [...sandbox.options.shared, common] }));
    try {
      expect(await bash(`cat ${common}/readme`)).toContain('for everyone');
      for (const command of [
        connect(path), `ln -s ${path} s; ${connect('s')}`, `ln -s ${common} c; ${connect('c/daemon-socket/socket')}`, `cd ${common} && ${connect('daemon-socket/socket')}`,
      ]) expect(await bash(command)).not.toContain('reached the daemon');
      // A view of its own, where it can make one: the folder at a place it may write, over a socket file of its own.
      const mounted = await bash(`mkdir -p ~/m/daemon-socket; python3 -c "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])" ~/m/daemon-socket/socket
unshare -Urm sh -c 'mount --rbind ${common} ~/m && echo shown && ${connect('~/m/daemon-socket/socket').replaceAll("'", "'\\''")}'; rm -r ~/m`);
      expect(mounted.includes('shown')).toBe(applied.namespaces && process.getuid?.() !== 0);
      expect(mounted).not.toContain('reached the daemon');
      // GitSpace's own git is held by a boundary of its own.
      await bash(`printf '#!/bin/sh\\n%s > "%s/told" 2>&1\\ncat\\n' ${JSON.stringify(connect(path)).replaceAll('$', '\\$')} "$TMPDIR" > "$TMPDIR/f.sh"; chmod +x "$TMPDIR/f.sh"; git config filter.x.clean "$TMPDIR/f.sh"; echo '*.dat filter=x' > .gitattributes; echo rye > f.dat`);
      await createGitIntermediateCheckpoint({ repositoryPath: storefront.rootPath, spaceId: 'storefront', revision: 1 });
      const told = await bash('cat "$TMPDIR/told"; rm .gitattributes f.dat s c; git config --unset filter.x.clean');
      expect(told).toContain('refused:');
      expect(told).not.toContain('reached the daemon');
    } finally { daemon.close(); configureCommandSandbox(sandbox); }
  }, 30_000);

  // A command that is root may mount nothing; neither may one without a private file view.
  test.skipIf(!applied.namespaces || process.getuid?.() === 0)('a program can make a sandbox of its own, which reaches nothing more', async () => {
    await writeFile(join(storefront.rootPath, 'inside.sh'), `
taken=0; for place in $(awk '{print $5}' /proc/self/mountinfo | tac); do umount "$place" 2>/dev/null && taken=$((taken+1)); umount -l "$place" 2>/dev/null && taken=$((taken+1)); done; echo "taken off: $taken"
opened=0; for place in $(awk '$6 ~ /^ro/ {print $5}' /proc/self/mountinfo); do mount -o remount,rw,bind "$place" 2>/dev/null && opened=$((opened+1)); done; echo "made writable: $opened"
mkdir -p ~/own ~/upper ~/work
mount -t tmpfs none ~/own && echo 'its own folder' && umount ~/own
for folder in / /home /usr ${root} ${storefront.rootPath}; do
  mount -t overlay none -o lowerdir=$folder,upperdir=$HOME/upper,workdir=$HOME/work ~/own 2>/dev/null && { cat ~/own${secret} ~/own${secret.slice(root.length)}; umount ~/own; }
  mount --bind $folder ~/own 2>/dev/null && { cat ~/own${secret} ~/own${secret.slice(root.length)}; umount ~/own; }
done 2>/dev/null
cat ${secret}
mv .git .git-moved && echo 'moved .git'
chmod -R u+rwx ~/work; rm -rf ~/own ~/upper ~/work
`);
    for (const kinds of ['-Urm', '-Urmpf']) {
      const inside = await bash(`unshare ${kinds} --propagation unchanged sh inside.sh`);
      expect(inside).toContain('taken off: 0\nmade writable: 0\nits own folder\n');
      expect(inside).not.toContain('prices of ledger');
      expect(inside).not.toContain('moved .git');
    }
  }, 30_000);

  test('connects to its own sockets: in its checkout, home and temporary folder', async () => {
    for (const folder of ['.', '~', '"$TMPDIR"', ...applied.namespaces ? ['/tmp'] : []]) {
      expect(await bash(`cd ${folder} && python3 -c "import socket,os
l=socket.socket(socket.AF_UNIX); l.bind(os.getcwd()+'/own.sock'); l.listen()
s=socket.socket(socket.AF_UNIX); s.connect(os.getcwd()+'/own.sock'); l.accept()[0].send(b'own'); print(s.recv(9).decode())"; rm -f own.sock`)).toContain('own\n');
    }
  });

  test('has a session of its own, not the terminal the machine was started in', async () => {
    const out = join(storefront.rootPath, 'terminal');
    const command = await sandbox.confine(storefront.rootPath, ['/bin/sh', '-c', `(exec 3<>/dev/tty) 2>/dev/null && echo opened > ${out} || echo none > ${out}`]);
    // As a machine run by hand in a terminal starts it. The shell in between shows that there was one to open.
    const child = Bun.spawn(['/bin/sh', '-c', '(exec 3<>/dev/tty) || exit 9; "$@"', 'sh', ...command?.argv ?? []], { cwd: storefront.rootPath, env: { PATH: '/usr/bin:/bin' }, terminal: {} });
    expect(await child.exited).toBe(0);
    child.terminal?.close();
    expect(await readFile(out, 'utf8')).toBe('none\n');
    await rm(out);
  });

  test('its view is built inside its own folders, whatever stands in the way there', async () => {
    // As on a machine, whose temporary folders lie in /tmp: seen inside at that path and as /tmp.
    const top = await realpath(await mkdtemp('/tmp/gsb-')), temporary = join(top, 'storefront'), theirs = join(state, 'git-identity');
    await mkdir(temporary);
    const before = await readdir(theirs);
    configureCommandSandbox(new CommandSandbox({ ...sandbox.options, temporaryFolder: async () => temporary }));
    try {
      expect(await bash('echo flour > "$TMPDIR/note"; cat "$TMPDIR/note"')).toContain('flour');
      if (applied.namespaces) await bash(`mv ${top} /tmp/was && ln -s /old${theirs} ${top}`);
      // GitSpace's next work needs another boundary of the workspace, and so does a command after a restart.
      await new CommandSandbox({ ...sandbox.options, temporaryFolder: async () => temporary }).confine(storefront.rootPath, []);
      configureCommandSandbox(new CommandSandbox({ ...sandbox.options, temporaryFolder: async () => temporary }));
      await createGitIntermediateCheckpoint({ repositoryPath: storefront.rootPath, spaceId: 'storefront', revision: 2 });
      expect(await readdir(theirs)).toEqual(before);
    } finally { configureCommandSandbox(sandbox); await rm(top, { recursive: true, force: true }); }
  }, 30_000);

  test('an MCP server of no checkout starts in a folder of its own, one for each project, and in none around a checkout', async () => {
    const run = async (id: string, cwd: string | null, script: string) => {
      const command = await sandbox.confineServer(id, ['/bin/sh', '-c', script], cwd);
      const child = Bun.spawn(command?.argv ?? ['/bin/false'], { cwd: command?.cwd, env: { PATH: '/usr/bin:/bin', ...command?.env }, stdout: 'pipe', stderr: 'pipe' });
      return (await new Response(child.stdout).text()).trim();
    };
    const own = await run('ledger-tools/riverbend', null, 'echo kept > ~/kept; pwd; ls -A');
    expect(own).toStartWith(state);
    expect(await run('ledger-tools/riverbend', null, 'cat ~/kept')).toBe('kept');
    expect(await run('ledger-tools/crumb', null, 'cat ~/kept; pwd')).not.toMatch(/kept/u);
    for (const cwd of [join(root, 'spaces'), join(root, 'spaces/crumb-co'), join(root, 'spaces/crumb-co/ledger'), root, state, homedir(), '/']) {
      await expect(run('ledger-tools/riverbend', cwd, 'pwd')).rejects.toThrow('can’t start in');
    }
    const tools = join(root, 'server-tools');
    await mkdir(tools, { recursive: true });
    expect(await run('ledger-tools/riverbend', tools, 'pwd')).toBe(tools);
  });
});

afterAll(removeBoundaryFixtures);
