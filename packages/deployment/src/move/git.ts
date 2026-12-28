import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactsLeaseEnvironment, pushWholeRef } from '@gitspace/account-machine/artifacts-git';
import { hardenedGitEnvironment } from '@gitspace/account-machine/git-hardening';
import type { MovedRepository } from '@gitspace/protocol/account-move';
import type { Install } from './install.js';
import type { RepositoryCarrier } from './mover.js';

/**
 * Repositories, carried by this computer's own git: fetched whole from one install, pushed whole to the other, in several
 * pushes where one is too large (`pushWholeRef`), and read back to compare. The copies stand in a directory only this
 * person can read until the command ends, so the second pass of a move sends only what is new. They hold code, which the
 * account's computers hold too; nothing else of the account is written to a disk.
 */

/** A token is replaced this long before it expires, so none lapses during a push. */
const LEASE_SPARE_MS = 15 * 60_000;

interface Lease { remote: string; environment: Record<string, string>; expiresAt: number }

export class GitCarrier implements RepositoryCarrier {
  private readonly leases = new Map<string, Lease>();
  private constructor(private readonly directory: string, private readonly say: (line: string) => void) {}

  static async open(say: (line: string) => void): Promise<GitCarrier> { return new GitCarrier(await mkdtemp(join(tmpdir(), 'gitspace-move-')), say); }
  /** Deletes the copies. */
  async close(): Promise<void> { await rm(this.directory, { recursive: true, force: true }); }

  async carry(repository: MovedRepository, from: Install, to: Install): Promise<'carried' | 'same'> {
    await to.makeRepository(repository);
    const wanted = await this.refs(repository.name, from, 'read'), there = await this.refs(repository.name, to, 'write');
    if (sameRefs(wanted, there)) return 'same';
    if (wanted.size > 0) {
      const copy = await this.fetched(repository.name, from, 'read', 'from');
      const refs = [...await localRefs(copy)].filter(([ref, oid]) => there.get(ref) !== oid).map(([ref]) => ref);
      // The default branch first: what most others are built on.
      const main = `refs/heads/${repository.defaultBranch}`;
      for (const ref of refs.sort((left, right) => Number(right === main) - Number(left === main) || left.localeCompare(right))) {
        this.say(`${repository.name}: ${ref}`);
        await pushWholeRef({ repositoryPath: copy, ref, lease: async run => run(await this.lease(repository.name, to, 'write')) });
      }
    }
    const gone = [...there.keys()].filter(ref => !wanted.has(ref));
    if (gone.length > 0) {
      const { remote, environment } = await this.lease(repository.name, to, 'write');
      // A push that only deletes reads no shallow boundaries (`artifacts-git-remote.ts` DELETE_SHALLOW).
      await git(await this.copyDirectory(repository.name, 'from'), ['push', '--quiet', remote, ...gone.map(ref => `:${ref}`)], { ...environment, GIT_SHALLOW_FILE: '/dev/null' });
    }
    const difference = await this.difference(repository, from, to);
    if (difference !== null) throw new Error(difference);
    return 'carried';
  }

  /** Compares the refs, then every object they reach: a history cut short somewhere has fewer. */
  async difference({ name }: MovedRepository, from: Install, to: Install): Promise<string | null> {
    const [wanted, there] = [await this.refs(name, from, 'read'), await this.refs(name, to, 'read')];
    const missing = [...wanted].filter(([ref, oid]) => there.get(ref) !== oid).map(([ref]) => ref), extra = [...there.keys()].filter(ref => !wanted.has(ref));
    if (missing.length > 0) return `${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` and ${missing.length - 5} more refs` : ''} not the same`;
    if (extra.length > 0) return `${extra.slice(0, 5).join(', ')} only at the new address`;
    if (wanted.size === 0) return null;
    const [here, arrived] = [await reached(await this.fetched(name, from, 'read', 'from')), await reached(await this.fetched(name, to, 'read', 'to'))];
    if (here.shallow !== arrived.shallow) return 'its history begins at other commits';
    return here.objects === arrived.objects ? null : 'its refs are the same, and not everything they reach';
  }

  private async copyDirectory(name: string, side: 'from' | 'to'): Promise<string> {
    const directory = join(this.directory, side, encodeURIComponent(name));
    if (!existsSync(directory)) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await git(directory, ['init', '--quiet', '--bare']);
    }
    return directory;
  }

  private async fetched(name: string, install: Install, scope: 'read' | 'write', side: 'from' | 'to'): Promise<string> {
    const directory = await this.copyDirectory(name, side), { remote, environment } = await this.lease(name, install, scope);
    // Without `--depth` everything the repository holds comes, down to where its own history begins.
    await git(directory, ['fetch', '--quiet', '--update-shallow', '--no-tags', '--prune', '--no-write-fetch-head', remote, '+refs/*:refs/*'], environment);
    return directory;
  }

  private async refs(name: string, install: Install, scope: 'read' | 'write'): Promise<Map<string, string>> {
    const { remote, environment } = await this.lease(name, install, scope);
    const listed = await git(this.directory, ['ls-remote', '--quiet', remote, 'refs/*'], environment);
    return new Map(listed.split('\n').filter(Boolean).map(line => line.split('\t')).flatMap(([oid = '', ref = '']): [string, string][] => ref.startsWith('refs/') && !ref.endsWith('^{}') ? [[ref, oid]] : []));
  }

  private async lease(name: string, install: Install, scope: 'read' | 'write'): Promise<Lease> {
    const key = `${install.url}\n${scope}\n${name}`, held = this.leases.get(key);
    if (held && held.expiresAt - Date.now() > LEASE_SPARE_MS) return held;
    const { remote, token, expiresAt } = await install.repositoryLease(name, scope);
    if (new URL(remote).protocol !== 'https:' || /[\r\n]/u.test(token)) throw new Error(`${name} has no usable address`);
    const lease = { remote, environment: artifactsLeaseEnvironment(remote, token), expiresAt: Date.parse(expiresAt) };
    this.leases.set(key, lease);
    return lease;
  }
}

function sameRefs(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>): boolean {
  return left.size === right.size && [...left].every(([ref, oid]) => right.get(ref) === oid);
}

async function localRefs(directory: string): Promise<Map<string, string>> {
  const listed = await git(directory, ['for-each-ref', '--format=%(refname) %(objectname)']);
  return new Map(listed.split('\n').filter(Boolean).map((line): [string, string] => { const space = line.indexOf(' '); return [line.slice(0, space), line.slice(space + 1)]; }));
}

/** Hashes over every object the refs of a copy reach, and over the commits its history begins at. */
async function reached(directory: string): Promise<{ objects: string; shallow: string }> {
  const digest = (lines: string) => createHash('sha256').update(lines.split('\n').filter(Boolean).sort().join('\n')).digest('hex');
  const shallow = join(directory, 'shallow');
  return { objects: digest(await git(directory, ['rev-list', '--objects', '--no-object-names', '--all'])), shallow: digest(existsSync(shallow) ? await readFile(shallow, 'utf8') : '') };
}

async function git(directory: string, args: string[], environment: Record<string, string> = {}): Promise<string> {
  const child = Bun.spawn(['git', ...args], { cwd: directory, env: hardenedGitEnvironment({ ...Bun.env, GIT_TERMINAL_PROMPT: '0', ...environment }), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (exitCode !== 0) throw new Error(`git ${args[0] ?? ''} failed: ${stderr.trim().split('\n').slice(-3).join('; ').slice(0, 500)}`);
  return stdout;
}
