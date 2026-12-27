// A workspace's data: named values that automations write and its Space API gives out, in the workspace's own object. Each
// value says who wrote it and when, when it last changed, and what it was before.
import { z } from 'zod';
import { CodemodeJsonSchema, WorkspaceDataNameSchema } from './codemode-unit.js';
import { wire } from './json-wire.js';

/** The largest value, as JSON. */
export const WORKSPACE_DATA_VALUE_MAX_BYTES = 64 * 1024;
/** The most values one workspace holds. */
export const WORKSPACE_DATA_VALUES_MAX = 100;
/** The most its values take together, as JSON. */
export const WORKSPACE_DATA_TOTAL_MAX_BYTES = 1024 * 1024;
/** The newest writes a workspace remembers. */
export const WORKSPACE_DATA_WRITES_KEPT = 50;

/** Who wrote a value. `route`: a call of the workspace's Space API, `by` the person or the service that made it; `timer`:
 * one of that API's timers; `agent`: the workspace's agent or the subagent `name`, in a turn of `person` (null: a turn
 * nobody started); `person`: somebody who put a value back. */
export const WorkspaceDataWriterSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('automation'), automationId: z.string(), name: z.string() }).strict(),
  z.object({ kind: z.literal('agent'), name: z.string().nullable(), person: z.string().nullable() }).strict(),
  z.object({ kind: z.literal('route'), route: z.string(), by: z.string() }).strict(),
  z.object({ kind: z.literal('timer'), key: z.string() }).strict(),
  z.object({ kind: z.literal('person'), principalId: z.string(), name: z.string() }).strict(),
]);
export type WorkspaceDataWriter = z.infer<typeof WorkspaceDataWriterSchema>;

const time = z.number().int();
/** One value. `writtenAt`: when it was last written, the same or not; `changedAt`: when it became what it is. `before`:
 * what it was until then, null for none, when that was written and by whom; null when it never changed. */
export const WorkspaceDataValueSchema = z.object({
  name: WorkspaceDataNameSchema,
  value: CodemodeJsonSchema,
  revision: z.number().int().positive(),
  writtenAt: time,
  writtenBy: WorkspaceDataWriterSchema,
  changedAt: time,
  changedBy: WorkspaceDataWriterSchema,
  before: z.object({ value: CodemodeJsonSchema, at: time, by: WorkspaceDataWriterSchema }).strict().nullable(),
}).strict();
export type WorkspaceDataValue = z.infer<typeof WorkspaceDataValueSchema>;

/** One write, whatever became of the value since. */
export const WorkspaceDataWriteSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  at: time,
  by: WorkspaceDataWriterSchema,
  did: z.enum(['changed', 'same', 'removed']),
}).strict();
export type WorkspaceDataWrite = z.infer<typeof WorkspaceDataWriteSchema>;

/** A workspace's data as its page shows it: the values by name, and the newest writes first. `bytes`: what the values
 * take of `WORKSPACE_DATA_TOTAL_MAX_BYTES`. */
export const WorkspaceDataViewSchema = z.object({
  values: z.array(WorkspaceDataValueSchema),
  writes: z.array(WorkspaceDataWriteSchema),
  bytes: z.number().int().nonnegative(),
}).strict();
export type WorkspaceDataView = z.infer<typeof WorkspaceDataViewSchema>;
export const WorkspaceDataViewCodec = wire.serializable((value): value is WorkspaceDataView => WorkspaceDataViewSchema.safeParse(value).success, { id: 'gitspace/workspace-data/v1', jsonSchema: WorkspaceDataViewSchema });

/** Who wrote a value, in a few words. */
export function describeDataWriter(writer: WorkspaceDataWriter): string {
  switch (writer.kind) {
    case 'automation': return writer.name;
    case 'agent': return `${writer.name ?? 'Agent'}${writer.person === null ? '' : `, for ${writer.person}`}`;
    case 'route': return `${writer.by}, through ${writer.route}`;
    case 'timer': return `The Space API’s timer ${writer.key}`;
    case 'person': return writer.name;
  }
}

const readFrom = z.string().min(1).max(160).optional().describe('Another workspace of this project to read from; this one when omitted.');
/** `space_data`: a workspace's values as its agent uses them. */
export const SpaceDataToolArgsSchema = z.union([
  z.object({ method: z.literal('list').describe('Every value\'s name, size, revision, age and writer, and the newest writes. No values.'), workspaceId: readFrom }).strict(),
  z.object({ method: z.literal('read').describe('Values by name, each with what it was before it last changed.'), names: z.array(WorkspaceDataNameSchema).min(1).max(32).describe('The values to read.'), workspaceId: readFrom }).strict(),
  z.object({
    method: z.literal('write').describe('Change values of this workspace, all of them or none.'),
    changes: z.array(z.object({
      name: WorkspaceDataNameSchema.describe('The value\'s name.'),
      value: CodemodeJsonSchema.describe('What it becomes, as JSON; null takes it away.'),
      revision: z.number().int().nonnegative().describe('The revision you read it at; 0 for a new value.'),
    }).strict()).min(1).max(32).describe('What to change.'),
  }).strict(),
]);
export type SpaceDataToolArgs = z.infer<typeof SpaceDataToolArgsSchema>;
