import { accountObject } from './account-objects.js';
import { z } from 'zod';
import { githubRepositoryOf } from '@gitspace/protocol/github';
import { sharedGuideSchema, type ChangeGuideView, type SharedGuideDenied } from '@gitspace/protocol/inspector-contract';
import type { GuideShareView } from '@gitspace/protocol/rpc-contract';
import { readInspectorContext, type InspectorCloudContext } from './account-inspector-data.js';
import { cloudRepositoryDiff, guideCommits, withGuideCheckout } from './cloud-repository.js';
import { projectRepositories } from '@gitspace/protocol/project-authority';
import { locate, workspaceRepositories, type WorkspaceRepository } from '@gitspace/protocol/workspace-repositories';
import { base64url, GitHubApiError, githubRequest } from './github-api.js';
import { GITHUB_UNREACHABLE, NO_GITHUB_SIGN_IN, NOT_BY_REPOSITORY, repositoryUnreadText } from './service-shares.js';
import { acrossRelease } from './release-worker.js';

/** A stored share holds its guide; SQLite rows stay well under their 2 MB limit. */
export const GUIDE_SHARE_MAX_BYTES = 1_500_000;
const READER_COOKIE = '__Host-gitspace-guide-reader';
const SIGN_IN_COOKIE = '__Host-gitspace-guide-sign-in';
const SIGN_IN_SECONDS = 600;
const SHARE_ROUTE = /^\/v1\/shared-guides\/([^/]+)\/([A-Za-z0-9_-]{43})(\/diff|\/sign-in)?$/u;
const SHARE_PAGE = /^\/shared-guides\/[^/]+\/[A-Za-z0-9_-]{43}$/u;
const NO_STORE = { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow, noarchive', 'x-content-type-options': 'nosniff' };

/** One revision of a workspace's Review Guide, shared read-only. `github`: readers sign in and must be able to read the repository. */
export const guideShareRecordSchema = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  workspaceId: z.string().min(1),
  access: z.enum(['public', 'github']),
  guideRevision: z.number().int().min(0),
  guide: sharedGuideSchema,
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime().nullable(),
}).strict();
export type GuideShareRecord = z.infer<typeof guideShareRecordSchema>;

/** The repositories a share covers: every one it recorded, or for a share made before it recorded them, its first. */
function sharedRepositories(record: GuideShareRecord): string[] {
  return record.guide.repositories ?? [record.guide.repository];
}

/** A share as its owner sees it, with its absolute link on the account origin. */
export function guideShareView(env: Env, projectId: string, record: GuideShareRecord): GuideShareView {
  return {
    id: record.token, url: new URL(`/shared-guides/${encodeURIComponent(projectId)}/${record.token}`, env.ACCOUNT_URL).href, access: record.access,
    repository: record.guide.repository, repositories: sharedRepositories(record), guideRevision: record.guideRevision, headCommit: record.guide.headCommit,
    createdAt: record.createdAt, expiresAt: record.expiresAt,
  };
}

/** The GitHub `owner/name` of workspace repository `repo` in the project's repository list; null when it is not on GitHub. */
function githubNameOf(source: InspectorCloudContext, repo: WorkspaceRepository): string | null {
  const url = projectRepositories(source.project).find(entry => entry.id === repo.repoId)?.url ?? null;
  return url === null ? null : githubRepositoryOf(url);
}

/** The GitHub repositories a guide's content comes from, in workspace order: the first repository, whose commits the
 * guide's legacy fields are; every repository its state records a head for; and every repository holding an exhibit.
 * One not on GitHub refuses the share. */
function guideRepositories(source: InspectorCloudContext, guide: Pick<ChangeGuideView, 'sections' | 'state'>): string[] {
  const list = workspaceRepositories(source.workspace);
  const used = new Set([list[0]!.repoId]);
  for (const [repoId, entry] of Object.entries(guide.state?.repositories ?? {})) if (entry.head !== null) used.add(repoId);
  for (const exhibit of guide.sections.flatMap(section => section.exhibits)) {
    const found = locate(list, exhibit.path);
    if (found) used.add(found.repo.repoId);
  }
  const names = list.filter(repo => used.has(repo.repoId)).map(repo => {
    const name = githubNameOf(source, repo);
    if (!name) throw new Error(`Only a Review Guide for GitHub repositories can be shared; repository ${repo.repoId} at ${repo.path} is not on GitHub`);
    return name;
  });
  return names.filter((name, index) => names.findIndex(other => other.toLowerCase() === name.toLowerCase()) === index);
}

/** Pins the workspace's current Review Guide, with the base commits its diffs compare against, behind a new link. It
 * covers every repository the guide's content comes from: anyone with the link reads it when all of them are public;
 * otherwise readers sign in with GitHub and must be able to read every one. `by`: who shares it, whose leaving ends it. */
export async function createGuideShare(env: Env, source: InspectorCloudContext, expiresAt: string | null, by: string): Promise<GuideShareView> {
  if (expiresAt !== null && !(Date.parse(expiresAt) > Date.now())) throw new Error('Choose an expiry in the future');
  const guide = await source.context.getChangeGuide(source.identity);
  if (!guide) throw new Error('This workspace has no Review Guide to share');
  const baseCommit = guide.baseCommit;
  if (baseCommit === null) throw new Error('This Review Guide predates recorded base commits. Regenerate it to share it.');
  const repositories = guideRepositories(source, guide);
  const github = accountObject(env.GITHUB_APP, env.ACCOUNT_ID);
  // Refused when a repository's name is another one's now, and for readers who sign in, when GitSpace can't tell.
  const unread = await acrossRelease(() => github.checkRepositories(source.project.id, repositories));
  const visibility = await Promise.all(repositories.map(repository => github.repositoryIsPublic(repository)));
  const access = visibility.every(Boolean) ? 'public' : 'github';
  if (access === 'github' && await github.readerClientId() === null) {
    throw new Error('Readers of a private repository’s guide sign in through the team’s GitHub App, and this team has none. An Owner sets it up in Settings › GitHub.');
  }
  if (access === 'github' && unread !== null) throw new Error(repositoryUnreadText(unread));
  const record = await source.authority.createGuideShare({
    token: base64url(crypto.getRandomValues(new Uint8Array(32))), workspaceId: source.workspace.id,
    access, guideRevision: guide.revision,
    guide: {
      repository: repositories[0]!, repositories, title: guide.title, baseRef: guide.baseRef, baseCommit, headCommit: guide.headCommit,
      sections: guide.sections, sharedAt: new Date().toISOString(),
      ...(guide.intro === undefined ? {} : { intro: guide.intro }), ...(guide.map === undefined ? {} : { map: guide.map }),
      ...(guide.walkthrough === undefined ? {} : { walkthrough: guide.walkthrough }),
      ...(guide.state === undefined ? {} : { state: guide.state }),
    },
    createdAt: new Date().toISOString(), expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(),
  }, by);
  return guideShareView(env, source.project.id, record);
}

function cookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator > 0 && part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return null;
}

/** Null when the signed-in reader can read every one of a guide's `repositories` on GitHub; else the first they cannot, or
 * `another` when one of their names is another repository's now than the project's, `unchecked` when GitSpace does not know
 * which that is. */
async function readerDenied(request: Request, env: Env, projectId: string, repositories: readonly string[], sharePath: string): Promise<SharedGuideDenied | keyof typeof NOT_BY_REPOSITORY | null> {
  const sealed = cookie(request, READER_COOKIE);
  const reader = sealed ? await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).openGitHubReader(sealed) : null;
  const signIn = `/v1${sharePath}/sign-in`;
  const named = { repositories: [...repositories], signIn };
  if (!reader) return { denied: 'sign-in', repository: repositories[0]!, ...named, login: null };
  for (const repository of repositories) {
    try {
      const { id } = await githubRequest(`/repos/${repository}`, { token: reader.token, schema: z.object({ id: z.number().int().positive() }) });
      const whose = await acrossRelease(() => accountObject(env.GITHUB_APP, env.ACCOUNT_ID).sharedRepository({ projectId }, repository, id));
      if (whose !== 'own') return whose === 'another' ? 'another' : 'unchecked';
    } catch (error) {
      if (!(error instanceof GitHubApiError)) throw error;
      // GitHub hides a repository the reader cannot see; a revoked or expired token must sign in again.
      if (error.status === 401) return { denied: 'sign-in', repository, ...named, login: null };
      if (error.status === 403 || error.status === 404) return { denied: 'no-access', repository, ...named, login: reader.login };
      throw error;
    }
  }
  return null;
}

/**
 * The public reader API behind `/shared-guides/<project>/<token>`: the pinned guide, one exhibit's diff, and the start of
 * GitHub sign-in for a private repository's guide. Every answer rechecks the link, so revoking or expiry takes effect at once.
 */
export async function serveGuideShare(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { ...NO_STORE, allow: 'GET' } });
  const match = SHARE_ROUTE.exec(url.pathname);
  if (!match) return new Response('Not found', { status: 404, headers: NO_STORE });
  const projectId = decodeURIComponent(match[1]!);
  const token = match[2]!;
  const authority = accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${projectId}`);
  const record = await authority.getGuideShare(token);
  if (!record) return Response.json({ error: 'This link expired or was revoked' }, { status: 404, headers: NO_STORE });
  const sharePath = `/shared-guides/${match[1]}/${token}`;
  const clientId = record.access === 'github' ? await accountObject(env.GITHUB_APP, env.ACCOUNT_ID).readerClientId() : null;
  if (match[3] === '/sign-in') {
    // The guide's own page says why signing in can't work, or shows a public guide.
    if (clientId === null) return new Response(null, { status: 303, headers: { ...NO_STORE, location: new URL(sharePath, env.ACCOUNT_URL).href } });
    const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.searchParams.set('client_id', clientId);
    authorize.searchParams.set('redirect_uri', new URL('/github/callback', env.ACCOUNT_URL).href);
    authorize.searchParams.set('state', state);
    const headers = new Headers({ ...NO_STORE, location: authorize.href });
    headers.append('set-cookie', `${SIGN_IN_COOKIE}=${state}.${encodeURIComponent(sharePath)}; Max-Age=${SIGN_IN_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`);
    return new Response(null, { status: 303, headers });
  }
  const covered = sharedRepositories(record);
  if (record.access === 'github') {
    if (clientId === null) return Response.json({ error: NO_GITHUB_SIGN_IN }, { status: 503, headers: NO_STORE });
    let denied: SharedGuideDenied | keyof typeof NOT_BY_REPOSITORY | null;
    try { denied = await readerDenied(request, env, projectId, covered, sharePath); }
    catch (error) {
      console.warn(JSON.stringify({ event: 'github_reader_check_failed', message: error instanceof Error ? error.message : String(error) }));
      return Response.json({ error: GITHUB_UNREACHABLE }, { status: 503, headers: NO_STORE });
    }
    if (denied === 'another' || denied === 'unchecked') return Response.json({ error: NOT_BY_REPOSITORY[denied] }, { status: 403, headers: NO_STORE });
    if (denied) return Response.json(denied, { status: denied.denied === 'sign-in' ? 401 : 403, headers: NO_STORE });
  }
  if (match[3] === undefined) return Response.json(record.guide, { headers: NO_STORE });
  const path = url.searchParams.get('path');
  if (!path || !record.guide.sections.some(section => section.exhibits.some(exhibit => exhibit.path === path))) {
    return Response.json({ error: 'This file is not part of the shared guide' }, { status: 404, headers: NO_STORE });
  }
  try {
    const source = await readInspectorContext(env, env.ACCOUNT_ID, record.workspaceId, projectId);
    // Only exhibits of a repository the share covers: a share made before shares recorded every repository covers its first.
    const found = locate(workspaceRepositories(source.workspace), path);
    const repository = found && githubNameOf(source, found.repo);
    if (!repository || !covered.some(name => name.toLowerCase() === repository.toLowerCase())) {
      return Response.json({ error: 'This file\'s repository is not covered by this link. Regenerate the share to include it.' }, { status: 403, headers: NO_STORE });
    }
    const diff = await withGuideCheckout(env, source, guideCommits(source, record.guide),
      checkout => cloudRepositoryDiff(env, env.ACCOUNT_ID, checkout, 'base', path));
    if (!await authority.getGuideShare(token)) return Response.json({ error: 'This link expired or was revoked' }, { status: 404, headers: NO_STORE });
    return Response.json(diff, { headers: NO_STORE });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 502, headers: NO_STORE });
  }
}

/** GitHub's return from a reader's sign-in: the code becomes a sealed reader cookie, and the reader goes back to the guide. */
export async function completeGuideReaderSignIn(request: Request, env: Env, url: URL): Promise<Response> {
  const saved = cookie(request, SIGN_IN_COOKIE) ?? '';
  const separator = saved.indexOf('.');
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  const sharePath = separator > 0 ? decodeURIComponent(saved.slice(separator + 1)) : '';
  if (!state || !code || saved.slice(0, separator) !== state || !SHARE_PAGE.test(sharePath)) {
    return new Response('This sign-in expired. Open the shared link again.', { status: 400, headers: NO_STORE });
  }
  const clientId = await accountObject(env.GITHUB_APP, env.ACCOUNT_ID).readerClientId();
  if (clientId === null) return new Response(NO_GITHUB_SIGN_IN, { status: 503, headers: NO_STORE });
  let reader: { sealed: string; expiresAt: number };
  try {
    reader = await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).sealGitHubReader(clientId, code, new URL('/github/callback', env.ACCOUNT_URL).href);
  } catch (error) {
    return new Response(error instanceof Error ? error.message : String(error), { status: 400, headers: NO_STORE });
  }
  const headers = new Headers({ ...NO_STORE, location: new URL(sharePath, env.ACCOUNT_URL).href });
  headers.append('set-cookie', `${SIGN_IN_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`);
  headers.append('set-cookie', `${READER_COOKIE}=${reader.sealed}; Max-Age=${Math.floor((reader.expiresAt - Date.now()) / 1000)}; Path=/; HttpOnly; Secure; SameSite=Lax`);
  return new Response(null, { status: 303, headers });
}
