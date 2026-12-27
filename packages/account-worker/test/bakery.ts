// Projects with a workspace, and people of the team who are in one of them, calling as their browser does.
import { env, SELF } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest } from '@gitspace/protocol';
import { parse, stringify } from 'devalue';
import { tenantRootPrivateKey } from './setup.js';
import { actAs } from './principals.js';

/** A browser of the Member `name`, who has `roleId` in `projectId`: what a call of theirs answers. */
export async function member(projectId: string, roleId: string, name: string) {
  const userId = env.ACCOUNT_ID, vault = env.CREDENTIALS.getByName(userId), principalId = `p-${name}-${crypto.randomUUID()}`;
  await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
  await env.USER_SETTINGS.getByName(userId).setHandle('bootstrap', 0, env.TENANT_ID);
  const key = crypto.getRandomValues(new Uint8Array(32));
  const invite = signDeviceInvite({
    version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: ['rpc.read', 'rpc.write', 'session.prompt', 'operator.decide'], canDelegate: false,
    issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://api.gitspace.sh',
  }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: name, boundAt: Date.now(), signingPrivateKey: key });
  const enrolled = await vault.enrollDevice({ invite, binding });
  if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
  await actAs(binding.deviceId, principalId, 'member');
  await env.USER_PROJECTS.getByName(userId).putProjectMember({ projectId, principalId, roleId, joinedVia: 'direct', addedBy: userId });
  const call = async (path: string, input: unknown): Promise<unknown> => {
    const body = stringify({ v: 1, path, input });
    const signature = signRpcRequest({ deviceId: binding.deviceId, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body), signingPrivateKey: key });
    const headers = { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': userId, 'x-gitspace-device': signature };
    const answer = await SELF.fetch(new Request(`https://${env.TENANT_ID}.gitspace.sh/rpc`, { method: 'POST', body, headers })), text = await answer.text();
    // A call refused before its procedure runs is answered as JSON; a procedure's answers come as devalue.
    return answer.headers.get('content-type')?.includes('devalue') ? parse(text) : { ...JSON.parse(text), status: 'error', http: answer.status };
  };
  /** What an address of the account answers their signed GET. */
  const visit = async (path: string) => {
    const signature = signRpcRequest({ deviceId: binding.deviceId, method: 'GET', path, body: new Uint8Array(), signingPrivateKey: key });
    const answer = await SELF.fetch(new Request(`https://${env.TENANT_ID}.gitspace.sh${path}`, { headers: { 'x-gitspace-user': userId, 'x-gitspace-device': signature } }));
    return { status: answer.status, body: await answer.json() };
  };
  return Object.assign(call, { visit, principalId });
}

/** A project with one workspace, Ovens. */
export async function bakery() {
  const projectId = `project-${crypto.randomUUID()}`, spaceId = `space-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`), index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
  const created = await authority.bootstrap({ id: projectId, name: `Riverbend ${projectId}`, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await index.put(await authority.setProjectLifecycle(created.revision, 'active'));
  await authority.putWorkspace({ id: spaceId, projectId, kind: 'worktree', name: 'Ovens', branch: 'ovens', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  await index.putWorkspaceLocation(spaceId, projectId);
  return { projectId, spaceId };
}
