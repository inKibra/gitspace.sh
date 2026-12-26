import { afterAll, beforeEach, expect, test } from 'bun:test';
import { constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { ContainedFiles, ContainedPathError } from '../src/contained-files.js';

const base = mkdtempSync(join(tmpdir(), 'contained-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let area: string, outside: string, files: ContainedFiles;
beforeEach(() => {
  const folder = mkdtempSync(join(base, 'case-'));
  area = join(folder, 'area');
  outside = join(folder, 'outside');
  mkdirSync(join(area, 'menu/bread'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret'), 'theirs');
  writeFileSync(join(area, 'menu/rye'), 'rye', { mode: 0o755 });
  files = new ContainedFiles(area);
});

test('it reads, writes, lists, moves and removes files of its area', async () => {
  expect(await files.readText('menu/rye')).toBe('rye');
  expect(await files.readText(join(area, 'menu/rye'))).toBe('rye');
  await files.write('menu/rye', 'dark rye');
  expect(lstatSync(join(area, 'menu/rye')).mode & 0o777).toBe(0o755);
  await files.write('new/deep/file', new Uint8Array([1, 2]), { mode: 0o600 });
  expect([...readFileSync(join(area, 'new/deep/file'))]).toEqual([1, 2]);
  await files.write('streamed', (async function* () { yield new TextEncoder().encode('a'); yield new TextEncoder().encode('b'); })());
  expect(readFileSync(join(area, 'streamed'), 'utf8')).toBe('ab');
  await expect(files.write('streamed', 'x', { exclusive: true })).rejects.toMatchObject({ code: 'EEXIST' });
  await files.rename('menu/rye', 'kept/rye');
  expect(readFileSync(join(area, 'kept/rye'), 'utf8')).toBe('dark rye');
  expect((await files.list()).map(entry => entry.name).sort()).toEqual(['kept', 'menu', 'new', 'streamed']);
  await files.remove('new');
  await files.remove('absent/file');
  expect(await files.exists('new')).toBe(false);
  expect(readdirSync(area).some(name => name.startsWith('.gitspace-'))).toBe(false);
});

test('what is moved in from outside takes the place of nothing, an empty folder included', async () => {
  mkdirSync(join(outside, 'cache'));
  mkdirSync(join(area, 'cache'));
  await expect(files.adopt(join(outside, 'cache'), 'cache')).rejects.toMatchObject({ code: 'EEXIST' });
  await expect(files.adopt(join(outside, 'secret'), 'menu/rye')).rejects.toMatchObject({ code: 'EEXIST' });
  expect([readdirSync(outside).sort(), readFileSync(join(area, 'menu/rye'), 'utf8')]).toEqual([['cache', 'secret'], 'rye']);
  await expect(files.adopt(join(outside, 'absent'), 'new')).rejects.toMatchObject({ code: 'ENOENT' });
  await files.adopt(join(outside, 'cache'), 'kept/cache');
  expect([readdirSync(outside), existsSync(join(area, 'kept/cache'))]).toEqual([['secret'], true]);
});

test('a path out of its area is refused, however it is written', async () => {
  for (const path of ['../outside/secret', 'menu/../../outside/secret', join(outside, 'secret'), '.', 'a\0b']) await expect(files.read(path)).rejects.toBeInstanceOf(ContainedPathError);
});

test('a link is never followed, as the file, a folder on the way or the area itself', async () => {
  symlinkSync(join(outside, 'secret'), join(area, 'link'));
  symlinkSync(outside, join(area, 'folder'));
  for (const path of ['link', 'folder/secret']) await expect(files.read(path)).rejects.toBeInstanceOf(ContainedPathError);
  await expect(files.open('link', constants.O_RDWR | constants.O_CREAT)).rejects.toBeInstanceOf(ContainedPathError);
  await expect(files.list('folder')).rejects.toBeInstanceOf(ContainedPathError);
  await expect(files.write('folder/planted', 'x')).rejects.toBeInstanceOf(ContainedPathError);
  await expect(files.makeFolder('folder/planted')).rejects.toBeInstanceOf(ContainedPathError);
  await expect(files.remove('folder/secret')).rejects.toBeInstanceOf(ContainedPathError);
  await expect(files.rename('menu/rye', 'folder/rye')).rejects.toBeInstanceOf(ContainedPathError);
  await expect(files.rename('folder/secret', 'menu/secret')).rejects.toBeInstanceOf(ContainedPathError);
  await expect(files.chmod('link', 0o777)).rejects.toBeInstanceOf(ContainedPathError);
  expect(await files.exists('folder/secret')).toBe(false);
  // Writing over a link, or removing one, replaces the link itself.
  await files.write('link', 'mine');
  await files.remove('folder');
  expect(existsSync(join(area, 'folder'))).toBe(false);
  expect(readdirSync(outside)).toEqual(['secret']);
  expect(readFileSync(join(outside, 'secret'), 'utf8')).toBe('theirs');
  renameSync(area, `${area}-moved`);
  symlinkSync(outside, area);
  await expect(files.read('secret')).rejects.toBeInstanceOf(ContainedPathError);
});

test('links that stay inside resolve, and ones that leave are refused alike, whatever is there', async () => {
  symlinkSync('menu', join(area, 'food'));
  symlinkSync('../food/rye', join(area, 'menu/again'));
  symlinkSync(join(area, 'menu'), join(area, 'absolute'));
  symlinkSync('absent', join(area, 'dangling'));
  expect(await files.resolve('food/rye')).toBe('menu/rye');
  expect(await files.resolve('food/again')).toBe('menu/rye');
  expect(await files.resolve('absolute/new/file')).toBe('menu/new/file');
  expect(await files.resolve('dangling')).toBe('absent');
  for (const [index, target] of [outside, join(outside, 'secret'), join(outside, 'absent'), '../outside/secret', '../outside/absent', '/etc'].entries()) {
    symlinkSync(target, join(area, `probe${index}`));
    await expect(files.resolve(`probe${index}`)).rejects.toThrow(`probe${index} leads outside ${area}`);
  }
  symlinkSync('loop', join(area, 'loop'));
  await expect(files.resolve('loop')).rejects.toThrow('leads back to itself');
});

test('an error names the path that was asked for', async () => {
  await expect(files.read('menu/absent')).rejects.toMatchObject({ code: 'ENOENT', message: "ENOENT: no such file or directory, 'menu/absent'" });
  await expect(files.list('absent')).rejects.toMatchObject({ code: 'ENOENT', message: `ENOENT: no such file or directory, '${join(area, 'absent')}'` });
});

test('a folder removed with links in it leaves what they lead to', async () => {
  symlinkSync(outside, join(area, 'menu/bread/theirs'));
  await files.remove('menu');
  expect(existsSync(join(area, 'menu'))).toBe(false);
  expect(readFileSync(join(outside, 'secret'), 'utf8')).toBe('theirs');
});

test('a folder its tool made read-only is removed with what is in it, and one’s mode is set without following a link', async () => {
  await files.chmod('menu/bread', 0o500);
  expect(lstatSync(join(area, 'menu/bread')).mode & 0o777).toBe(0o500);
  await files.chmod('menu/bread', 0o700);
  writeFileSync(join(area, 'menu/bread/recipe'), 'rye');
  await files.chmod('menu/bread', 0o500);
  await files.chmod('menu', 0);
  await files.remove('menu');
  expect(existsSync(join(area, 'menu'))).toBe(false);
  symlinkSync(outside, join(area, 'theirs'));
  const { mode } = lstatSync(outside);
  await expect(files.chmod('theirs', 0)).rejects.toBeInstanceOf(ContainedPathError);
  expect(lstatSync(outside).mode).toBe(mode);
});

test('a folder swapped for a link while files are written keeps them inside', async () => {
  let written = 0;
  // A write under way may make the folder again at any moment.
  const replace = (place: () => void) => {
    for (;;) {
      rmSync(join(area, 'menu'), { recursive: true, force: true });
      try { place(); return; } catch (error) { if (!(error instanceof Error && 'code' in error && (error.code === 'EEXIST' || error.code === 'ENOTEMPTY'))) throw error; }
    }
  };
  const swapping = (async () => {
    for (let round = 0; round < 300; round++) {
      renameSync(join(area, 'menu'), join(area, 'aside'));
      replace(() => symlinkSync(outside, join(area, 'menu')));
      await setImmediate();
      replace(() => renameSync(join(area, 'aside'), join(area, 'menu')));
      await setImmediate();
    }
  })();
  for (let round = 0; round < 300; round++) await files.write('menu/planted', 'x').then(() => { written += 1; }, () => undefined);
  await swapping;
  expect(written).toBeGreaterThan(0);
  expect(readdirSync(outside)).toEqual(['secret']);
});

test('a pipe is refused instead of waited for', async () => {
  expect(Bun.spawnSync(['mkfifo', join(area, 'pipe')]).exitCode).toBe(0);
  await expect(files.read('pipe')).rejects.toBeInstanceOf(ContainedPathError);
});
