// What a waiting run waits on, as one line and where a person answers it: shared by MCP Tasks (`mcp-server/src/tasks.ts`)
// and the GitSpace assistant's tasks in Slack (`account-worker/src/assistant-tasks.ts`), which render it their own way.
import type { RuntimeRun } from './session-controls.js';
import type { RuntimeSecureInputKind } from './secure-input.js';

/** What a secure-input request asks for, as its elicitation and status name it. */
export const SECURE_INPUT_KIND_NAMES: Record<RuntimeSecureInputKind, string> = { password: 'password', otp: 'one-time code', text: 'text' };

type RunQuestion = NonNullable<RuntimeRun['question']>;

/** The wait a question puts the run in when only a person decides it, on its card in the workspace, as one line: a plan
 * or tool approval (`approval`, with `tool` for a tool's), a lifecycle approval, a take-over request, an approved
 * script's version. Undefined for a plain question, a secure-input request and an MCP server's request, which have
 * their own ways. */
export function personDecides(question: RunQuestion): string | undefined {
  // A prompt's first line, without a Markdown heading's marks: a plan's title, a tool approval's request.
  const line = question.prompt.split('\n').map(text => text.replace(/^#+\s*/u, '').trim()).find(Boolean) ?? question.id;
  switch (question.kind) {
    case 'approval': return question.tool ? `Approve or reject in GitSpace: ${line}` : `Approve the plan: ${line}`;
    case 'lifecycle-approval': {
      const card = question.lifecycle;
      if (!card) return `Approve the environment's scripts in GitSpace: ${line}`;
      return `Approve ${card.scripts.map(script => script.fileName ?? script.label).join(', ')} to run ${card.phase === 'checks' ? 'the environment checks' : card.phase}`;
    }
    case 'takeover': return `Take over the browser tab: ${line}`;
    case 'script-approval': return `Approve the script ${question.script ? `${question.script.name} v${question.script.n}` : line} in GitSpace`;
    case 'ask': case 'secure-input': case 'mcp-elicitation': return undefined;
  }
}

/** A waiting run's question as one line, and where a person answers it: the secure-input page (`url`, which takes the
 * value from a signed-in person), or the question's card in the workspace. */
export interface RunWait {
  questionId: string;
  message: string;
  answer: { kind: 'secure-input'; url: string } | { kind: 'card' };
}

/** What `run` waits on; null for a run that waits on nothing. */
export function runWait(run: RuntimeRun): RunWait | null {
  const question = run.question;
  if (run.state !== 'waiting' || !question) return null;
  const secure = question.kind === 'secure-input' ? question.secureInput : undefined;
  if (secure) return { questionId: question.id, message: `The agent asks for the ${SECURE_INPUT_KIND_NAMES[secure.kind]} for ${secure.origin}: ${secure.purpose}`, answer: { kind: 'secure-input', url: secure.url } };
  const card = question.kind === 'mcp-elicitation' ? question.mcpElicitation : undefined;
  const message = card ? `${card.connection} (an MCP server in workspace ${card.workspace}) asks: ${card.request.message}` : personDecides(question) ?? `The agent asks: ${question.prompt}`;
  return { questionId: question.id, message, answer: { kind: 'card' } };
}
