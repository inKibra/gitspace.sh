import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createDeviceBinding, credentialProtocolBase64, signDeviceInvite, signRpcRequest, type DeviceCapability } from '@gitspace/protocol';
import { parse, stringify } from 'devalue';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { tenantRootPrivateKey } from './setup.js';
import { actAs } from './principals.js';
import { invalidateDeviceAuthority } from '../src/device-authority.js';

const capabilities: DeviceCapability[] = ['rpc.read', 'rpc.write'];
interface Person { deviceId: string; principalId: string; request(envelope: unknown): Request }

/** A new browser of the account: the Owner's, or, with `as`, a person's with that account role. */
async function browser(as?: { name: string; accountRole: 'admin' | 'member' }): Promise<Person> {
  const userId = env.ACCOUNT_ID;
  const vault = env.CREDENTIALS.getByName(userId);
  await vault.bootstrap({ userId, rootPublicKey: env.AUTH_PUBLIC_KEY, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(71)) });
  await env.USER_SETTINGS.getByName(userId).setHandle('bootstrap', 0, env.TENANT_ID);
  const key = crypto.getRandomValues(new Uint8Array(32));
  const invite = signDeviceInvite({ version: 1, userId, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities, canDelegate: false, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, grantTtlMs: null, enrollUrl: 'https://api.gitspace.sh' }, tenantRootPrivateKey);
  const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'Browser', boundAt: Date.now(), signingPrivateKey: key });
  const enrolled = await vault.enrollDevice({ invite, binding });
  if (enrolled.status !== 'ok') throw new Error(enrolled.error.message);
  const request = (envelope: unknown) => {
    const body = stringify(envelope);
    const signature = signRpcRequest({ deviceId: binding.deviceId, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body), signingPrivateKey: key });
    return new Request(`https://${env.TENANT_ID}.gitspace.sh/rpc`, { method: 'POST', body, headers: { 'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': userId, 'x-gitspace-device': signature } });
  };
  if (!as) return { deviceId: binding.deviceId, principalId: userId, request };
  const principalId = `p-${as.name.toLowerCase()}-${crypto.randomUUID()}`;
  await actAs(binding.deviceId, principalId, as.accountRole);
  await runInDurableObject(vault, (_instance, state) => { state.storage.sql.exec('UPDATE principals SET display_name=? WHERE principal_id=?', as.name, principalId); });
  return { deviceId: binding.deviceId, principalId, request };
}
async function project(): Promise<string> {
  const projectId = `project-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name: `Crumb ${projectId}`, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.setProjectLifecycle(created.revision, 'active'));
  return projectId;
}
const join = (projectId: string, person: Person, roleId: string) =>
  env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putProjectMember({ projectId, principalId: person.principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });

const NeedsYou = z.object({
  items: z.array(z.object({ id: z.string(), projectId: z.string(), count: z.number(), automation: z.object({ name: z.string(), runId: z.string(), enabledBy: z.object({ principalId: z.string(), name: z.string() }).nullable() }) })),
  notices: z.array(z.object({ id: z.number(), kind: z.string() })),
});
async function call(person: Person, path: string, input: unknown): Promise<unknown> {
  const text = await (await SELF.fetch(person.request({ v: 1, path, input }))).text();
  const parsed = z.object({ status: z.literal('ok'), value: z.unknown() }).safeParse(parse(text));
  if (!parsed.success) throw new Error(`${path}: ${text}`);
  return parsed.data.value;
}
const needsYou = async (person: Person) => NeedsYou.parse(await call(person, 'needsYou.list', {}));
/** The names of the automations whose rows `person` sees in `projectId`. */
const rowsIn = async (person: Person, projectId: string) => (await needsYou(person)).items.filter(item => item.projectId === projectId).map(item => item.automation.name);

/** Raises a failing automation's row as the automations object does. */
async function failing(projectId: string, name: string, runId: string, enabledBy: string | null): Promise<void> {
  await env.CREDENTIALS.getByName(env.ACCOUNT_ID).raiseAttention({
    kind: 'automation', projectId, subjectKey: `automation:${projectId}:${name}`,
    automation: { automationId: name, name, runId, outcome: `Failed: ${name} broke`, enabledBy },
    audience: { staff: true, leadsOf: projectId, principals: enabledBy === null ? [] : [enabledBy] },
  });
}

describe('Needs you', () => {
  it('reads who a row is for at read time: the Owner, an Admin, the project’s Leads and the enabler; a new Lead sees it and a demoted Admin stops', async () => {
    const projectId = await project();
    const [owner, admin, maya, jules, rina] = await Promise.all([
      browser(), browser({ name: 'Ada', accountRole: 'admin' }), browser({ name: 'Maya', accountRole: 'member' }), browser({ name: 'Jules', accountRole: 'member' }), browser({ name: 'Rina', accountRole: 'member' }),
    ]);
    await Promise.all([join(projectId, maya, 'engineer'), join(projectId, jules, 'lead')]);
    await failing(projectId, 'Nightly triage', 'run-1', rina.principalId);

    expect(await rowsIn(owner, projectId)).toEqual(['Nightly triage']);
    expect(await rowsIn(admin, projectId)).toEqual(['Nightly triage']);
    expect(await rowsIn(jules, projectId)).toEqual(['Nightly triage']);
    // Rina enabled it without being in the project; Maya is in the project but not a Lead.
    expect((await needsYou(rina)).items.find(item => item.projectId === projectId)?.automation).toEqual({ name: 'Nightly triage', runId: 'run-1', enabledBy: { principalId: rina.principalId, name: 'Rina' } });
    expect(await rowsIn(maya, projectId)).toEqual([]);

    await join(projectId, maya, 'lead');
    expect(await rowsIn(maya, projectId)).toEqual(['Nightly triage']);
    await runInDurableObject(env.CREDENTIALS.getByName(env.ACCOUNT_ID), (_instance, state) => { state.storage.sql.exec("UPDATE principals SET account_role='member' WHERE principal_id=?", admin.principalId); });
    invalidateDeviceAuthority();
    expect(await rowsIn(admin, projectId)).toEqual([]);
  });

  it('keeps one row per subject: a second raise updates it, a resolve closes it, and a raise after opens it again', async () => {
    const projectId = await project();
    const owner = await browser();
    await failing(projectId, 'Nightly triage', 'run-1', null);
    await failing(projectId, 'Nightly triage', 'run-2', null);
    const raised = (await needsYou(owner)).items.filter(item => item.projectId === projectId);
    expect(raised.map(item => [item.automation.runId, item.count, item.automation.enabledBy])).toEqual([['run-2', 2, null]]);

    const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
    const subjectKey = `automation:${projectId}:Nightly triage`;
    expect(await vault.resolveAttention({ subjectKey, by: 'automation-run:run-3', resolution: 'finished' })).toBe(true);
    expect(await vault.resolveAttention({ subjectKey, by: 'automation-run:run-4', resolution: 'finished' })).toBe(false);
    expect(await rowsIn(owner, projectId)).toEqual([]);

    await failing(projectId, 'Nightly triage', 'run-5', null);
    const reopened = (await needsYou(owner)).items.filter(item => item.projectId === projectId);
    expect(reopened.map(item => [item.automation.runId, item.count])).toEqual([['run-5', 1]]);
    expect(reopened[0]?.id).toBe(raised[0]?.id);
  });

  it('lists a person’s notices until they clear them, clears only their own, and keeps them on the People list', async () => {
    const [maya, jules] = await Promise.all([browser({ name: 'Maya', accountRole: 'member' }), browser({ name: 'Jules', accountRole: 'member' })]);
    const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
    const workspace = { workspaceId: 'space-slot-holds', name: 'Slot holds', projectId: 'project-crumb' };
    await vault.leaveHandleNotices({ to: [maya.principalId, jules.principalId], actor: env.ACCOUNT_ID, notice: { kind: 'handle.taken-over', workspace } });
    const [mayas] = (await needsYou(maya)).notices;
    const [juless] = (await needsYou(jules)).notices;
    expect([mayas?.kind, juless?.kind]).toEqual(['handle.taken-over', 'handle.taken-over']);

    expect(await call(maya, 'needsYou.clear', { noticeIds: [mayas!.id, juless!.id] })).toEqual({ cleared: 1 });
    expect(await call(maya, 'needsYou.clear', { noticeIds: [mayas!.id] })).toEqual({ cleared: 0 });
    expect((await needsYou(maya)).notices).toEqual([]);
    expect((await needsYou(jules)).notices.map(notice => notice.id)).toEqual([juless!.id]);
    expect(z.array(z.object({ id: z.number() })).parse(await call(maya, 'people.notices', {})).map(notice => notice.id)).toEqual([mayas!.id]);
  });

  it('tells the Owners and Admins, not Members, that a bot is blocked when its sponsor leaves, until one takes it over', async () => {
    const [owner, admin, rina, maya] = await Promise.all([browser(), browser({ name: 'Ada', accountRole: 'admin' }), browser({ name: 'Rina', accountRole: 'admin' }), browser({ name: 'Maya', accountRole: 'member' })]);
    const bot = `bot-${crypto.randomUUID()}`;
    const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
    await vault.createBot({ principalId: bot, name: 'Release bot', handle: `r${crypto.randomUUID().slice(0, 8)}-bot`, description: '', sponsorId: admin.principalId, projects: [], actor: owner.principalId, confirmation: null });
    await call(owner, 'people.remove', { principalId: admin.principalId });
    const Blocked = z.object({ items: z.array(z.object({ kind: z.string() }).loose()) });
    const rows = async (person: Person) => Blocked.parse(await call(person, 'needsYou.list', {})).items.filter(item => item.kind === 'bot');
    expect(await rows(rina)).toEqual([{
      id: expect.any(String), kind: 'bot', since: expect.any(String), updatedAt: expect.any(String), count: 1,
      bot: { principalId: bot, name: 'Release bot', formerSponsor: { principalId: admin.principalId, name: 'Ada' }, reason: 'left', blockedAt: expect.any(String), expiresAt: expect.any(String), stage: 'blocked' },
    }]);
    expect(await rows(owner)).toHaveLength(1);
    expect(await rows(maya)).toEqual([]);
    await call(rina, 'bots.reassign', { principalId: bot, sponsorId: rina.principalId });
    expect(await rows(owner)).toEqual([]);
  });
});
