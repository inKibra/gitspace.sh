import { describe, expect, it } from 'bun:test';
import type { ScriptInput } from '@gitspace/protocol/approved-scripts';
import { captureScriptFiles, filesNamed, scriptFileHash } from '@gitspace/protocol/script-files';

const files: Readonly<Record<string, string>> = {
  'seed.sql': '\\i tables/menu.sql\nselect 1;', 'tables/menu.sql': 'create table menu();',
  'scripts/deploy.sh': '#!/usr/bin/env bash\nset -eu\ncd "$(dirname "$0")/.."\nsource "$(dirname "$0")/lib.sh"\nbun scripts/upload.ts "$1"', 'scripts/lib.sh': 'say() { echo "$1"; }',
  'scripts/upload.ts': 'import { site } from "./site.js";\nimport { z } from "zod";\nawait site();', 'scripts/site.ts': 'export const site = async () => {};',
  'scripts/tool': '#!/usr/bin/env python3\nfrom helpers.names import first\nprint(first)', 'helpers/names.py': 'first = "Riverbend"',
  'package.json': JSON.stringify({ scripts: { deploy: 'bun run build && node tools/push.mjs', build: 'node tools/build.mjs', test: 'node tools/test.mjs' } }),
  'tools/push.mjs': 'console.log("push")', 'tools/build.mjs': 'console.log("build")', 'tools/test.mjs': 'console.log("test")',
  'app/run.sh': 'echo app', 'Makefile': 'photos:\n\tpython3 scripts/photos.py $(OUT)\n', 'scripts/photos.py': 'print(1)', 'notes.txt': 'Bake at 220', 'seeds/menu.sql': 'select 2;', 'seeds/orders.sql': 'select 3;',
};
const source = (more: Readonly<Record<string, Uint8Array<ArrayBuffer>>> = {}) => ({
  paths: new Set([...Object.keys(files), ...Object.keys(more)]),
  read: async (path: string) => more[path] ?? (files[path] === undefined ? null : new TextEncoder().encode(files[path])),
});
const capture = async (body: string, more: { cwd?: string | null; files?: string[]; inputs?: ScriptInput[]; extra?: Record<string, Uint8Array<ArrayBuffer>> } = {}) =>
  (await captureScriptFiles({ body, inputs: more.inputs ?? [], cwd: more.cwd === undefined ? '.' : more.cwd, files: more.files ?? [], source: source(more.extra) })).map((file) => file.path);

describe('the files a script runs', () => {
  const found: ReadonlyArray<readonly [string, string, readonly string[]]> = [
    ['a file psql is given, and the one it includes', 'psql "$DATABASE_URL" -f seed.sql', ['seed.sql', 'tables/menu.sql']],
    ['a shell script, what it sources, and a program’s imports', './scripts/deploy.sh staging', ['scripts/deploy.sh', 'scripts/lib.sh', 'scripts/site.ts', 'scripts/upload.ts']],
    ['a file with no extension, by its first line', 'scripts/tool | tee out.txt', ['helpers/names.py', 'scripts/tool']],
    ['a package task and the tasks it runs, not the others', 'bun run deploy', ['package.json', 'tools/build.mjs', 'tools/push.mjs']],
    ['a Make task', 'make photos', ['Makefile', 'scripts/photos.py']],
    ['a file after cd', 'cd app && bash run.sh', ['app/run.sh']],
    ['a file inside a substitution', 'echo "$(node tools/push.mjs)"', ['tools/push.mjs']],
    ['a file in quotes, in a command given as text', 'bash -c "node tools/push.mjs"', ['tools/push.mjs']],
    ['nothing for a command of installed programs', 'curl -fsS https://api.example/x.sh -H "authorization: $TOKEN"; wrangler deploy --config wrangler.toml', []],
    ['nothing it only reads or writes itself', 'cat notes.txt > made.sh\nbash made.sh\n# bash scripts/deploy.sh', []],
  ];
  for (const [name, body, paths] of found) it(name, async () => { expect(await capture(body)).toEqual([...paths]); });

  it('each file an input can name, and none past them', async () => {
    const inputs: ScriptInput[] = [{ name: 'TABLE', kind: 'enum', values: ['menu', 'orders'] }];
    expect(await capture('psql -f "seeds/${TABLE}.sql"', { inputs })).toEqual(['seeds/menu.sql', 'seeds/orders.sql']);
  });
  it('paths from the directory it was submitted in, with the hash of the bytes', async () => {
    const [file] = await captureScriptFiles({ body: 'bash ../app/run.sh', inputs: [], cwd: 'scripts', files: [], source: source() });
    expect(file).toEqual({ path: '../app/run.sh', text: 'echo app', hash: await scriptFileHash(new TextEncoder().encode('echo app')) });
  });

  it('refuses what nobody could read: a file that isn’t saved, one it can’t tell, one that isn’t text, and too much', async () => {
    await expect(capture('bash dist/deploy.sh')).rejects.toThrow('The script runs dist/deploy.sh, which GitSpace can’t read');
    await expect(capture('bash "$TARGET"')).rejects.toThrow('can’t tell which file $TARGET is');
    // Named, it can be read, so the script is submitted with it.
    expect(await capture('bash "$TARGET"', { files: ['app/run.sh'] })).toEqual(['app/run.sh']);
    await expect(capture('bash "$TARGET"', { files: ['app/gone.sh'] })).rejects.toThrow('app/gone.sh');
    await expect(capture('./tool', { extra: { tool: new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0]) } })).rejects.toThrow('isn’t text');
    await expect(capture('bash big.sh', { extra: { 'big.sh': new Uint8Array(300 * 1024).fill(35) } })).rejects.toThrow('more than a person can check');
    await expect(capture('bash app/run.sh', { cwd: null })).rejects.toThrow('can’t read');
  });
  it('says whether an older version runs files, without reading them', () => {
    expect(filesNamed('gh run view "$RUN_ID" --log-failed | tail -n 50', [])).toEqual([]);
    expect(filesNamed('./scripts/deploy.sh && bun run build', [])).toEqual(['scripts/deploy.sh', 'package.json']);
  });
});
