// What someone reads of a project they are not in: every procedure that names one, or a workspace of one, refuses them
// before anything runs, and says so for that call alone.
import { env, SELF } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, deviceCapabilitySchema, signDeviceInvite, signRpcRequest } from '@gitspace/protocol';
import { procedureJsonRepresentation } from '@gitspace/protocol/json-representation';
import { gitspaceContract } from '@gitspace/protocol/rpc-contract';
import { parse, stringify } from 'devalue';
import { expect, it } from 'vitest';
import { tenantRootPrivateKey } from './setup.js';
import { actAs } from './principals.js';

async function project(name: string, workspaceId: string) {
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${name}`), index = env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
  const created = await authority.bootstrap({ id: name, name, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await index.put(await authority.setProjectLifecycle(created.revision, 'active'));
  await authority.putWorkspace({ id: workspaceId, projectId: name, kind: 'worktree', name: workspaceId, branch: workspaceId, phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  await index.putWorkspaceLocation(workspaceId, name);
}

/** Theo, a Lead of `projectId` at a browser that may do everything a browser may: what `envelope` answers. */
async function theo(projectId: string) {
  const userId = env.ACCOUNT_ID, vault = env.CREDENTIALS.getByName(userId), key = crypto.getRandomValues(new Uint8Array(32));
  await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
  await env.USER_SETTINGS.getByName(userId).setHandle('bootstrap', 0, env.TENANT_ID);
  const invite = signDeviceInvite({ version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: [...deviceCapabilitySchema.options], canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://api.gitspace.sh' }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Theo', boundAt: Date.now(), signingPrivateKey: key });
  const enrolled = await vault.enrollDevice({ invite, binding });
  if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
  await actAs(binding.deviceId, 'theo', 'member');
  await env.USER_PROJECTS.getByName(userId).putProjectMember({ projectId, principalId: 'theo', roleId: 'lead', joinedVia: 'direct', addedBy: userId });
  return async (envelope: object): Promise<{ status: number; text: string }> => {
    const body = stringify(envelope);
    const signature = signRpcRequest({ deviceId: binding.deviceId, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body), signingPrivateKey: key });
    const answer = await SELF.fetch(new Request(`https://${env.TENANT_ID}.gitspace.sh/rpc`, { method: 'POST', body, headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': userId, 'x-gitspace-device': signature } }));
    return { status: answer.status, text: await answer.text() };
  };
}

/** What someone outside a project may still have answered that names it: an account role decides it for every project of
 * the team, or it is their own list. A new procedure that belongs here is added with why. */
const ANSWERED = [
  'projects.members.join', // an Admin joins a project they are not in
  'people.left.leaveProject', // an Owner or Admin settles what someone left there
  'invites.create', 'bots.create', // an Owner or Admin brings people and bots into any project
  'secrets.account.grant', 'secrets.account.revoke', // an Owner or Admin gives a team secret to any project
  'inference.profile.project', 'inference.assign', // an Owner or Admin chooses any project's models
  'github.install.start', 'github.request.record', // the GitHub App is the team's
  'team.repositories.preview', 'team.repositories.decide', 'team.repositories.confirm', // an Owner or Admin decides which repository a project means
  'audit.list', 'audit.export', // the audit log is the team's
  'deployment.launch', // a release is the team's
  'scripts.approve', 'scripts.decline', 'scripts.edit', 'scripts.requestChanges', 'scripts.revoke', // a team script; one for a project is judged by its scope
  'people.setStar', 'personal.models.set', // their own lists: an entry for what they no longer see still comes off
];

it('refuses every call that names a project, or a workspace of one, to someone who is not in it, but for the few that say why', async () => {
  await project('oven-ops', 'timers');
  await project('storefront', 'window');
  const call = await theo('storefront');
  const answered: string[] = [];
  let asked = 0;
  for (const [path] of gitspaceContract.procedures) {
    const schema = JSON.stringify(procedureJsonRepresentation(path).inputSchema);
    for (const [name, id] of [['projectId', 'oven-ops'], ['spaceId', 'timers'], ['workspaceId', 'timers']] as const) {
      if (!schema.includes(`"${name}"`)) continue;
      // Refused by what it names alone: the rest of the input is never read.
      const { status, text } = await call({ v: 1, path, input: { [name]: id } });
      asked++;
      if (status !== 403 || !text.includes('Project does not belong to this team')) answered.push(path);
    }
  }
  expect(asked).toBeGreaterThan(200);
  expect([...new Set(answered)].toSorted()).toEqual(ANSWERED.toSorted());
}, 120_000);

it('refuses one such call of a batch and answers the others', async () => {
  await project('oven-ops', 'timers');
  await project('storefront', 'window');
  const call = await theo('storefront');
  const view = (id: string, workspaceId: string) => ({ id, v: 1, path: 'workspace.handle.read', input: { workspaceId } });
  const { status, text } = await call({ v: 1, batch: [view('mine', 'window'), view('theirs', 'timers'), view('again', 'window')] });
  expect(status).toBe(200);
  const refused = { _tag: 'server/bad-request', data: { issues: [{ path: ['gitspace/refused', 'NOT_IN_PROJECT'], message: 'Project does not belong to this team' }] } };
  expect(parse(text)).toMatchObject({ v: 1, batch: [
    { id: 'mine', status: 200, response: { status: 'ok', value: { workspaceId: 'window' } } },
    { id: 'theirs', status: 400, response: { status: 'error', error: refused } },
    { id: 'again', status: 200, response: { status: 'ok' } },
  ] });
  // With nothing left to answer, the whole request is refused.
  expect(await call({ v: 1, batch: [view('theirs', 'timers')] })).toMatchObject({ status: 403, text: expect.stringContaining('NOT_IN_PROJECT') });
});
