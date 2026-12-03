import { handler } from 'spiceflow/cloudflare-entrypoint';

const DOCS_ORIGIN = 'https://docs.gitspace.sh';
const APEX_HOSTNAME = 'gitspace.sh';
const LEGACY_PREFIX = '/docs';

// The docs were served at gitspace.sh/docs until they moved to their own host.
// The apex route `gitspace.sh/docs*` also matches paths such as `/docs.zip`,
// which never were docs pages; those get a 404.
function apexResponse(url: URL): Response {
  const { pathname } = url;
  if (pathname === LEGACY_PREFIX || pathname.startsWith(`${LEGACY_PREFIX}/`)) {
    const path = pathname.slice(LEGACY_PREFIX.length) || '/';
    return Response.redirect(`${DOCS_ORIGIN}${path}${url.search}`, 301);
  }
  return new Response('Not found', { status: 404 });
}

export default {
  fetch(request: Request): Promise<Response> | Response {
    const url = new URL(request.url);
    if (url.hostname === APEX_HOSTNAME) return apexResponse(url);
    return handler(request);
  },
};
