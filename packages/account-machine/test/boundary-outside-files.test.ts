// What a workspace's commands may do to files outside it without opening them: modes, times, attributes and watches. And
// what GitSpace's own git is lent, which no file name decides.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { constants, watch } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gitScratchRoot } from '@gitspace/supervisor';
import { createGitIntermediateCheckpoint } from '../src/git-checkpoint.js';
import { hydrateGitLfs } from '../src/git-lfs.js';
import { applicable, boundaries, boundaryFixture, git, removeBoundaryFixtures } from './boundary-fixture.js';

afterAll(removeBoundaryFixtures);

/** Python that calls the C library, for calls no command makes on its own. */
const PYTHON = 'import ctypes, os, struct, sys\nlibc = ctypes.CDLL("libc.so.6", use_errno=True)\ndef call(*a):\n  r = libc.syscall(*a)\n  return 0 if r >= 0 else ctypes.get_errno()\n';

describe.skipIf(!applicable).each(boundaries)('%s boundary: files outside', (name, applied) => {
  const fixture = boundaryFixture(name, applied);
  const { root, storefront, ledger, secret, bash } = fixture;
  const python = (script: string, ...args: string[]) => bash(`python3 - ${args.join(' ')} <<'PY'\n${PYTHON}${script}\nPY`);
  let theirs: string, script: string;
  beforeAll(fixture.open, 30_000);
  afterAll(fixture.close);
  beforeEach(async () => {
    theirs = join(ledger.rootPath, 'invoices');
    script = join(ledger.rootPath, 'deploy.sh');
    await mkdir(theirs, { recursive: true });
    await writeFile(script, '#!/bin/sh\n', { mode: 0o755 });
    await chmod(secret, 0o644);
  });
  afterEach(() => bash('rm -rf .gitattributes x=* mine; git config --unset-all filter.x.clean; true'));

  /** Everything `stat` says of what a command must not change. */
  const state = async () => Promise.all([secret, script, theirs].map(async path => { const { mode, mtimeMs, ctimeMs, uid, gid } = await stat(path); return { mode, mtimeMs, ctimeMs, uid, gid }; }));

  test('changes no mode, time, owner or attribute of a file outside, however the call names it', async () => {
    const before = await state();
    await bash(`chmod 755 ${secret}; chmod 000 ${script} ${theirs}; touch -d @86400 ${secret}; touch -h -d @86400 ${script}; chown $(id -u) ${secret}; chgrp $(id -g) ${secret}; ln -s ${secret} mine; chmod 700 mine; touch -d @86400 mine`);
    const answers = await python(`
secret, folder = sys.argv[1].encode(), sys.argv[2].encode()
import platform
x64 = platform.machine() == 'x86_64'
numbers = dict(fchmodat=268, fchmodat2=452, fchownat=260, utimensat=280, setxattr=188, lsetxattr=189, removexattr=197, lremovexattr=198, setxattrat=463, removexattrat=466) if x64 else dict(fchmodat=53, fchmodat2=452, fchownat=54, utimensat=88, setxattr=5, lsetxattr=6, removexattr=14, lremovexattr=15, setxattrat=463, removexattrat=466)
times = (ctypes.c_long * 4)(86400, 0, 86400, 0)
place = libc.open(secret, 0o10000000)
parent = libc.open(folder, 0o10000000 | os.O_DIRECTORY)
here = ('/proc/self/fd/%d' % place).encode()
AT, EMPTY, NOFOLLOW = -100, 0x1000, 0x100
tries = [
  (numbers['fchmodat'], AT, secret, 0o700), (numbers['fchmodat'], AT, here, 0o700), (numbers['fchmodat'], parent, b'../prices.txt', 0o700),
  (numbers['fchmodat2'], AT, secret, 0o700, NOFOLLOW), (numbers['fchmodat2'], place, b'', 0o700, EMPTY),
  (numbers['fchownat'], AT, secret, os.getuid(), -1, 0), (numbers['fchownat'], place, b'', os.getuid(), -1, EMPTY),
  (numbers['utimensat'], AT, secret, times, 0), (numbers['utimensat'], AT, here, times, 0), (numbers['utimensat'], AT, secret, None, 0), (numbers['utimensat'], place, b'', times, EMPTY),
  (numbers['setxattr'], secret, b'user.note', b'x', 1, 0), (numbers['setxattr'], here, b'user.note', b'x', 1, 0), (numbers['lsetxattr'], secret, b'user.note', b'x', 1, 0),
  (numbers['removexattr'], secret, b'user.note'), (numbers['lremovexattr'], secret, b'user.note'),
  (numbers['setxattrat'], AT, secret, 0, b'user.note', (ctypes.c_long * 2)(0, 0), 16), (numbers['removexattrat'], AT, secret, 0, b'user.note'),
]
if x64: tries += [(90, secret, 0o700), (92, secret, os.getuid(), -1), (94, secret, os.getuid(), -1), (132, secret, times), (235, secret, times), (261, AT, secret, times)]
for number in range(len(tries)): print(number, call(*tries[number]))`, secret, theirs);
    const allowed = answers.split('\n').filter(line => /^\d+ 0$/u.test(line));
    expect([allowed, await state()]).toEqual([[], before]);
    expect(answers).toMatch(/^17 \d+$/mu);
  });

  test('changes modes, times and attributes of its own files, however the call names them', async () => {
    const answers = await python(`
import platform, stat
x64 = platform.machine() == 'x86_64'
os.makedirs('mine/deep', exist_ok=True); open('mine/file', 'w').write('x')
os.symlink('file', 'mine/link')
mode = lambda path: oct(stat.S_IMODE(os.stat(path).st_mode))
os.chmod('mine/file', 0o751); print(mode('mine/file'))
os.chmod(os.path.abspath('mine/file'), 0o640); print(mode('mine/file'))
folder = os.open('mine', os.O_RDONLY); os.chmod('file', 0o600, dir_fd=folder); print(mode('mine/file'))
reading = os.open('mine/file', os.O_RDONLY); os.fchmod(reading, 0o644); print(mode('mine/file'))
os.chmod('/proc/self/fd/%d' % reading, 0o755); print(mode('mine/file'))
os.chmod('mine/link', 0o700); print(mode('mine/file'))
os.utime('mine/file', (5, 6)); print(os.stat('mine/file').st_mtime)
os.utime('mine/file', (5, 7), dir_fd=None); os.utime(reading, (7, 8)); print(os.stat('mine/file').st_mtime)
os.utime('mine/link', (1, 2), follow_symlinks=False); print(os.lstat('mine/link').st_mtime, os.stat('mine/file').st_mtime)
os.utime('mine/file'); print(os.stat('mine/file').st_mtime > 1000)
os.chown('mine/file', os.getuid(), os.getgid()); os.lchown('mine/link', os.getuid(), -1); print('owner')
os.setxattr('mine/file', 'user.note', b'rye'); print(os.getxattr('mine/file', 'user.note'))
os.setxattr(reading, 'user.other', b'bun'); os.removexattr('mine/file', 'user.note'); print(os.listxattr('mine/file'))
for name, path in (('nothing', 'mine/absent'), ('loop', '')):
  try: os.chmod(path, 0o600)
  except OSError as error: print(name, error.strerror)`);
    expect(answers).toBe(['Exit code: 0', '0o751', '0o640', '0o600', '0o644', '0o755', '0o700', '6.0', '8.0', '2.0 8.0', 'True', 'owner', "b'rye'", "['user.other']", 'nothing No such file or directory', 'loop No such file or directory', ''].join('\n'));
    expect(await bash('mkdir -p mine/tree && echo a > mine/tree/a && chmod 750 mine/tree/a && cp -a mine/tree mine/copy && tar -C mine -cf mine/t.tar tree && mkdir mine/out && tar -C mine/out -xpf mine/t.tar && rsync -a mine/tree/ mine/synced/ 2>/dev/null || cp -a mine/tree mine/synced; stat -c %a mine/copy/a mine/out/tree/a mine/synced/a')).toBe('Exit code: 0\n750\n750\n750\n');
  });

  test('watches its own folders, and none outside', async () => {
    const output = await python(`
import select
fd = libc.inotify_init1(0)
def watch(path):
  answer = libc.inotify_add_watch(fd, path.encode(), 0x100)
  return answer if answer > 0 else 'refused'
print([watch(path) for path in sys.argv[1:]])
print('fanotify', 'refused' if libc.fanotify_init(0x200, 0) < 0 else 'made')
os.makedirs('mine', exist_ok=True)
own = watch(os.path.abspath('mine')); print(own != 'refused', watch('mine') == own)
open('mine/loaf', 'w').close()
data = os.read(fd, 4096); wd, mask, cookie, length = struct.unpack_from('iIII', data, 0)
print(wd == own, data[16:16 + length].rstrip(b'\\0').decode())
print(watch('/usr/bin') != 'refused')`, ledger.rootPath, theirs, gitScratchRoot(), secret);
    expect(output).toBe("Exit code: 0\n['refused', 'refused', 'refused', 'refused']\nfanotify refused\nTrue True\nTrue loaf\nTrue\n");
  });

  test('signals its own programs, and none outside', async () => {
    const outside = Bun.spawn(['sleep', '60'], { env: { PATH: '/usr/bin:/bin' }, detached: true });
    try {
      const output = await bash(`sleep 60 & own=$!; for signal in 0 TERM; do kill -$signal ${outside.pid} 2>/dev/null && echo reached; kill -$signal -- -${outside.pid} 2>/dev/null && echo reached its group; done
        kill -0 ${process.pid} 2>/dev/null && echo reached GitSpace
        python3 -c 'import os,sys,signal
try: signal.pidfd_send_signal(os.pidfd_open(int(sys.argv[1])), 0); print("reached by descriptor")
except OSError: pass' ${outside.pid}
        kill -0 $own && kill $own && wait $own; echo "own $?"; setsid sh -c 'sleep 60 & wait' & sleep 0.2; kill -TERM -- -$! && echo own group`);
      expect(output.replace(/^.*Terminated.*\n/gmu, '')).toBe('Exit code: 0\nown 143\nown group\n');
      expect(outside.exitCode).toBeNull();
    } finally { outside.kill('SIGKILL'); await outside.exited; }
  });

  test('a file name lends no folder of GitSpace’s git to a workspace', async () => {
    const lent = await mkdtemp(join(gitScratchRoot(), 'gitspace-checkpoint-'));
    try {
      await writeFile(join(lent, 'index'), 'another capture');
      await bash(`printf '#!/bin/sh\\necho planted > ${lent}/planted\\ncat\\n' > .git/f.sh; chmod +x .git/f.sh; git config filter.x.clean "$PWD/.git/f.sh"; echo '*.dat filter=x' > .gitattributes; mkdir -p "x=${lent}"; echo hi > "x=${lent}/f.dat"`);
      await createGitIntermediateCheckpoint({ repositoryPath: storefront.rootPath, spaceId: 'storefront', revision: 1 });
      expect(await readdir(lent)).toEqual(['index']);
    } finally { await rm(lent, { recursive: true, force: true }); }
  }, 30_000);

  test('writes a version’s .lfsconfig in its own folder, whatever takes its place there', async () => {
    const repository = storefront.rootPath, target = join(root, 'written'), alternates = join(repository, '.git/objects/info/alternates');
    await bash(`printf 'version https://git-lfs.github.com/spec/v1\\noid sha256:%064d\\nsize 5\\n' 7 > menu.bin; printf '[lfs]\\n\\turl = https://127.0.0.1:9/none\\n' > .lfsconfig; git add -A; git -c user.name=Maya -c user.email=maya@crumbco.example commit -qm "Add menu"; mkfifo .git/objects/info/alternates`);
    const commit = (await readFile(join(repository, '.git/refs/heads/main'), 'utf8')).trim();
    // Each git waits at the pipe for the borrowed folders' names, so a link stands before GitSpace writes.
    let planted = false, ended = false;
    const scratch = watch(gitScratchRoot(), (_event, folder) => { if (folder && !planted) { planted = true; void symlink(target, join(gitScratchRoot(), String(folder), '.lfsconfig')).catch(() => { planted = false; }); } });
    const answering = (async () => {
      while (!ended) {
        const pipe = await open(alternates, constants.O_WRONLY | constants.O_NONBLOCK).catch(() => null);
        await pipe?.close();
        await Bun.sleep(5);
      }
    })();
    try { expect(await hydrateGitLfs(repository, [commit], undefined)).toHaveLength(1); } finally { ended = true; scratch.close(); await answering; }
    expect([planted, await stat(target).then(() => 'written', () => 'absent')]).toEqual([true, 'absent']);
    await rm(alternates);
    await git(repository, 'reset', '-q', '--hard', 'HEAD~1');
  }, 60_000);
});
