import type { ToolCallBlock } from '@gitspace/blocks';
import { questionState, type RuntimeQuestion, type RuntimeScriptApprovalQuestion } from '@gitspace/protocol-runtime';
import { z } from 'zod';

/** What `script submit` answers (`runtime-services.ts` `scriptTool`): the version it made and who could approve it, or
 * the approved version it matched (which names no approvers). */
const SubmittedSchema = z.object({ scriptId: z.string().min(1), n: z.number().int().positive(), approvers: z.array(z.string()).default([]) });

/** The script version a finished `script submit` call names; null for any other call, a failed one, or a preview whose
 * result is stripped. `list` and `get` answer arrays and `run` answers its output, so only a submit parses. */
export function scriptSubmission(block: ToolCallBlock): { scriptId: string; n: number; approvers: string[] } | null {
  if (block.tool !== 'script' || block.status !== 'done') return null;
  const [part] = block.result ?? [];
  if (part?.type !== 'code' && part?.type !== 'markdown') return null;
  try {
    const submitted = SubmittedSchema.safeParse(JSON.parse(part.text));
    return submitted.success ? submitted.data : null;
  } catch { return null; }
}

/** The approved-script versions the workspace's agents submitted that still wait for approval, in the order asked. */
export function waitingScripts(questions: readonly RuntimeQuestion[]): RuntimeScriptApprovalQuestion[] {
  return questions.flatMap((question) => question.kind === 'script-approval' && question.script && questionState(question) === 'open' ? [question.script] : []);
}
