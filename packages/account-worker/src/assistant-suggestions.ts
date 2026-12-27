// Making a change the assistant suggested, once the asker presses it: a Do it click in Slack (`slack-actions.ts`) or a
// button in their chat (`account-chat-rpc.ts`). The kept arguments become the call again, which runs as the presser
// (`runAssistantCalls`): their procedure policy, their audit row, and a passkey confirmation for a step-up change.
import { parse } from 'devalue';
import { z } from 'zod';
import { normalizeToolInput } from '@gitspace/mcp-server/catalog';
import type { ConfirmationRequired } from '@gitspace/protocol/confirmations';
import { procedureJsonRepresentation } from '@gitspace/protocol/json-representation';
import { runAssistantCalls, type AssistantActor, type AssistantCall } from './assistant-caller.js';

/** A workspace a change made or wrote to. */
export interface SuggestionWorkspace { projectId: string; workspaceId: string }
/** How a pressed suggestion went. `refused`: the presser may not make it; `failed`: it ran and failed. */
export type SuggestionOutcome =
  | { status: 'done'; workspace: SuggestionWorkspace | null }
  | { status: 'confirm'; confirmation: ConfirmationRequired }
  | { status: 'refused'; reason: string }
  | { status: 'failed'; reason: string };

const ArgumentsSchema = z.record(z.string(), z.unknown());
const RefusedSchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const AnsweredSchema = z.discriminatedUnion('status', [z.object({ status: z.literal('ok'), value: z.unknown() }), z.object({ status: z.literal('error'), error: z.unknown() })]);
const Words = z.string().trim().min(1).optional().catch(undefined);
/** What a procedure's error says of itself, wherever it keeps it. */
const FailureSchema = z.object({ code: Words, message: Words, data: z.object({ code: Words, message: Words }).optional().catch(undefined) });
const Id = z.string().optional().catch(undefined);
const PlacedSchema = z.object({ projectId: Id, workspaceId: Id, workspace: z.object({ id: Id, projectId: Id }).optional().catch(undefined) });

/** The call a suggestion kept as `tool` (a procedure path) and its JSON arguments; null when they no longer match it. */
export function suggestionCall(tool: string, argsJson: string): AssistantCall | null {
  try {
    const representation = procedureJsonRepresentation(tool);
    return { path: tool, input: representation.decodeInput(normalizeToolInput(tool, ArgumentsSchema.parse(JSON.parse(argsJson)), representation.inputSchema)) };
  } catch { return null; }
}

/** The workspace an RPC result says it made or is about. */
function workspaceOf(value: unknown): SuggestionWorkspace | null {
  const placed = PlacedSchema.safeParse(value).data;
  const projectId = placed?.workspace?.projectId ?? placed?.projectId;
  const workspaceId = placed?.workspace?.id ?? placed?.workspaceId;
  return projectId === undefined || workspaceId === undefined ? null : { projectId, workspaceId };
}

/** Why a call answered `error`, in words, and whether that says the caller may not make it. */
function failureOf(path: string, error: unknown): SuggestionOutcome {
  const said = FailureSchema.safeParse(error).data;
  let reason = said?.data?.message ?? said?.message;
  if (reason === undefined) {
    try { reason = JSON.stringify(procedureJsonRepresentation(path).encodeError(error)); }
    catch { reason = typeof error === 'object' && error !== null ? JSON.stringify(error) : String(error); }
  }
  const refused = /FORBIDDEN|DENIED|UNAUTHORIZED/iu.test(said?.code ?? said?.data?.code ?? '')
    || /not allowed|permission|forbidden|only a |does not belong to this team|not a member|not visible/iu.test(reason);
  return { status: refused ? 'refused' : 'failed', reason };
}

/** Makes `call` as `actor` and says how it went. */
export async function makeSuggestion(env: Env, actor: AssistantActor, call: AssistantCall): Promise<SuggestionOutcome> {
  const outcome = await runAssistantCalls(env, actor, [call]);
  if (outcome.status === 'refused') return { status: 'refused', reason: outcome.message };
  if (outcome.status === 'confirm') return { status: 'confirm', confirmation: outcome.confirmation };
  const text = await outcome.response.text();
  if (outcome.response.headers.get('content-type')?.startsWith('application/json')) {
    const refusal = RefusedSchema.safeParse(JSON.parse(text)).data?.error;
    const refused = outcome.response.status === 403 || /FORBIDDEN|DENIED|UNAUTHORIZED/iu.test(refusal?.code ?? '');
    return { status: refused ? 'refused' : 'failed', reason: refusal?.message ?? 'GitSpace refused it' };
  }
  const answered = AnsweredSchema.parse(parse(text));
  return answered.status === 'error' ? failureOf(call.path, answered.error) : { status: 'done', workspace: workspaceOf(answered.value) };
}
