// The review threads of one pull request on GitHub: read, replied in and resolved, and nothing else. Every request here
// is written out in full, so a token that could do more (resolving needs one that writes contents) does only this.
// Whoever calls names the repository and pull request from the account's own links (`pull-request-threads.ts`); the
// token is minted for each kind of request by `GitHubAppDO` and stays there.
import { z } from 'zod';
import { GitHubApiError, githubGraphql, githubRequest } from './github-api.js';

const THREADS_PAGE = 50;
const THREAD_PAGES = 10;
/** Comments read of one thread; `moreComments` counts the rest. */
const THREAD_COMMENTS = 50;

export interface ReviewThreadComment { by: string; at: string; text: string; url: string }
export interface ReviewThread {
  id: string;
  path: string;
  /** Null for a comment on the whole file. For an `outdated` thread, the line in the version it was written on. */
  line: number | null;
  resolved: boolean;
  /** The lines it is about changed since. */
  outdated: boolean;
  comments: ReviewThreadComment[];
  moreComments: number;
}
export interface PullRequestThreads { title: string; url: string; threads: ReviewThread[]; more: boolean }

/** What to do in one thread: reply, resolve it, or both, the reply first. */
export interface ReviewThreadRequest { threadId: string; reply: string | null; resolve: boolean }
/** `problem`: the reply is there but the thread could not be resolved, and why. */
export interface ReviewThreadAnswer { replyUrl: string | null; resolved: boolean; problem: string | null }

const StateSchema = z.enum(['OPEN', 'CLOSED', 'MERGED']);
const ThreadsSchema = z.object({ repository: z.object({ pullRequest: z.object({
  state: StateSchema, title: z.string(), url: z.string(),
  reviewThreads: z.object({
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
    nodes: z.array(z.object({
      id: z.string(), isResolved: z.boolean(), isOutdated: z.boolean(), path: z.string(), line: z.number().int().nullable(), originalLine: z.number().int().nullable(),
      comments: z.object({
        totalCount: z.number().int(),
        nodes: z.array(z.object({ author: z.object({ __typename: z.string(), login: z.string() }).nullable(), body: z.string(), createdAt: z.string(), url: z.string() })),
      }),
    })),
  }),
}) }) });
const THREADS = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    state title url
    reviewThreads(first: ${THREADS_PAGE}, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id isResolved isOutdated path line originalLine
        comments(first: ${THREAD_COMMENTS}) { totalCount nodes { author { __typename login } body createdAt url } }
      }
    }
  } }
}`;

/** `node` is empty for an id that names something other than a review thread. */
const ThreadSchema = z.object({
  repository: z.object({ pullRequest: z.object({ id: z.string(), state: StateSchema }) }),
  node: z.object({
    pullRequest: z.object({ id: z.string() }).optional(),
    comments: z.object({ nodes: z.array(z.object({ fullDatabaseId: z.coerce.string().regex(/^[0-9]+$/u) })) }).optional(),
  }),
});
const THREAD = `query($owner: String!, $name: String!, $number: Int!, $thread: ID!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id state } }
  node(id: $thread) { ... on PullRequestReviewThread { pullRequest { id } comments(first: 1) { nodes { fullDatabaseId } } } }
}`;
const RESOLVE = 'mutation($thread: ID!) { resolveReviewThread(input: { threadId: $thread }) { thread { isResolved } } }';

function ownerAndName(repository: string): { owner: string; name: string } {
  const slash = repository.indexOf('/');
  return { owner: repository.slice(0, slash), name: repository.slice(slash + 1) };
}

function requireOpen(state: z.infer<typeof StateSchema>, repository: string, number: number): void {
  if (state !== 'OPEN') throw new Error(`${repository} #${number} is ${state === 'MERGED' ? 'merged' : 'closed'}: review threads are read and answered only on an open pull request.`);
}

/** The review threads of an open pull request, oldest first. */
export async function readReviewThreads(token: string, repository: string, number: number): Promise<PullRequestThreads> {
  const threads: ReviewThread[] = [];
  let after: string | null = null;
  for (let page = 1; ; page++) {
    const read: z.infer<typeof ThreadsSchema> = await githubGraphql(THREADS, { ...ownerAndName(repository), number, after }, { token, schema: ThreadsSchema });
    const pull = read.repository.pullRequest;
    requireOpen(pull.state, repository, number);
    for (const thread of pull.reviewThreads.nodes) {
      threads.push({
        id: thread.id, path: thread.path, line: thread.line ?? thread.originalLine, resolved: thread.isResolved, outdated: thread.isOutdated,
        comments: thread.comments.nodes.map(comment => ({
          // GraphQL names a bot without the `[bot]` its login carries everywhere else. A deleted account has no author.
          by: comment.author === null ? 'ghost' : comment.author.__typename === 'Bot' ? `${comment.author.login}[bot]` : comment.author.login,
          at: comment.createdAt, text: comment.body, url: comment.url,
        })),
        moreComments: thread.comments.totalCount - thread.comments.nodes.length,
      });
    }
    const { hasNextPage, endCursor } = pull.reviewThreads.pageInfo;
    if (!hasNextPage || page === THREAD_PAGES) return { title: pull.title, url: pull.url, threads, more: hasNextPage };
    after = endCursor;
  }
}

/** Replies in and resolves one thread of an open pull request. The thread's own pull request is read first: an id is
 * only what the agent says, and it may name a thread of another one. */
export async function answerReviewThread(token: string, repository: string, number: number, request: ReviewThreadRequest): Promise<ReviewThreadAnswer> {
  const { threadId, reply, resolve } = request;
  const unknown = `${threadId} is not a review thread of ${repository} #${number}. Read its threads and use an id listed there.`;
  const found = await githubGraphql(THREAD, { ...ownerAndName(repository), number, thread: threadId }, { token, schema: ThreadSchema }).catch((error: unknown) => {
    if (error instanceof GitHubApiError && error.status === 404) throw new Error(`${unknown} (${error.message})`);
    throw error;
  });
  const pull = found.repository.pullRequest;
  requireOpen(pull.state, repository, number);
  const first = found.node.comments?.nodes[0]?.fullDatabaseId;
  if (found.node.pullRequest?.id !== pull.id || first === undefined) throw new Error(unknown);
  let replyUrl: string | null = null;
  if (reply !== null) {
    const posted = await githubRequest(`/repos/${repository}/pulls/${number}/comments/${first}/replies`, { method: 'POST', token, body: { body: reply }, schema: z.object({ html_url: z.string() }) }).catch((error: unknown) => {
      if (error instanceof GitHubApiError) throw new Error(`The reply was not posted: ${error.message}`);
      throw new Error(`The reply may have been posted, but GitHub's answer was lost: read the thread before you reply again. (${error instanceof Error ? error.message : String(error)})`);
    });
    replyUrl = posted.html_url;
  }
  if (!resolve) return { replyUrl, resolved: false, problem: null };
  try {
    const { resolveReviewThread: { thread } } = await githubGraphql(RESOLVE, { thread: threadId }, { token, schema: z.object({ resolveReviewThread: z.object({ thread: z.object({ isResolved: z.boolean() }) }) }) });
    if (!thread.isResolved) throw new Error('GitHub still lists it as open');
    return { replyUrl, resolved: true, problem: null };
  } catch (error) {
    const problem = `The thread was not resolved: ${error instanceof Error ? error.message : String(error)}`;
    if (replyUrl === null) throw new Error(problem);
    return { replyUrl, resolved: false, problem };
  }
}
