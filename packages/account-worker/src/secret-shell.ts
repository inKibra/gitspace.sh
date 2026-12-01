import { SECRET_SHELL_FEATURE } from '@gitspace/protocol/deployment';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { RPC_DEVICE_HEADER, STEP_UP_HEADER } from '@gitspace/protocol/device-grant';
import { SECRET_SHELL_API_PATH, SecretShellRequestSchema, secretShellStepUp, type SecretShellAnswer } from '@gitspace/protocol/secret-shell';
import { accountObject } from './account-objects.js';
import { DEVICE_AUTHORITY_UNAVAILABLE, withDeviceAuthority } from './device-authority.js';
import { stepUpConfirmation } from './passkeys.js';
import type { SecretShell } from './project-secrets.js';
import { acrossRelease } from './release-worker.js';
import { secretUser } from './secret-delivery.js';

/**
 * The cleared shell's API (`SECRET_SHELL_API_PATH`, TEAMS-DESIGN §12), from a workspace's Environment panel in a
 * signed-in GitSpace browser of this account; an MCP or API client is refused (`browserOnly`). `open` needs a
 * `secret.shell.open` step-up naming the workspace, the minutes and the secrets (`secretShellStepUp`), a person of the
 * team who holds the workspace, a machine of the workspace that takes cleared shells (`SECRET_SHELL_FEATURE`), and each
 * secret's rule giving them a shell that long (`ProjectSecretsDO.openShells`). `drop` closes one of their own. Each
 * shell opened or closed writes a `secret.shell.open` or `secret.shell.drop` row; values never pass through here.
 */

const BODY_MAX_BYTES = 4 * 1024;

function failure(status: number, code: string, message: string): Response {
  return Response.json({ status: 'error', error: { code, message } }, { status, headers: { 'cache-control': 'no-store' } });
}

export async function serveSecretShell(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST' || request.headers.get('origin') !== new URL(env.ACCOUNT_URL).origin) return failure(403, 'ORIGIN_REJECTED', 'Account origin required');
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength > BODY_MAX_BYTES) return failure(413, 'REQUEST_TOO_LARGE', 'Cleared shell request exceeds size limit');
  const url = new URL(request.url);
  const auth = await withDeviceAuthority(env, (view, now) => view.authorizeRequest({
    header: request.headers.get(RPC_DEVICE_HEADER), method: 'POST', target: `${url.pathname}${url.search}`, body,
    capabilities: ['rpc.write'], browserOnly: true, accountScope: true,
  }, now));
  if (auth.status === 'error') return failure(auth.error.code === 'RPC_FORBIDDEN' ? 403 : auth.error.code === DEVICE_AUTHORITY_UNAVAILABLE ? 503 : 401, auth.error.code, auth.error.message);
  const { device: { deviceId }, principalId, accountRole } = auth.value;
  let raw: unknown = null;
  try { raw = JSON.parse(new TextDecoder().decode(body)); } catch { /* answered below as invalid */ }
  const parsed = SecretShellRequestSchema.safeParse(raw);
  if (!parsed.success) return failure(400, 'SECRET_SHELL_INVALID', `Invalid ${SECRET_SHELL_API_PATH} request`);
  const page = parsed.data;
  const located = await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).locateWorkspace(page.workspaceId, { principalId, accountRole });
  if (located !== page.projectId) return failure(404, 'WORKSPACE_NOT_FOUND', 'That workspace isn’t in a project of yours');
  const place = page.workspaceId === page.projectId ? null : page.workspaceId;
  const secrets = accountObject(env.PROJECT_SECRETS, env.ACCOUNT_ID);
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  if (page.op === 'drop') {
    const dropped = await acrossRelease(async () => secrets.dropShell({ workspaceId: page.workspaceId, principalId, id: page.id }));
    if (dropped === null) return failure(404, 'SECRET_SHELL_NOT_OPEN', 'You have no such cleared shell open here');
    await auditClosed(env, [dropped], deviceId, 'drop');
    return answer({ dropped: true });
  }
  const user = await secretUser(env, env.ACCOUNT_ID, { principalId, projectId: page.projectId, workspaceId: place });
  // Bots are never people of the team: they have no passkey.
  if (user.actor.accountRole === null) return failure(403, 'SECRET_SHELL_REFUSED', 'Only a person on this team opens a cleared shell, with their passkey');
  const attachments = (await accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${page.workspaceId}`).runtimeAttachmentRecords({ projectId: page.projectId, workspaceId: page.workspaceId }))
    .filter((attachment) => attachment.state !== 'detached');
  if (attachments.length === 0) return failure(409, 'SECRET_SHELL_NO_MACHINE', 'No machine is attached to this workspace, and a cleared shell’s commands run on one: attach a machine, then open the shell');
  if (!attachments.some((attachment) => attachment.capabilities.includes(SECRET_SHELL_FEATURE))) {
    return failure(409, 'SECRET_SHELL_MACHINE_OUTDATED', 'This workspace’s machine runs a GitSpace release that can’t take a cleared shell: update it, then open the shell');
  }
  const stepped = await vault.consumeStepUp({ deviceId, action: secretShellStepUp(page), proof: request.headers.get(STEP_UP_HEADER) });
  if (stepped.status === 'error') return failure(403, stepped.error.code, stepped.error.message);
  const confirmedWith = stepUpConfirmation(stepped.value);
  let opened: SecretShell[];
  try {
    opened = await acrossRelease(async () => secrets.openShells({ projectId: page.projectId, workspaceId: page.workspaceId, names: page.names, minutes: page.minutes, user: { ...user, actor: { ...user.actor, device: 'browser' } }, confirmedWith }));
  } catch (error) {
    return failure(403, 'SECRET_SHELL_REFUSED', error instanceof Error ? error.message : String(error));
  }
  for (const shell of opened) {
    await vault.appendAccountAudit({
      actor: principalId, via: null, viaDevice: deviceId, action: 'secret.shell.open', subject: null, projectId: page.projectId, workspaceId: place, confirmedWith,
      detail: { name: shell.name, scope: shell.scope, minutes: String(page.minutes) },
    });
  }
  return answer({ opened: opened.map((shell) => shell.id) });
}

function answer(value: SecretShellAnswer): Response {
  return Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'no-store' } });
}

/** A `secret.shell.drop` row per shell closed: as its person (on `deviceId`) when they dropped it (`drop`), as GitSpace
 * naming them when they let go of its workspace (`let-go`). Best effort (Q-A6): a row that cannot be written is logged. */
async function auditClosed(env: Env, closed: readonly SecretShell[], deviceId: string | null, reason: 'drop' | 'let-go'): Promise<void> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  for (const shell of closed) {
    try {
      await vault.appendAccountAudit({
        actor: reason === 'drop' ? shell.principalId : SYSTEM_ACTOR, via: null, viaDevice: deviceId, action: 'secret.shell.drop', subject: reason === 'drop' ? null : shell.principalId,
        projectId: shell.projectId, workspaceId: shell.workspaceId === shell.projectId ? null : shell.workspaceId,
        detail: { name: shell.name, scope: shell.scope, reason },
      });
    } catch (error) {
      console.error(JSON.stringify({ event: 'audit_append_failed', action: 'secret.shell.drop', name: shell.name, message: error instanceof Error ? error.message : String(error) }));
    }
  }
}

/** Letting go of a workspace closes its person's cleared shells there (`workspaceId` null: everywhere, as when they
 * leave the team), each with a `secret.shell.drop` row naming them. A failure is logged: each pull still checks its
 * person holds the workspace (`ProjectSecretsDO.shellValues`). */
export async function closeShellsOnLetGo(env: Env, released: readonly { principalId: string; workspaceId: string | null }[]): Promise<void> {
  const secrets = accountObject(env.PROJECT_SECRETS, env.ACCOUNT_ID);
  for (const handle of released) {
    try {
      const closed = await acrossRelease(async () => secrets.closeShells(handle));
      await auditClosed(env, closed, null, 'let-go');
    } catch (error) {
      console.error(JSON.stringify({ event: 'secret_shells_close_failed', principalId: handle.principalId, workspaceId: handle.workspaceId, message: error instanceof Error ? error.message : String(error) }));
    }
  }
}
