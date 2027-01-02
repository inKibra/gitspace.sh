// Somebody leaves the team or a project (src/leaving.ts): what was theirs ends, what only a person can decide is listed,
// and a step that failed is finished later. And what an Owner does about a lost passkey or device.
import { ed25519 } from '@noble/curves/ed25519.js';
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import {
  BROWSER_GRANT_CAPABILITIES, createDeviceBinding, credentialProtocolBase64, encodeDeviceInviteToken, signDeviceInvite, type DeviceInvite, type SignedDeviceInvite,
} from '@gitspace/protocol';
import type { McpHttpTransport } from '@gitspace/protocol/mcp-contract';
import { SIGN_IN_LINK_TTL_MS, type LeftBehind } from '@gitspace/protocol/people-contract';
import { DEFAULT_PROJECT_ROLES } from '@gitspace/protocol/teams';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { softwareAuthenticator } from '../../protocol/test/software-authenticator.js';
import { principalObject } from '../src/account-objects.js';
import { CredentialVaultDO } from '../src/application.js';
import { HostedRouteRegistryDO } from '../src/hosted-route-registry.js';
import { leaveProject, leaveTeam } from '../src/leaving.js';
import { mcpOAuthGranted } from '../src/mcp-oauth.js';
import { ProjectAuthorityDO, UserProjectIndexDO } from '../src/project-authority.js';
import { automationValue, ProjectAutomationsDO } from '../src/project-automations.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import { personalSkills } from '../src/user-skills.js';
import { delegatedClient } from './fixtures/delegated-client.js';
import { answerSchema, auditOutbox, browser, enrollPasskey, vault, type TestBrowser } from './fixtures/passkeys.js';
import { call, value } from './fixtures/rpc-call.js';
import { listComputers } from './machines.js';
import { actAs } from './principals.js';

afterEach(() => vi.restoreAllMocks());

type Caller = TestBrowser & { principalId: string };
const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
const relay = () => env.RELAY.getByName(env.RELAY_NAME);

/** The Owner's browser, or that of a new person `name` with `accountRole`. */
async function caller(accountRole: 'owner' | 'admin' | 'member', name = ''): Promise<Caller> {
  const from = await browser();
  await env.USER_SETTINGS.getByName(env.ACCOUNT_ID).setHandle('bootstrap', 0, env.TENANT_ID);
  if (accountRole === 'owner') return { ...from, principalId: env.ACCOUNT_ID };
  const principalId = `p-${name.toLowerCase()}-${crypto.randomUUID()}`;
  await actAs(from.deviceId, principalId, accountRole);
  await vault().setPersonName(principalId, name);
  return { ...from, principalId };
}

const Left = z.custom<LeftBehind[]>((entries) => Array.isArray(entries));
/** What `principalId` left, as `from` reads it; undefined when they are not on the list. */
async function leftBy(from: TestBrowser, principalId: string): Promise<LeftBehind | undefined> {
  return Left.parse(await value(from, 'people.left.list')).find((entry) => entry.principalId === principalId);
}

/** An active project with a workspace named `workspace`. */
async function project(name: string, workspace: string): Promise<{ projectId: string; workspaceId: string }> {
  const projectId = `project-${crypto.randomUUID()}`, workspaceId = `space-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await index().put(await authority.setProjectLifecycle(created.revision, 'active'));
  await authority.putWorkspace({ id: workspaceId, projectId, kind: 'worktree', name: workspace, branch: workspace, phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  await index().putWorkspaceLocation(workspaceId, projectId);
  return { projectId, workspaceId };
}
const join = (projectId: string, principalId: string, roleId: string) => index().putProjectMember({ projectId, principalId, roleId, joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
const automations = (projectId: string) => env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${projectId}`);
/** Turns an automation on in `person`'s name. */
const enable = async (projectId: string, name: string, person: Caller, called: string) => automationValue(await automations(projectId).create({
  projectId, by: { principalId: person.principalId, name: called },
  draft: { name, trigger: { kind: 'schedule', cron: '0 6 * * *' }, conditions: [], action: { kind: 'messageProjectAgent', instruction: 'Check the ovens.' }, enabled: true },
}));
const audited = async (action: string) => (await auditOutbox()).filter((row) => row.action === action);

const token = () => credentialProtocolBase64.encode(crypto.getRandomValues(new Uint8Array(32))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
/** A link to a file and one to a Review Guide, made by `principalId`. */
async function shareLinks(place: { projectId: string; workspaceId: string }, principalId: string) {
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${place.projectId}`);
  const at = new Date().toISOString(), commit = 'a'.repeat(40);
  const file = await authority.createArtifactShare({ token: token(), scopeId: 'scope', workspaceId: place.workspaceId, path: 'menu.pdf', hash: `sha256:${'0'.repeat(64)}`, size: 1, mediaType: null, createdAt: at, expiresAt: null, revokedAt: null }, principalId);
  const guide = await authority.createGuideShare({ token: token(), workspaceId: place.workspaceId, access: 'public', guideRevision: 1, createdAt: at, expiresAt: null, guide: { repository: 'riverbend/storefront', title: 'Summer menu', baseRef: 'main', baseCommit: commit, headCommit: commit, sections: [], sharedAt: at } }, principalId);
  return { live: async () => [await authority.getArtifactShare(file.token) !== null, await authority.getGuideShare(guide.token) !== null] };
}
/** A Chrome `owner` paired, a tab of it shared before shares named their maker, and a capture `owner` shared. */
async function chrome(place: { projectId: string; workspaceId: string }, owner: string) {
  const pairingId = crypto.randomUUID(), shareId = crypto.randomUUID(), captureShareId = crypto.randomUUID();
  await runInDurableObject(relay(), async (_instance, state) => {
    const trust = { algorithm: 'Ed25519', accountId: env.ACCOUNT_ID, publicKey: 'a'.repeat(43) };
    await state.storage.put('browser.relay.pairings', { pairings: [{ pairingId, generation: 1, state: 'confirmed', code: null, expiresAt: null, publicKey: 'b'.repeat(43), trust, name: 'Kitchen Chrome', note: '', ownerPrincipal: owner }] });
    const shared = { secret: token(), pairingId, comment: false, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(), endedAt: null, endReason: null };
    await state.storage.put(`browser.relay.share:${shareId}`, { ...shared, shareId, targetId: 'tab', workspace: { ...place, groupId: crypto.randomUUID() }, page: { url: 'https://shop.example/', title: 'Shop' }, viewport: null });
    await state.storage.put(`browser.relay.capture-share:${captureShareId}`, { ...shared, pairingId: null, sharedBy: owner, captureShareId, captureId: crypto.randomUUID(), workspace: place, name: 'Order a loaf', page: { url: 'https://shop.example/', title: 'Shop' }, durationMs: 0 });
  });
  const Ended = z.object({ endedAt: z.string().nullable() });
  return {
    pairingId,
    ended: () => runInDurableObject(relay(), async (_instance, state) => [
      Ended.parse(await state.storage.get(`browser.relay.share:${shareId}`)).endedAt !== null, Ended.parse(await state.storage.get(`browser.relay.capture-share:${captureShareId}`)).endedAt !== null,
    ]),
    paired: async () => (await relay().browserRelayPairingsOf(owner)).length,
  };
}

describe('leaving the team', () => {
  it('ends what was theirs, pauses their automations, stops the turns only they were driving, and lists what is left', async () => {
    const [owner, maya, theo] = [await caller('owner'), await caller('admin', 'Maya'), await caller('member', 'Theo')];
    const storefront = await project('Storefront', 'summer-menu');
    const shared = await project('Oven Ops', 'night-shift');
    await join(storefront.projectId, theo.principalId, DEFAULT_PROJECT_ROLES.lead.id);
    for (const person of [theo, maya]) await join(shared.projectId, person.principalId, DEFAULT_PROJECT_ROLES.lead.id);
    const digest = await enable(storefront.projectId, 'Morning digest', theo, 'Theo');
    const kept = await enable(storefront.projectId, 'Stock check', maya, 'Maya');
    await index().claimHandle({ workspaceId: storefront.workspaceId, principalId: theo.principalId, via: 'claim' });
    await index().claimHandle({ workspaceId: shared.workspaceId, principalId: theo.principalId, via: 'claim' });
    await index().assignHandle({ workspaceId: shared.workspaceId, principalId: maya.principalId, by: env.ACCOUNT_ID });
    const links = await shareLinks(storefront, theo.principalId), others = await shareLinks(storefront, maya.principalId);
    await index().recordSharer({ hostname: 'web--menu', workspaceId: storefront.workspaceId, projectId: storefront.projectId, principalId: theo.principalId });
    const service = vi.spyOn(HostedRouteRegistryDO.prototype, 'endSharesOf').mockResolvedValue(undefined);
    const theirs = await chrome(storefront, theo.principalId);
    const plugins = principalObject(env.USER_MCP_CONNECTIONS, theo.principalId);
    await plugins.create(theo.principalId, 'personal', { id: 'recipes', label: 'Recipes', enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: 'https://recipes.example/mcp', headers: [] }, timeoutMs: 5_000 });
    await vault().putMcpOAuth('recipes', '{}');
    await listComputers(['theo-laptop'], theo.principalId);
    const [skill] = await personalSkills(env, env.ACCOUNT_ID, theo.principalId).list();
    if (!skill) throw new Error('GitSpace ships skills');
    await personalSkills(env, env.ACCOUNT_ID, theo.principalId).update({ id: skill.id, expectedRevision: skill.revision, enabled: true, scope: 'all', exceptions: [], assignments: [] });
    const stop = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeStopTurns').mockResolvedValue(true);

    await value(owner, 'people.remove', { principalId: theo.principalId });

    // The workspace Maya drives too keeps working.
    expect(stop.mock.calls).toEqual([[storefront]]);
    expect((await automations(storefront.projectId).list(storefront.projectId)).automations.map((entry) => [entry.name, entry.enabled, entry.nextRunAt === null, entry.pausedFor?.name])).toEqual([
      ['Morning digest', false, true, 'Theo'], ['Stock check', true, false, undefined],
    ]);
    expect(await links.live()).toEqual([false, false]);
    expect(await others.live()).toEqual([true, true]);
    expect(service).toHaveBeenCalledExactlyOnceWith(env.ACCOUNT_ID, storefront.workspaceId, theo.principalId);
    expect(await theirs.ended()).toEqual([true, true]);
    expect(await theirs.paired()).toBe(0);
    expect(await vault().mcpSignedIn(['recipes'])).toEqual([]);
    expect((await audited('automation.pause')).map((row) => [row.actor, row.subject, row.detail.automation])).toEqual([[env.ACCOUNT_ID, theo.principalId, 'Morning digest']]);
    expect((await audited('handle.release')).map((row) => row.detail.workspace).toSorted()).toEqual(['night-shift', 'summer-menu']);

    // The workspace's name comes with the project's own report to the directory.
    await vi.waitFor(async () => expect((await leftBy(owner, theo.principalId))?.workspaces).toEqual([{ projectId: storefront.projectId, project: 'Storefront', workspaceId: storefront.workspaceId, name: 'summer-menu' }]));
    const left = await leftBy(owner, theo.principalId);
    expect(left).toMatchObject({
      name: 'Theo', by: { principalId: env.ACCOUNT_ID }, organization: null, unfinished: [],
      machines: [{ machineId: 'theo-laptop', label: 'theo-laptop' }],
      automations: [{ projectId: storefront.projectId, project: 'Storefront', automationId: digest.id, revision: 1, name: 'Morning digest', when: 'Every day at 06:00 UTC', does: 'Messages the project agent' }],
      withoutLead: [{ projectId: storefront.projectId, project: 'Storefront' }],
      stored: { scripts: [], skills: [skill.name], secrets: [] },
    });
    const done = new Map(left?.done.map((step) => [step.what, step.names]));
    expect([...done.keys()]).toEqual(['signed-out', 'automations', 'agents', 'handles', 'shares', 'plugins', 'chromes']);
    expect(done.get('shares')?.toSorted()).toEqual(['Order a loaf', 'Shop', 'Summer menu', 'menu.pdf', 'web--menu']);
    expect([done.get('agents'), done.get('plugins'), done.get('chromes')]).toEqual([['summer-menu'], ['Recipes'], ['Kitchen Chrome']]);

    // An Admin reads what is in the projects they are in, and the names of what no project holds.
    const read = await leftBy(maya, theo.principalId);
    expect(read).toMatchObject({ machines: [{ machineId: 'theo-laptop' }], automations: [], workspaces: [], withoutLead: [], stored: { skills: [skill.name] } });
    expect(JSON.stringify(read)).not.toMatch(/Morning digest|summer-menu|menu\.pdf/u);
    expect((await call(maya, 'people.left.leaveProject', { principalId: theo.principalId, projectId: storefront.projectId })).ok).toBe(false);
    await value(maya, 'people.left.leaveWorkspaces', { principalId: theo.principalId });
    expect((await leftBy(owner, theo.principalId))?.workspaces).toHaveLength(1);

    // What is decided is gone from the list: a kept automation runs in the name of whoever kept it.
    expect((await call(owner, 'automations.settlePaused', { projectId: storefront.projectId, automationId: digest.id, revision: 2, keep: true })).ok).toBe(false);
    expect((await call(owner, 'automations.settlePaused', { projectId: storefront.projectId, automationId: kept.id, revision: 1, keep: true })).ok).toBe(false);
    expect(await value(owner, 'automations.settlePaused', { projectId: storefront.projectId, automationId: digest.id, revision: 1, keep: true })).toMatchObject({ enabled: true, enabledBy: { principalId: env.ACCOUNT_ID } });
    await value(owner, 'people.left.leaveWorkspaces', { principalId: theo.principalId });
    await value(owner, 'people.left.leaveProject', { principalId: theo.principalId, projectId: storefront.projectId });
    expect(await leftBy(owner, theo.principalId)).toMatchObject({ automations: [], workspaces: [], withoutLead: [], machines: [{ machineId: 'theo-laptop' }] });
  });

  it('is read and settled by Owners and Admins alone', async () => {
    await caller('owner');
    const sam = await caller('member', 'Sam');
    for (const [path, input] of [['people.left.list', {}], ['people.left.leaveWorkspaces', { principalId: 'p-theo' }], ['people.left.leaveProject', { principalId: 'p-theo', projectId: 'storefront' }], ['people.left.deleteStored', { principalId: 'p-theo' }]] as const) {
      expect((await call(sam, path, input)).text, path).toContain('Your team role (Member) can\'t manage the team');
    }
  });

  it('lets the running turns finish when asked to', async () => {
    const [owner, theo] = [await caller('owner'), await caller('member', 'Theo')];
    const place = await project('Storefront', 'summer-menu');
    await join(place.projectId, theo.principalId, 'engineer');
    await index().claimHandle({ workspaceId: place.workspaceId, principalId: theo.principalId, via: 'claim' });
    const stop = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeStopTurns').mockResolvedValue(true);
    await value(owner, 'people.remove', { principalId: theo.principalId, stopAgents: false });
    expect(stop).not.toHaveBeenCalled();
    expect(await leftBy(owner, theo.principalId)).toMatchObject({ unfinished: [] });
  });

  it('finishes a failed step from the vault’s alarm, with nobody looking, and records it once', async () => {
    const [owner, theo] = [await caller('owner'), await caller('member', 'Theo')];
    const place = await project('Storefront', 'summer-menu');
    await enable(place.projectId, 'Morning digest', theo, 'Theo');
    const pause = vi.spyOn(ProjectAutomationsDO.prototype, 'pauseEnabledBy').mockRejectedValueOnce(new Error('unreachable'));
    await value(owner, 'people.remove', { principalId: theo.principalId });
    pause.mockRestore();
    const unfinished = async () => (await vault().teamLeavings()).find((leaving) => leaving.principalId === theo.principalId)?.unfinished;
    expect(await unfinished()).toEqual(['automations']);
    expect((await automations(place.projectId).list(place.projectId)).automations[0]?.enabled).toBe(true);

    await runInDurableObject(vault(), async (_instance, state) => {
      state.storage.sql.exec('UPDATE team_leavings SET retry_at = 1');
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(vault())).toBe(true);
    await vi.waitFor(async () => expect(await unfinished()).toEqual([]));
    expect((await automations(place.projectId).list(place.projectId)).automations[0]).toMatchObject({ enabled: false, pausedFor: { name: 'Theo' } });
    await value(owner, 'people.list');
    expect(await audited('automation.pause')).toHaveLength(1);
  });

  it('tries less and less often, then leaves the step to whoever reads the people', async () => {
    const [owner, theo] = [await caller('owner'), await caller('member', 'Theo')];
    const failing = vi.spyOn(HostedRouteRegistryDO.prototype, 'endSharesOf').mockRejectedValue(new Error('unreachable'));
    await index().recordSharer({ hostname: 'web--menu', workspaceId: 'space-menu', projectId: 'storefront', principalId: theo.principalId });
    await value(owner, 'people.remove', { principalId: theo.principalId });
    const retryAt = () => runInDurableObject(vault(), (_instance, state) => state.storage.sql.exec<{ retry_at: number | null }>('SELECT retry_at FROM team_leavings').one().retry_at);
    const waits: number[] = [];
    for (let at = await retryAt(); at !== null; at = await retryAt()) {
      waits.push(at - Date.now());
      await value(owner, 'people.list');
    }
    expect(waits.length).toBeGreaterThan(3);
    expect(waits).toEqual(waits.toSorted((a, b) => a - b));
    expect(await leftBy(owner, theo.principalId)).toMatchObject({ unfinished: ['shares'] });
    failing.mockResolvedValue(undefined);
    expect(await leftBy(owner, theo.principalId)).toMatchObject({ unfinished: [] });
  });

  it('removes somebody who left their organization on GitHub as GitSpace, but never an Owner', async () => {
    const [owner, theo] = [await caller('owner'), await caller('member', 'Theo')];
    const left = (principalId: string) => leaveTeam(env, { principalId, actor: null, organization: 'crumb-and-co', stopAgents: true, handBotsTo: {} });
    expect(await left(owner.principalId)).toMatchObject({ status: 'error', error: { code: 'OWNER_STAYS' } });
    expect(await left(theo.principalId)).toMatchObject({ status: 'ok', value: { revokedDevices: 1 } });
    expect((await audited('github.leave')).map((row) => [row.actor, row.subject, row.detail.organization])).toEqual([['system', theo.principalId, 'crumb-and-co']]);
    expect(await audited('person.remove')).toEqual([]);
    expect(await leftBy(owner, theo.principalId)).toMatchObject({ by: null, organization: 'crumb-and-co' });
  });

  it('forgets somebody who came back, and ends nothing of theirs any more', async () => {
    const [owner, theo] = [await caller('owner'), await caller('member', 'Theo')];
    const failing = vi.spyOn(HostedRouteRegistryDO.prototype, 'endSharesOf').mockRejectedValue(new Error('unreachable'));
    await index().recordSharer({ hostname: 'web--menu', workspaceId: 'space-menu', projectId: 'storefront', principalId: theo.principalId });
    await value(owner, 'people.remove', { principalId: theo.principalId });
    expect(await leftBy(owner, theo.principalId)).toMatchObject({ unfinished: ['shares'] });
    failing.mockClear();
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec("UPDATE principals SET status = 'active' WHERE principal_id = ?", theo.principalId); });
    expect(await leftBy(owner, theo.principalId)).toBeUndefined();
    expect(await vault().claimLeavings()).toEqual({ recorded: [], unfinished: [] });
  });

  it('deletes what they stored for good, never that of somebody on the team', async () => {
    const [owner, theo] = [await caller('owner'), await caller('member', 'Theo')];
    const secrets = env.PROJECT_SECRETS.getByName(env.ACCOUNT_ID);
    await secrets.bootstrap({ userId: env.ACCOUNT_ID, vaultKey: credentialProtocolBase64.encode(new Uint8Array(32).fill(9)) });
    await secrets.putBotSecret({ bot: theo.principalId, name: 'OVEN_KEY', description: 'Opens the oven', value: 'crumble-crumble', updatedBy: theo.principalId });
    await personalSkills(env, env.ACCOUNT_ID, theo.principalId).create({ id: 'oven-notes', description: 'How the oven runs', text: 'Preheat it.' }, { standard: { projectSpaceEnabled: true, workspacesEnabled: true }, assignments: [] }, theo.principalId);
    const chat = env.ASSISTANT_THREADS.getByName(`${env.ACCOUNT_ID}:assistant-chat:${theo.principalId}`);
    await runInDurableObject(chat, (instance, state) => {
      expect(instance.chatHeld(theo.principalId)).toBe(false);
      state.storage.sql.exec("INSERT INTO assistant_chat_entries(entry_id, state, body) VALUES ('first', 'answered', ?)", new TextEncoder().encode('{}'));
    });
    expect((await call(owner, 'people.left.deleteStored', { principalId: theo.principalId })).text).toContain('Theo is on the team');
    await value(owner, 'people.remove', { principalId: theo.principalId });
    expect((await leftBy(owner, theo.principalId))?.stored).toEqual({ scripts: [], skills: ['oven-notes'], secrets: ['OVEN_KEY'], chat: true });
    expect(await value(owner, 'people.left.deleteStored', { principalId: theo.principalId })).toEqual({ principalId: theo.principalId, deleted: 3 });
    expect((await leftBy(owner, theo.principalId))?.stored).toEqual({ scripts: [], skills: [], secrets: [] });
    expect(await runInDurableObject(chat, (instance) => instance.chatHeld(theo.principalId))).toBe(false);
    expect((await audited('person.stored-delete')).map((row) => [row.actor, row.subject, row.detail])).toEqual([[env.ACCOUNT_ID, theo.principalId, { count: '3' }]]);
    // With nothing left to decide or stored, they are listed for 30 days.
    const leftDaysAgo = (days: number) => runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec('UPDATE team_leavings SET left_at = ?', Date.now() - days * 24 * 60 * 60_000); });
    await leftDaysAgo(29);
    expect(await leftBy(owner, theo.principalId)).toBeDefined();
    await leftDaysAgo(31);
    expect(await leftBy(owner, theo.principalId)).toBeUndefined();
  });
});

describe('leaving one project', () => {
  it('pauses their automations, ends their links and stops their agents there, and nowhere else', async () => {
    const [owner, theo] = [await caller('owner'), await caller('member', 'Theo')];
    const [left, stays] = [await project('Storefront', 'summer-menu'), await project('Oven Ops', 'night-shift')];
    const links = [await shareLinks(left, theo.principalId), await shareLinks(stays, theo.principalId)];
    for (const place of [left, stays]) {
      await join(place.projectId, theo.principalId, 'engineer');
      await enable(place.projectId, 'Morning digest', theo, 'Theo');
      await index().claimHandle({ workspaceId: place.workspaceId, principalId: theo.principalId, via: 'claim' });
    }
    const stop = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeStopTurns').mockResolvedValue(true);
    await value(owner, 'projects.members.remove', { projectId: left.projectId, principalId: theo.principalId });
    expect(stop.mock.calls).toEqual([[left]]);
    expect(await Promise.all(links.map((made) => made.live()))).toEqual([[false, false], [true, true]]);
    const enabled = async (projectId: string) => (await automations(projectId).list(projectId)).automations[0]?.enabled;
    expect([await enabled(left.projectId), await enabled(stays.projectId)]).toEqual([false, true]);
    expect((await index().projectMembers(left.projectId)).map((row) => row.principalId)).not.toContain(theo.principalId);
    expect((await audited('project.member.remove')).map((row) => [row.actor, row.subject, row.detail.projectId])).toEqual([[env.ACCOUNT_ID, theo.principalId, left.projectId]]);
    expect((await call(owner, 'projects.members.remove', { projectId: left.projectId, principalId: theo.principalId })).text).toContain('isn’t a member of');
    // They are on the team still: nothing lists them as having left.
    expect(await leftBy(owner, theo.principalId)).toBeUndefined();
  });

  it('changes nothing when they could not be taken out, and stops retrying once they are back in it', async () => {
    const [, theo] = [await caller('owner'), await caller('member', 'Theo')];
    const { projectId } = await project('Storefront', 'summer-menu');
    await join(projectId, theo.principalId, 'engineer');
    const digest = await enable(projectId, 'Morning digest', theo, 'Theo');
    const leave = () => leaveProject(env, { projectId, principalId: theo.principalId, actor: null });
    const letGo = vi.spyOn(UserProjectIndexDO.prototype, 'leaveHandles').mockRejectedValueOnce(new Error('unreachable'));
    await expect(leave()).rejects.toThrow('unreachable');
    letGo.mockRestore();
    expect(await vault().leavingOf({ principalId: theo.principalId, projectId })).toBeNull();

    const pause = vi.spyOn(ProjectAutomationsDO.prototype, 'pauseEnabledBy').mockRejectedValueOnce(new Error('unreachable'));
    expect(await leave()).toBe(true);
    pause.mockRestore();
    expect(await vault().leavingOf({ principalId: theo.principalId, projectId })).toMatchObject({ unfinished: ['automations'] });
    // GitHub took the project: whoever follows it records that.
    expect(await audited('project.member.remove')).toEqual([]);
    await join(projectId, theo.principalId, 'engineer');
    await value(await caller('owner'), 'people.list');
    expect(await vault().leavingOf({ principalId: theo.principalId, projectId })).toBeNull();
    expect((await automations(projectId).list(projectId)).automations).toMatchObject([{ id: digest.id, enabled: true }]);
    expect(await leaveProject(env, { projectId, principalId: 'p-nobody', actor: null })).toBe(false);
  });
});

it('stops the working conversations of a workspace, and does not open an idle one to find out', async () => {
  const place = { projectId: 'storefront', workspaceId: `space-${crypto.randomUUID()}` };
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${place.workspaceId}`), async (instance: SpaceAuthorityDO, state) => {
    const stopped: string[] = [];
    const getRuntime = vi.fn(async () => ({
      snapshot: async () => ({ conversations: [{ id: 'main', status: 'running' }, { id: 'helper', status: 'waiting' }, { id: 'done', status: 'idle' }] }),
      cancel: async (input: { conversationId: string }) => { stopped.push(input.conversationId); },
    }));
    Object.defineProperty(instance, 'getRuntime', { configurable: true, value: getRuntime });
    expect(await instance.runtimeStopTurns(place)).toBe(false);
    await state.storage.put('runtime.identity', place);
    state.storage.sql.exec('CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, status TEXT NOT NULL)');
    expect(await instance.runtimeStopTurns(place)).toBe(false);
    expect(getRuntime).not.toHaveBeenCalled();
    state.storage.sql.exec("INSERT INTO tasks(id, status) VALUES ('turn', 'running')");
    expect(await instance.runtimeStopTurns(place)).toBe(true);
    expect(stopped).toEqual(['main', 'helper']);
  });
});

describe('the sign-in link', () => {
  /** A link `from`'s browser signs, lasting a day. */
  const link = (from: TestBrowser, overrides: Partial<DeviceInvite> = {}): SignedDeviceInvite => {
    const issuedAt = Date.now();
    return signDeviceInvite({
      version: 1, userId: env.ACCOUNT_ID, inviteId: crypto.randomUUID(), kind: 'browser', label: null, scope: { kind: 'user' }, capabilities: [...BROWSER_GRANT_CAPABILITIES],
      canDelegate: true, issuedAt, expiresAt: issuedAt + SIGN_IN_LINK_TTL_MS, grantTtlMs: null, enrollUrl: env.ACCOUNT_URL, ...overrides,
    }, from.key, { kind: 'device', deviceId: from.deviceId });
  };
  const make = (from: TestBrowser, principalId: string, invite = link(from)) => call(from, 'people.signInLink', { principalId, invite: encodeDeviceInviteToken(invite) });
  /** A new browser opening the link. */
  const open = async (invite: SignedDeviceInvite) => {
    const key = crypto.getRandomValues(new Uint8Array(32));
    const binding = createDeviceBinding({ inviteId: invite.invite.inviteId, deviceId: crypto.randomUUID(), signingPublicKey: credentialProtocolBase64.encode(ed25519.getPublicKey(key)), label: 'New laptop', boundAt: Date.now(), signingPrivateKey: key });
    const response = await SELF.fetch(new URL('/v1/devices/enroll', env.ACCOUNT_URL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite, binding }) });
    return { code: answerSchema.parse(await response.json()).error?.code ?? 'ok', browser: { deviceId: binding.deviceId, key } };
  };

  it('signs the person in on one browser, once, where they add a passkey; a newer link and a new passkey each end it', async () => {
    const [owner, theo] = [await caller('owner'), await caller('member', 'Theo')];
    const [first, second] = [link(owner), link(owner)];
    expect(await value(owner, 'people.signInLink', { principalId: theo.principalId, invite: encodeDeviceInviteToken(first) })).toEqual({
      principalId: theo.principalId, link: `${new URL('/', env.ACCOUNT_URL).href}#enroll=${encodeDeviceInviteToken(first)}`, expiresAt: new Date(first.invite.expiresAt).toISOString(),
    });
    expect((await make(owner, theo.principalId, second)).ok).toBe(true);
    expect((await open(first)).code).toBe('DEVICE_INVITE_CANCELLED');
    const opened = await open(second);
    expect(opened.code).toBe('ok');
    expect(z.object({ person: z.object({ principalId: z.string() }) }).parse(await value(opened.browser, 'people.get', { principalId: theo.principalId })).person.principalId).toBe(theo.principalId);
    expect((await open(second)).code).toBe('DEVICE_INVITE_USED');
    expect((await audited('sign-in-link.create')).map((row) => [row.actor, row.subject])).toEqual([[env.ACCOUNT_ID, theo.principalId], [env.ACCOUNT_ID, theo.principalId]]);

    const third = link(owner);
    expect((await make(owner, theo.principalId, third)).ok).toBe(true);
    expect((await enrollPasskey(opened.browser, await softwareAuthenticator(-7))).status).toBe(200);
    expect((await open(third)).code).toBe('DEVICE_INVITE_CANCELLED');
    expect((await make(owner, theo.principalId)).text).toContain('Theo has a passkey: they sign in with it');
  });

  it('refuses an Admin, a link for themself, one without its step-up, and one lasting longer than a day', async () => {
    const [owner, maya, theo] = [await caller('owner'), await caller('admin', 'Maya'), await caller('member', 'Theo')];
    expect((await make(maya, theo.principalId)).text).toContain('Only an Owner makes a sign-in link');
    expect((await make(owner, owner.principalId)).text).toContain('add a passkey for yourself instead');
    expect((await call(owner, 'people.signInLink', { principalId: theo.principalId, invite: encodeDeviceInviteToken(link(owner)) }, false)).ok).toBe(false);
    expect((await make(owner, theo.principalId, link(owner, { expiresAt: Date.now() + SIGN_IN_LINK_TTL_MS + 60_000 }))).text).toContain('must not exceed one day');
    expect(await audited('sign-in-link.create')).toEqual([]);
  });

  it('is dead a day later, and once the person is off the team', async () => {
    const [owner, theo] = [await caller('owner'), await caller('member', 'Theo')];
    const [lapsed, pending] = [link(owner), link(owner)];
    expect((await make(owner, theo.principalId, lapsed)).ok).toBe(true);
    vi.spyOn(Date, 'now').mockReturnValue(lapsed.invite.expiresAt + 1);
    expect((await open(lapsed)).code).toBe('DEVICE_INVITE_EXPIRED');
    vi.restoreAllMocks();
    expect((await make(owner, theo.principalId, pending)).ok).toBe(true);
    await value(owner, 'people.remove', { principalId: theo.principalId });
    expect((await open(pending)).code).toBe('DEVICE_INVITE_CANCELLED');
  });
});

describe('a lost device', () => {
  const nothing: Record<'devices' | 'passkeys' | 'mcpClients' | 'machines' | 'chromes', string[]> = { devices: [], passkeys: [], mcpClients: [], machines: [], chromes: [] };

  it('cuts off its browser, passkey, computer and Chrome in one step, each recorded, and says how many passkeys are left', async () => {
    const [owner, theo] = [await caller('owner'), await caller('member', 'Theo')];
    const yubikey = await softwareAuthenticator(-7);
    expect((await enrollPasskey(theo, yubikey)).status).toBe(200);
    await listComputers(['theo-laptop'], theo.principalId);
    const { pairingId, paired } = await chrome({ projectId: 'storefront', workspaceId: 'space-menu' }, theo.principalId);
    const cut = { ...nothing, devices: [theo.deviceId], passkeys: [yubikey.credentialId], machines: ['theo-laptop'], chromes: [pairingId] };
    expect(await value(owner, 'people.cutOff', { principalId: theo.principalId, ...cut })).toEqual({ principalId: theo.principalId, passkeysLeft: 0, failed: [] });
    expect((await call(theo, 'people.stars')).ok).toBe(false);
    expect(await paired()).toBe(0);
    expect(await env.FLEET_CATALOG.getByName(env.ACCOUNT_ID).getMachine('theo-laptop')).toBeNull();
    expect((await audited('device.lost')).map((row) => [row.actor, row.subject, row.detail])).toEqual([[env.ACCOUNT_ID, theo.principalId, { count: '4' }]]);
    expect((await audited('credential.revoke')).map((row) => row.detail.kind).toSorted()).toEqual(['device', 'passkey']);
    expect([await audited('machine.remove'), await audited('chrome.unpair')].map((rows) => rows.length)).toEqual([1, 1]);
  });

  it('refuses another person’s things, the asking browser and an Admin on an Owner, before anything is cut off', async () => {
    const [owner, maya, theo, sam] = [await caller('owner'), await caller('admin', 'Maya'), await caller('member', 'Theo'), await caller('member', 'Sam')];
    await listComputers(['sam-laptop'], sam.principalId);
    const refused = async (from: Caller, principalId: string, cut: Partial<typeof nothing>) => (await call(from, 'people.cutOff', { principalId, ...nothing, ...cut })).text;
    expect(await refused(theo, sam.principalId, { devices: [sam.deviceId] })).toContain('Your team role (Member) can\'t manage the team');
    expect(await refused(maya, owner.principalId, { devices: [owner.deviceId] })).toContain('Your team role (Admin) can\'t change Owners');
    expect(await refused(theo, theo.principalId, { devices: [theo.deviceId] })).toContain('the browser you’re using');
    expect(await refused(owner, theo.principalId, { devices: [theo.deviceId, sam.deviceId] })).toContain('nothing was cut off');
    expect(await refused(owner, theo.principalId, { devices: [theo.deviceId], machines: ['sam-laptop'] })).toContain('nothing was cut off');
    const sams = await softwareAuthenticator();
    expect((await enrollPasskey(sam, sams)).status).toBe(200);
    expect(await refused(owner, theo.principalId, { devices: [theo.deviceId], passkeys: [sams.credentialId] })).toContain('nothing was cut off');
    expect((await call(owner, 'people.cutOff', { principalId: theo.principalId, ...nothing, devices: [theo.deviceId] }, false)).ok).toBe(false);
    for (const person of [theo, sam]) expect((await call(person, 'people.stars')).ok).toBe(true);
    expect(await audited('device.lost')).toEqual([]);
  });
});

describe('disconnecting apps', () => {
  /** An app over MCP that acts as `who`, named after its device's label. */
  async function app(label: string, who: Caller): Promise<string> {
    const owner = await browser(), { deviceId } = await delegatedClient(vault(), { ...owner, userId: env.ACCOUNT_ID }, { label });
    await runInDurableObject(vault(), (_instance, state) => {
      state.storage.sql.exec("INSERT INTO mcp_connections(id, label, device_id, sealed_key, token_hash, created_at, updated_at, oauth_json, principal_id, kind) VALUES (?, ?, ?, 'sealed', NULL, ?, ?, NULL, ?, 'token')",
        label, label, deviceId, new Date().toISOString(), new Date().toISOString(), who.principalId);
    });
    return deviceId;
  }
  const connected = () => runInDurableObject(vault(), (_instance, state) => state.storage.sql.exec<{ id: string }>('SELECT id FROM mcp_connections ORDER BY id').toArray().map(({ id }) => id));
  const ended = (deviceId: string) => runInDurableObject(vault(), (_instance, state) => state.storage.sql.exec<{ revoked_at: number | null }>('SELECT revoked_at FROM device_grants WHERE device_id = ?', deviceId).one().revoked_at !== null);

  it('ends one’s own, and everybody’s for an Admin but an Owner’s, with the bots’ only when asked', async () => {
    const [owner, maya, theo, sam, crumb] = [await caller('owner'), await caller('admin', 'Maya'), await caller('member', 'Theo'), await caller('member', 'Sam'), await caller('member', 'Crumb')];
    await vault().setPersonName(owner.principalId, 'Mina');
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec("UPDATE principals SET kind = 'bot' WHERE principal_id = ?", crumb.principalId); });
    const devices = [await app('crumb', crumb), await app('maya', maya), await app('mina', owner), await app('sam', sam), await app('theo', theo), await app('theo-desk', theo)];

    const all = { everyone: true, apps: true, plugins: true, bots: true }, none = { plugins: 0, off: [], failed: [] };
    expect((await call(theo, 'people.disconnectApps', all)).text).toContain('Your team role (Member) can\'t manage the team');
    expect(await connected()).toHaveLength(6);
    expect(await value(theo, 'people.disconnectApps', { ...all, everyone: false })).toEqual({ ...none, apps: 2, kept: [] });
    expect(await connected()).toEqual(['crumb', 'maya', 'mina', 'sam']);
    expect(await value(maya, 'people.disconnectApps', { ...all, bots: false })).toEqual({ ...none, apps: 2, kept: ['Mina'] });
    expect(await connected()).toEqual(['crumb', 'mina']);
    expect(await value(owner, 'people.disconnectApps', all)).toEqual({ ...none, apps: 2, kept: [] });
    expect(await connected()).toEqual([]);
    for (const device of devices) expect(await ended(device)).toBe(true);
    expect((await audited('credential.revoke')).map(({ actor, detail }) => [actor, detail.label])).toEqual([[theo.principalId, 'theo'], [theo.principalId, 'theo-desk'], [maya.principalId, 'maya'], [maya.principalId, 'sam'], [owner.principalId, 'mina']]);
    expect((await audited('bot.signin.revoke')).map(({ actor, subject }) => [actor, subject])).toEqual([[owner.principalId, crumb.principalId]]);
    // Everybody's browser stays signed in.
    for (const person of [owner, maya, theo, sam]) expect((await call(person, 'people.stars')).ok).toBe(true);
  });

  it('takes back what the team’s and everybody’s plugins sign in with, and leaves the plugins where they are', async () => {
    const [owner, maya, theo, crumb] = [await caller('owner'), await caller('admin', 'Maya'), await caller('member', 'Theo'), await caller('member', 'Crumb')];
    await vault().setPersonName(owner.principalId, 'Mina');
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec("UPDATE principals SET kind = 'bot' WHERE principal_id = ?", crumb.principalId); });
    const signedIn = JSON.stringify({ tokens: { access_token: 'theirs', token_type: 'Bearer' } });
    const plugin = async (principalId: string, scope: 'team' | 'personal', id: string, oauth: string | null, more: Pick<McpHttpTransport, 'signIn'> & Partial<Pick<McpHttpTransport, 'headers'>> = {}) => {
      await principalObject(env.USER_MCP_CONNECTIONS, principalId).create(principalId, scope, { id, label: id, enabled: true, target: { kind: 'workspace' }, transport: { type: 'http', url: `https://${id}.example/mcp`, headers: [], ...more }, timeoutMs: 5_000 });
      if (oauth !== null) await vault().putMcpOAuth(id, oauth);
    };
    const client = { method: 'preregistered', client_id: 'figma', client_secret: 'kept' };
    await plugin(env.ACCOUNT_ID, 'team', 'figma', JSON.stringify({ ...JSON.parse(signedIn), signIn: client }), { signIn: { method: 'preregistered', clientId: 'figma', hasSecret: true } });
    await plugin(env.ACCOUNT_ID, 'team', 'ovens', null, { headers: [{ name: 'Authorization', secret: { source: 'project', name: 'OVENS_KEY' } }] });
    await plugin(env.ACCOUNT_ID, 'team', 'public-docs', null);
    await plugin(owner.principalId, 'personal', 'mina-notes', signedIn);
    await plugin(theo.principalId, 'personal', 'theo-mail', signedIn);
    await plugin(crumb.principalId, 'personal', 'crumb-menu', signedIn);
    const states = async (principalId: string, scope: 'team' | 'personal') => (await principalObject(env.USER_MCP_CONNECTIONS, principalId).list(principalId, scope)).map(({ id, enabled, status }) => [id, enabled, status === 'sign-in-required']);

    const ask = { everyone: true, apps: false, plugins: true, bots: false };
    expect(await value(maya, 'people.disconnectApps', ask)).toEqual({ apps: 0, plugins: 3, off: ['ovens'], failed: [], kept: ['Mina'] });
    expect(await states(env.ACCOUNT_ID, 'team')).toEqual([['figma', true, true], ['ovens', false, false], ['public-docs', true, false]]);
    expect(await states(theo.principalId, 'personal')).toEqual([['theo-mail', true, true]]);
    expect(await Promise.all(['figma', 'theo-mail', 'mina-notes', 'crumb-menu'].map((id) => mcpOAuthGranted(env, id)))).toEqual([false, false, true, true]);
    // Somebody can sign in to it again as it was set up.
    expect(JSON.parse(await vault().getMcpOAuth('figma') ?? '{}')).toEqual({ signIn: client });
    expect((await audited('plugin.disconnect')).map(({ actor, detail }) => [actor, detail.label]).toSorted()).toEqual([[maya.principalId, 'figma'], [maya.principalId, 'ovens']]);
    expect((await audited('credential.revoke')).map(({ subject, detail }) => [subject, detail.label])).toEqual([[theo.principalId, 'theo-mail']]);

    // What has ended isn't ended twice.
    expect(await value(owner, 'people.disconnectApps', { ...ask, bots: true })).toEqual({ apps: 0, plugins: 2, off: [], failed: [], kept: [] });
    expect([await mcpOAuthGranted(env, 'mina-notes'), await mcpOAuthGranted(env, 'crumb-menu')]).toEqual([false, false]);
  });
});

describe('objects of the release before', () => {
  const tables = (state: DurableObjectState, names: readonly string[]) => names.filter((name) => state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0);

  it('opens a vault without leavings or sign-in links; people removed before it are not listed, and still let go of their handles', async () => {
    const [owner, theo] = [await caller('owner'), await caller('member', 'Theo')];
    const place = await project('Storefront', 'summer-menu');
    await index().claimHandle({ workspaceId: place.workspaceId, principalId: theo.principalId, via: 'claim' });
    const added = ['team_leavings', 'team_leaving_items', 'sign_in_links'];
    await runInDurableObject(vault(), async (_instance, state) => {
      for (const name of added) state.storage.sql.exec(`DROP TABLE ${name}`);
      state.storage.sql.exec("UPDATE principals SET status = 'removed' WHERE principal_id = ?", theo.principalId);
      new CredentialVaultDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      expect(tables(state, added)).toEqual(added);
    });
    expect(await leftBy(owner, theo.principalId)).toBeUndefined();
    await value(owner, 'people.list');
    expect((await index().drivingHandle(place.workspaceId, { principalId: env.ACCOUNT_ID, accountRole: 'owner' }))?.holders).toEqual([]);
    expect((await audited('handle.release')).map((row) => [row.actor, row.subject])).toEqual([['system', theo.principalId]]);
  });

  it('opens a vault whose leavings name no organization, and keeps them', async () => {
    const [owner, theo] = [await caller('owner'), await caller('member', 'Theo')];
    await runInDurableObject(vault(), async (_instance, state) => {
      state.storage.sql.exec(`
        DROP TABLE team_leavings;
        CREATE TABLE team_leavings (
          principal_id TEXT NOT NULL, project_id TEXT NOT NULL, left_at INTEGER NOT NULL, actor TEXT NOT NULL,
          unfinished_json TEXT NOT NULL, attempts INTEGER NOT NULL, busy_until INTEGER NOT NULL, retry_at INTEGER,
          PRIMARY KEY(principal_id, project_id)
        );
      `);
      state.storage.sql.exec("INSERT INTO team_leavings VALUES (?, '', ?, ?, '[]', 1, 0, NULL)", theo.principalId, Date.now(), env.ACCOUNT_ID);
      state.storage.sql.exec("UPDATE principals SET status = 'removed' WHERE principal_id = ?", theo.principalId);
      new CredentialVaultDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      // GitHub removes somebody: nobody did it, an organization is named.
      state.storage.sql.exec("INSERT INTO team_leavings(principal_id, project_id, left_at, actor, organization, unfinished_json, attempts, busy_until, retry_at) VALUES ('p-ines', '', 1, NULL, 'riverbend', '[]', 0, 0, NULL)");
    });
    expect(await leftBy(owner, theo.principalId)).toMatchObject({ name: 'Theo', organization: null, by: { principalId: env.ACCOUNT_ID } });
  });

  it('opens an index and a project without what leavings and links record', async () => {
    await caller('owner');
    const place = await project('Storefront', 'summer-menu');
    await runInDurableObject(index(), async (_instance, state) => {
      for (const name of ['left_handles', 'left_projects']) state.storage.sql.exec(`DROP TABLE ${name}`);
      new UserProjectIndexDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      expect(tables(state, ['left_handles', 'left_projects'])).toEqual(['left_handles', 'left_projects']);
    });
    await runInDurableObject(env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${place.projectId}`), async (_instance, state) => {
      state.storage.sql.exec('DROP TABLE share_makers');
      new ProjectAuthorityDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      expect(tables(state, ['share_makers'])).toEqual(['share_makers']);
    });
    expect(await (await shareLinks(place, 'p-theo')).live()).toEqual([true, true]);
  });

  it('opens automations that can’t say whose leaving paused them, keeping each as it was', async () => {
    await caller('owner');
    const theo = await caller('member', 'Theo');
    const { projectId } = await project('Storefront', 'summer-menu');
    const digest = await enable(projectId, 'Morning digest', theo, 'Theo');
    await runInDurableObject(automations(projectId), async (_instance, state) => {
      for (const column of ['paused_for', 'paused_for_name']) state.storage.sql.exec(`ALTER TABLE automations DROP COLUMN ${column}`);
      const reopened = new ProjectAutomationsDO(state, env);
      await state.blockConcurrencyWhile(async () => {});
      expect((await reopened.list(projectId)).automations).toMatchObject([{ id: digest.id, enabled: true, enabledBy: { name: 'Theo' } }]);
      expect(await reopened.pauseEnabledBy({ projectId, principalId: theo.principalId, name: 'Theo' })).toEqual([{ automationId: digest.id, name: 'Morning digest' }]);
      expect((await reopened.list(projectId)).automations).toMatchObject([{ enabled: false, pausedFor: { principalId: theo.principalId } }]);
    });
  });
});
