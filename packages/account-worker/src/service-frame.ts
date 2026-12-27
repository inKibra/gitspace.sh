// A private service inside a frame of GitSpace (the Inspector, a chat block). A browser takes and sends no
// `SameSite=Lax` cookie in a frame of another site, so the frame has a login of its own: cookies kept apart for the page
// around it (`Partitioned`). Browsers keep them apart by site only, and another account's pages, or another service
// beside this one, may be the same site, so the cookies alone admit nothing: `admitsServiceFrame` says who asked.

/** The attributes of `SERVICE_FRAME_COOKIE` and `SERVICE_FRAME_STATE_COOKIE`. */
export const SERVICE_FRAME_COOKIE_ATTRIBUTES = 'Path=/; Secure; HttpOnly; SameSite=None; Partitioned';

/** Whoever's page is around the frame, what it reads here leads nowhere inside it: a link there would be the service's own
 * page asking, which admits. */
const REFUSALS = {
  /** The browser keeps no cookie in the frame, or doesn't say that this install's own page loads it. */
  login: { title: 'This service can’t log in here', why: 'This browser doesn’t keep a private service’s login inside another page. The service opens in a tab of its own.' },
  ticket: { title: 'The login ran out', why: 'It was used already, or approving it took too long. Reload the service to approve it again.' },
} as const;

/** Whether the request loads a frame's page. */
export function loadsServiceFrame(request: Request): boolean {
  return request.headers.get('sec-fetch-dest') === 'iframe';
}

/** Whether the frame's cookies count for `request`: the service's own page asks, or a page of this install loads the
 * frame. A browser sets all three headers itself; without them nothing is admitted. */
export function admitsServiceFrame(request: Request, env: Pick<Env, 'ACCOUNT_URL'>): boolean {
  if (request.headers.get('sec-fetch-site') === 'same-origin' || request.headers.get('origin') === new URL(request.url).origin) return true;
  return loadsServiceFrame(request) && URL.parse(request.headers.get('referer') ?? '')?.origin === new URL(env.ACCOUNT_URL).origin;
}

/** What a frame shows instead of the service, in a sentence, with `path` of the service to open in a tab. */
export function refuseServiceFrame(reason: keyof typeof REFUSALS, path: string): Response {
  const { title, why } = REFUSALS[reason];
  const href = path.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>:root{color-scheme:light dark}body{font:15px/1.5 system-ui,sans-serif;display:grid;place-content:center;justify-items:center;min-height:100vh;margin:0;padding:24px;box-sizing:border-box;text-align:center}h1{font-size:17px;margin:0}p{max-width:26rem;margin:6px 0 16px;opacity:.75}a{color:inherit}</style>
<h1>${title}</h1><p>${why}</p><a href="${href}" target="_blank" rel="noreferrer">Open in a tab</a></html>`, {
    status: 401,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" },
  });
}

/** The service's answer to a request its frame's login admitted, as the app sent it. Only a redirect to the service's own
 * address keeps the `Referer`: the page it leads to is loaded for the same page of GitSpace, which nothing else says. */
export function serviceFrameAnswer(request: Request, response: Response): Response {
  const location = response.headers.get('location');
  if (location === null || response.status < 300 || response.status > 399 || URL.parse(location, request.url)?.origin !== new URL(request.url).origin) return response;
  const redirect = new Response(response.body, response);
  redirect.headers.set('referrer-policy', 'strict-origin');
  return redirect;
}
