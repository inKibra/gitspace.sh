// What an app's button or an automation's script may do to the workspaces of its project (`allow.gitspace.act`). Each act
// is a call the contract has already, made as a person with their rights (`account-worker` `workspace-acts.ts`). Approving
// scripts, keys and merges, and deleting, are not among them: a person does those on their own pages.
import { z } from 'zod';
import { wire } from './json-wire.js';

export const WORKSPACE_ACTS = ['start', 'message', 'move', 'rename', 'putOff', 'archive'] as const;
export type WorkspaceActName = (typeof WORKSPACE_ACTS)[number];
/** As a card says it, after "can". */
export const WORKSPACE_ACT_TEXT: Readonly<Record<WorkspaceActName, string>> = {
  start: 'start workspaces', message: 'message agents', move: 'move workspaces to another phase', rename: 'rename workspaces', putOff: 'put workspaces off', archive: 'archive workspaces',
};

const workspaceId = z.string().min(1).max(200);
export const WorkspaceActSchema = z.discriminatedUnion('act', [
  z.object({ act: z.literal('start'), name: z.string().trim().min(1).max(120), message: z.string().trim().min(1).max(20_000).describe('Its agent\'s first message.'), phase: z.enum(['plan', 'code']).optional() }).strict(),
  z.object({ act: z.literal('message'), workspaceId, text: z.string().trim().min(1).max(20_000), when: z.enum(['steer', 'queue']).default('steer').describe('"steer" reaches a running turn at its next step, "queue" waits for its end.') }).strict(),
  z.object({ act: z.literal('move'), workspaceId, phase: z.enum(['plan', 'code', 'review', 'ship']) }).strict(),
  z.object({ act: z.literal('rename'), workspaceId, name: z.string().trim().min(1).max(120) }).strict(),
  z.object({ act: z.literal('putOff'), workspaceId, until: z.iso.datetime().optional().describe('Left out, until something changes in it.') }).strict(),
  z.object({ act: z.literal('archive'), workspaceId }).strict(),
]);
export type WorkspaceAct = z.infer<typeof WorkspaceActSchema>;
export const WorkspaceActCodec = wire.serializable((value): value is z.input<typeof WorkspaceActSchema> => WorkspaceActSchema.safeParse(value).success, { id: 'gitspace/workspace-act/v1', jsonSchema: WorkspaceActSchema });
