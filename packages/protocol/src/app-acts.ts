// What the page of an app asks GitSpace to do, as the person who has it open: an act on a workspace, a run of one of the
// workspace's approved scripts, a value it saves, and that it broke. Its grants stand on the card of the workspace's Space
// API; a message to its own workspace's agent, and that it broke, need none.
import { z } from 'zod';
import { CodemodeJsonSchema, WorkspaceDataNameSchema } from './codemode-unit.js';
import { wire } from './json-wire.js';
import { WorkspaceActSchema } from './workspace-acts.js';

export const AppActSchema = z.discriminatedUnion('act', [
  ...WorkspaceActSchema.options,
  /** `allow.gitspace.scripts` names it. */
  z.object({ act: z.literal('run'), script: z.string().min(1).max(64), inputs: z.record(z.string(), z.string().max(4_000)).default({}) }).strict(),
  /** `allow.data.write` names it. Written only while the value is still at `revision`. */
  z.object({ act: z.literal('save'), name: WorkspaceDataNameSchema, value: CodemodeJsonSchema, revision: z.number().int().nonnegative() }).strict(),
  /** `page`: the version of the page, whose agent is told once. */
  z.object({ act: z.literal('broke'), page: z.string().min(1).max(200), why: z.string().min(1).max(300) }).strict(),
]);
export type AppAct = z.infer<typeof AppActSchema>;
export type AppActInput = z.input<typeof AppActSchema>;
export const AppActCodec = wire.serializable((value): value is AppActInput => AppActSchema.safeParse(value).success, { id: 'gitspace/app-act/v1', jsonSchema: AppActSchema });
