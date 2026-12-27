// What a person says of a workspace in GitSpace, said on its pull requests on GitHub too, as that person: with a token
// they connected, never the App's. GitSpace's own review stands whatever GitHub answers.
import type { ReviewDecision } from '@gitspace/protocol/rpc-contract';
import { z } from 'zod';
import type { GitHubPersonToken } from './application.js';
import { GitHubApiError, githubRequest } from './github-api.js';

/** `commit`: the head the person looked at. */
export interface ReviewedPull { repository: string; number: number; commit: string }
/** `reviewed`: their review is on GitHub, sent now or before; `own`: they opened the pull request; `moved`: its head is
 * another than the one they looked at; `closed`: nothing is left to review; `failed`: GitHub refused, as `problem` says. */
export interface PullReviewOutcome { number: number; outcome: 'reviewed' | 'own' | 'moved' | 'closed' | 'failed'; problem: string | null }

const PullSchema = z.object({ state: z.string(), user: z.object({ login: z.string() }).nullable(), head: z.object({ sha: z.string() }) });
const ReviewsSchema = z.array(z.object({ user: z.object({ login: z.string() }).nullable(), state: z.string(), commit_id: z.string().nullable(), body: z.string().nullable() }));
const REVIEWS_PAGE = 100;

/** The person's last word on the pull request, if it is of `commit`. */
async function lastReview(token: GitHubPersonToken, { repository, number, commit }: ReviewedPull): Promise<z.infer<typeof ReviewsSchema>[number] | undefined> {
  let last: z.infer<typeof ReviewsSchema>[number] | undefined;
  for (let page = 1; ; page++) {
    const reviews = await githubRequest(`/repos/${repository}/pulls/${number}/reviews?per_page=${REVIEWS_PAGE}&page=${page}`, { token: token.token, schema: ReviewsSchema });
    last = reviews.findLast(({ user, state }) => user?.login.toLowerCase() === token.login.toLowerCase() && (state === 'APPROVED' || state === 'CHANGES_REQUESTED' || state === 'DISMISSED')) ?? last;
    if (reviews.length < REVIEWS_PAGE) return last?.commit_id === commit ? last : undefined;
  }
}

async function reviewWith(token: GitHubPersonToken, pull: ReviewedPull, decision: ReviewDecision, note: string | null): Promise<PullReviewOutcome['outcome']> {
  const { repository, number, commit } = pull, found = await githubRequest(`/repos/${repository}/pulls/${number}`, { token: token.token, schema: PullSchema });
  if (found.state !== 'open') return 'closed';
  if (found.user?.login.toLowerCase() === token.login.toLowerCase()) return 'own';
  if (found.head.sha !== commit) return 'moved';
  const last = await lastReview(token, pull), said = decision === 'lgtm' ? 'APPROVED' : 'CHANGES_REQUESTED', body = note ?? '';
  // Sent again after an answer was lost, or said twice: once on GitHub is enough.
  if (last?.state === said && (last.body ?? '') === body) return 'reviewed';
  await githubRequest(`/repos/${repository}/pulls/${number}/reviews`, { method: 'POST', token: token.token, body: { commit_id: commit, event: decision === 'lgtm' ? 'APPROVE' : 'REQUEST_CHANGES', body }, schema: z.object({ id: z.number() }) });
  return 'reviewed';
}

/** Reviews one pull request with the first of the person's `tokens` that may. One the App isn't installed for, or that
 * names other repositories, is refused by GitHub, and the next is tried. */
export async function reviewPull(tokens: readonly GitHubPersonToken[], pull: ReviewedPull, decision: ReviewDecision, note: string | null): Promise<PullReviewOutcome> {
  let problem: string | null = null;
  for (const token of tokens) {
    try { return { number: pull.number, outcome: await reviewWith(token, pull, decision, note), problem: null }; }
    catch (error) {
      problem = error instanceof Error ? error.message : String(error);
      if (!(error instanceof GitHubApiError) || ![401, 403, 404].includes(error.status)) break;
    }
  }
  return { number: pull.number, outcome: 'failed', problem };
}

/** What became of it on GitHub, in a line for the person; null when there was nothing to review. `outcomes` null: they
 * connected no GitHub login. */
export function reviewLine(decision: ReviewDecision, outcomes: readonly PullReviewOutcome[] | null): string | null {
  const said = decision === 'lgtm' ? 'LGTM' : 'review';
  if (outcomes === null) return `Connect GitHub under Settings › Profile, and your ${said} counts there too.`;
  return outcomes.flatMap(({ number, outcome, problem }) => {
    switch (outcome) {
      case 'reviewed': return [decision === 'lgtm' ? `#${number} is approved on GitHub too.` : `#${number} needs changes on GitHub too.`];
      case 'own': return [`#${number} is your own on GitHub, where nobody reviews their own pull request.`];
      case 'moved': return [`#${number} has other commits on GitHub than you looked at, so your ${said} isn’t there.`];
      case 'failed': return [`Your ${said} isn’t on #${number} on GitHub: ${problem}`];
      case 'closed': return [];
    }
  }).join(' ') || null;
}
