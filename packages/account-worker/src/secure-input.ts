import { accountObject, browserSessionName } from './account-objects.js';
import type { BrowserUse } from './browser-owners.js';
import { RuntimeSecureInputPageRequestSchema, signRuntimeAccountBrowserAuthorization, type RuntimeAccountBrowserAuthorization, type RuntimeAccountBrowserPlacement, type RuntimeScriptPromptRequest, type RuntimeSecureFillResult, type RuntimeSecureInputField, type RuntimeSecureInputOutcome, type RuntimeSecureInputPageRequest, type RuntimeSecureInputQuestion, type RuntimeSecureInputView } from '@gitspace/protocol-runtime';
import { STEP_UP_HEADER } from '@gitspace/protocol/device-grant';
import { withDeviceAuthority, DEVICE_AUTHORITY_UNAVAILABLE } from './device-authority.js';
import { stepUpConfirmation } from './passkeys.js';
import { runtimeBrowserSigning, type RuntimeBrowserKeyStorage, type RuntimeBrowserSigningEnvironment } from './runtime-browser.js';
import { workspaceHolders, type ActingPerson } from './acting-person.js';
import { acrossRelease } from './release-worker.js';
import { handleRefusal } from './runtime-access.js';
import { recordUses, secretUser } from './secret-delivery.js';
import { serveScriptPrompt } from './script-prompts.js';
import { teamMember } from './turn-starters.js';
import { waitingItemAddressed } from '@gitspace/protocol/account-directory';
import { botSponsors } from '@gitspace/protocol/bots';
import type { WaitingItem } from '@gitspace/protocol-workspace';

/**
 * Secure input on the account's side (docs/APERTURE-DESIGN.md §10.1). The agent's ask_secure_input records a request in
 * the vault (`CredentialVaultDO.secureInputRecord`), bound to the workspace, conversation, question, tab, origin, field
 * and kind, until it expires; its link carries only the request's random id. The page (`serveSecureInput`) shows it to
 * a signed-in GitSpace browser after a passkey step-up, takes the value once, and has the workspace fill it into the tab
 * (`secureFillTab`): your Chrome through its extension, or the cloud browser through its session object, each only
 * while the tab shows the request's origin. The workspace's agent hears provided or declined, never the value.
 * The agent's fill_secret fills a stored secret the same way, with no person asked: the secret's rule on the autofill
 * channel is the consent (`autofillSecret`, TEAMS-DESIGN §7).
 */

/** A request as the vault keeps it: its workspace, conversation and question, the request as its question shows it,
 * and whether a page has used it (`used`: answered once, it takes no other answer). */
export type SecureInputRecord = { id: string; projectId: string; workspaceId: string; conversationId: string; questionId: string; request: RuntimeSecureInputQuestion; state: 'open' | 'used' };
/** A run's prompt request as the vault keeps it (`script-prompts.ts`): its workspace, the prompt as its page shows it,
 * and whether a page has used it. */
export type ScriptPromptInputRecord = { id: string; projectId: string; workspaceId: string; prompt: RuntimeScriptPromptRequest; state: 'open' | 'used' };

/** The longest body the page's API reads: a value of `SECURE_INPUT_VALUE_MAX` characters and its envelope. */
const BODY_MAX_BYTES = 32 * 1024;

function failure(status: number, code: string, message: string): Response {
  return Response.json({ status: 'error', error: { code, message } }, { status, headers: { 'cache-control': 'no-store' } });
}
function success(value: RuntimeSecureInputView | RuntimeSecureInputOutcome): Response {
  return Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'no-store' } });
}

/** The field a request names, as the fill takes it. */
export function secureInputField(request: Pick<RuntimeSecureInputQuestion, 'selector' | 'ref'>): RuntimeSecureInputField | null {
  if (request.selector !== undefined) return { selector: request.selector };
  return request.ref !== undefined ? { ref: request.ref } : null;
}

/** Where one fill goes, as a secure-input request names it: the cloud browser's tab, or a tab of the workspace's group
 * (`groupId`) on the Chrome `pairingId` (named `browser`); the origin it must show; the field; the kind of value; and the
 * id the extension's signed command carries (the request's, or a fill_secret call's own). */
export type SecureFillTarget = Pick<RuntimeSecureInputQuestion, 'source' | 'pairingId' | 'browser' | 'groupId' | 'targetId' | 'origin' | 'selector' | 'ref' | 'kind' | 'requestId'>;

/**
 * The value of secret `name` for browser autofill on `origin` in `projectId`'s `workspaceId` (null: its project space),
 * for the person `actor` the conversation acts as, once it passes the secret's rule on the autofill channel for the
 * origin's host (their roles, holding when the rule says so, a rule that fills it on that site); `used` writes its
 * `secret.use` row naming the origin, never the value, which the caller does once the browser filled it. A turn no
 * person started (an automation's, the project agent's, a machine's) fills nothing; a person's MCP client acts as that
 * person. Throws why not.
 */
export async function autofillSecret(env: Env, input: { actor: ActingPerson; projectId: string; workspaceId: string | null; name: string; origin: string }): Promise<{ value: string; used(): Promise<void> }> {
  const { actor, name } = input;
  if (actor.system) throw new Error(`No person started this turn, so GitSpace fills no secret in it: ${name} is filled only in a turn a person started`);
  const user = await secretUser(env, env.ACCOUNT_ID, { principalId: actor.principalId, projectId: input.projectId, workspaceId: input.workspaceId });
  const delivered = await accountObject(env.PROJECT_SECRETS, env.ACCOUNT_ID).materialize({ projectId: input.projectId, names: [name], workspaceId: input.workspaceId, user, channel: 'autofill', site: new URL(input.origin).host });
  const value = delivered.find((secret) => secret.name === name)?.value;
  if (value === undefined) throw new Error(`No secret ${name} reaches this workspace`);
  return { value, used: () => recordUses(env, env.ACCOUNT_ID, {
    actor: { principalId: actor.principalId, via: actor.via, deviceId: actor.deviceId }, projectId: input.projectId, workspaceId: input.workspaceId, channel: 'autofill', purpose: input.origin,
  }, delivered) };
}

/**
 * The one check a secure-input page passes before it reads or answers a request: the request is signed by a browser
 * device of this account, signed in to GitSpace in that browser, that may write; and opening or answering it carries a
 * passkey step-up (`x-gitspace-step-up`) naming the request, spent once (`CredentialVaultDO.consumeStepUp`). Declining
 * needs no step-up: it reveals and provides nothing. A script prompt's page (`promptView`, `answer`) takes its step-up,
 * when its kind needs one, in `serveScriptPrompt`. Answers the device, the principal it acts as, the page's request
 * and what confirmed it (`stepUpConfirmation`, null for a decline or a prompt's request), or the refusal to send.
 */
export async function secureInputAuthorized(env: Env, request: Request, body: Uint8Array): Promise<{ deviceId: string; principalId: string; page: RuntimeSecureInputPageRequest; confirmedWith: string | null } | Response> {
  const url = new URL(request.url);
  const auth = await withDeviceAuthority(env, (view, now) => view.authorizeRequest({
    header: request.headers.get('x-gitspace-device'), method: 'POST', target: `${url.pathname}${url.search}`, body,
    capabilities: ['rpc.write'], browserOnly: true, accountScope: true,
  }, now));
  if (auth.status === 'error') return Response.json(auth, { status: auth.error.code === 'RPC_FORBIDDEN' ? 403 : auth.error.code === DEVICE_AUTHORITY_UNAVAILABLE ? 503 : 401 });
  const { device: { deviceId }, principalId } = auth.value;
  let raw: unknown = null;
  try { raw = JSON.parse(new TextDecoder().decode(body)); } catch { /* answered below as invalid */ }
  // The issues are not echoed: they could quote the value.
  const parsed = RuntimeSecureInputPageRequestSchema.safeParse(raw);
  if (!parsed.success) return failure(400, 'SECURE_INPUT_INVALID', 'Invalid secure-input request');
  const page = parsed.data;
  if (page.op === 'decline' || page.op === 'promptView' || page.op === 'answer') return { deviceId, principalId, page, confirmedWith: null };
  const stepped = await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).consumeStepUp({
    deviceId, action: { purpose: page.op === 'view' ? 'secure-input.open' : 'secure-input.answer', targets: [page.id] }, proof: request.headers.get(STEP_UP_HEADER),
  });
  if (stepped.status === 'error') return failure(403, stepped.error.code, stepped.error.message);
  return { deviceId, principalId, page, confirmedWith: stepUpConfirmation(stepped.value) };
}

/** What `secureFillTab` reaches: the workspace's cloud browser session, and the relay to your Chromes. */
export type SecureFillEnvironment = RuntimeBrowserSigningEnvironment & {
  RELAY_NAME: string;
  CELL_OBJECT_KEYS?: Env['CELL_OBJECT_KEYS'];
  BROWSER_SESSION?: { getByName(name: string): { secureFill(input: { projectId: string; workspaceId: string; targetId: string; origin: string; field: RuntimeSecureInputField; value: string }): Promise<RuntimeSecureFillResult> } };
  RELAY?: { getByName(name: string): { browserRelayPlacement(projectId: string, pairingId: string | undefined, use: BrowserUse): Promise<RuntimeAccountBrowserPlacement>; browserRelaySecureFill(authorization: RuntimeAccountBrowserAuthorization, value: string): Promise<RuntimeSecureFillResult> } };
};

/**
 * Fills `value` into the field `request` names, on the browser its tab is on: the cloud browser's session object fills
 * it there; for your Chrome the workspace signs a `manage` `secureFill` naming the group, tab, origin, field, kind and
 * request (as the main conversation `conversationId`, whose Chromes are `use`'s), and the relay hands it and the value
 * to the extension. Either fills only while the tab shows the request's origin. The value is not kept.
 */
export async function secureFillTab(input: { storage: RuntimeBrowserKeyStorage; env: SecureFillEnvironment; identity: { projectId: string; workspaceId: string }; conversationId: string; use: BrowserUse; request: SecureFillTarget; value: string }): Promise<RuntimeSecureFillResult> {
  const { env, identity, request } = input;
  const field = secureInputField(request);
  if (!field) return { refused: 'The request names no field' };
  if (request.source === 'cloud') {
    if (!env.BROWSER_SESSION) throw new Error('Browser session unavailable');
    return env.BROWSER_SESSION.getByName(browserSessionName(env, env.ACCOUNT_ID, identity.projectId, identity.workspaceId)).secureFill({ ...identity, targetId: request.targetId, origin: request.origin, field, value: input.value });
  }
  if (!env.RELAY || request.pairingId === null) throw new Error('Account Chrome relay unavailable');
  if (await input.storage.get(`runtime.browser.revoked:${request.groupId}`)) return { refused: `The workspace's group on ${request.browser} has ended` };
  const relay = env.RELAY.getByName(env.RELAY_NAME);
  const placement = await relay.browserRelayPlacement(identity.projectId, request.pairingId, input.use);
  const signer = await runtimeBrowserSigning(input.storage, env, identity);
  const id = crypto.randomUUID(), deadlineAt = new Date(Date.now() + 60_000).toISOString();
  const authorization = await signRuntimeAccountBrowserAuthorization({
    scope: { ...identity, placement, conversationId: input.conversationId, conversationKind: 'main', taskId: id, requestId: id, attemptId: id },
    issuedAt: signer.issuedAt, expiresAt: deadlineAt, dispatch: { version: 1, tool: 'browser_control', deadlineAt, replay: 'unsafe' },
    command: { type: 'manage', action: 'secureFill', groupId: request.groupId, targetId: request.targetId, origin: request.origin, ...field, fillKind: request.kind, secureInputId: request.requestId },
  }, signer.privateKey, signer.authority);
  return relay.browserRelaySecureFill(authorization, input.value);
}

/** Why a request takes no answer, as the page shows it. */
const REFUSED: Record<'unknown' | 'expired' | 'used' | 'closed', { status: number; code: string; message: string }> = {
  unknown: { status: 404, code: 'SECURE_INPUT_UNKNOWN', message: 'This team has no such secure-input request' },
  expired: { status: 410, code: 'SECURE_INPUT_EXPIRED', message: 'This request expired; the agent can ask again' },
  used: { status: 410, code: 'SECURE_INPUT_USED', message: 'This request was already answered' },
  closed: { status: 410, code: 'SECURE_INPUT_CLOSED', message: 'This request is no longer open: it was declined, or its conversation moved on' },
};

/** Why `principalId` may not answer request `record`, or null: it takes someone in its project who may drive the
 * workspace's agent (`handleRefusal`), or whom its question waits on there (`waitingItemAddressed`): the sponsor of a bot
 * holding it and, after a while, the project's Leads; those who assign holders while it is free. Declining is an answer
 * too. */
async function answerRefusal(env: Env, principalId: string, record: SecureInputRecord): Promise<string | null> {
  const member = await teamMember(env, principalId);
  if (member === null) return 'You are not on this team';
  const viewer = { principalId, accountRole: member.accountRole };
  // An Owner leads every project (`requireVisibleWorkspace`).
  const access = viewer.accountRole === 'owner' ? null : await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).projectAccess(viewer, record.projectId);
  if (access?.status === 'refused') return access.reason;
  const refused = await handleRefusal(env, env.ACCOUNT_ID, viewer, record.workspaceId);
  if (refused === null) return null;
  const [holders, people] = await Promise.all([workspaceHolders(env, record.workspaceId), accountObject(env.CREDENTIALS, env.ACCOUNT_ID).teamPeople()]);
  const { purpose, askedAt } = record.request;
  const asked: WaitingItem = { kind: 'secure-input', key: record.questionId, title: purpose, characters: purpose.length, since: askedAt, conversation: { id: record.conversationId, agent: null } };
  return waitingItemAddressed({ principalId, role: access?.role, sponsors: botSponsors(people) }, holders.length === 0 ? {} : { holders }, asked, Date.now()) ? null : refused;
}

/**
 * `POST /api/secure-input` from the secure-input page (`RuntimeSecureInputPageRequestSchema`), signed by a signed-in
 * GitSpace browser of this account on the account's origin, with a passkey step-up to open or answer
 * (`secureInputAuthorized`), by someone who may answer in its workspace (`answerRefusal`). `view` shows the request, with
 * the asks its value can be saved as; `submit` (a typed value, saved in the vault for the origin when `save`, and as the
 * person's own value for an ask of the workspace's project when `saveAs`), `useSaved` (a value saved for that origin and
 * kind) and `decline` answer it, once: a used, expired or closed request takes no answer, and a leaked link alone reads
 * nothing. The turn the answer starts runs as that person. Every answer is audited; no answer, error or log carries the
 * value. A script prompt's request is served by `serveScriptPrompt`.
 */
export async function serveSecureInput(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST' || request.headers.get('origin') !== new URL(env.ACCOUNT_URL).origin) return failure(403, 'ORIGIN_REJECTED', 'Account origin required');
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (!Number.isSafeInteger(declared) || declared > BODY_MAX_BYTES) return failure(413, 'REQUEST_TOO_LARGE', 'Secure-input request exceeds size limit');
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength > BODY_MAX_BYTES) return failure(413, 'REQUEST_TOO_LARGE', 'Secure-input request exceeds size limit');
  const signedIn = await secureInputAuthorized(env, request, body);
  if (signedIn instanceof Response) return signedIn;
  const { page } = signedIn;
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const secrets = accountObject(env.PROJECT_SECRETS, env.ACCOUNT_ID);
  const prompt = await acrossRelease(() => vault.scriptPromptRequest(page.id));
  if (prompt) return serveScriptPrompt(env, request, signedIn, prompt);
  if (page.op === 'promptView' || page.op === 'answer') return failure(400, 'SECURE_INPUT_KIND', 'This request is not a script’s prompt');
  const record = await vault.secureInputRequest(page.id);
  if (!record) return failure(REFUSED.unknown.status, REFUSED.unknown.code, REFUSED.unknown.message);
  const barred = await answerRefusal(env, signedIn.principalId, record);
  if (barred !== null) return failure(403, 'SECURE_INPUT_NOT_YOURS', barred);
  const by = { principalId: signedIn.principalId, via: null, deviceId: signedIn.deviceId };
  const identity = { projectId: record.projectId, workspaceId: record.workspaceId };
  const space = accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${record.workspaceId}`);
  const expired = Date.parse(record.request.expiresAt) <= Date.now();
  const state = record.state === 'used' ? 'used' : expired ? 'expired' : await space.secureInputOpen(identity, record.questionId, record.id) ? 'open' : 'closed';
  const { request: asked } = record;
  /** What the workspace's project asks this person for whose rule (theirs, when they narrowed it) fills it by browser
   * autofill on the request's host: "Save as secret" stores the typed value as one of these. */
  const autofillAsks = async () => (await secrets.listPersonal(signedIn.principalId, [record.projectId])).filter((ask) => {
    const { delivery } = ask.narrowed ?? ask.bound;
    return delivery.kind === 'autofill' && delivery.origins.includes(new URL(asked.origin).host);
  });
  if (page.op === 'view') {
    return success({ id: record.id, state, workspace: asked.workspace, purpose: asked.purpose, origin: asked.origin, kind: asked.kind, source: asked.source, browser: asked.browser, title: asked.title, expiresAt: asked.expiresAt,
      saved: state === 'open' ? await acrossRelease(() => secrets.siteLogins(signedIn.principalId, asked.origin, asked.kind)) : [],
      asks: state === 'open' ? (await autofillAsks()).map((ask) => ({ name: ask.name, description: ask.description })) : [] });
  }
  if (state !== 'open') return failure(REFUSED[state].status, REFUSED[state].code, REFUSED[state].message);
  const audit = { origin: asked.origin, requestId: record.id, deviceId: signedIn.deviceId, principalId: signedIn.principalId, projectId: record.projectId, workspaceId: record.workspaceId, confirmedWith: signedIn.confirmedWith };
  /** Takes the request for this answer, once; the refusal to send when another answer or the expiry came first. */
  const claim = async (): Promise<Response | null> => {
    const claimed = await vault.secureInputClaim(record.id, signedIn.deviceId);
    return 'refused' in claimed ? failure(REFUSED[claimed.refused].status, REFUSED[claimed.refused].code, REFUSED[claimed.refused].message) : null;
  };
  if (page.op === 'decline') {
    const refused = await claim();
    if (refused) return refused;
    const reason = 'The person declined it on the secure-input page';
    await space.secureInputDeclined(identity, record, reason, by);
    await vault.auditSiteCredential({ ...audit, event: 'declined', credentialId: null, detail: null });
    return success({ outcome: 'declined', reason });
  }
  const value = page.op === 'submit' ? page.value : await acrossRelease(() => secrets.openSiteLogin({ owner: signedIn.principalId, credentialId: page.credentialId, origin: asked.origin, kind: asked.kind }));
  if (value === null) return failure(404, 'SECURE_INPUT_SAVED_UNKNOWN', `No value is saved under that id for ${asked.origin}`);
  const saveAs = page.op === 'submit' ? page.saveAs ?? null : null;
  if (saveAs !== null && !(await autofillAsks()).some((ask) => ask.name === saveAs)) return failure(400, 'SECURE_INPUT_SAVE_AS_UNKNOWN', `The project doesn’t ask you for ${saveAs} with browser autofill on ${new URL(asked.origin).host}`);
  const refused = await claim();
  if (refused) return refused;
  const filled = await space.secureInputFill(identity, record, value, by);
  const credentialId = page.op === 'useSaved' ? page.credentialId : null;
  if ('refused' in filled) {
    await vault.auditSiteCredential({ ...audit, event: 'refused', credentialId, detail: filled.refused });
    return success({ outcome: 'declined', reason: filled.refused });
  }
  await vault.auditSiteCredential({ ...audit, event: 'filled', credentialId, detail: null });
  const save = page.op === 'submit' && page.save;
  if (save) {
    const saved = await acrossRelease(() => secrets.saveSiteLogin({ owner: signedIn.principalId, origin: asked.origin, kind: asked.kind, value }));
    await vault.auditSiteCredential({ ...audit, event: 'saved', credentialId: saved, detail: null });
  }
  if (saveAs !== null) {
    await secrets.putPersonal({ owner: signedIn.principalId, projectId: record.projectId, name: saveAs, value });
    await vault.auditSiteCredential({ ...audit, event: 'saved', credentialId: null, detail: `Saved as their own ${saveAs}` });
  }
  return success({ outcome: 'provided', saved: save, savedAs: saveAs });
}
