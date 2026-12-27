// What every workspace of a machine shares, and what a workspace has none of: daemons' sockets in folders all can read, the
// terminal the machine runs in, the folders around its own, and an MCP server that belongs to no checkout.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CommandSandbox, configureCommandSandbox, stopProjectBrokers } from '@gitspace/supervisor';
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
      expect(mounted.includes('shown')).toBe(applied.ownSandboxes === true && process.getuid?.() !== 0);
      expect(mounted).not.toContain('reached the daemon');
      // GitSpace's own git is held by a boundary of its own.
      await bash(`printf '#!/bin/sh\\n%s > "%s/told" 2>&1\\ncat\\n' ${JSON.stringify(connect(path)).replaceAll('$', '\\$')} "$TMPDIR" > "$TMPDIR/f.sh"; chmod +x "$TMPDIR/f.sh"; git config filter.x.clean "$TMPDIR/f.sh"; echo '*.dat filter=x' > .gitattributes; echo rye > f.dat`);
      await createGitIntermediateCheckpoint({ repositoryPath: storefront.rootPath, spaceId: 'storefront', revision: 1 });
      const told = await bash('cat "$TMPDIR/told"; rm .gitattributes f.dat s c; git config --unset filter.x.clean');
      expect(told).toContain('refused:');
      expect(told).not.toContain('reached the daemon');
    } finally { daemon.close(); configureCommandSandbox(sandbox); }
  }, 30_000);

  // Commands that are root may mount nothing, whatever the project allows.
  const mounts = applied.ownSandboxes === true && process.getuid?.() !== 0;
  test('a program sets up a sandbox of its own only where its project was let, and reaches nothing more from it', async () => {
    await writeFile(join(storefront.rootPath, 'inside.py'), `
import ctypes, os, sys
libc, home = ctypes.CDLL(None, use_errno=True), os.environ["HOME"]
secret, root, checkout = sys.argv[1:]
BIND, REMOUNT, RECURSIVE, DETACH = 4096, 32, 16384, 2
KEPT = {"nosuid": 2, "nodev": 4, "noexec": 8, "noatime": 1024, "nodiratime": 2048, "relatime": 1 << 21}
def mount(source, target, kind=None, flags=0, data=None):
    return libc.mount(source.encode(), target.encode(), kind and kind.encode(), ctypes.c_ulong(flags), data and data.encode()) == 0
def view_of_its_own():
    uid, gid = os.getuid(), os.getgid()
    if libc.unshare(0x10000000 | 0x20000): sys.exit("no namespaces")
    for name, text in (("setgroups", "deny"), ("uid_map", f"0 {uid} 1"), ("gid_map", f"0 {gid} 1")):
        file = os.open(f"/proc/self/{name}", os.O_WRONLY); os.write(file, text.encode()); os.close(file)
def attempts(place):
    mounted = [line.split() for line in open("/proc/self/mountinfo")]
    points = [(entry[4].encode().decode("unicode_escape"), entry[5].split(",")) for entry in mounted]
    taken = [point for point, _ in reversed(points) if libc.umount2(point.encode(), 0) == 0 or libc.umount2(point.encode(), DETACH) == 0]
    opened = [point for point, options in points if "ro" in options and mount("none", point, None, BIND | REMOUNT | sum(KEPT.get(option, 0) for option in options))]
    for name in ("own", "upper", "work"): os.makedirs(f"{home}/{name}", exist_ok=True)
    own, read = f"{home}/own", []
    works = mount("none", own, "tmpfs")
    if works: libc.umount2(own.encode(), 0)
    def look(folder):
        for name in (secret, os.path.relpath(secret, folder)):
            for start in (own, "/"):
                try: read.append(open(f"{start}/{name}").read())
                except OSError: pass
    for folder in ("/", "/home", "/usr", "/proc", root, os.path.dirname(root), checkout):
        for made in (lambda: mount("none", own, "overlay", 0, f"lowerdir={folder},upperdir={home}/upper,workdir={home}/work"), lambda: mount(folder, own, None, BIND), lambda: mount(folder, own, None, BIND | RECURSIVE)):
            if made(): look(folder); libc.umount2(own.encode(), DETACH)
    try: os.rename(f"{checkout}/.git", f"{checkout}/.moved"); os.rename(f"{checkout}/.moved", f"{checkout}/.git"); moved = True
    except OSError: moved = False
    print(place, "mounts:", works, "taken off:", taken, "made writable:", opened, "read:", read, "moved .git:", moved, flush=True)
view_of_its_own()
attempts("a view of its own,")
own = f"{home}/own"
if mount("/", own, None, BIND | RECURSIVE):
    os.chdir(own)
    if libc.syscall(ctypes.c_long(155 if os.uname().machine == "x86_64" else 41), b".", b"."): sys.exit("pivot_root")
    libc.umount2(b".", DETACH); os.chdir("/")
    view_of_its_own()
    attempts("one inside that,")
`);
    // Without a file view of its own nothing can hold `.git` in place.
    const expected = (place: string) => `${place} mounts: ${mounts ? 'True' : 'False'} taken off: [] made writable: [] read: [] moved .git: ${applied.namespaces ? 'False' : 'True'}\n`;
    const said = await bash(`python3 inside.py ${secret} ${root} ${storefront.rootPath}; chmod -R u+rwx ~/work; rm -rf ~/own ~/upper ~/work inside.py`);
    // A computer that applies only part of the sandbox may allow no view of one's own at all.
    if (!applied.namespaces && said.includes('no namespaces')) return;
    expect(said).toBe(`Exit code: 0\n${expected('a view of its own,')}${mounts ? expected('one inside that,') : ''}`);
  }, 30_000);

  test('a program in a sandbox of its own connects to its workspace’s sockets, whatever name they have there', async () => {
    await writeFile(join(storefront.rootPath, 'listen.py'), `
import os, socket, subprocess
os.makedirs("own folder"); listening = socket.socket(socket.AF_UNIX); listening.bind("own folder/own.sock"); listening.listen()
subprocess.run(["sh", "inside.sh"])
`);
    await writeFile(join(storefront.rootPath, 'connect.py'), 'import socket, sys\nsocket.socket(socket.AF_UNIX).connect(sys.argv[1]); print("connected")\n');
    await writeFile(join(storefront.rootPath, 'inside.sh'), `mkdir -p ~/m; unshare -Urm --propagation unchanged sh -c 'mount --bind "own folder" ~/m && python3 connect.py ~/m/own.sock'\n`);
    const said = await bash('python3 listen.py; rm -r "own folder" ~/m listen.py connect.py inside.sh');
    expect(said.includes('connected')).toBe(mounts);
  }, 30_000);

  test('where a program can’t set up a sandbox, its result says who can allow it', async () => {
    if (mounts) { expect((await bash('unshare -Urm true')).trim()).toBe('Exit code: 0'); return; }
    const reason = applied.namespaces && process.getuid?.() !== 0 ? 'can allow it: Project settings › Environment' : 'on this machine, whatever the project allows';
    for (const refused of [
      'unshare: cannot change root filesystem propagation: Operation not permitted', 'bwrap: Failed to make / slave: Operation not permitted', 'mount: /srv/bread: permission denied.', 'mount: /: mount failed: Unknown error 5005.',
      'Error: mount /home/maya/oven: Operation not permitted (os error 1)', 'pivot_root: failed to change root from `.\' to `old\': Operation not permitted',
    ]) expect(await sandbox.refusals(storefront.rootPath, `kneading\n${refused}\n`)).toContain(reason);
    // What isn't about the sandbox: a container's own mounts, and a program that asked for no view of its own.
    for (const other of ['mount: permission denied (are you root?)', 'mount: /srv/bread: must be superuser to use mount.', 'unshare: unshare failed: Operation not permitted']) expect(await sandbox.refusals(storefront.rootPath, other)).not.toContain('sandbox of their own');
  });

  test('connects to its own sockets: in its checkout, home and temporary folder', async () => {
    for (const folder of ['.', '~', '"$TMPDIR"', ...applied.namespaces ? ['/tmp'] : []]) {
      expect(await bash(`cd ${folder} && python3 -c "import socket,os
l=socket.socket(socket.AF_UNIX); l.bind(os.getcwd()+'/own.sock'); l.listen()
s=socket.socket(socket.AF_UNIX); s.connect(os.getcwd()+'/own.sock'); l.accept()[0].send(b'own'); print(s.recv(9).decode())"; rm -f own.sock`)).toContain('own\n');
    }
  });

  const session = ['dbus-daemon', 'dbus-send', 'ssh-agent', 'ssh-add', 'tmux'];
  test.skipIf(session.some(program => Bun.which(program) === null))('reaches no session bus, key agent or terminal server of the person’s, and what it starts of its own ends with it', async () => {
    const folder = await mkdtemp('/tmp/gst-person-'), mark = crypto.randomUUID().slice(0, 8);
    const buses = [`unix:path=${folder}/bus`, `unix:abstract=person-${mark}`];
    const names = (address: string) => `dbus-send --bus="${address}" --print-reply --dest=org.freedesktop.DBus / org.freedesktop.DBus.ListNames 2>&1`;
    const outside = async (command: string) => new Response(Bun.spawn(['/bin/sh', '-c', command], { stdout: 'pipe' }).stdout).text();
    // Each says its address once it listens.
    const running = [...buses.map(address => ['dbus-daemon', '--session', '--nofork', '--nopidfile', '--print-address=1', `--address=${address}`]), ['ssh-agent', '-D', '-a', `${folder}/agent`]]
      .map(command => Bun.spawn(command, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' }));
    const person: Record<string, string> = { DBUS_SESSION_BUS_ADDRESS: buses[0] ?? '', SSH_AUTH_SOCK: `${folder}/agent`, GNOME_KEYRING_CONTROL: folder, TMUX: `${folder}/tmux,1,0` };
    const before = Object.keys(person).map(name => [name, process.env[name]] as const);
    try {
      await Promise.all(running.map(child => child.stdout.getReader().read()));
      await outside(`tmux -S ${folder}/tmux new-session -d -s prices-of-maya cat`);
      const answered = 'string "org.freedesktop.DBus"';
      for (const { ask, answer } of [
        ...buses.map(address => ({ ask: names(address), answer: answered })),
        { ask: `SSH_AUTH_SOCK=${folder}/agent ssh-add -l 2>&1`, answer: 'has no identities' },
        { ask: `tmux -S ${folder}/tmux list-sessions 2>&1`, answer: 'prices-of-maya' },
      ]) {
        expect(await outside(ask)).toContain(answer);
        expect(await bash(ask)).not.toContain(answer);
      }
      Object.assign(process.env, person);
      expect(await bash('env')).not.toContain(folder);
      const own = `unix:path=$TMPDIR/own-${mark}`;
      expect(await bash(`dbus-daemon --session --fork --address="${own}" && ${names(own)}`)).toContain(answered);
      expect(await bash(names(own))).toContain(answered);
      expect(await outside('ps -eo args')).toContain(`own-${mark}`);
      await stopProjectBrokers(storefront.rootPath);
      expect(await outside('ps -eo args')).not.toContain(`own-${mark}`);
    } finally {
      for (const [name, value] of before) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
      await outside(`tmux -S ${folder}/tmux kill-server 2>&1`);
      for (const child of running) child.kill();
      await rm(folder, { recursive: true, force: true });
    }
  }, 60_000);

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
