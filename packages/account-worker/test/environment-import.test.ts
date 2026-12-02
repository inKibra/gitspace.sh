import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { ProjectRepository } from '@gitspace/protocol';
import { revisionDiff, type EnvironmentSnapshot } from '@gitspace/protocol/environment-revisions';
import { readEnvironmentImport, type EnvironmentImportRead, type ImportCode } from '../src/environment-import.js';
import { ENVIRONMENT_REVISION_STATE, ProjectAuthorityDO } from '../src/project-authority.js';

const COMMIT = 'a'.repeat(40);

/** A cloud holding one commit of `files` in `repository` (the project's, `project-<id>`); `read` lists every repository
 * a reader was opened on. */
function cloud(repository: string, files: Readonly<Record<string, string>>) {
  const trees = new Map<string, ArtifactsTreeEntry[]>();
  const blobs = new Map<string, string>();
  let next = 0;
  const build = (prefix: string): string => {
    const names = new Set(Object.keys(files).filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length).split('/')[0]!));
    const entries = [...names].map((name): ArtifactsTreeEntry => {
      const path = `${prefix}${name}`;
      const content = files[path];
      if (content === undefined) return { name, mode: '40000', hash: build(`${path}/`), type: 'tree' };
      const hash = `blob-${next++}`;
      blobs.set(hash, content);
      return { name, mode: '100644', hash, type: 'blob' };
    });
    const hash = `tree-${next++}`;
    trees.set(hash, entries);
    return hash;
  };
  const root = build('');
  const read: string[] = [];
  const code: ImportCode = {
    resolveRef: async (name, ref) => name === repository && ref === 'refs/heads/main' ? COMMIT : null,
    reader: (name) => {
      read.push(name);
      return {
        readCommit: async (oid) => oid === COMMIT ? { treeHash: root } : null,
        readTree: async (oid) => trees.get(oid) ?? null,
        readBlob: async (oid) => { const text = blobs.get(oid); return text === undefined ? null : new Blob([text]); },
        close: async () => {},
      };
    },
  };
  return { code, read };
}

const first: ProjectRepository = { id: 'origin', url: 'https://github.com/acme/riverbend', path: '.', baseBranch: 'main' };

const BUNDLE = JSON.stringify({
  version: 1,
  defaultProfile: 'base',
  profiles: {
    base: { checks: ['bun', 'pg'], secrets: ['LEDGER_TOKEN'], values: ['REGION'], notes: 'Seed the database before the tests.' },
    gpu: { checks: [], secrets: [], values: [] },
  },
  checks: { bun: { kind: 'built-in', check: 'bun', label: 'Bun runtime' }, pg: { kind: 'command', command: 'pg_isready -h localhost', label: 'Postgres' } },
  values: { REGION: { description: 'Where Ledger runs', required: true } },
  browser: { origins: ['*.meadowlark.test'] },
  terminal: { path: ['node_modules/.bin'], env: { NODE_ENV: 'development' } },
});

describe('the Environment import', () => {
  it('reads AGENTS.md, CLAUDE.md and .gitspace/ into one proposal and lists checks, scripts, values and secrets as suggestions', async () => {
    const { code, read } = cloud('project-crumb', {
      'AGENTS.md': '# Riverbend\nRun `bun test`.\n',
      'CLAUDE.md': 'Prefer small commits.',
      '.gitspace/bundle.json': BUNDLE,
      '.gitspace/services.json': JSON.stringify({ services: [{ name: 'web', command: 'bun', args: ['run', 'dev'], ports: [{ name: 'web' }, { name: 'admin' }], ingress: [{ method: 'POST', path: '/hooks/*', tokens: true }, { method: 'GET', path: '/status', port: 'admin' }] }] }),
      '.gitspace/lifecycle/machine/prepare/10-install.sh': 'bun install\n',
      '.gitspace/lifecycle/workspace/materialize/10-seed.sh': 'bun run seed\n',
      '.gitspace/lifecycle/cloud/provision/10-db.sh': 'make-db\n',
    });
    const result = await readEnvironmentImport({ code, projectId: 'crumb', projectName: 'Crumb', repositories: [first] });
    expect(read).toEqual(['project-crumb']);
    if (result.kind !== 'found') throw new Error('The import found nothing');
    expect(result.summary).toBe('Imported from https://github.com/acme/riverbend');
    expect(result.snapshot).toEqual({
      instructions: [
        '# How to work on Crumb',
        'Imported once from https://github.com/acme/riverbend, at main. Edit it here; later changes to those files are not imported again.',
        '## From AGENTS.md in https://github.com/acme/riverbend\n\n# Riverbend\nRun `bun test`.',
        '## From CLAUDE.md in https://github.com/acme/riverbend\n\nPrefer small commits.',
        '## Notes from .gitspace/bundle.json\n\nSeed the database before the tests.',
        '## Services from .gitspace/services.json\n\n- web: `bun run dev` (ports: web, admin)',
      ].join('\n\n'),
      profiles: [],
      browser: { origins: ['*.meadowlark.test'] },
      terminal: { path: ['node_modules/.bin'], env: { NODE_ENV: 'development' } },
      // Its signed-caller routes, each service's ports in the order the file lists them.
      signedCallers: [
        { service: 'web', port: 'web', routes: [{ method: 'POST', path: '/hooks/*', tokens: true }] },
        { service: 'web', port: 'admin', routes: [{ method: 'GET', path: '/status' }] },
      ],
    });
    expect(result.imported).toEqual({
      repository: 'https://github.com/acme/riverbend', branch: 'main', commit: COMMIT,
      files: ['AGENTS.md', 'CLAUDE.md', '.gitspace/bundle.json', '.gitspace/services.json', '.gitspace/lifecycle'],
      checks: [{ id: 'bun', label: 'Bun runtime', command: 'bun --version' }, { id: 'pg', label: 'Postgres', command: 'pg_isready -h localhost' }],
      scripts: [{ phase: 'machine/prepare', fileName: '10-install.sh', content: 'bun install\n' }, { phase: 'workspace/materialize', fileName: '10-seed.sh', content: 'bun run seed\n' }],
      values: [{ name: 'REGION', description: 'Where Ledger runs', required: true }],
      secrets: ['LEDGER_TOKEN'],
      skipped: [
        { what: '.gitspace/bundle.json profile gpu', why: 'Only the base profile is imported' },
        { what: '.gitspace/lifecycle/cloud/provision/10-db.sh', why: 'Cloud scripts are not imported' },
      ],
    });
  });

  it('reads only the first of several repositories and says so', async () => {
    const { code, read } = cloud('project-crumb', { 'AGENTS.md': 'Use the Ledger fixtures.' });
    const second: ProjectRepository = { id: 'lib', url: 'https://github.com/acme/northwind', path: 'northwind', baseBranch: 'main' };
    const result = await readEnvironmentImport({ code, projectId: 'crumb', projectName: 'Crumb', repositories: [first, second] });
    expect(read).toEqual(['project-crumb']);
    if (result.kind !== 'found') throw new Error('The import found nothing');
    expect(result.summary).toBe('Imported from https://github.com/acme/riverbend, the first of its 2 repositories');
    expect(result.snapshot.instructions).toContain('Imported once from https://github.com/acme/riverbend, the first of its 2 repositories, at main.');
    expect(result.imported.skipped).toEqual([{ what: 'https://github.com/acme/northwind', why: 'Only the first repository is imported' }]);
  });

  it('finds nothing in a repository without those files, and fails when GitSpace holds no copy of the base branch', async () => {
    expect(await readEnvironmentImport({ code: cloud('project-crumb', { 'README.md': 'Crumb' }).code, projectId: 'crumb', projectName: 'Crumb', repositories: [first] }))
      .toEqual({ kind: 'nothing', commit: COMMIT });
    await expect(readEnvironmentImport({ code: cloud('project-other', {}).code, projectId: 'crumb', projectName: 'Crumb', repositories: [first] }))
      .rejects.toThrow('GitSpace holds no copy of https://github.com/acme/riverbend at main yet');
  });
});

async function project() {
  const projectId = `project-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  await authority.bootstrap({ id: projectId, name: 'Crumb', repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  return authority;
}

const found = (instructions: string): EnvironmentImportRead => ({
  kind: 'found', summary: 'Imported from riverbend',
  snapshot: { instructions, profiles: [], browser: { origins: [] } },
  imported: { repository: 'riverbend', branch: 'main', commit: COMMIT, files: ['AGENTS.md'], checks: [], scripts: [], values: [], secrets: ['LEDGER_TOKEN'], skipped: [] },
});
const snapshot = (instructions: string): EnvironmentSnapshot => ({ instructions, profiles: [], browser: { origins: [] } });

describe('the import proposal', () => {
  it('runs automatically once: a second automatic import proposes nothing', async () => {
    const authority = await project();
    const made = await authority.proposeEnvironmentImport({ read: found('# Crumb\nRun bun test.'), once: true, by: 'p-lead', via: null });
    expect(made).toMatchObject({ revision: { n: 1, state: 'proposed', source: 'import', baseN: null, imported: { commit: COMMIT, secrets: ['LEDGER_TOKEN'] } } });
    expect(await authority.proposeEnvironmentImport({ read: found('# Crumb\nOther.'), once: true, by: 'p-lead', via: null })).toEqual({ proposed: null });
    const view = await authority.environmentRevisions();
    expect(view.revisions.map((revision) => revision.n)).toEqual([1]);
    expect(view.importState).toBe('proposed');
  });

  it('never replaces the current revision, refuses a re-import while its proposal is open, and re-imports once it is decided', async () => {
    const authority = await project();
    await authority.saveEnvironmentRevision({ expected: null, snapshot: snapshot('# Crumb\nDeploy on Fridays.'), summary: 'Base', by: 'p-lead', via: null });
    const made = await authority.proposeEnvironmentImport({ read: found('# Crumb\nRun bun test.'), once: true, by: 'p-lead', via: null });
    expect(made).toMatchObject({ revision: { n: 2, state: 'proposed', baseN: 1 } });
    expect((await authority.environmentRevisions()).current).toMatchObject({ n: 1, snapshot: snapshot('# Crumb\nDeploy on Fridays.') });
    expect(await authority.proposeEnvironmentImport({ read: found('# Crumb\nAgain.'), once: false, by: 'p-lead', via: null }))
      .toEqual({ refused: 'Approve or decline the import’s proposal, revision 2, first' });
    await authority.declineEnvironmentRevision(2, 'p-lead', 'Not yet');
    expect((await authority.environmentRevisions()).importState).toBe('done');
    expect(await authority.proposeEnvironmentImport({ read: found('# Crumb\nAgain.'), once: true, by: 'p-lead', via: null })).toEqual({ proposed: null });
    expect(await authority.proposeEnvironmentImport({ read: found('# Crumb\nAgain.'), once: false, by: 'p-lead', via: null })).toMatchObject({ revision: { n: 3, state: 'proposed', source: 'import' } });
  });

  it('refuses text holding a secret value, naming its line, and leaves the import pending', async () => {
    const authority = await project();
    // Built at runtime so secret scanners don't read the fixture as a real key.
    const leaked = `# Crumb\nDeploy with the key below.\nKEY=AKIA${'Q'.repeat(16)}`;
    const refused = await authority.proposeEnvironmentImport({ read: found(leaked), once: true, by: 'p-lead', via: null });
    expect(refused).toEqual({ refused: expect.stringContaining('Line 3 looks like a secret value') });
    const view = await authority.environmentRevisions();
    expect(view.revisions).toEqual([]);
    expect(view.importState).toBe('pending');
  });

  it('puts everything it reads into Base and never writes variants, so a Lead’s variants survive its approval', async () => {
    const fresh = await project();
    const first = await fresh.proposeEnvironmentImport({ read: found('# Crumb\nRun bun test.'), once: true, by: 'p-lead', via: null });
    if (!('revision' in first)) throw new Error('The import proposed nothing');
    expect(first.revision.snapshot).toEqual(snapshot('# Crumb\nRun bun test.'));
    expect(first.revision.snapshot.variants).toBeUndefined();

    const authority = await project();
    const variants = { workspace: 'Small commits.', phases: { ship: 'Tag it.' } };
    await authority.saveEnvironmentRevision({ expected: null, snapshot: { ...snapshot('# Crumb'), variants }, summary: 'Lead', by: 'p-lead', via: null });
    const made = await authority.proposeEnvironmentImport({ read: found('# Crumb\nRun bun test.'), once: true, by: 'p-lead', via: null });
    if (!('revision' in made)) throw new Error('The import proposed nothing');
    expect(revisionDiff({ ...snapshot('# Crumb'), variants }, made.revision.snapshot)).toEqual(['  # Crumb', '+ Run bun test.']);
    const approved = await authority.approveEnvironmentRevision(made.revision.n, 'p-lead');
    if (!('revision' in approved)) throw new Error(approved.refused);
    expect(approved.revision.snapshot).toEqual({ ...snapshot('# Crumb\nRun bun test.'), variants });
  });

  it('records that nothing was found and proposes nothing', async () => {
    const authority = await project();
    expect(await authority.proposeEnvironmentImport({ read: { kind: 'nothing', commit: COMMIT }, once: true, by: 'p-lead', via: null })).toEqual({ proposed: null });
    expect(await authority.environmentRevisions()).toMatchObject({ revisions: [], importState: 'nothing-found' });
  });

  it('starts on a project object whose revisions table predates the import column', async () => {
    const authority = await project();
    await authority.saveEnvironmentRevision({ expected: null, snapshot: snapshot('# Crumb'), summary: 'Before', by: 'p-lead', via: null });
    const view = await runInDurableObject(authority, async (_instance, state) => {
      state.storage.sql.exec('ALTER TABLE environment_revisions DROP COLUMN import_json');
      state.storage.sql.exec(`UPDATE ${ENVIRONMENT_REVISION_STATE} SET import_state='pending' WHERE id=1`);
      const restarted = new ProjectAuthorityDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      restarted.proposeEnvironmentImport({ read: found('# Crumb\nImported.'), once: true, by: 'p-lead', via: null });
      return restarted.environmentRevisions();
    });
    expect(view.revisions.map((revision) => [revision.n, revision.source, revision.imported?.commit ?? null])).toEqual([[2, 'import', COMMIT], [1, 'lead', null]]);
  });
});
