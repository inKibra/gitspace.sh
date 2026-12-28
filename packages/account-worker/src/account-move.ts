import { createHash } from 'node:crypto';
import { z } from 'zod';
import { hostedServiceSuffix, domainsFromSettings } from '@gitspace/protocol-environment/domains';
import { SIGNED_REQUEST_MAX_AGE_MS } from '@gitspace/protocol';
import { verifyRelayAuthorization } from '@gitspace/protocol/relay';
import { ACCOUNT_MOVE_FILE_HEADER, ACCOUNT_MOVE_FILE_PATH, ACCOUNT_MOVE_PATH, accountMoveTarget, FileMetadataSchema, MoveRequestSchema, type FileMetadata, type MovedObject, type MovedRepository, type MovedWorkspace, type MoveFacts, type MoveRequest, type ObjectMoveStep } from '@gitspace/protocol/account-move';
import { ArtifactsCodeStore } from '@gitspace/runtime-workspace-do';
import { accountObject, personalObjectName, spaceContextNames } from './account-objects.js';
import { workspaceMailboxName } from './account-mail-inbound.js';
import { isAsleep } from './asleep.js';
import { WORKER_VERSION, type BudgetedDurableObject } from './storage-quarantine.js';
import { sendSized, TENANT_OBJECT_PREFIX } from './tenant-store.js';

/**
 * An install's side of moving its account to another install (`packages/deployment/src/move` is the command). It answers
 * only while the install is deployed with the move's operator key, and only what that key signed: the answers hold
 * everything the account has, its vault's key among it. Nothing of a request or an answer is logged, and a refusal says
 * nothing of what was sent.
 *
 * Taking something in needs an install that is asleep, so the account that still works is never written over.
 */

/** Longest request: a page of rows is about 4 million characters, and one row may add 2 MB, doubled by JSON's escapes. */
const REQUEST_BYTES = 32 * 1024 * 1024;
/** Lives as long as fetching or pushing one large repository may take. */
const LEASE_SECONDS = 3600;

class MoveRefusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export async function serveAccountMove(request: Request, env: Env): Promise<Response> {
  try {
    if (!env.ACCOUNT_MOVE_KEY) throw new MoveRefusal(404, 'MOVE_NOT_DEPLOYED', 'This install is not being moved: it is deployed without ACCOUNT_MOVE_KEY.');
    const url = new URL(request.url), file = url.pathname === ACCOUNT_MOVE_FILE_PATH;
    if (!file && (url.pathname !== ACCOUNT_MOVE_PATH || request.method !== 'POST')) throw new MoveRefusal(404, 'NOT_FOUND', 'The move has no such route');
    const declared = Number(request.headers.get('content-length') ?? 0);
    if (!file && declared > REQUEST_BYTES) throw new MoveRefusal(413, 'REQUEST_TOO_LARGE', 'This part of the move is too large');
    const body = file ? null : new Uint8Array(await request.arrayBuffer());
    const verified = verifyRelayAuthorization({
      header: request.headers.get('authorization'), signingPublicKey: env.ACCOUNT_MOVE_KEY, maxSkewMs: SIGNED_REQUEST_MAX_AGE_MS,
      target: accountMoveTarget(request.method, `${url.pathname}${url.search}`, body ? createHash('sha256').update(body).digest('hex') : '-'),
    });
    if (verified.status === 'error') throw new MoveRefusal(401, 'MOVE_UNAUTHORIZED', 'This request is not signed with the operator key of this move');
    if (body === null) return await serveFile(request, env, url.searchParams.get('key') ?? '');
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder().decode(body)); } catch { parsed = null; }
    const asked = MoveRequestSchema.safeParse(parsed);
    if (!asked.success) throw new MoveRefusal(400, 'REQUEST_INVALID', 'This install does not know this request: both installs run the release the command came with');
    const answer = await answered(asked.data, env);
    return new Response(typeof answer === 'string' ? answer : JSON.stringify(answer), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  } catch (error) {
    const refusal = error instanceof MoveRefusal ? error : new MoveRefusal(500, 'MOVE_FAILED', error instanceof Error ? error.message : 'The move failed');
    return Response.json({ error: { code: refusal.code, message: refusal.message } }, { status: refusal.status, headers: { 'cache-control': 'no-store' } });
  }
}

function assertAsleep(env: Env): void {
  if (!isAsleep(env)) throw new MoveRefusal(409, 'INSTALL_AWAKE', 'An account arrives only at an install that is asleep (ACCOUNT_ASLEEP)');
}

async function answered(input: MoveRequest, env: Env): Promise<unknown> {
  switch (input.op) {
    case 'facts': return moveFacts(env);
    case 'objects': return accountObjects(env, input.to);
    case 'object': return objectStep(env, input.binding, input.name, input.step);
    case 'files': {
      const page = await env.DATA.list({ limit: 1000, ...(input.cursor === null ? {} : { cursor: input.cursor }) });
      const files = page.objects.filter(({ key }) => !isReleaseFile(key));
      return { files: files.map(({ key, size }) => ({ key, size })), left: page.objects.length - files.length, cursor: page.truncated ? page.cursor : null };
    }
    case 'fileMetadata': {
      const stored = await env.DATA.head(input.key);
      return stored ? metadataOf(stored) : null;
    }
    case 'repositories': return repositories(env);
    case 'repositoryLease': {
      if (input.scope === 'write') assertAsleep(env);
      const { remote, plaintext, expiresAt } = await new ArtifactsCodeStore(env.ARTIFACTS).credentials(input.name, input.scope, LEASE_SECONDS);
      return { remote, token: plaintext, expiresAt };
    }
    case 'makeRepository': {
      assertAsleep(env);
      await makeRepository(env, input.repository);
      return null;
    }
    case 'workspaces': return workspacesAtWork(env);
    case 'work': return workspace(env, input).moveWork({ projectId: input.projectId, workspaceId: input.workspaceId });
    case 'stopWork': await workspace(env, input).moveStopWork({ projectId: input.projectId, workspaceId: input.workspaceId }); return null;
    case 'save': return workspace(env, input).moveSave({ projectId: input.projectId, workspaceId: input.workspaceId }, input.machineId);
  }
}

function moveFacts(env: Env): MoveFacts {
  return {
    accountId: env.ACCOUNT_ID, handle: env.TENANT_ID, accountUrl: env.ACCOUNT_URL, relayUrl: env.RELAY_URL,
    serviceSuffix: hostedServiceSuffix(domainsFromSettings(env), env.TENANT_ID), bucket: env.STORAGE_BUCKET,
    release: WORKER_VERSION ?? null, asleep: isAsleep(env), cellObjectKeys: env.CELL_OBJECT_KEYS === 'true',
  };
}

// --- Objects ---

/** The classes that move, by binding. Left behind: open cloud browsers, ghosts (memory only), the finished move to
 * encrypted storage, and releases, which an install brings its own of. */
const MOVING_BINDINGS = [
  'RELAY', 'PROJECT_AUTOMATIONS', 'PROJECT_CHATTER', 'SPACE_AUTHORITY', 'SPACE_CONTEXT', 'WORKSPACE_MAILBOX', 'HOSTED_ROUTES', 'PROJECT_AUTHORITY', 'ASSISTANT_THREADS',
  'USER_SETTINGS', 'USER_SKILLS', 'USER_MCP_CONNECTIONS', 'PROJECT_SECRETS', 'MAILBOX_REGISTRY', 'GITHUB_APP', 'FLEET_CATALOG', 'AUDIT_LOG', 'USER_STORAGE', 'USER_PROJECTS', 'ACCOUNT_STATE',
  'CREDENTIALS',
] as const;
type MovingBinding = typeof MOVING_BINDINGS[number];

async function objectStep(env: Env, binding: string, name: string, step: ObjectMoveStep): Promise<string> {
  const moving = MOVING_BINDINGS.find(known => known === binding);
  if (!moving) throw new MoveRefusal(400, 'OBJECT_UNKNOWN', `No object of ${binding} moves`);
  if (step.step === 'begin') assertAsleep(env);
  const namespace: DurableObjectNamespace<BudgetedDurableObject> = env[moving];
  return accountObject(namespace, name).accountMove(JSON.stringify(step));
}

const NamesSchema = z.array(z.array(z.string()));
/** Columns of names in one table of an object, read from its storage alone, so also once the object has stopped. */
async function namesIn(env: Env, binding: MovingBinding, name: string, table: string, columns: string[]): Promise<string[][]> {
  return NamesSchema.parse(JSON.parse(await objectStep(env, binding, name, { step: 'list', table, columns })));
}

/** The account's projects and workspaces, deleted projects included: what is left of one is that it was deleted. */
async function accountPlaces(env: Env): Promise<{ projectIds: string[]; workspaces: MovedWorkspace[] }> {
  const account = env.ACCOUNT_ID;
  const [listed, deleted, placed] = await Promise.all([
    namesIn(env, 'USER_PROJECTS', account, 'user_projects', ['project_id']), namesIn(env, 'USER_PROJECTS', account, 'deleted_projects', ['project_id']),
    namesIn(env, 'USER_PROJECTS', account, 'workspace_projects', ['workspace_id', 'project_id']),
  ]);
  const projectIds = [...new Set([...listed, ...deleted, ...placed.map(([, projectId]) => [projectId ?? ''])].map(([projectId]) => projectId ?? ''))].filter(Boolean);
  const workspaces = new Map(placed.map(([workspaceId = '', projectId = '']) => [workspaceId, { projectId, workspaceId, name: workspaceId }]));
  // A project's own list has its workspaces' names, and any the index was not told of yet.
  for (const projectId of projectIds) {
    for (const [workspaceId = '', name = ''] of await namesIn(env, 'PROJECT_AUTHORITY', `${account}:${projectId}`, 'workspaces', ['workspace_id', 'name'])) workspaces.set(workspaceId, { projectId, workspaceId, name });
  }
  return { projectIds, workspaces: [...workspaces.values()] };
}

/** Every object of the account that moves, in the order they stop: what others call last. */
async function accountObjects(env: Env, to: MoveFacts): Promise<MovedObject[]> {
  const account = env.ACCOUNT_ID, own = moveFacts(env);
  const { projectIds, workspaces } = await accountPlaces(env);
  const principals = (await namesIn(env, 'CREDENTIALS', account, 'principals', ['principal_id'])).map(([principalId = '']) => principalId);
  const people = principals.length > 0 ? principals : [account];
  const hostnames = new Set((await namesIn(env, 'CREDENTIALS', account, 'service_token_urls', ['hostname'])).flat());
  for (const [hostname = ''] of await namesIn(env, 'USER_PROJECTS', account, 'service_sharers', ['hostname'])) hostnames.add(hostname);
  for (const projectId of projectIds) for (const table of ['hosted_pointers', 'hosted_ingress', 'hosted_routes']) {
    for (const [hostname = ''] of await namesIn(env, 'PROJECT_AUTHORITY', `${account}:${projectId}`, table, ['hostname'])) hostnames.add(hostname);
  }
  const objects: MovedObject[] = [];
  const add = (binding: MovingBinding, name: string, as = name) => {
    if (!objects.some(object => object.binding === binding && object.name === name)) objects.push({ binding, name, as });
  };
  add('RELAY', env.RELAY_NAME, to.handle);
  for (const projectId of projectIds) { add('PROJECT_AUTOMATIONS', `${account}:${projectId}`); add('PROJECT_CHATTER', `${account}:${projectId}`); }
  for (const { projectId, workspaceId } of workspaces) {
    add('SPACE_AUTHORITY', `${account}:${workspaceId}`);
    const { old, compact } = spaceContextNames(account, projectId, workspaceId);
    // The one that holds the record, where a context has two names (`space-context-move.ts`): the old one, unless it moved.
    const moved = old !== compact && (await namesIn(env, 'SPACE_CONTEXT', old, '_context_move', ['state'])).some(([state]) => state === 'moved');
    if (moved) add('SPACE_CONTEXT', compact);
    if (!moved || !to.cellObjectKeys) add('SPACE_CONTEXT', old, to.cellObjectKeys ? compact : old);
    add('WORKSPACE_MAILBOX', workspaceMailboxName(account, projectId, workspaceId));
  }
  for (const hostname of hostnames) add('HOSTED_ROUTES', hostname, hostname.endsWith(own.serviceSuffix) ? `${hostname.slice(0, -own.serviceSuffix.length)}${to.serviceSuffix}` : hostname);
  for (const projectId of projectIds) add('PROJECT_AUTHORITY', `${account}:${projectId}`);
  for (const principalId of people) {
    add('ASSISTANT_THREADS', `${account}:assistant-chat:${principalId}`);
    add('USER_SETTINGS', principalId);
    add('USER_SKILLS', personalObjectName(account, principalId));
    add('USER_MCP_CONNECTIONS', principalId);
  }
  add('USER_SETTINGS', account);
  add('USER_SETTINGS', personalObjectName(account, account));
  add('USER_SKILLS', account);
  for (const binding of ['PROJECT_SECRETS', 'MAILBOX_REGISTRY', 'GITHUB_APP', 'FLEET_CATALOG', 'AUDIT_LOG', 'USER_STORAGE', 'USER_PROJECTS'] as const) add(binding, account);
  add('ACCOUNT_STATE', account);
  add('ACCOUNT_STATE', 'account');
  add('CREDENTIALS', account);
  return objects;
}

async function workspacesAtWork(env: Env) {
  const { projectIds, workspaces } = await accountPlaces(env);
  const automations = (await Promise.all(projectIds.map(async projectId => (await namesIn(env, 'PROJECT_AUTOMATIONS', `${env.ACCOUNT_ID}:${projectId}`, 'automation_runs', ['automation_name', 'state']))
    .flatMap(([name = '', state]) => state === 'running' ? [{ projectId, name }] : [])))).flat();
  return { workspaces, automations };
}

function workspace(env: Env, { workspaceId }: { workspaceId: string }) {
  return accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${workspaceId}`);
}

// --- Files ---

/** What an install's own release brings: Worker, frontend and machine files, and the programs machines download. */
function isReleaseFile(key: string): boolean { return key.startsWith('users/'); }

function metadataOf(stored: R2Object): FileMetadata {
  return { size: stored.size, custom: stored.customMetadata ?? {}, contentType: stored.httpMetadata?.contentType ?? null };
}

/** The key a file is stored with (SSE-C; Cell takes and ignores it); none for one that has none. A scope this vault does
 * not know yet is refused, never given a key of its own: the account's other install has the key, and it arrives. */
async function fileKey(env: Env, key: string, { size, custom }: FileMetadata): Promise<{ ssecKey?: ArrayBuffer }> {
  if (!key.startsWith(TENANT_OBJECT_PREFIX) || size === 0) return {};
  const stored = custom.scope === undefined ? null : await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).storedScopeKey(custom.scope);
  if (stored === null) throw new MoveRefusal(409, 'FILE_KEY_MISSING', 'The vault here has no key for this file yet');
  return { ssecKey: new Uint8Array(stored).slice().buffer };
}

async function serveFile(request: Request, env: Env, key: string): Promise<Response> {
  if (!key || isReleaseFile(key)) throw new MoveRefusal(400, 'FILE_INVALID', 'No such file moves');
  if (request.method === 'GET') {
    const found = await env.DATA.head(key);
    const stored = found && await env.DATA.get(key, await fileKey(env, key, metadataOf(found)));
    if (!stored) throw new MoveRefusal(404, 'FILE_MISSING', 'This file is no longer stored');
    return new Response(stored.body, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(stored.size), 'cache-control': 'no-store', [ACCOUNT_MOVE_FILE_HEADER]: Buffer.from(JSON.stringify(metadataOf(stored))).toString('base64url') } });
  }
  if (request.method !== 'PUT') throw new MoveRefusal(405, 'METHOD_NOT_ALLOWED', 'A file is read or stored');
  assertAsleep(env);
  let described: unknown;
  try { described = JSON.parse(Buffer.from(request.headers.get(ACCOUNT_MOVE_FILE_HEADER) ?? '', 'base64url').toString()); } catch { described = null; }
  const metadata = FileMetadataSchema.safeParse(described);
  if (!metadata.success) throw new MoveRefusal(400, 'FILE_INVALID', 'A file comes with its metadata');
  const { size, custom, contentType } = metadata.data, hash = createHash('sha256');
  const options = { ...await fileKey(env, key, metadata.data), customMetadata: custom, ...(contentType === null ? {} : { httpMetadata: { contentType } }) };
  const hashed = (request.body ?? new Blob([]).stream()).pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) { hash.update(chunk); controller.enqueue(chunk); } }));
  // One put whatever its size: a Cell install over Google's storage takes no upload in parts.
  await sendSized(hashed, size, body => env.DATA.put(key, body, options));
  const sha256 = hash.digest('hex');
  if (custom.sha256 !== undefined && custom.sha256 !== `sha256:${sha256}`) {
    await env.DATA.delete(key);
    throw new MoveRefusal(422, 'FILE_DAMAGED', 'The file did not arrive as its digest says');
  }
  return Response.json({ sha256, size });
}

// --- Git repositories ---

async function repositories(env: Env): Promise<MovedRepository[]> {
  const found: MovedRepository[] = [];
  for (let cursor: string | undefined, more = true; more;) {
    const page = await env.ARTIFACTS.list({ limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    found.push(...page.repos.map(({ name, description, defaultBranch, readOnly }) => ({ name, description, defaultBranch, readOnly })));
    cursor = page.cursor;
    more = cursor !== undefined && page.repos.length > 0;
  }
  return found;
}

const ExistsSchema = z.object({ code: z.literal('ALREADY_EXISTS') });
/** With the description it has: GitSpace reads there what a repository without commits waits for. */
async function makeRepository(env: Env, { name, description, defaultBranch }: MovedRepository): Promise<void> {
  try {
    const { token } = await env.ARTIFACTS.create(name, { readOnly: false, setDefaultBranch: defaultBranch, ...(description === null ? {} : { description }) });
    const repository = await env.ARTIFACTS.get(name);
    try { await repository.revokeToken(token); } finally { await repository[Symbol.dispose]?.(); }
  } catch (error) {
    if (!ExistsSchema.safeParse(error).success) throw error;
  }
}
