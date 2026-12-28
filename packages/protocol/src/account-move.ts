import { z } from 'zod';

/**
 * Moving one account from one install of GitSpace to another (`packages/deployment/src/move`): what the command asks an
 * install, and what it answers. An install answers only while it is deployed with the move's operator key
 * (`ACCOUNT_MOVE_KEY`, the public half); every request is signed with the private half. The answers hold everything the
 * account has, its vault's key among it, so they are never logged and never written to a file.
 */
export const ACCOUNT_MOVE_PATH = '/v1/account-move';
/** One stored file's bytes: `GET` reads it, `PUT` stores it. Its key is the query's `key`. */
export const ACCOUNT_MOVE_FILE_PATH = `${ACCOUNT_MOVE_PATH}/file`;
/** A file's stored metadata, as JSON in base64url, on both of the file requests. */
export const ACCOUNT_MOVE_FILE_HEADER = 'x-gitspace-move-file';

/** What a request to an install is signed over: the method, the path with its query, and the body's SHA-256 in hex (`-`
 * for a request whose body is a file: both ends hash it as it passes). */
export function accountMoveTarget(method: string, pathAndQuery: string, bodySha256: string): string {
  return `${method}\n${pathAndQuery}\n${bodySha256}`;
}

/** What an install says of itself. */
export const MoveFactsSchema = z.object({
  accountId: z.string(),
  handle: z.string(),
  accountUrl: z.string(),
  relayUrl: z.string(),
  /** What the hostnames of its service URLs end with. */
  serviceSuffix: z.string(),
  bucket: z.string(),
  /** The commit it runs; null for a development build. */
  release: z.string().nullable(),
  /** It does nothing by itself (`ACCOUNT_ASLEEP`). */
  asleep: z.boolean(),
  /** Its runtime has Cell's limit on object names (`CELL_OBJECT_KEYS`). */
  cellObjectKeys: z.boolean(),
});
export type MoveFacts = z.infer<typeof MoveFactsSchema>;

/** What stored text that names the old address becomes, longest first. */
export const AddressChangeSchema = z.array(z.tuple([z.string().min(1), z.string()]));
export type AddressChange = z.infer<typeof AddressChangeSchema>;

export function addressChange(from: MoveFacts, to: MoveFacts): AddressChange {
  const host = (url: string) => new URL(url).hostname;
  const pairs: AddressChange = [
    [from.serviceSuffix, to.serviceSuffix],
    [new URL(from.relayUrl).origin, new URL(to.relayUrl).origin],
    [new URL(from.accountUrl).origin, new URL(to.accountUrl).origin],
    [`@bots.${host(from.accountUrl)}`, `@bots.${host(to.accountUrl)}`],
    [`"handle":${JSON.stringify(from.handle)}`, `"handle":${JSON.stringify(to.handle)}`],
    [from.bucket, to.bucket],
  ];
  return pairs.filter(([old, now]) => old !== now).sort(([left], [right]) => right.length - left.length);
}

/** `text` with the old address replaced, as the import replaces it in a column that holds one. */
export function atNewAddress(text: string, change: AddressChange): string {
  return change.reduce((changed, [old, now]) => changed.replaceAll(old, now), text);
}

/** One Durable Object to move: its binding, its name here, and its name at the target. */
export const MovedObjectSchema = z.object({ binding: z.string(), name: z.string(), as: z.string() });
export type MovedObject = z.infer<typeof MovedObjectSchema>;

export const TableOutlineSchema = z.object({
  name: z.string(),
  /** Its `CREATE TABLE`, as SQLite keeps it. */
  sql: z.string(),
  /** The columns of its rows in order; `rowid` first where no column holds it. */
  columns: z.array(z.string()),
  /** The columns its rows are read in the order of. */
  key: z.array(z.string()),
  rows: z.number().int().nonnegative(),
  /** The highest id an AUTOINCREMENT table has given out. */
  sequence: z.number().nullable(),
});
export type TableOutline = z.infer<typeof TableOutlineSchema>;
/** An object without its rows and entries, which follow in pages. */
export const ObjectOutlineSchema = z.object({
  tables: z.array(TableOutlineSchema),
  /** Indexes, triggers and views, made once the tables are filled. */
  schema: z.array(z.string()),
  /** When its alarm is due (ms); for a stopped object, when it was. */
  alarm: z.number().nullable(),
  /** When it was stopped for the move; null while it works. */
  movedAt: z.string().nullable(),
});
export type ObjectOutline = z.infer<typeof ObjectOutlineSchema>;

/** `rehearsal`: a copy that never works. `move`: the account itself. */
export const MoveKindSchema = z.enum(['rehearsal', 'move']);
export type MoveKind = z.infer<typeof MoveKindSchema>;
export const ObjectMoveStatusSchema = z.object({
  /** `moved`: it left. `arriving`: a copy is filling it. `broken`: that copy broke off; it starts again. `arrived`. */
  state: z.enum(['none', 'moved', 'arriving', 'broken', 'arrived']),
  kind: MoveKindSchema.nullable(),
  movedAt: z.string().nullable(),
});
export type ObjectMoveStatus = z.infer<typeof ObjectMoveStatusSchema>;

/** A page of rows (arrays of values, in the columns' order) or of `[key, value]` entries, as JSON text; `next` continues
 * after it. */
export const MovePageSchema = z.object({ text: z.string().nullable(), digest: z.string(), count: z.number().int().nonnegative(), next: z.string().nullable() });
export type MovePage = z.infer<typeof MovePageSchema>;

const copy = z.string().uuid();
export const ObjectMoveStepSchema = z.discriminatedUnion('step', [
  z.object({ step: z.literal('status') }),
  /** With `stop`, the object stops as its outline is taken, and says from then on that the account is at `stop`. Asked
   * again, a stopped object gives its outline again. */
  z.object({ step: z.literal('outline'), stop: z.string().nullable() }),
  /** `digestOnly` leaves the text out. `change`: hashed as the rows arrive at the new address. */
  z.object({ step: z.literal('rows'), table: z.string(), after: z.string().nullable(), digestOnly: z.boolean(), change: AddressChangeSchema }),
  z.object({ step: z.literal('entries'), after: z.string().nullable(), digestOnly: z.boolean() }),
  /** Columns of a small table, for the names in it; no rows where there is no such table. */
  z.object({ step: z.literal('list'), table: z.string(), columns: z.array(z.string()).min(1) }),
  /** Empties the object and makes the tables. `copy` names this copy: the steps after it belong to it. */
  z.object({ step: z.literal('begin'), copy, kind: MoveKindSchema, outline: ObjectOutlineSchema }),
  z.object({ step: z.literal('loadRows'), copy, table: z.string(), after: z.string().nullable(), text: z.string(), digest: z.string() }),
  z.object({ step: z.literal('loadEntries'), copy, text: z.string(), digest: z.string() }),
  z.object({ step: z.literal('end'), copy, outline: ObjectOutlineSchema, entries: z.number().int().nonnegative(), change: AddressChangeSchema }),
  /** A stopped object works again, with the alarm it had. */
  z.object({ step: z.literal('return') }),
  /** Opens the object: on an install that is awake, that sets the alarm it arrived with. */
  z.object({ step: z.literal('wake') }),
]);
export type ObjectMoveStep = z.infer<typeof ObjectMoveStepSchema>;

export const StoredFileSchema = z.object({ key: z.string(), size: z.number().int().nonnegative() });
export type StoredFile = z.infer<typeof StoredFileSchema>;
export const FileMetadataSchema = z.object({ size: z.number().int().nonnegative(), custom: z.record(z.string(), z.string()), contentType: z.string().nullable() });
export type FileMetadata = z.infer<typeof FileMetadataSchema>;

export const MovedRepositorySchema = z.object({ name: z.string(), description: z.string().nullable(), defaultBranch: z.string(), readOnly: z.boolean() });
export type MovedRepository = z.infer<typeof MovedRepositorySchema>;
export const RepositoryLeaseSchema = z.object({ remote: z.string(), token: z.string(), expiresAt: z.string() });
export type RepositoryLease = z.infer<typeof RepositoryLeaseSchema>;

/** What works in one workspace: turns of its agents, and programs on its computers. */
export const WorkspaceWorkSchema = z.object({
  turns: z.number().int().nonnegative(),
  programs: z.array(z.object({ machineId: z.string(), name: z.string() })),
  machines: z.array(z.object({ machineId: z.string(), online: z.boolean() })),
  /** Why a computer could not be asked what runs on it. */
  unread: z.array(z.string()),
});
export type WorkspaceWork = z.infer<typeof WorkspaceWorkSchema>;
/** One computer's work in a workspace, after it was asked to save: what the cloud still lacks. */
export const WorkspaceSaveSchema = z.object({ machineId: z.string(), saved: z.boolean(), unsaved: z.array(z.string()), reason: z.string().nullable() });
export type WorkspaceSave = z.infer<typeof WorkspaceSaveSchema>;
const workspace = { projectId: z.string(), workspaceId: z.string() };
export const MovedWorkspaceSchema = z.object({ ...workspace, name: z.string() });
export type MovedWorkspace = z.infer<typeof MovedWorkspaceSchema>;

/** Everything the command asks (`POST ACCOUNT_MOVE_PATH`). */
export const MoveRequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('facts') }),
  /** Every object of the account, with its name at the install `to` describes. */
  z.object({ op: z.literal('objects'), to: MoveFactsSchema }),
  z.object({ op: z.literal('object'), binding: z.string(), name: z.string(), step: ObjectMoveStepSchema }),
  z.object({ op: z.literal('files'), cursor: z.string().nullable() }),
  z.object({ op: z.literal('fileMetadata'), key: z.string() }),
  z.object({ op: z.literal('repositories') }),
  /** A 15-minute token for one repository: to read it, or, on an install that is asleep, to write it. */
  z.object({ op: z.literal('repositoryLease'), name: z.string(), scope: z.enum(['read', 'write']) }),
  /** Makes the repository unless it is there; on an install that is asleep. */
  z.object({ op: z.literal('makeRepository'), repository: MovedRepositorySchema }),
  /** The workspaces with a computer or a running turn, and the automations that run now. */
  z.object({ op: z.literal('workspaces') }),
  z.object({ op: z.literal('work'), ...workspace }),
  z.object({ op: z.literal('stopWork'), ...workspace }),
  z.object({ op: z.literal('save'), ...workspace, machineId: z.string() }),
]);
export type MoveRequest = z.infer<typeof MoveRequestSchema>;

export const FilesPageSchema = z.object({ files: z.array(StoredFileSchema), left: z.number().int().nonnegative(), cursor: z.string().nullable() });
export const WorkspacesAnswerSchema = z.object({ workspaces: z.array(MovedWorkspaceSchema), automations: z.array(z.object({ projectId: z.string(), name: z.string() })) });
export const MoveErrorSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
