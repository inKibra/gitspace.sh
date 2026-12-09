import { describe, expect, it, vi } from 'vitest';
import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import { createRuntimeInstructionLoader, instructionRepositories, rootFileAddendum, type InstructionsState } from '../src/runtime-instruction-loader.js';
import { createRuntimeRuleServices, readRuntimeRules } from '../src/runtime-instructions.js';

function attachReader(code: ArtifactsCodeStore) {
  const close = vi.fn(async () => {});
  const reader = vi.spyOn(code, 'reader').mockImplementation(repository => ({
    readTree: oid => code.readTree(repository, oid),
    readBlob: oid => code.readBlob(repository, oid),
    readCommit: oid => code.readCommit(repository, oid),
    log: (commit, limit) => code.log(repository, commit, limit),
    close,
  }));
  return { reader, close };
}

function fixture() {
  const code = Object.create(ArtifactsCodeStore.prototype) as ArtifactsCodeStore;
  const files: Record<string, string> = {
    '.agents/rules/broken.md': '---\ncondition: [\n---\nBroken',
    '.agents/rules/nested/valid.md': '---\ncondition: FORBIDDEN\n---\nNested instruction',
    '.omp/rules/valid.md': 'Legacy duplicate',
  };
  vi.spyOn(code, 'resolveRef').mockResolvedValue('commit');
  vi.spyOn(code, 'readCommit').mockResolvedValue({ treeHash: 'root' } as NonNullable<Awaited<ReturnType<ArtifactsCodeStore['readCommit']>>>);
  const trees: Record<string, Array<{ name: string; type: 'tree' | 'blob'; hash: string }>> = {
    root: [{ name: '.agents', type: 'tree', hash: 'agents' }, { name: '.omp', type: 'tree', hash: 'omp' }],
    agents: [{ name: 'rules', type: 'tree', hash: 'rules' }],
    rules: [{ name: 'broken.md', type: 'blob', hash: 'broken' }, { name: 'nested', type: 'tree', hash: 'nested' }],
    nested: [{ name: 'valid.md', type: 'blob', hash: 'valid' }],
    omp: [{ name: 'rules', type: 'tree', hash: 'legacy' }],
    legacy: [{ name: 'valid.md', type: 'blob', hash: 'legacy-valid' }],
  };
  vi.spyOn(code, 'readTree').mockImplementation(async (_repository, tree) => trees[tree] as NonNullable<Awaited<ReturnType<ArtifactsCodeStore['readTree']>>>);
  vi.spyOn(code, 'readFile').mockImplementation(async (_repository, _commit, path) => files[path] === undefined ? null : new Blob([files[path]]));
  attachReader(code);
  return { code, repository: 'project', ref: async () => 'refs/heads/main' };
}

describe('committed project rules', () => {
  it('reports a malformed rule and retains valid nested rules', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const rules = await readRuntimeRules(fixture(), 'commit');
      expect(rules.map(rule => [rule.name, rule.content])).toEqual([['valid', 'Nested instruction']]);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('.agents/rules/broken.md'), expect.anything());
    } finally { warning.mockRestore(); }
  });

  it('reads the rules again only when the branch moves to another commit', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const source = fixture();
      const services = createRuntimeRuleServices(source);
      const reads = vi.mocked(source.code.readCommit);
      expect((await services.loadRules()).map(rule => rule.name)).toEqual(['valid']);
      expect((await services.loadRules()).map(rule => rule.name)).toEqual(['valid']);
      expect(reads).toHaveBeenCalledTimes(1);
      vi.mocked(source.code.resolveRef).mockResolvedValue('moved');
      await services.loadRules();
      expect(reads).toHaveBeenLastCalledWith('project', 'moved');
      expect(reads).toHaveBeenCalledTimes(2);
    } finally { warning.mockRestore(); }
  });

  it('resolves rule URIs by the same loaded name and precedence as rule generation', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const source = fixture();
      const loader = createRuntimeInstructionLoader({ code: source.code, repositories: () => [{ folder: '.', repository: source.repository, ref: source.ref }] });
      expect(await loader.read('rule://valid')).toBe('---\ncondition: FORBIDDEN\n---\nNested instruction');
      await expect(loader.read('rule://missing')).rejects.toThrow('Rule not found');
      await expect(loader.read('rule://valid/../broken')).rejects.toThrow('Rules do not have subpaths');
    } finally { warning.mockRestore(); }
  });
});

describe('committed project skills', () => {
  /** Acme core's layout: skills live in `skills/`, and `.agents/skills` links to them. */
  function symlinkedSkills(remotion = '---\ndescription: Remotion rules\n---\nRender carefully.') {
    const code: ArtifactsCodeStore = Object.create(ArtifactsCodeStore.prototype);
    const identity = { name: 'Fixture', email: 'fixture@example.invalid' };
    const files: Record<string, string> = {
      'skills/frontend/SKILL.md': '---\nname: frontend\ndescription: Frontend conventions\n---\nUse the design system.',
      'skills/frontend/references/tokens.md': 'Spacing tokens',
      '.agents/skills/remotion/SKILL.md': remotion,
    };
    const links: Record<string, string> = { 'link-frontend': '../../skills/frontend\n', 'link-docs': '../../docs', 'link-escape': '../../../outside' };
    const trees: Record<string, ArtifactsTreeEntry[]> = {
      root: [{ name: '.agents', type: 'tree', hash: 'agents', mode: '40000' }, { name: 'skills', type: 'tree', hash: 'skills', mode: '40000' }],
      agents: [{ name: 'skills', type: 'tree', hash: 'agent-skills', mode: '40000' }],
      skills: [{ name: 'frontend', type: 'tree', hash: 'frontend', mode: '40000' }],
      frontend: [{ name: 'SKILL.md', type: 'blob', hash: 'frontend-skill', mode: '100644' }, { name: 'references', type: 'tree', hash: 'references', mode: '40000' }],
      references: [{ name: 'tokens.md', type: 'blob', hash: 'tokens', mode: '100644' }],
      'agent-skills': [
        { name: 'frontend', type: 'blob', hash: 'link-frontend', mode: '120000' },
        { name: 'docs', type: 'blob', hash: 'link-docs', mode: '120000' },
        { name: 'escape', type: 'blob', hash: 'link-escape', mode: '120000' },
        { name: 'remotion', type: 'tree', hash: 'remotion', mode: '40000' },
      ],
      remotion: [{ name: 'SKILL.md', type: 'blob', hash: 'remotion-skill', mode: '100644' }],
    };
    vi.spyOn(code, 'resolveRef').mockResolvedValue('commit');
    vi.spyOn(code, 'readCommit').mockResolvedValue({ hash: 'commit', treeHash: 'root', message: '', author: identity, committer: identity, parents: [], authoredAt: 0, committedAt: 0 });
    vi.spyOn(code, 'readTree').mockImplementation(async (_repository, tree) => trees[tree] ?? null);
    vi.spyOn(code, 'readBlob').mockImplementation(async (_repository, oid) => links[oid] === undefined ? null : new Blob([links[oid]]));
    vi.spyOn(code, 'readFile').mockImplementation(async (_repository, _commit, path) => files[path] === undefined ? null : new Blob([files[path]]));
    attachReader(code);
    return createRuntimeInstructionLoader({ code, repositories: () => [{ folder: '.', repository: 'project', ref: async () => 'refs/heads/main' }] });
  }

  it('lists and reads a skill whose directory is committed as a symlink, but none that leaves the repository', async () => {
    const loader = symlinkedSkills();
    const instructions = await loader.loadInstructions();
    expect(instructions).toContain('- frontend: Frontend conventions');
    expect(instructions).toContain('- remotion: Remotion rules');
    expect(instructions).not.toMatch(/- (docs|escape):/u);
    expect(await loader.read('skill://frontend')).toContain('Use the design system.');
    expect(await loader.read('skill://frontend/references/tokens.md')).toBe('Spacing tokens');
    await expect(loader.read('skill://escape')).rejects.toThrow('Skill not found');
  });

  it('lists every skill, the unreadable one without a description, when one skill\'s front matter is not valid YAML', async () => {
    // An unquoted description holding ": " is a nested mapping YAML refuses.
    const loader = symlinkedSkills('---\nname: remotion\ndescription: Remotion as a proof engine: render carefully\n---\nRender carefully.');
    const instructions = await loader.loadInstructions();
    expect(instructions).toContain('- frontend: Frontend conventions');
    expect(instructions).toContain('- remotion: (no description: its front matter is not valid YAML');
    expect(await loader.read('skill://remotion')).toContain('Render carefully.');
  });
});

describe('instructions each generation reads', () => {
  function workspace() {
    const code: ArtifactsCodeStore = Object.create(ArtifactsCodeStore.prototype);
    const identity = { name: 'Fixture', email: 'fixture@example.invalid' };
    const state = { commit: 'commit-a', failing: false, reads: 0, agents: 'Use the design system.' };
    vi.spyOn(code, 'resolveRef').mockImplementation(async () => {
      if (state.failing) throw new Error('resolveRef workspace main: An internal error occurred.');
      return state.commit;
    });
    vi.spyOn(code, 'readCommit').mockResolvedValue({ hash: 'commit', treeHash: 'root', message: '', author: identity, committer: identity, parents: [], authoredAt: 0, committedAt: 0 });
    vi.spyOn(code, 'readTree').mockResolvedValue([]);
    vi.spyOn(code, 'readFile').mockImplementation(async (_repository, _commit, path) => {
      state.reads++;
      return path === 'AGENTS.md' ? new Blob([state.agents]) : null;
    });
    attachReader(code);
    const changes: InstructionsState[] = [];
    let clock = 0;
    const loader = createRuntimeInstructionLoader({ code, repositories: () => [{ folder: '.', repository: 'workspace', ref: async () => 'refs/heads/main' }], onState: change => { changes.push(change); }, now: () => clock });
    return { state, changes, loader, advance: (milliseconds: number) => { clock += milliseconds; } };
  }

  it('reads the files again only when the branch names another commit', async () => {
    const f = workspace();
    expect(await f.loader.loadInstructions()).toBe('Applies to files under ./ (commit commit-a):\n\nUse the design system.');
    const reads = f.state.reads;
    await f.loader.loadInstructions();
    expect(f.state.reads).toBe(reads);
    f.state.commit = 'commit-b';
    f.state.agents = 'Use the new design system.';
    expect(await f.loader.loadInstructions()).toBe('Applies to files under ./ (commit commit-b):\n\nUse the new design system.');
    expect(f.state.reads).toBe(reads * 2);
  });

  it('keeps the last copy while the repository cannot be read, telling once when it starts and once when it ends', async () => {
    const f = workspace();
    await f.loader.loadInstructions();
    f.state.failing = true;
    for (let generation = 0; generation < 3; generation++) expect(await f.loader.loadInstructions()).toContain('Use the design system.');
    expect(f.changes).toEqual([{ state: 'degraded', failure: 'resolveRef workspace main: An internal error occurred.', commit: 'commit-a', loadedAt: 0, notify: true }]);
    f.advance(60_000);
    f.state.failing = false;
    await f.loader.loadInstructions();
    expect(f.changes.at(-1)).toEqual({ state: 'recovered', failures: 3, degradedMs: 60_000, notify: true });
    // A second incident within the hour is reported, but not told in the chat; one an hour later is.
    f.state.failing = true;
    await f.loader.loadInstructions();
    f.state.failing = false;
    await f.loader.loadInstructions();
    expect(f.changes.slice(-2).map(change => [change.state, change.notify])).toEqual([['degraded', false], ['recovered', false]]);
    f.advance(3_600_000);
    f.state.failing = true;
    await f.loader.loadInstructions();
    expect(f.changes.at(-1)).toMatchObject({ state: 'degraded', notify: true });
  });

  it('fails the generation naming the step when no copy was loaded yet', async () => {
    const f = workspace();
    f.state.failing = true;
    await expect(f.loader.loadInstructions()).rejects.toThrow('Loading instructions from the repository: resolveRef workspace main: An internal error occurred.');
    expect(f.changes).toEqual([]);
  });
});

/** A 40-digit content address for `text`: equal text, equal oid, as Git's. */
function oid(text: string): string {
  let digits = '';
  for (let seed = 0; seed < 5; seed++) {
    let hash = 0x811c9dc5 ^ seed;
    for (const char of text) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
    digits += hash.toString(16).padStart(8, '0');
  }
  return digits;
}

/** Artifacts repositories by name, committed from file maps: trees and blobs are content-addressed, so a directory a
 * commit leaves alone keeps its oid. */
function artifacts() {
  const code: ArtifactsCodeStore = Object.create(ArtifactsCodeStore.prototype);
  const identity = { name: 'Fixture', email: 'fixture@example.invalid' };
  const trees = new Map<string, ArtifactsTreeEntry[]>();
  const blobs = new Map<string, string>();
  const commits = new Map<string, string>();
  const heads = new Map<string, string>();
  const failing = new Set<string>();
  function tree(files: Record<string, string>): string {
    const children = new Map<string, Record<string, string>>();
    const entries: ArtifactsTreeEntry[] = [];
    for (const [path, text] of Object.entries(files)) {
      const [name, ...rest] = path.split('/');
      if (rest.length) children.set(name!, { ...children.get(name!), [rest.join('/')]: text });
      else { const hash = oid(`blob ${text}`); blobs.set(hash, text); entries.push({ name: name!, type: 'blob', mode: '100644', hash }); }
    }
    for (const [name, nested] of children) entries.push({ name, type: 'tree', mode: '40000', hash: tree(nested) });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const hash = oid(`tree ${JSON.stringify(entries)}`);
    trees.set(hash, entries);
    return hash;
  }
  function commit(repository: string, files: Record<string, string>): string {
    const treeHash = tree(files);
    const hash = oid(`commit ${repository} ${commits.size} ${treeHash}`);
    commits.set(hash, treeHash);
    heads.set(repository, hash);
    return hash;
  }
  function blobAt(commitHash: string, path: string): string | null {
    let hash = commits.get(commitHash);
    for (const part of path.split('/')) hash = hash === undefined ? undefined : trees.get(hash)?.find(entry => entry.name === part)?.hash;
    return hash === undefined ? null : blobs.get(hash) ?? null;
  }
  vi.spyOn(code, 'resolveRef').mockImplementation(async repository => {
    if (failing.has(repository)) throw new Error(`resolveRef ${repository} main: An internal error occurred.`);
    return heads.get(repository) ?? null;
  });
  vi.spyOn(code, 'readCommit').mockImplementation(async (_repository, hash) => {
    const treeHash = commits.get(hash);
    return treeHash === undefined ? null : { hash, treeHash, message: '', author: identity, committer: identity, parents: [], authoredAt: 0, committedAt: 0 };
  });
  const readTree = vi.spyOn(code, 'readTree').mockImplementation(async (_repository, hash) => trees.get(hash) ?? null);
  vi.spyOn(code, 'readFile').mockImplementation(async (_repository, hash, path) => { const text = blobAt(hash, path); return text === null ? null : new Blob([text]); });
  vi.spyOn(code, 'readBlob').mockImplementation(async (_repository, hash) => { const text = blobs.get(hash); return text === undefined ? null : new Blob([text]); });
  const { reader, close } = attachReader(code);
  const ref = async () => 'refs/heads/main';
  return { code, commit, failing, readTree, reader, close, ref };
}

describe('every repository\'s instructions', () => {
  it('shows a repository\'s root files in full under the folder they apply to', async () => {
    const store = artifacts();
    const head = store.commit('workspace', { 'AGENTS.md': 'Bake at 180 degrees.', '.agents/instructions.md': 'Weigh flour in grams.', 'src/oven.ts': 'export {};' });
    const loader = createRuntimeInstructionLoader({ code: store.code, repositories: () => [{ folder: '.', repository: 'workspace', ref: store.ref }] });
    expect(await loader.loadInstructions()).toBe(`Applies to files under ./ (commit ${head}):\n\nBake at 180 degrees.\n\nWeigh flour in grams.`);
  });

  it('shows each of two repositories under its own folder', async () => {
    const store = artifacts();
    const menu = store.commit('workspace', { 'AGENTS.md': 'Menu rules.' });
    const ledger = store.commit('repo-ledger', { '.omp/instructions.md': 'Ledger rules.' });
    const loader = createRuntimeInstructionLoader({ code: store.code, repositories: () => [{ folder: 'menu', repository: 'workspace', ref: store.ref }, { folder: 'ledger', repository: 'repo-ledger', ref: store.ref }] });
    expect(await loader.loadInstructions()).toBe(`Applies to files under menu/ (commit ${menu}):\n\nMenu rules.\n\nApplies to files under ledger/ (commit ${ledger}):\n\nLedger rules.`);
  });

  it('cuts a repository\'s root text at 32 KiB, naming the file and the bytes not shown', async () => {
    const store = artifacts();
    store.commit('workspace', { 'AGENTS.md': 'a'.repeat(40_000), '.omp/instructions.md': 'Never shown.' });
    const loader = createRuntimeInstructionLoader({ code: store.code, repositories: () => [{ folder: 'menu', repository: 'workspace', ref: store.ref }] });
    const text = await loader.loadInstructions();
    expect(text).toContain(`${'a'.repeat(32_768)}\n\n[truncated: ${40_000 - 32_768} bytes of AGENTS.md not shown; read menu/AGENTS.md]`);
    expect(text).not.toContain('a'.repeat(32_769));
    expect(text).toContain('[truncated: 12 bytes of .omp/instructions.md not shown; read menu/.omp/instructions.md]');
  });

  it('lists nested AGENTS.md files shallowest first up to 200, and reads only the directories a new commit changed', async () => {
    const store = artifacts();
    const files: Record<string, string> = { 'AGENTS.md': 'Root rules.', 'node_modules/left-pad/AGENTS.md': 'Vendored.', 'd000/deep/AGENTS.md': 'Deep rules.' };
    for (let index = 0; index < 205; index++) files[`d${String(index).padStart(3, '0')}/AGENTS.md`] = `Rules ${index}.`;
    store.commit('workspace', files);
    const loader = createRuntimeInstructionLoader({ code: store.code, repositories: () => [{ folder: 'menu', repository: 'workspace', ref: store.ref }] });
    const text = await loader.loadInstructions();
    const list = text.slice(text.indexOf('Before changes in these directories, MUST read:'));
    expect(list.split('\n').slice(0, 3)).toEqual(['Before changes in these directories, MUST read:', '- menu/d000/AGENTS.md', '- menu/d001/AGENTS.md']);
    expect(list.split('\n').filter(line => line.startsWith('- '))).toHaveLength(200);
    expect(list).toContain('- menu/d199/AGENTS.md\n(6 more not listed)');
    expect(list).not.toContain('- menu/AGENTS.md');
    expect(list).not.toContain('node_modules');
    expect(list).not.toContain('deep');
    const read = store.readTree.mock.calls.length;
    // One directory changes: its tree and the root's are new, and only they are read.
    store.commit('workspace', { ...files, 'd007/AGENTS.md': 'Rules 7, revised.' });
    await loader.loadInstructions();
    expect(store.readTree.mock.calls.length - read).toBe(2);
  });

  it('lists skills from every repository, the second of one name as <folder>-<name>, and reads them in their repository', async () => {
    const store = artifacts();
    store.commit('workspace', { '.agents/skills/bake/SKILL.md': '---\ndescription: Menu baking\n---\nMenu bake steps.' });
    store.commit('repo-ledger', { '.agents/skills/bake/SKILL.md': '---\ndescription: Ledger baking\n---\nLedger bake steps.', '.agents/skills/count/SKILL.md': '---\ndescription: Counting\n---\nCount twice.', '.agents/skills/count/tally.md': 'Tally sheet' });
    const loader = createRuntimeInstructionLoader({ code: store.code, repositories: () => [{ folder: 'menu', repository: 'workspace', ref: store.ref }, { folder: 'ledger', repository: 'repo-ledger', ref: store.ref }] });
    const text = await loader.loadInstructions();
    expect(text).toContain('Available project skills (read skill://NAME before using):\n- bake: Menu baking\n- ledger-bake: Ledger baking\n- count: Counting');
    expect(await loader.read('skill://bake')).toContain('Menu bake steps.');
    expect(await loader.read('skill://ledger-bake')).toContain('Ledger bake steps.');
    expect(await loader.read('skill://count/tally.md')).toBe('Tally sheet');
  });

  it('shows a line for another repository that cannot be read, and the first repository\'s instructions', async () => {
    const store = artifacts();
    store.commit('workspace', { 'AGENTS.md': 'Menu rules.', '.agents/skills/bake/SKILL.md': '---\ndescription: Menu baking\n---\nMenu bake steps.' });
    store.commit('repo-ledger', { 'AGENTS.md': 'Ledger rules.' });
    store.failing.add('repo-ledger');
    const loader = createRuntimeInstructionLoader({ code: store.code, repositories: () => [{ folder: 'menu', repository: 'workspace', ref: store.ref }, { folder: 'ledger', repository: 'repo-ledger', ref: store.ref }] });
    const text = await loader.loadInstructions();
    expect(text).toContain('Menu rules.');
    expect(text).toContain('Files under ledger/: its instructions could not be read (resolveRef repo-ledger main: An internal error occurred.); read its AGENTS.md before working in it.');
    expect(text).not.toContain('Ledger rules.');
    expect(await loader.read('skill://bake')).toContain('Menu bake steps.');
  });

  it('names a root instruction file a later commit changed, once per file and blob', async () => {
    const store = artifacts();
    store.commit('workspace', { 'AGENTS.md': 'Menu rules.', '.agents/instructions.md': 'Weigh flour.' });
    const loader = createRuntimeInstructionLoader({ code: store.code, repositories: () => [{ folder: 'menu', repository: 'workspace', ref: store.ref }] });
    const pinned = await loader.loadInstructions();
    expect(await loader.rootFileChanges(pinned)).toEqual([]);
    // A commit that leaves the root files alone changes none of them.
    store.commit('workspace', { 'AGENTS.md': 'Menu rules.', '.agents/instructions.md': 'Weigh flour.', 'src/oven.ts': 'export {};' });
    expect(await loader.rootFileChanges(pinned)).toEqual([]);
    const head = store.commit('workspace', { 'AGENTS.md': 'Menu rules, revised.', '.agents/instructions.md': 'Weigh flour.' });
    const changes = await loader.rootFileChanges(pinned);
    expect(changes).toEqual([{ folder: 'menu', path: 'AGENTS.md', oid: oid('blob Menu rules, revised.'), commit: head }]);
    expect(changes.map(rootFileAddendum)).toEqual([{ key: 'root-file:menu/AGENTS.md', version: oid('blob Menu rules, revised.'), text: `menu/AGENTS.md changed in commit ${head.slice(0, 12)}; your instructions show an earlier version: read menu/AGENTS.md again.` }]);
    // The pinned text itself is unchanged by the commit.
    expect(pinned).toContain('Menu rules.');
  });

  it('reads a base workspace\'s other repository at its own base branch, and a workspace\'s at the workspace branch', async () => {
    const list = [{ repoId: 'origin', path: 'menu' }, { repoId: 'ledger', path: 'ledger' }];
    for (const base of [true, false]) {
      const store = artifacts();
      const repositories = instructionRepositories({ list, workspaceId: 'bakery', base, workspaceRef: async () => 'refs/heads/main', baseBranch: async repoId => repoId === 'ledger' ? 'trunk' : 'main' });
      const [menu, ledger] = repositories.map(item => item.repository);
      // Each repository holds only the branches named here.
      const heads = new Map([[`${menu} refs/heads/main`, store.commit(menu!, { 'AGENTS.md': 'Menu rules.' })], [`${ledger} refs/heads/trunk`, store.commit(ledger!, { 'AGENTS.md': 'Ledger trunk rules.' })]]);
      if (!base) heads.set(`${ledger} refs/heads/main`, store.commit(ledger!, { 'AGENTS.md': 'Ledger workspace rules.' }));
      vi.mocked(store.code.resolveRef).mockImplementation(async (repository, ref) => heads.get(`${repository} ${ref}`) ?? null);
      const text = await createRuntimeInstructionLoader({ code: store.code, repositories: () => repositories }).loadInstructions();
      expect(text).toContain('Menu rules.');
      expect(text).toContain(base ? 'Ledger trunk rules.' : 'Ledger workspace rules.');
      expect(text).not.toContain('no commit');
    }
  });

  it('walks nested directories concurrently through one repository reader handle and closes it', async () => {
    const store = artifacts();
    const files: Record<string, string> = { 'AGENTS.md': 'Root rules.' };
    for (let index = 0; index < 32; index++) files[`pkg-${String(index).padStart(2, '0')}/AGENTS.md`] = `Rules ${index}.`;
    store.commit('workspace', files);
    let active = 0;
    let peak = 0;
    const baseReadTree = store.readTree.getMockImplementation()!;
    store.readTree.mockImplementation(async (repository, hash) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      try { return await baseReadTree(repository, hash); }
      finally { active--; }
    });
    const loader = createRuntimeInstructionLoader({ code: store.code, repositories: () => [{ folder: '.', repository: 'workspace', ref: store.ref }] });
    const text = await loader.loadInstructions();
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(16);
    expect(store.reader).toHaveBeenCalledTimes(1);
    expect(store.close).toHaveBeenCalledTimes(1);
    expect(text).toContain('- pkg-00/AGENTS.md');
    expect(text).toContain('- pkg-31/AGENTS.md');
  });

  it('drains in-flight nested reads before closing the reader when a tree read fails', async () => {
    const store = artifacts();
    const files: Record<string, string> = { 'AGENTS.md': 'Root rules.' };
    for (let index = 0; index < 4; index++) files[`pkg-${index}/AGENTS.md`] = `Rules ${index}.`;
    store.commit('workspace', files);
    const events: string[] = [];
    const siblingGate = Promise.withResolvers<void>();
    const baseReadTree = store.readTree.getMockImplementation()!;
    let childCalls = 0;
    store.readTree.mockImplementation(async (repository, hash) => {
      const entries = await baseReadTree(repository, hash);
      const isRoot = entries?.some(entry => entry.name === 'pkg-0');
      if (isRoot) return entries;
      const ordinal = childCalls++;
      if (ordinal === 0) throw new Error('tree read failed');
      if (ordinal === 1) {
        await siblingGate.promise;
        events.push('sibling-settled');
      }
      return entries;
    });
    store.close.mockImplementation(async () => { events.push('closed'); });
    const loader = createRuntimeInstructionLoader({ code: store.code, repositories: () => [{ folder: '.', repository: 'workspace', ref: store.ref }] });
    const loading = loader.loadInstructions();
    await new Promise(resolve => setTimeout(resolve, 20));
    // Sibling read is still pending, so the reader must not have closed yet.
    expect(events).toEqual([]);
    siblingGate.resolve();
    await expect(loading).rejects.toThrow('tree read failed');
    expect(events).toEqual(['sibling-settled', 'closed']);
  });
});

describe('a directory\'s AGENTS.md chain', () => {
  it('reads each directory\'s AGENTS.md from below the repository root down, the root\'s only when its text was cut, says whether the directory is in the commit, and refuses a directory in no repository', async () => {
    const store = artifacts();
    store.commit('workspace', { 'AGENTS.md': 'Menu rules.', 'src/AGENTS.md': 'Source rules.', 'src/oven/AGENTS.md': 'Oven rules.', 'src/oven/bake.ts': 'export {};' });
    store.commit('repo-ledger', { 'AGENTS.md': 'l'.repeat(40_000) });
    const loader = createRuntimeInstructionLoader({ code: store.code, repositories: () => [{ folder: 'menu', repository: 'workspace', ref: store.ref }, { folder: 'ledger', repository: 'repo-ledger', ref: store.ref }] });
    expect(await loader.directory('menu/src/oven')).toEqual({ folder: 'menu', chain: [{ dir: 'menu/src', text: 'Source rules.' }, { dir: 'menu/src/oven', text: 'Oven rules.' }], missing: false });
    expect(await loader.directory('menu/missing')).toEqual({ folder: 'menu', chain: [], missing: true });
    // A path doubled under itself (the rc.90 run's src/oven/…/src/oven) is missing below its last real directory.
    expect(await loader.directory('menu/src/oven/menu/src/oven')).toEqual({ folder: 'menu', chain: [{ dir: 'menu/src', text: 'Source rules.' }, { dir: 'menu/src/oven', text: 'Oven rules.' }], missing: true });
    // A file is not a directory.
    expect((await loader.directory('menu/src/oven/bake.ts')).missing).toBe(true);
    expect(await loader.directory('ledger')).toEqual({ folder: 'ledger', chain: [{ dir: 'ledger', text: 'l'.repeat(40_000) }], missing: false });
    expect(await loader.directory('.')).toEqual({ folder: null, chain: [], missing: false });
    await expect(loader.directory('docs')).rejects.toThrow('docs is in no repository of the workspace');
  });
});
