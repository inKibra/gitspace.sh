import git from 'isomorphic-git';
import { createFsFromVolume, Volume } from 'memfs';
import { RuntimeGitCheckpointSchema, type RuntimeGitCheckpoint } from '@gitspace/protocol-runtime';

const REMOTE = '/remote', MACHINE = '/machine';
const packet = (line: string): string => `${(line.length + 4).toString(16).padStart(4, '0')}${line}`;
const author = { name: 'Maya', email: 'maya@example.invalid', timestamp: 1_700_000_000, timezoneOffset: 0 };

/** One Artifacts repository in memory: it unpacks what is pushed and answers with what it holds, in a Worker too. A
 * machine's snapshots are made in a checkout beside it and are not in it until they `arrive`. */
export class MemoryArtifacts {
  /** Set, a commit asked for is never answered. */
  silent = false;
  /** Set, a push lands and its answer does not. */
  losesAnswer = false;
  /** A commit it no longer has. */
  lacks: string | undefined;
  private readonly fs = createFsFromVolume(new Volume());
  private packs = 0;

  static async open(): Promise<MemoryArtifacts> {
    const made = new MemoryArtifacts();
    for (const dir of [REMOTE, MACHINE]) await git.init({ fs: made.fs, dir, defaultBranch: 'main' });
    return made;
  }

  readonly binding: Artifacts = (() => {
    const unsupported = async (): Promise<never> => { throw new Error('Unexpected repository operation'); };
    const info: ArtifactsRepoInfo = { id: 'work', name: 'work', description: null, defaultBranch: 'main', createdAt: '', updatedAt: '', lastPushAt: null, source: null, readOnly: false, remote: 'https://artifacts.invalid/work.git' };
    const held = async <T>(read: Promise<T>): Promise<T | null> => read.catch((error: unknown) => { if (error instanceof git.Errors.NotFoundError) return null; throw error; });
    const repo: ArtifactsRepo = {
      ...info,
      readCommit: async oid => {
        if (this.silent) return Promise.withResolvers<never>().promise;
        if (this.lacks === oid) return null;
        const found = await held(git.readCommit({ fs: this.fs, dir: REMOTE, oid }));
        return found && { hash: oid, treeHash: found.commit.tree, parents: found.commit.parent, message: found.commit.message, author: found.commit.author, committer: found.commit.committer, authoredAt: found.commit.author.timestamp, committedAt: found.commit.committer.timestamp };
      },
      readTree: async oid => {
        const found = await held(git.readTree({ fs: this.fs, dir: REMOTE, oid }));
        return found && found.tree.map(entry => ({ name: entry.path, hash: entry.oid, mode: entry.mode, type: entry.type === 'tree' ? 'tree' : 'blob' }));
      },
      readBlob: async oid => {
        const found = await held(git.readBlob({ fs: this.fs, dir: REMOTE, oid }));
        return found && new Blob([Uint8Array.from(found.blob)]);
      },
      readFile: async ({ ref, path }) => {
        const found = await held(git.readBlob({ fs: this.fs, dir: REMOTE, oid: ref, filepath: path }));
        return found && new Blob([Uint8Array.from(found.blob)]);
      },
      info: async () => info,
      createToken: async () => ({ id: 'lease', plaintext: 'secret', scope: 'write', expiresAt: '' }),
      revokeToken: async () => true,
      log: async () => [], listTokens: unsupported, fork: unsupported,
      [Symbol.dispose]() {},
    };
    return { get: async () => repo, create: unsupported, import: unsupported, delete: unsupported, list: unsupported };
  })();

  /** Git over HTTP: the refs, or a push that is unpacked and moves its ref. */
  async request(url: string, init?: RequestInit): Promise<Response> {
    if (url.includes('/info/refs')) {
      const refs = await git.listRefs({ fs: this.fs, dir: REMOTE, filepath: 'refs' });
      const lines = await Promise.all(refs.map(async (ref, at) => packet(`${await git.resolveRef({ fs: this.fs, dir: REMOTE, ref: `refs/${ref}` })} refs/${ref}${at ? '' : '\0report-status'}\n`)));
      return new Response(`${packet('# service=git-receive-pack\n')}0000${lines.join('')}0000`);
    }
    const body = new Uint8Array(await new Response(init?.body).arrayBuffer()), length = parseInt(new TextDecoder().decode(body.subarray(0, 4)), 16);
    const [, to = '', ref = ''] = new TextDecoder().decode(body.subarray(4, length)).split('\0')[0]?.split(' ') ?? [];
    const filepath = `.git/objects/pack/pack-${++this.packs}.pack`;
    await this.fs.promises.mkdir(`${REMOTE}/.git/objects/pack`, { recursive: true });
    await this.fs.promises.writeFile(`${REMOTE}/${filepath}`, body.subarray(length + 4));
    await git.indexPack({ fs: this.fs, dir: REMOTE, filepath });
    await git.writeRef({ fs: this.fs, dir: REMOTE, ref, value: to, force: true });
    if (this.losesAnswer) throw new Error('The connection was lost');
    return new Response(`${packet('unpack ok\n')}${packet(`ok ${ref}\n`)}0000`);
  }

  /** The version every checkout starts from, already in Artifacts. */
  async start(workspaceId: string, files: Record<string, string>): Promise<RuntimeGitCheckpoint> {
    const made = await this.snapshot(files, files, `refs/gitspace/spaces/${workspaceId}/checkpoints`, REMOTE);
    for (const ref of ['refs/heads/main', made.checkpointRef]) await git.writeRef({ fs: this.fs, dir: REMOTE, ref, value: made.worktreeCommit });
    return made;
  }

  /** A machine's snapshot of `files`, none of them committed since `committed`, and how it arrives. */
  async machine(committed: Record<string, string>, files: Record<string, string>, name: string): Promise<{ checkpoint: RuntimeGitCheckpoint; arrive: () => Promise<unknown> }> {
    const ref = `refs/gitspace/snapshots/${name}`;
    return { checkpoint: await this.snapshot(committed, files, ref, MACHINE), arrive: () => this.snapshot(committed, files, ref, REMOTE) };
  }

  /** The files Artifacts holds in the commit `oid`. */
  async files(oid: string): Promise<Record<string, string>> {
    const { tree } = await git.readTree({ fs: this.fs, dir: REMOTE, oid });
    return Object.fromEntries(await Promise.all(tree.map(async entry => [entry.path, new TextDecoder().decode((await git.readBlob({ fs: this.fs, dir: REMOTE, oid: entry.oid })).blob)])));
  }

  private async snapshot(committed: Record<string, string>, files: Record<string, string>, checkpointRef: string, dir: string): Promise<RuntimeGitCheckpoint> {
    const fs = this.fs;
    const tree = async (content: Record<string, string>) => git.writeTree({ fs, dir, tree: await Promise.all(Object.entries(content).map(async ([path, text]) => ({ mode: '100644', path, type: 'blob' as const, oid: await git.writeBlob({ fs, dir, blob: new TextEncoder().encode(text) }) }))) });
    const commit = (of: string, parent: string[], message: string) => git.writeCommit({ fs, dir, commit: { tree: of, parent, author, committer: author, message } });
    const index = await tree(committed), worktree = await tree(files);
    const head = await commit(index, [], 'Opening day\n');
    const tracked = index === worktree ? head : await commit(worktree, [head], 'Tracked\n');
    const worktreeCommit = index === worktree ? head : await commit(worktree, [tracked], 'Worktree\n');
    return RuntimeGitCheckpointSchema.parse({ checkpointRef, branch: 'main', headCommit: head, indexCommit: head, trackedWorktreeCommit: tracked, worktreeCommit, indexTree: index, worktreeTree: worktree });
  }
}
