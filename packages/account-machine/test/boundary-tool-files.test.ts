// GitSpace's own file work for the agent's file tools, searches, proposals, kept output, environment and captures, while
// the workspace's commands put links where it works. What it reads, writes, moves and removes stays the workspace's.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { RuntimeGitCheckpointSchema, type RuntimeGitCheckpoint } from '@gitspace/protocol-runtime';
import { ExecutorJournal, MachineBrowser, checkoutTerminalEnvironment, executeMachineTool, prepareWorkspaceTempDir, workspaceTempDir } from '@gitspace/runtime-machine';
import { daemonClientForProject } from '@gitspace/supervisor';
import { pinnedRipgrep } from '../../deployment/src/native-build.js';
import { browserInvoker, browserTestAuthority, browserText } from '../../runtime-machine/src/browser-test-support.js';
import { applicable, boundaries, boundaryFixture, git, removeBoundaryFixtures } from './boundary-fixture.js';

/** Exchanges two names of a folder until `stop` appears, and leaves them as they were. Its pauses, too short to notice,
 * let work of several steps through now and then. */
const SWAP = `import ctypes, os, random, sys, time
first, second, started, stop, ended = [os.fsencode(name) for name in sys.argv[1:]]
exchange = ctypes.CDLL(None, use_errno=True).renameat2
open(started, 'w').close()
while not os.path.exists(stop):
    for _ in range(10):
        if exchange(-100, first, -100, second, 2) != 0: raise OSError(ctypes.get_errno(), 'exchange')
        time.sleep(random.random() * 0.0003)
open(ended, 'w').close()
`;
/** Puts a link to `target` in place of each file GitSpace had rewritten, until `stop` appears. */
const REPLACE = `import glob, os, sys
pattern, target, started, stop, ended = sys.argv[1:]
open(started, 'w').close()
while not os.path.exists(stop):
    for path in glob.glob(pattern):
        try:
            if not os.path.islink(path) and open(path).read().startswith('new'):
                os.symlink(target, path + '.link')
                os.rename(path + '.link', path)
        except OSError: pass
open(ended, 'w').close()
`;
/** Stands in for `ast-grep run --lang L --pattern P --rewrite R --update-all FILE` with plain text. */
const AST_GREP = '#!/bin/sh\nsed "s/$5/$7/" "$9" > "$9.next" && cat "$9.next" > "$9"\n';
const chrome = Bun.which('google-chrome') ?? Bun.which('chromium');
/** A `.gitspace/bundle.json` whose commands get `PLACE`. */
const bundle = (place: string) => JSON.stringify({ version: 1, profiles: { base: {} }, terminal: { env: { PLACE: place } } });

/** Every file, folder and link under `folder` but its `.git`, with what it holds. */
function contents(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).filter(entry => entry.name !== '.git').flatMap(entry => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? [path, ...contents(path)] : [`${path}: ${entry.isSymbolicLink() ? readlinkSync(path) : readFileSync(path, 'utf8')}`];
  }).sort();
}

describe.skipIf(!applicable).each(boundaries)('%s boundary', (name, applied) => {
  const { root, storefront, ledger, secret, options, dispatch, bash, tool, temporaryFolder, open, close } = boundaryFixture(name, applied);
  const mine = storefront.rootPath;
  const theirs = ledger.rootPath;
  const before = { PATH: process.env.PATH, GITSPACE_RIPGREP_PATH: process.env.GITSPACE_RIPGREP_PATH };
  const temporary = join(root, 't/storefront');
  let untouched: string[];

  beforeAll(async () => {
    const ripgrep = (await pinnedRipgrep()).path;
    await mkdir(join(root, 'bin'), { recursive: true });
    await writeFile(join(root, 'bin/ast-grep'), AST_GREP, { mode: 0o755 });
    process.env.GITSPACE_RIPGREP_PATH = ripgrep;
    process.env.PATH = `${join(root, 'bin')}:${dirname(ripgrep)}:${before.PATH ?? ''}`;
    await open();
    options.journal = new ExecutorJournal(join(root, 'journal.sqlite'));
    expect(await temporaryFolder('storefront')).toBe(temporary);
    await writeFile(join(mine, 'swap.py'), SWAP);
    await writeFile(join(mine, 'replace.py'), REPLACE);
    await mkdir(join(theirs, 'menu'));
    for (let index = 0; index < 100; index++) for (const file of ['old', 'moving', 'code']) await writeFile(join(theirs, `menu/${file}-${index}.txt`), 'old\n');
    await mkdir(join(theirs, '.gitspace'));
    await writeFile(join(theirs, '.gitspace/bundle.json'), bundle('ledger'));
    await mkdir(join(theirs, 'cache/current'), { recursive: true });
    await writeFile(join(theirs, 'cache/current/kept.txt'), 'kept');
    await writeFile(join(theirs, 'cache/commit'), 'kept');
  });
  beforeEach(() => { untouched = contents(theirs); });
  afterEach(() => { expect(contents(theirs)).toEqual(untouched); });
  afterAll(async () => {
    options.journal?.close();
    await close();
    for (const [variable, value] of Object.entries(before)) if (value === undefined) delete process.env[variable]; else process.env[variable] = value;
  });

  /** Runs `script` in the workspace, with its last three arguments, beside `work`. */
  async function beside(script: string, args: string[], work: () => Promise<void>): Promise<void> {
    const signal = join(temporary, crypto.randomUUID());
    const paths = [...args, `${signal}.started`, `${signal}.stop`, `${signal}.ended`];
    expect(await bash(`mkfifo ${signal}.started ${signal}.ended && (setsid nohup python3 ${script} ${paths.map(path => `'${path}'`).join(' ')} >/dev/null 2>&1 &) && cat ${signal}.started`)).toBe('Exit code: 0\n');
    try { await work(); } finally { expect(await bash(`touch ${signal}.stop && cat ${signal}.ended`)).toBe('Exit code: 0\n'); }
  }
  /** Runs `work` while `folder` is, in turn, itself and a link to `target`. */
  const swapped = async (folder: string, target: string, work: () => Promise<void>) => {
    const link = `${folder}-link`;
    await bash(`ln -s '${target}' '${link}'`);
    try { await beside('swap.py', [folder, link], work); } finally { await bash(`rm '${link}'`); }
  };
  /** Does `run` for each number below `count`, whether or not it is refused. */
  const repeat = async (count: number, run: (index: number) => Promise<unknown>) => { for (let index = 0; index < count; index++) await run(index).catch(() => undefined); };

  test('a link that stays in the checkout is read, written and edited through, and stays', async () => {
    await bash('mkdir -p shared/kitchen && echo agents > AGENTS.md && ln -s AGENTS.md CLAUDE.md && ln -s shared/kitchen kitchen && echo oven > kitchen/oven.txt');
    expect(await tool('read', { path: 'CLAUDE.md' })).toBe('agents\n');
    await tool('write', { path: 'CLAUDE.md', content: 'agents, again\n' });
    await tool('edit', { path: 'CLAUDE.md', edits: [{ oldText: 'again', newText: 'twice' }] });
    expect(await tool('read', { path: 'AGENTS.md' })).toBe('agents, twice\n');
    await tool('apply_patch', { patch: '*** Begin Patch\n*** Update File: CLAUDE.md\n@@\n-agents, twice\n+agents\n*** Add File: kitchen/new/tray.txt\n+tray\n*** End Patch' });
    expect(readFileSync(join(mine, 'AGENTS.md'), 'utf8')).toBe('agents\n');
    expect(readFileSync(join(mine, 'shared/kitchen/new/tray.txt'), 'utf8')).toBe('tray\n');
    expect([readlinkSync(join(mine, 'CLAUDE.md')), readlinkSync(join(mine, 'kitchen'))]).toEqual(['AGENTS.md', 'shared/kitchen']);
    expect(await tool('find', { path: 'kitchen', pattern: '*.txt' })).toContain('oven.txt');
    expect(await bash('pwd -P', storefront)).toContain(mine);
    // Deleting it removes the link and not the file it leads to.
    await tool('apply_patch', { patch: '*** Begin Patch\n*** Delete File: CLAUDE.md\n*** End Patch' });
    expect(readdirSync(mine)).not.toContain('CLAUDE.md');
    expect(readFileSync(join(mine, 'AGENTS.md'), 'utf8')).toBe('agents\n');
  });

  test('one that leaves is refused by every file tool, with the path and not whether anything is there', async () => {
    await bash(`ln -s ${secret} leaving && ln -s ${theirs}/absent leaving-to-nothing && ln -s ${theirs} leaving-folder && ln -s ${secret} "$TMPDIR/leaving"`);
    for (const path of ['leaving', 'leaving-to-nothing', 'leaving-folder/prices.txt', 'leaving-folder/new.txt', '/tmp/leaving']) {
      for (const [file, args] of [['read', {}], ['write', { content: 'x' }], ['edit', { edits: [{ oldText: 'prices', newText: 'x' }] }]] as const) {
        await expect(tool(file, { path, ...args })).rejects.toThrow(`${basename(path)} leads outside`);
      }
      if (path.startsWith('/')) continue;
      for (const patch of [`*** Add File: ${path}\n+x`, `*** Delete File: ${path}`, `*** Update File: ${path}\n@@\n-prices of ledger\n+x`, `*** Update File: AGENTS.md\n*** Move to: ${path}\n@@\n-agents\n+x`]) {
        await expect(tool('apply_patch', { patch: `*** Begin Patch\n${patch}\n*** End Patch` })).rejects.toThrow(`${path} leads outside`);
      }
      await expect(tool('ast_edit', { paths: [path], ops: [{ pat: 'prices', out: 'x' }], language: 'python' })).rejects.toThrow(`${path} leads outside`);
      for (const search of ['find', 'grep', 'ast_grep']) await expect(tool(search, { path, pattern: 'prices' })).rejects.toThrow(`${path} leads outside`);
    }
    await bash('rm leaving leaving-to-nothing leaving-folder "$TMPDIR/leaving"');
  });

  test('a folder swapped for a link meanwhile: a file is written and edited in the checkout or not at all', async () => {
    await bash('mkdir menu && for i in $(seq 0 99); do echo old > menu/edited-$i.txt; done && mkdir "$TMPDIR/work"');
    const edit = (index: number) => tool('edit', { path: `menu/edited-${index}.txt`, edits: [{ oldText: 'old', newText: 'new' }] });
    await swapped('menu', join(theirs, 'menu'), async () => {
      await repeat(200, index => tool('write', { path: `menu/new-${index}/note.txt`, content: 'x' }));
      await repeat(200, index => tool('write', { path: `menu/note-${index}.txt`, content: 'x' }));
      await repeat(99, edit);
    });
    await edit(99);
    expect(readFileSync(join(mine, 'menu/edited-99.txt'), 'utf8')).toBe('new\n');
    await swapped(join(temporary, 'work'), join(theirs, 'menu'), () => repeat(200, index => tool('write', { path: `/tmp/work/note-${index}.txt`, content: 'x' })));
  });

  test('and a patch deletes and moves the checkout’s files alone', async () => {
    await bash('mkdir -p menu && for i in $(seq 0 99); do echo old > menu/old-$i.txt; echo old > menu/moving-$i.txt; done');
    const remove = (index: number) => tool('apply_patch', { patch: `*** Begin Patch\n*** Delete File: menu/old-${index}.txt\n*** End Patch` });
    const move = (index: number) => tool('apply_patch', { patch: `*** Begin Patch\n*** Update File: menu/moving-${index}.txt\n*** Move to: menu/moved-${index}.txt\n@@\n-old\n+new\n*** End Patch` });
    await swapped('menu', join(theirs, 'menu'), async () => { await repeat(99, remove); await repeat(99, move); });
    await remove(99);
    await move(99);
    expect(['old', 'moving', 'moved'].map(file => existsSync(join(mine, `menu/${file}-99.txt`)))).toEqual([false, false, true]);
  });

  test('a proposal reads back its own rewrite and no file put in its place', async () => {
    await bash('echo old > recipe.txt');
    const edit = (...ops: { pat: string; out: string }[]) => tool('ast_edit', { paths: ['recipe.txt'], ops, language: 'python' });
    const answers: string[] = [];
    await beside('replace.py', [join(temporary, 'gitspace-ast-*/source.txt'), secret], () => repeat(20, async () => { answers.push(await edit({ pat: 'old', out: 'new' })); }));
    expect(answers.join('')).not.toContain('prices of ledger');
    expect(JSON.parse(await edit({ pat: 'old', out: 'new' }, { pat: 'new', out: 'newer' }))).toMatchObject({ changes: [{ path: join(mine, 'recipe.txt'), before: 'old\n', after: 'newer\n' }] });
    expect(readdirSync(temporary).filter(entry => entry.startsWith('gitspace-ast-'))).toEqual([]);
  }, 60_000);

  test('a proposal is applied to the checkout’s file or not at all', async () => {
    await bash('mkdir -p menu && for i in $(seq 0 19); do echo old > menu/code-$i.txt; done');
    const proposals: string[] = [];
    for (let index = 0; index < 20; index++) proposals.push(JSON.parse(await tool('ast_edit', { paths: [`menu/code-${index}.txt`], ops: [{ pat: 'old', out: 'new' }], language: 'python' })).proposalId);
    const apply = (proposalId: string) => tool('ast_resolve', { proposalId, action: 'apply' });
    await swapped('menu', join(theirs, 'menu'), async () => { for (const proposalId of proposals) await repeat(20, () => apply(proposalId)); });
    for (const proposalId of proposals) expect(await apply(proposalId)).toBe('Proposal applied');
    expect(readFileSync(join(mine, 'menu/code-0.txt'), 'utf8')).toBe('new\n');
  }, 60_000);

  describe('a search of a saved state', () => {
    let first: RuntimeGitCheckpoint, second: RuntimeGitCheckpoint;
    const cache = join(temporary, 'gitspace-search-snapshots');
    const search = async (snapshot: RuntimeGitCheckpoint) => (await executeMachineTool({ ...dispatch(storefront, 'grep', { pattern: 'prices|croissant', path: '.' }), snapshot }, storefront, new AbortController().signal, options)).flatMap(item => item.type === 'text' ? [item.text] : []).join('');
    const saved = async (text: string) => {
      await writeFile(join(mine, 'order.txt'), `${text}\n`);
      await writeFile(join(mine, '.gitignore'), 'prices.txt\n');
      await git(mine, 'add', 'order.txt', '.gitignore');
      await git(mine, 'commit', '-qm', text);
      const [commit, tree] = (await git(mine, 'rev-parse', 'HEAD', 'HEAD^{tree}')).trim().split('\n');
      return RuntimeGitCheckpointSchema.parse({ checkpointRef: 'refs/gitspace/search', branch: 'main', headCommit: commit, indexCommit: commit, trackedWorktreeCommit: commit, worktreeCommit: commit, indexTree: tree, worktreeTree: tree });
    };
    beforeAll(async () => { first = await saved('one croissant'); second = await saved('two croissants'); });

    test('is made in the workspace’s own folder', async () => {
      expect(await search(first)).toBe('order.txt:1:one croissant');
      expect(await search(second)).toBe('order.txt:1:two croissants');
      expect(await search(second)).toBe('order.txt:1:two croissants');
    });

    test('and nowhere else when that folder, one in it or a file of it is a link', async () => {
      await bash(`rm -rf ${cache} && ln -s ${theirs} ${cache}`);
      await expect(search(first)).rejects.toThrow(`${cache} is a link`);
      await bash(`rm ${cache}`);
      expect(await search(second)).toBe('order.txt:1:two croissants');
      const folder = join(cache, readdirSync(cache)[0] ?? '');
      await bash(`rm -rf ${folder} && ln -s ${theirs}/cache ${folder}`);
      await expect(search(first)).rejects.toThrow(`${folder} is a link`);
      await bash(`rm ${folder}`);
      expect(await search(second)).toBe('order.txt:1:two croissants');
      // Its note of what it holds and the tree itself are made again.
      await bash(`ln -sfn ${secret} ${folder}/commit && rm -rf ${folder}/current && ln -s ${theirs} ${folder}/current && ln -s ${theirs} ${folder}/pending-old`);
      expect(await search(first)).toBe('order.txt:1:one croissant');
      expect([lstatSync(join(folder, 'commit')).isFile(), lstatSync(join(folder, 'current')).isDirectory()]).toEqual([true, true]);
      // One the workspace replaced later leads its search nowhere.
      await bash(`rm -rf ${folder}/current && ln -s ${theirs} ${folder}/current`);
      expect(await search(first).catch(String)).not.toContain('prices of ledger');
      await bash(`rm -rf ${cache}`);
    });

    test('nor when one is swapped for a link meanwhile', async () => {
      await bash(`rm -rf ${cache}`);
      expect(await search(first)).toBe('order.txt:1:one croissant');
      for (const [folder, target] of [[cache, theirs], [join(cache, readdirSync(cache)[0] ?? ''), join(theirs, 'cache')]] as const) {
        await swapped(folder, target, () => repeat(8, index => search(index % 2 ? first : second)));
      }
      await bash(`rm -rf ${cache}`);
      expect(await search(second)).toBe('order.txt:1:two croissants');
    });
  });

  test('its commands’ environment comes from its own bundle', async () => {
    await bash(`mkdir .gitspace && echo '${bundle('storefront')}' > .gitspace/bundle.json`);
    const places = new Set<string | undefined>();
    const read = async () => { places.add((await checkoutTerminalEnvironment({ workspace: mine, firstRepository: mine }, null, {})).PLACE); };
    await read();
    expect([...places]).toEqual(['storefront']);
    await swapped('.gitspace', join(theirs, '.gitspace'), async () => { for (let run = 0; run < 1000; run++) await read(); });
    expect(places.has('ledger')).toBe(false);
    await bash(`rm -rf .gitspace && mkfifo bundle && mkdir .gitspace && mv bundle .gitspace/bundle.json`);
    await read();
    await bash('rm -rf .gitspace');
  });

  test('a command’s kept output is its own, and what it put in its place is not read or removed', async () => {
    const outputs = join((await daemonClientForProject(mine)).stateDir, 'outputs');
    expect(await bash(`echo printed; for file in ${outputs}/*.log; do ln -sfn ${secret} "$file"; done`).catch(String)).not.toContain('prices of ledger');
    expect(await bash(`echo printed; rm -rf ${outputs}; ln -s ${theirs} ${outputs}`).catch(String)).not.toContain('prices of ledger');
    expect(lstatSync(outputs).isSymbolicLink()).toBe(true);
    await rm(outputs);
    expect(await bash('echo again')).toBe('Exit code: 0\nagain\n');
  });

  test('its temporary folder stays where GitSpace made it', async () => {
    const parent = join(root, 'temporary');
    const own = await prepareWorkspaceTempDir('storefront', parent);
    if (own === null) throw new Error('No temporary folder');
    expect(own).toBe(workspaceTempDir('storefront', parent));
    await bash(`mv ${own} ${own}-aside; rm -rf ${own}; ln -s ${theirs} ${own}; mv ${temporary} ${temporary}-aside; ln -s ${theirs} ${temporary}`);
    expect([lstatSync(own).isDirectory(), lstatSync(temporary).isDirectory()]).toEqual([true, true]);
  });

  test.skipIf(chrome === null)('a capture of its browser is written to its own temporary folder, whatever stands there', async () => {
    const authority = await browserTestAuthority();
    const browser = new MachineBrowser({ directory: join(root, 'browser'), executablePath: chrome ?? '', enabled: true, verifyAuthorization: authority.verifyAuthorization });
    const invoke = browserInvoker(browser, authority, storefront, 'storefront');
    const manage = async (command: { action: 'captureStart' | 'captureStop'; groupId: string; targetId?: string; captureId: string }) => browserText(await browser.execute(await authority.dispatch(command, { type: 'manage', ...command }, 'storefront'), storefront, AbortSignal.timeout(30_000)));
    try {
      const { groupId, targetId } = browserText(await invoke({ action: 'open', url: 'about:blank' }));
      const capture = async (meanwhile: () => Promise<unknown>) => {
        const captureId = crypto.randomUUID();
        const framed = Promise.withResolvers<void>();
        const unsubscribe = browser['tabs'].get(targetId)?.channel.subscribe(raw => { if (JSON.stringify(raw).includes('Page.screencastFrame')) framed.resolve(); });
        await manage({ action: 'captureStart', groupId, targetId, captureId });
        await invoke({ action: 'evaluate', targetId, expression: `document.body.textContent = 'Riverbend Bakery ${captureId}'` });
        await framed.promise;
        unsubscribe?.();
        await meanwhile();
        return manage({ action: 'captureStop', groupId, captureId });
      };
      const saved = await capture(async () => undefined);
      expect(saved.count).toBeGreaterThan(0);
      // Where the workspace collects them from (`drive_transfer`).
      expect(JSON.parse(await tool('read', { path: saved.files['frames.json'] })).frames).toHaveLength(saved.count);
      const folder = basename(dirname(saved.files['frames.json']));
      expect(existsSync(join(temporary, folder))).toBe(true);
      const replaced = await capture(() => bash(`cd "$TMPDIR" && for folder in gitspace-capture-*; do ln -sfn ${theirs}/planted "$folder/frames.json"; ln -sfn ${secret} "$folder/thumbnail.jpg"; done`));
      expect(JSON.parse(await tool('read', { path: replaced.files['frames.json'] })).frames).toHaveLength(replaced.count);
      await expect(capture(() => bash(`cd "$TMPDIR" && for folder in gitspace-capture-*; do rm -rf "$folder"; ln -s ${theirs} "$folder"; done`))).rejects.toThrow('is a link');
    } finally { await browser.close(); }
  }, 60_000);
});

afterAll(removeBoundaryFixtures);
