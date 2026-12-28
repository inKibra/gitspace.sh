/**
 * An install that is asleep (`ACCOUNT_ASLEEP=true`): a copy of an account that is still arriving, or that is only looked
 * at. It does nothing by itself and reaches nobody, because the account it is a copy of still works elsewhere: a login
 * refreshed here would end the one in use there, and an automation or a Slack answer would run twice. Its pages open and
 * everything can be read.
 *
 * What holds it still, in one place each: a Durable Object sets and runs no alarm (`object-move.ts`); every request out
 * of the Worker is refused here, except reading this install's own repositories; the bindings that work or cost
 * something are replaced by refusals here; a request that would change something is refused (`asleepRefusal`); a
 * workspace that is opened resumes nothing (`account-runtime-host.ts`).
 */

export const ASLEEP_CODE = 'ACCOUNT_ASLEEP';
export const ASLEEP = 'This GitSpace account is asleep: it is being moved here, or it is a copy to look at. It can be read, and nothing in it runs or changes.';

export function isAsleep(env: Pick<Env, 'ACCOUNT_ASLEEP'>): boolean {
  return env.ACCOUNT_ASLEEP === 'true';
}

/** The bindings that run a model, a machine, a browser or loaded code, send mail or reach GitSpace's platform. */
const WORKING_BINDINGS = ['AI', 'IMAGES', 'BROWSER', 'SANDBOX', 'EMAIL', 'CODEMODE_LOADER', 'PLATFORM_SERVICE'] as const;

/** Any use of it fails with the reason; asking whether it is bound still says so. */
const refusing = new Proxy({}, {
  get(_target, property) {
    // What an `await` or a printout of the binding itself asks for.
    if (typeof property === 'symbol' || property === 'then') return undefined;
    return () => { throw new Error(ASLEEP); };
  },
});

/** Whether a request only reads a repository of an Artifacts binding, at `/git/<namespace>/<name>.git` of this install
 * (Cell) or of Cloudflare's Artifacts. */
function readsOwnRepository(request: Request, env: Env): boolean {
  const url = new URL(request.url);
  if (url.hostname !== new URL(env.ACCOUNT_URL).hostname && !url.hostname.endsWith('.artifacts.cloudflare.net')) return false;
  const path = /^\/git\/[^/]+\/[^/]+\.git\/(info\/refs|git-upload-pack)$/u.exec(url.pathname)?.[1];
  return path === 'git-upload-pack' || (path === 'info/refs' && url.searchParams.get('service') === 'git-upload-pack');
}

const silenced = new WeakSet<object>();
let networkClosed = false;

/** Closes every way out of `env`'s Worker while the install is asleep. Called where work begins: the Worker's handlers
 * and each Durable Object's constructor. Should a way not close, that work fails, and so does the next: nothing is
 * marked closed before it is. */
export function closeWhileAsleep(env: Env): void {
  if (!isAsleep(env) || silenced.has(env)) return;
  for (const name of WORKING_BINDINGS) if (Reflect.get(env, name) !== undefined) Object.defineProperty(env, name, { value: refusing, configurable: true, enumerable: true });
  if (!networkClosed) {
    const network = globalThis.fetch;
    const ownRepositoriesOnly: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (!readsOwnRepository(request, env)) throw new Error(ASLEEP);
      return network(request);
    };
    Object.defineProperty(globalThis, 'fetch', { value: ownRepositoriesOnly, configurable: true, enumerable: true, writable: true });
    // A model provider's socket (Codex) is opened with it.
    Object.defineProperty(globalThis, 'WebSocket', { value: new Proxy(globalThis.WebSocket, { construct() { throw new Error(ASLEEP); } }), configurable: true, enumerable: true, writable: true });
    networkClosed = true;
  }
  silenced.add(env);
}

/** Requests a person signs in or looks around with, which are no GET. */
const READING_POSTS = /^\/(?:v1\/(?:accounts\/recover|devices\/enroll|passkeys\/[a-z/-]+|relay\/authorize)|api\/browser-relay\/(?:status|project-status))$/u;
/** GETs that begin something: a sign-in's return from GitHub, Slack or a plugin's provider, and a machine's socket. */
const WORKING_GETS = /^\/(?:github\/|slack\/|ws$|v1\/mcp\/(?:composio|oauth)\/|oauth\/|api\/browser-relay\/extension$)/u;

/** The refusal of a request that would change something or begin work on an install that is asleep; null for one that
 * only reads. `/rpc` tells its calls apart itself (`account-cloud-rpc.ts`). */
export function asleepRefusal(request: Request, env: Env): Response | null {
  if (!isAsleep(env)) return null;
  const { pathname } = new URL(request.url);
  const reads = request.method === 'GET' || request.method === 'HEAD' ? !WORKING_GETS.test(pathname) : request.method === 'OPTIONS' || pathname === '/rpc' || READING_POSTS.test(pathname);
  return reads ? null : asleepResponse();
}

export function asleepResponse(): Response {
  return Response.json({ status: 'error', error: { code: ASLEEP_CODE, message: ASLEEP } }, { status: 503, headers: { 'cache-control': 'no-store' } });
}
