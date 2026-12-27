import type { ReviewDecision } from '@gitspace/protocol/rpc-contract';
import { rpcClient } from './rpc-client.js';
import { rpcErrorMessage } from './rpc-error-message.js';

/** Says on GitHub, as the viewer, what they say here of a workspace: of `version`, or of what is committed now (null).
 * Answers what became of it in a line, null when there is nothing to tell. It never fails: what they said here stands. */
export async function reviewOnGitHub(workspaceId: string, version: number | null, decision: ReviewDecision, note: string | null): Promise<string | null> {
  try {
    const answer = await rpcClient.workspace.review.github({ workspaceId, version, decision, note });
    if (answer.status === 'error') throw answer.error;
    return answer.value.line;
  } catch (failure) { return rpcErrorMessage(failure, 'Review it on GitHub'); }
}
