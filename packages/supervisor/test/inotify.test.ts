import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { ContainedFiles, ContainedPathError } from '../src/contained-files.js';

const base = mkdtempSync(join(tmpdir(), 'inotify-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let area: string, outside: string, files: ContainedFiles;
beforeEach(() => {
  const folder = mkdtempSync(join(base, 'case-'));
  area = join(folder, 'area');
  outside = join(folder, 'outside');
  mkdirSync(join(area, 'menu'), { recursive: true });
  mkdirSync(outside);
  files = new ContainedFiles(area);
});

/** This process's inotify instances, each with the inodes it watches. */
const instances = (): number[][] => readdirSync('/proc/self/fd').flatMap(descriptor => {
  try {
    if (!readlinkSync(`/proc/self/fd/${descriptor}`).includes('inotify')) return [];
    return [[...readFileSync(`/proc/self/fdinfo/${descriptor}`, 'utf8').matchAll(/ ino:([0-9a-f]+)/gu)].map(([, inode = '']) => Number.parseInt(inode, 16))];
  } catch { return []; }
});
const until = async (holds: () => boolean): Promise<void> => {
  for (const end = performance.now() + 5000; !holds();) {
    if (performance.now() > end) throw new Error('It did not happen within 5 seconds');
    await setImmediate();
  }
};

describe.skipIf(process.platform !== 'linux')('a watch on Linux', () => {
  test('reports what happens in a folder and to a file, to each listener, until it is closed', async () => {
    writeFileSync(join(area, 'log'), '');
    const heard: string[][] = [[], [], []];
    const watchers = await Promise.all(['menu', 'menu', 'log'].map((path, index) => files.watch(path, (event, name) => { heard[index]?.push(`${event} ${name}`); })));
    writeFileSync(join(area, 'menu/rye'), 'rye');
    writeFileSync(join(area, 'log'), 'baked');
    await until(() => heard.every(events => events.some(event => event.startsWith('change '))));
    expect(heard[0]).toContain('rename rye');
    expect(heard[1]).toContain('change rye');
    expect(new Set(heard[2])).toEqual(new Set(['change null']));
    watchers[0]?.close();
    watchers[0]?.close();
    const before = heard[0]?.length;
    writeFileSync(join(area, 'menu/oat'), 'oat');
    await until(() => heard[1]?.includes('change oat') === true);
    expect(heard[0]).toHaveLength(before ?? -1);
    for (const watcher of watchers) watcher.close();
    await until(() => instances().length === 0);
  });

  test('a folder deleted while it is watched leaves nothing behind', async () => {
    const watcher = await files.watch('menu', () => undefined);
    rmSync(join(area, 'menu'), { recursive: true });
    await until(() => instances().every(inodes => inodes.length === 0));
    watcher.close();
    await until(() => instances().length === 0);
  });

  test('a link is refused', async () => {
    symlinkSync(outside, join(area, 'theirs'));
    await expect(files.watch('theirs', () => undefined)).rejects.toBeInstanceOf(ContainedPathError);
  });

  test('a folder that trades its name with a link is watched itself, or not at all', async () => {
    const folders = 20, theirs = statSync(outside).ino;
    for (let number = 0; number < folders; number++) { mkdirSync(join(area, `menu${number}`)); symlinkSync(outside, join(area, `lead${number}`)); }
    const swapping = Bun.spawn(['python3', '-c', `
import ctypes
libc = ctypes.CDLL(None)
open("swapping", "w").close()
for round in range(5000):
    for n in range(${folders}):
        if libc.renameat2(-100, b"menu%d" % n, -100, b"lead%d" % n, 2) != 0: raise OSError("renameat2")
`], { cwd: area, stdout: 'ignore', stderr: 'inherit' });
    await until(() => existsSync(join(area, 'swapping')));
    let watched = 0, refused = 0;
    while (swapping.exitCode === null) {
      await Promise.all(Array.from({ length: 16 }, async (_, index) => {
        const watcher = await files.watch(`menu${(watched + refused + index) % folders}`, () => undefined).catch((error: unknown) => {
          if (error instanceof ContainedPathError) return null;
          throw error;
        });
        if (!watcher) { refused += 1; return; }
        watched += 1;
        expect(instances().flat()).not.toContain(theirs);
        watcher.close();
      }));
    }
    expect(swapping.exitCode).toBe(0);
    expect(watched).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(0);
  }, 30_000);
});
