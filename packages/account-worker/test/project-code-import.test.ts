import { env } from 'cloudflare:test';
import type { GitHttpAuth } from '@gitspace/protocol-workspace';
import { ArtifactsCodeStore, ProjectImportRequiresMachineError, projectCode } from '@gitspace/runtime-workspace-do';
import { RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { HttpResponse, http } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runtimeWorkspaceCodeRef } from '../src/account-runtime-host.js';
import { network } from './network.js';

afterEach(() => vi.restoreAllMocks());

const projectId = 'imported';
const target = projectCode(projectId);
const origin = { url: 'https://github.com/example/repository.git', branch: 'main' };
const info: ArtifactsRepoInfo = { id: 'project-imported', name: 'project-imported', description: null, defaultBranch: 'main', createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false, remote: 'https://artifacts.invalid/project-imported.git' };
const commit: ArtifactsCommitMetadata = { hash: 'a'.repeat(40), treeHash: 'b'.repeat(40), parents: [], message: 'seed', author: { name: 'Fixture', email: 'fixture@example.invalid' }, committer: { name: 'Fixture', email: 'fixture@example.invalid' }, authoredAt: 1, committedAt: 1 };

function artifactsError(code: string, numericCode: number, message: string) {
  return Object.assign(new Error(message), { name: 'ArtifactsError', code, numericCode });
}

/** An Artifacts namespace whose repositories resolve only the refs listed in `refs` ('HEAD' is the default branch).
 * `createErrors` are thrown by successive creates, in order; with `concurrentCreate` another request created the
 * repository the first of them refused. */
function namespace(options: { repositories?: string[]; refs?: string[]; importError?: Error; createErrors?: Error[]; concurrentCreate?: boolean } = {}) {
  /** Each repository's description, as `create` set it. */
  const repositories = new Map<string, string | null>((options.repositories ?? []).map(name => [name, null]));
  const refs = new Set(options.refs);
  const calls: string[] = [];
  const created = { ...info, token: 'initial-token', tokenExpiresAt: '' };
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
  const repo: ArtifactsRepo = {
    [Symbol.dispose]() {}, listTokens: unsupported, fork: unsupported, readBlob: unsupported, readTree: unsupported, readCommit: unsupported, readFile: unsupported,
    createToken: async scope => ({ id: `lease-${scope}`, plaintext: 'artifacts-lease', scope: scope ?? 'write', expiresAt: '' }),
    info: async () => info,
    revokeToken: async token => { calls.push(`revoke ${token}`); return true; },
    log: async query => refs.has(query?.ref ?? 'HEAD') ? [commit] : [],
  };
  const binding: Artifacts = {
    list: async () => ({ repos: [...repositories].map(([name, description]) => ({ ...info, name, description })), total: repositories.size }),
    get: async () => repo,
    import: async ({ target }) => {
      calls.push(`import ${target.name}`);
      if (options.importError) throw options.importError;
      repositories.set(target.name, null);
      return created;
    },
    create: async (name, opts) => {
      calls.push(`create ${name} ${JSON.stringify(opts)}`);
      const error = options.createErrors?.shift();
      if (error) {
        if (options.concurrentCreate) repositories.set(name, null);
        throw error;
      }
      repositories.set(name, opts?.description ?? null);
      return created;
    },
    delete: async name => { calls.push(`delete ${name}`); return repositories.delete(name); },
  };
  return { code: new ArtifactsCodeStore(binding), calls, refs, repositories };
}

const packet = (line: string) => (line.length + 4).toString(16).padStart(4, '0') + line;
const zero = '0'.repeat(40);
const credentials = async (): Promise<GitHttpAuth> => ({ kind: 'basic', username: 'x-access-token', password: 'ghs_covered' });

/** The covered origin, `main` at a commit its every pack request gets, and the project repository's smart HTTP: its
 * upload-pack advertises the `held` refs, and its receive-pack answers every push with the `status` lines. Returns the
 * history depth each pack request asked for and the pushes received. */
function smartHttp(input: { held: string[]; status: string[] }) {
  const depths: number[] = [];
  const pushes: string[] = [];
  const pack = new Uint8Array([...new TextEncoder().encode('PACK'), 0, 0, 0, 2, 0, 0, 0, 0, ...new Uint8Array(20).fill(3)]);
  network.use(
    http.get(`${origin.url}/info/refs`, () => new HttpResponse(packet('# service=git-upload-pack\n') + '0000' + packet('version 2\n') + packet('ls-refs\n') + packet('fetch=shallow\n') + '0000')),
    http.post(`${origin.url}/git-upload-pack`, async ({ request }) => {
      const body = await request.text();
      if (body.includes('command=ls-refs')) return new HttpResponse(packet(`${'c'.repeat(40)} refs/heads/main\n`) + '0000');
      depths.push(Number(/deepen (\d+)/u.exec(body)?.[1]));
      return new HttpResponse(new Blob([packet('packfile\n'), new TextEncoder().encode((pack.length + 5).toString(16).padStart(4, '0')), new Uint8Array([1]), pack, '0000']));
    }),
    http.get(`${info.remote}/info/refs`, ({ request }) => new HttpResponse(new URL(request.url).searchParams.get('service') === 'git-receive-pack'
      ? packet(`${zero} capabilities^{}\0report-status\n`) + '0000'
      : packet('# service=git-upload-pack\n') + '0000' + (input.held.length === 0 ? packet(`${zero} capabilities^{}\0multi_ack\n`) : input.held.map((ref, index) => packet(`${'d'.repeat(40)} ${ref}${index === 0 ? '\0multi_ack' : ''}\n`)).join('')) + '0000')),
    http.post(`${info.remote}/git-receive-pack`, async ({ request }) => {
      pushes.push(new TextDecoder().decode(await request.arrayBuffer()));
      return new HttpResponse(input.status.map(packet).join('') + '0000');
    }),
  );
  return { depths, pushes };
}

describe('project import classification', () => {
  it.each([
    ['REMOTE_AUTH_REQUIRED', 10106, 'private'],
    ['MEMORY_LIMIT', 10402, 'too-large'],
  ])('leaves an empty copy target for a machine when Artifacts refuses with %s', async (code, numericCode, reason) => {
    const artifacts = namespace({ importError: artifactsError(code, numericCode, 'Repository at "https://github.com/example/repository.git" was refused.') });
    expect(await artifacts.code.awaitsMachineSeed(target, 'main')).toBe(false);
    const imported = artifacts.code.importProject(target, origin, null);
    await expect(imported).rejects.toBeInstanceOf(ProjectImportRequiresMachineError);
    await expect(imported).rejects.toMatchObject({ _tag: 'ProjectImportRequiresMachineError', reason });
    expect(await artifacts.code.awaitsMachineSeed(target, 'main')).toBe(true);
    await expect(artifacts.code.importProject(target, origin, null)).rejects.toMatchObject({ reason: 'pending' });
    // A machine published the base branch: the import completes from the copy, and nothing waits any more.
    artifacts.refs.add('main');
    expect(await artifacts.code.awaitsMachineSeed(target, 'main')).toBe(false);
    await expect(artifacts.code.importProject(target, origin, null)).resolves.toEqual(info);
  });

  it.each(['git@gitlab.example:crumb/menu.git', 'gitlab.example:crumb/menu.git', 'ssh://git@gitlab.example:2222/crumb/menu.git'])('leaves an empty copy target for a machine for %s, which the cloud never contacts', async (url) => {
    const artifacts = namespace();
    const imported = () => artifacts.code.importProject(target, { url, branch: 'main' }, null);
    await expect(imported()).rejects.toMatchObject({ _tag: 'ProjectImportRequiresMachineError', reason: 'ssh', message: expect.stringContaining("a team machine uses the team's SSH key, your own computer uses yours") });
    expect(await artifacts.code.awaitsMachineSeed(target, 'main')).toBe(true);
    // Asked again while it waits: the App, which covers GitHub only, is no way in.
    await expect(imported()).rejects.toMatchObject({ reason: 'ssh' });
    artifacts.refs.add('main');
    await expect(imported()).resolves.toEqual(info);
  });

  it.each(['http://gitlab.example/crumb/menu.git', 'https://mina:secret@gitlab.example/crumb/menu.git', 'ssh://mina:secret@gitlab.example/crumb/menu.git', 'file:///srv/menu.git', 'ext::sh -c menu'])('refuses %s with what to change, creating nothing', async (url) => {
    const artifacts = namespace();
    const refused = await artifacts.code.importProject(target, { url, branch: 'main' }, null).then(() => '', (error: unknown) => String(error));
    expect(refused).toContain('change Repository to its https:// address or its SSH address');
    expect(refused).not.toContain('secret');
    expect(artifacts.repositories.size).toBe(0);
  });

  it('does not take an interrupted authenticated import for a machine copy target', async () => {
    const artifacts = namespace();
    artifacts.repositories.set('project-imported', 'GitSpace authenticated import of project imported (main)');
    expect(await artifacts.code.awaitsMachineSeed(target, 'main')).toBe(false);
  });

  it('propagates other import failures unchanged', async () => {
    const unavailable = artifactsError('UPSTREAM_UNAVAILABLE', 10107, 'Remote unavailable');
    await expect(namespace({ importError: unavailable }).code.importProject(target, origin, null)).rejects.toBe(unavailable);
  });

  it('reports a machine-seeded repository as pending until its base branch exists', async () => {
    const artifacts = namespace({ repositories: ['project-imported'] });
    const pending = artifacts.code.importProject(target, origin, null);
    await expect(pending).rejects.toMatchObject({ reason: 'pending' });
    artifacts.refs.add('main');
    await expect(artifacts.code.importProject(target, origin, null)).resolves.toEqual(info);
    expect(artifacts.calls).toEqual([]);
  });

  it('keeps a completed import usable after the project base branch changes', async () => {
    const artifacts = namespace({ repositories: ['project-imported'], refs: ['HEAD'] });
    await expect(artifacts.code.importProject(target, { ...origin, branch: 'release' }, null)).resolves.toEqual(info);
    expect(artifacts.calls).toEqual([]);
  });

  it('creates the machine seed target empty, without importing, and revokes its initial token', async () => {
    const artifacts = namespace();
    await expect(artifacts.code.ensureMachineSeedTarget(target, 'trunk')).resolves.toEqual(info);
    await expect(artifacts.code.ensureMachineSeedTarget(target, 'trunk')).resolves.toEqual(info);
    expect(artifacts.calls).toEqual([
      `create project-imported ${JSON.stringify({ setDefaultBranch: 'trunk', readOnly: false, description: 'GitSpace machine-seeded project imported (trunk)' })}`,
      'revoke initial-token',
    ]);
  });

  it('adopts a seed target another request created concurrently', async () => {
    const artifacts = namespace({ createErrors: [artifactsError('ALREADY_EXISTS', 10201, 'repo already exists: project-imported')], concurrentCreate: true });
    await expect(artifacts.code.ensureMachineSeedTarget(target, 'trunk')).resolves.toEqual(info);
    expect(artifacts.calls).toHaveLength(1);
  });

  it('waits out the name a refused import still holds, then leaves the copy target for a machine', async () => {
    // Artifacts answers ALREADY_EXISTS to creates right after refusing an import, though nothing is listed or readable.
    const held = artifactsError('ALREADY_EXISTS', 10201, 'repo already exists: project-imported');
    const artifacts = namespace({ importError: artifactsError('REMOTE_AUTH_REQUIRED', 10106, 'requires authentication (HTTP 401)'), createErrors: [held, held] });
    await expect(artifacts.code.importProject(target, origin, null)).rejects.toMatchObject({ _tag: 'ProjectImportRequiresMachineError', reason: 'private' });
    expect(await artifacts.code.awaitsMachineSeed(target, 'main')).toBe(true);
    expect(artifacts.calls.filter(call => call.startsWith('create '))).toHaveLength(3);
  });

  it('imports a covered repository over authenticated smart HTTP, never through the native import', async () => {
    const artifacts = namespace();
    const head = 'c'.repeat(40);
    const pack = new Uint8Array([...new TextEncoder().encode('PACK'), 0, 0, 0, 2, 0, 0, 0, 0, ...new Uint8Array(20).fill(3)]);
    const requests: string[] = [];
    let pushed = '';
    network.use(
      http.get(`${origin.url}/info/refs`, ({ request }) => {
        requests.push(`origin discovery ${request.headers.get('authorization')}`);
        return new HttpResponse(packet('# service=git-upload-pack\n') + '0000' + packet('version 2\n') + packet('ls-refs\n') + packet('fetch=shallow\n') + '0000');
      }),
      http.post(`${origin.url}/git-upload-pack`, async ({ request }) => {
        const body = await request.text();
        requests.push(`origin ${body.includes('command=ls-refs') ? 'refs' : 'pack'} ${request.headers.get('authorization')}`);
        if (body.includes('command=ls-refs')) return new HttpResponse(packet(`${head} refs/heads/main\n`) + '0000');
        return new HttpResponse(new Blob([packet('packfile\n'), new TextEncoder().encode((pack.length + 5).toString(16).padStart(4, '0')), new Uint8Array([1]), pack, '0000']));
      }),
      http.get(`${info.remote}/info/refs`, ({ request }) => new HttpResponse(new URL(request.url).searchParams.get('service') === 'git-receive-pack'
        ? packet(`${zero} capabilities^{}\0report-status\n`) + '0000'
        : packet('# service=git-upload-pack\n') + '0000' + '0000')),
      http.post(`${info.remote}/git-receive-pack`, async ({ request }) => {
        expect(request.headers.get('authorization')).toBe('Bearer artifacts-lease');
        pushed = new TextDecoder().decode(await request.arrayBuffer());
        return new HttpResponse(packet('unpack ok\n') + packet('ok refs/heads/main\n') + '0000');
      }),
    );
    await expect(artifacts.code.importProject(target, origin, credentials)).resolves.toEqual(info);
    const basic = `Basic ${btoa('x-access-token:ghs_covered')}`;
    expect(requests).toEqual([`origin discovery ${basic}`, `origin refs ${basic}`, `origin discovery ${basic}`, `origin pack ${basic}`]);
    expect(pushed).toContain(`${zero} ${head} refs/heads/main\0report-status\n`);
    expect(artifacts.calls).toEqual([
      `create project-imported ${JSON.stringify({ setDefaultBranch: 'main', readOnly: false, description: 'GitSpace authenticated import of project imported (main)' })}`,
      'revoke initial-token',
      'revoke lease-write',
    ]);
  });

  it('leaves a covered import Artifacts refuses as too large however little history it carries as a machine copy target, naming the sizes', async () => {
    const artifacts = namespace();
    const smart = smartHttp({ held: [], status: ['push is 87.4 MiB, limit is 64.0 MiB\n'] });
    const imported = artifacts.code.importProject(target, origin, credentials);
    await expect(imported).rejects.toBeInstanceOf(ProjectImportRequiresMachineError);
    await expect(imported).rejects.toMatchObject({ reason: 'too-large', message: expect.stringMatching(/87\.4 MiB.*64\.0 MiB.*copy it in through one of your machines/u) });
    // History stepped down to the commit alone before the refusal stood.
    expect(smart.depths).toEqual([64, 16, 4, 1]);
    expect(artifacts.calls.filter(call => call.startsWith('create') || call.startsWith('delete'))).toEqual([
      `create project-imported ${JSON.stringify({ setDefaultBranch: 'main', readOnly: false, description: 'GitSpace authenticated import of project imported (main)' })}`,
      'delete project-imported',
      `create project-imported ${JSON.stringify({ setDefaultBranch: 'main', readOnly: false, description: 'GitSpace machine-seeded project imported (main): too large to copy in the cloud, push is 87.4 MiB, limit is 64.0 MiB' })}`,
    ]);
    expect(await artifacts.code.awaitsMachineSeed(target, 'main')).toBe(true);
    // Opening the project again reports the refusal without sending the copy again.
    await expect(artifacts.code.importProject(target, origin, credentials)).rejects.toMatchObject({ reason: 'too-large', message: expect.stringContaining('87.4 MiB') });
    expect(smart.pushes).toHaveLength(4);
    // A machine published the base branch: the import completes from its copy.
    artifacts.refs.add('main');
    expect(await artifacts.code.awaitsMachineSeed(target, 'main')).toBe(false);
    await expect(artifacts.code.importProject(target, origin, credentials)).resolves.toEqual(info);
    expect(smart.pushes).toHaveLength(4);
  });

  it('discards an empty project repository and imports another origin into a new one', async () => {
    const artifacts = namespace();
    artifacts.repositories.set('project-imported', 'GitSpace machine-seeded project imported (main): too large to copy in the cloud, push is 87.4 MiB, limit is 64.0 MiB');
    smartHttp({ held: [], status: [] });
    const moved = { url: 'https://example.com/moved/repository.git', branch: 'main' };
    await expect(artifacts.code.importProject(target, moved, null)).rejects.toMatchObject({ reason: 'too-large' });
    await expect(artifacts.code.discardEmptyProject(target)).resolves.toBe(true);
    await expect(artifacts.code.importProject(target, moved, null)).resolves.toEqual(info);
    expect(artifacts.calls).toEqual(['revoke lease-read', 'delete project-imported', 'import project-imported', 'revoke initial-token']);
    // Nothing to discard once it is gone.
    artifacts.repositories.clear();
    await expect(artifacts.code.discardEmptyProject(target)).resolves.toBe(false);
  });

  it.each([['refs/heads/main'], ['refs/gitspace/origin/heads/main'], ['refs/gitspace/spaces/imported/checkpoints']])('never discards a project repository holding %s', async held => {
    const artifacts = namespace({ repositories: ['project-imported'] });
    smartHttp({ held: [held], status: [] });
    await expect(artifacts.code.discardEmptyProject(target)).resolves.toBe(false);
    expect(artifacts.calls).toEqual(['revoke lease-read']);
    expect(artifacts.repositories.has('project-imported')).toBe(true);
  });
});

describe('runtime workspace code ref', () => {
  it.each(['private', 'too-large', 'pending'] as const)('allows machine remediation after %s instead of permanently caching the refusal', async reason => {
    const project = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
    await project.bootstrap({ id: projectId, name: 'Imported', repositoryReference: origin.url, baseBranch: 'main', createdBy: 'machine' });
    await project.putWorkspace({ id: 'imported-feature', projectId, kind: 'worktree', name: 'Feature', branch: 'feature', phase: null, sourceKind: 'branch', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    vi.spyOn(ArtifactsCodeStore.prototype, 'projectImported').mockResolvedValue(false);
    const importProject = vi.spyOn(ArtifactsCodeStore.prototype, 'importProject')
      .mockRejectedValueOnce(new ProjectImportRequiresMachineError(reason))
      .mockResolvedValue(info);
    const forkWorkspace = vi.spyOn(ArtifactsCodeStore.prototype, 'forkWorkspace').mockResolvedValue(info);
    const ref = runtimeWorkspaceCodeRef(env, RuntimeIdentitySchema.parse({ projectId, workspaceId: 'imported-feature' }), () => 'feature');
    // The first import runs as a project operation; its failure reaches the runtime as the operation's reason.
    await expect(ref()).rejects.toThrow(new ProjectImportRequiresMachineError(reason).message);
    expect(forkWorkspace).not.toHaveBeenCalled();
    await expect(ref()).resolves.toBe('refs/heads/feature');
    await expect(ref()).resolves.toBe('refs/heads/feature');
    expect(importProject).toHaveBeenCalledTimes(2);
    expect((await project.listOperations()).filter(operation => operation.kind === 'project.import').map(operation => operation.state).sort()).toEqual(['failed', 'succeeded']);
  });
});
