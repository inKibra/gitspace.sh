import { createHash } from 'node:crypto';
import { z } from 'zod';
import { createRelayAuthorization } from '@gitspace/protocol/relay';
import {
  ACCOUNT_MOVE_FILE_HEADER, ACCOUNT_MOVE_FILE_PATH, ACCOUNT_MOVE_PATH, accountMoveTarget, FileMetadataSchema, FilesPageSchema, MoveErrorSchema, MoveFactsSchema, MovedObjectSchema,
  MovedRepositorySchema, MovePageSchema, ObjectMoveStatusSchema, ObjectOutlineSchema, RepositoryLeaseSchema, WorkspacesAnswerSchema, WorkspaceSaveSchema, WorkspaceWorkSchema,
  type AddressChange, type FileMetadata, type MovedRepository, type MovedWorkspace, type MoveFacts, type MoveKind, type MoveRequest, type ObjectMoveStep, type ObjectOutline,
} from '@gitspace/protocol/account-move';

/** One install as the move's command speaks to it. Every answer is held in memory only, and an error names what was
 * asked, never what was sent or answered. */

/** An install refused, or could not be reached. `repeat`: the same request may well be answered in a moment. */
export class MoveError extends Error {
  constructor(readonly code: string, message: string, readonly repeat = false) { super(message); }
}

/** Waits before a request is sent again. Every request of a move can be repeated: a page is written over itself, and an
 * object that stopped says so again. */
const RETRY_DELAYS_MS = [250, 1_000, 3_000, 10_000, 30_000];
/** How an object refuses that restarts, or that has too much to do at the moment. */
const TRANSIENT = /Restarting after a move|Restarting on release|calls in flight|overloaded|reset because|connection lost|storage operation exceeded|internal error/iu;

export interface InstallOptions {
  /** Its account's address. */
  url: string;
  /** The private half of the operator key both installs are deployed with. */
  operatorKey: Uint8Array;
  fetch?: (request: Request) => Promise<Response>;
  wait?: (ms: number) => Promise<void>;
}

function pause(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

interface Sending { method: string; path: string; body?: Uint8Array<ArrayBuffer>; stream?: ReadableStream<Uint8Array>; headers?: Record<string, string> }

export class Install {
  private readonly host: string;
  constructor(private readonly options: InstallOptions) { this.host = new URL(options.url).host; }

  get url(): string { return this.options.url; }

  private async once(what: string, { method, path, body, stream, headers }: Sending): Promise<Response> {
    const digest = body === undefined ? '-' : createHash('sha256').update(body).digest('hex');
    const init: RequestInit & { duplex?: 'half' } = {
      method, headers: { ...headers, authorization: createRelayAuthorization(this.options.operatorKey, accountMoveTarget(method, path, digest)) },
      ...(stream ? { body: stream, duplex: 'half' } : body ? { body } : {}),
    };
    const response = await (this.options.fetch ?? fetch)(new Request(new URL(path, this.options.url), init)).catch(() => null);
    if (response === null) throw new MoveError('UNREACHABLE', `${what}: ${this.host} could not be reached`, true);
    if (response.ok) return response;
    const refused = MoveErrorSchema.safeParse(await response.json().catch(() => null));
    if (!refused.success) throw new MoveError(`HTTP_${response.status}`, `${what}: ${this.host} answered ${response.status}`, response.status >= 500 || response.status === 429);
    const { code, message } = refused.data.error;
    throw new MoveError(code, `${what}: ${message}`, code === 'MOVE_FAILED' && TRANSIENT.test(message));
  }

  private async send(what: string, sending: Sending): Promise<Response> {
    for (const delay of RETRY_DELAYS_MS) {
      try { return await this.once(what, sending); }
      catch (error) { if (!(error instanceof MoveError && error.repeat)) throw error; }
      await (this.options.wait ?? pause)(delay);
    }
    return this.once(what, sending);
  }

  private async ask<T>(what: string, request: MoveRequest, schema: z.ZodType<T>): Promise<T> {
    const response = await this.send(what, { method: 'POST', path: ACCOUNT_MOVE_PATH, body: new TextEncoder().encode(JSON.stringify(request)) });
    const answer = schema.safeParse(await response.json().catch(() => undefined));
    if (!answer.success) throw new MoveError('ANSWER_INVALID', `${what}: ${this.host} answered something this command does not know; both installs run the release it came with`);
    return answer.data;
  }

  facts(): Promise<MoveFacts> { return this.ask('Reading what this install is', { op: 'facts' }, MoveFactsSchema); }
  objects(to: MoveFacts) { return this.ask('Listing the account’s objects', { op: 'objects', to }, z.array(MovedObjectSchema)); }

  /** One object of it, by its binding and its name there. */
  object(binding: string, name: string): MovingObject {
    return new MovingObject((step, schema) => this.ask(`${binding} ${name}`, { op: 'object', binding, name, step }, schema));
  }

  files(cursor: string | null) { return this.ask('Listing files', { op: 'files', cursor }, FilesPageSchema); }
  fileMetadata(key: string) { return this.ask(`File ${key}`, { op: 'fileMetadata', key }, FileMetadataSchema.nullable()); }

  async readFile(key: string): Promise<{ metadata: FileMetadata; body: ReadableStream<Uint8Array> }> {
    const response = await this.send(`Reading file ${key}`, { method: 'GET', path: `${ACCOUNT_MOVE_FILE_PATH}?${new URLSearchParams({ key })}` });
    const metadata = FileMetadataSchema.parse(JSON.parse(Buffer.from(response.headers.get(ACCOUNT_MOVE_FILE_HEADER) ?? '', 'base64url').toString()));
    return { metadata, body: response.body ?? new Blob([]).stream() };
  }

  /** Stores a file from `stream`, which is read once: a store that fails is repeated by whoever reads the file anew. */
  async storeFile(key: string, metadata: FileMetadata, stream: ReadableStream<Uint8Array>): Promise<{ sha256: string; size: number }> {
    const response = await this.once(`Storing file ${key}`, {
      method: 'PUT', path: `${ACCOUNT_MOVE_FILE_PATH}?${new URLSearchParams({ key })}`, stream, headers: { [ACCOUNT_MOVE_FILE_HEADER]: Buffer.from(JSON.stringify(metadata)).toString('base64url') },
    });
    return z.object({ sha256: z.string(), size: z.number() }).parse(await response.json());
  }

  repositories(): Promise<MovedRepository[]> { return this.ask('Listing repositories', { op: 'repositories' }, z.array(MovedRepositorySchema)); }
  repositoryLease(name: string, scope: 'read' | 'write') { return this.ask(`Repository ${name}`, { op: 'repositoryLease', name, scope }, RepositoryLeaseSchema); }
  async makeRepository(repository: MovedRepository): Promise<void> { await this.ask(`Making repository ${repository.name}`, { op: 'makeRepository', repository }, z.null()); }

  workspaces() { return this.ask('Listing workspaces', { op: 'workspaces' }, WorkspacesAnswerSchema); }
  work({ projectId, workspaceId, name }: MovedWorkspace) { return this.ask(`What runs in ${name}`, { op: 'work', projectId, workspaceId }, WorkspaceWorkSchema); }
  async stopWork({ projectId, workspaceId, name }: MovedWorkspace): Promise<void> { await this.ask(`Stopping what runs in ${name}`, { op: 'stopWork', projectId, workspaceId }, z.null()); }
  save({ projectId, workspaceId, name }: MovedWorkspace, machineId: string) { return this.ask(`Saving ${name}`, { op: 'save', projectId, workspaceId, machineId }, WorkspaceSaveSchema); }
}

type AskObject = <T>(step: ObjectMoveStep, schema: z.ZodType<T>) => Promise<T>;

/** One Durable Object of an install. */
export class MovingObject {
  constructor(private readonly ask: AskObject) {}

  status() { return this.ask({ step: 'status' }, ObjectMoveStatusSchema); }
  /** With `stop`, it stops as its outline is taken, and says from then on that the account is at `stop`. */
  outline(stop: string | null): Promise<ObjectOutline> { return this.ask({ step: 'outline', stop }, ObjectOutlineSchema); }
  rows(table: string, after: string | null, digestOnly = false, change: AddressChange = []) { return this.ask({ step: 'rows', table, after, digestOnly, change }, MovePageSchema); }
  entries(after: string | null, digestOnly = false) { return this.ask({ step: 'entries', after, digestOnly }, MovePageSchema); }
  async begin(copy: string, kind: MoveKind, outline: ObjectOutline): Promise<void> { await this.ask({ step: 'begin', copy, kind, outline }, z.null()); }
  async loadRows(copy: string, table: string, after: string | null, text: string, digest: string): Promise<void> { await this.ask({ step: 'loadRows', copy, table, after, text, digest }, z.null()); }
  async loadEntries(copy: string, text: string, digest: string): Promise<void> { await this.ask({ step: 'loadEntries', copy, text, digest }, z.null()); }
  async end(copy: string, outline: ObjectOutline, entries: number, change: AddressChange): Promise<void> { await this.ask({ step: 'end', copy, outline, entries, change }, z.null()); }
  async return(): Promise<void> { await this.ask({ step: 'return' }, z.null()); }
  async wake(): Promise<void> { await this.ask({ step: 'wake' }, z.object({ alarm: z.number().nullable() })); }
}
