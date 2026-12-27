// The values a workspace keeps: who wrote them, two writers at once, and what an automation, a route of the Space API and
// the agent may do with them.
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutomationDraftInput } from '@gitspace/protocol/automations-contract';
import { CodemodeAllowSchema, SpaceApiDraftSchema } from '@gitspace/protocol/codemode-unit';
import { z } from 'zod';
import { WorkspaceDataViewSchema, WORKSPACE_DATA_VALUES_MAX, WORKSPACE_DATA_WRITES_KEPT, type WorkspaceDataWriter } from '@gitspace/protocol/workspace-data';
import { executeCodemodeUnit } from '../src/codemode-host.js';
import { automationValue } from '../src/project-automations.js';
import { SpaceApiController } from '../src/space-api.js';
import { dataForAgent, WorkspaceDataStore } from '../src/workspace-data.js';

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
/** A UTC midnight days ahead: the alarms these tests set never come due on the real clock. */
const midnight = Math.ceil(Date.now() / DAY) * DAY + 3 * DAY;
const maya = { principalId: 'p-maya', name: 'Maya' };
const checks: WorkspaceDataWriter = { kind: 'automation', automationId: 'a-1', name: 'Oven checks' };
const byMaya: WorkspaceDataWriter = { kind: 'person', ...maya };

/** Runs `use` on the store of a workspace of its own. */
const store = <T>(use: (data: WorkspaceDataStore) => T | Promise<T>): Promise<T> =>
  runInDurableObject(env.SPACE_AUTHORITY.getByName(`data:${crypto.randomUUID()}`), (_instance, ctx) => use(new WorkspaceDataStore(ctx.storage)));

/** A project with a workspace, Ovens, as the account knows it. */
async function bakery() {
  const projectId = `project-${crypto.randomUUID()}`, workspaceId = `space-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name: `Riverbend ${projectId}`, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.setProjectLifecycle(created.revision, 'active'));
  for (const [id, kind] of [[projectId, 'base'], [workspaceId, 'worktree']] as const) {
    await authority.putWorkspace({ id, projectId, kind, name: kind === 'base' ? 'Project' : 'Ovens', branch: kind === 'base' ? 'main' : 'ovens', phase: kind === 'base' ? null : 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
    await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putWorkspaceLocation(id, projectId);
  }
  const space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`), id = { projectId, workspaceId };
  const view = async () => WorkspaceDataViewSchema.parse(JSON.parse(await space.workspaceData(id)));
  return { projectId, workspaceId, id, authority, space, view, automations: env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${projectId}`) };
}

describe('the store', () => {
  it('keeps who wrote a value and when, when it last changed, and what it was before', () => store((data) => {
    data.write([{ name: 'ovens', value: { four: 229 }, revision: 0 }], checks, 1_000);
    data.write([{ name: 'ovens', value: { four: 164 }, revision: 1 }], checks, 2_000);
    data.write([{ name: 'ovens', value: { four: 164 }, revision: 2 }], byMaya, 3_000);
    expect(data.view()).toMatchObject({
      values: [{ name: 'ovens', value: { four: 164 }, revision: 3, writtenAt: 3_000, writtenBy: byMaya, changedAt: 2_000, changedBy: checks, before: { value: { four: 229 }, at: 1_000, by: checks } }],
      writes: [{ at: 3_000, did: 'same' }, { at: 2_000, did: 'changed' }, { at: 1_000, did: 'changed' }],
    });
    data.putBack('ovens', 3, byMaya);
    expect(data.view().values).toMatchObject([{ value: { four: 229 }, changedBy: byMaya, before: { value: { four: 164 } } }]);
    expect(() => data.putBack('ovens', 3, byMaya)).toThrow('ovens changed since you opened it');
    data.write([{ name: 'ovens', value: null, revision: null }], checks);
    expect(data.view()).toMatchObject({ values: [], bytes: 0 });
    expect(data.view().writes[0]).toMatchObject({ did: 'removed' });
  }));

  it('writes nothing over what somebody wrote meanwhile, and several values together or not at all', () => store((data) => {
    data.write([{ name: 'ovens', value: 1, revision: 0 }, { name: 'tonight', value: 5, revision: 0 }], checks);
    data.write([{ name: 'tonight', value: 6, revision: 1 }], byMaya);
    expect(data.write([{ name: 'ovens', value: 2, revision: 1 }, { name: 'tonight', value: 7, revision: 1 }], checks)).toEqual({
      status: 'moved', now: { ovens: { value: 1, revision: 1 }, tonight: { value: 6, revision: 2 } },
    });
    expect(data.read(['ovens', 'tonight', 'none'])).toEqual({ ovens: { value: 1, revision: 1 }, tonight: { value: 6, revision: 2 }, none: { value: null, revision: 0 } });
  }));

  it('refuses what is too large or one too many, and remembers the newest writes', () => store((data) => {
    expect(() => data.write([{ name: 'ovens', value: 'x'.repeat(65 * 1024), revision: 0 }], checks)).toThrow('ovens would take 66 KiB: a value takes 64 KiB at most');
    for (let n = 0; n < WORKSPACE_DATA_VALUES_MAX; n++) data.write([{ name: `v${n}`, value: n, revision: 0 }], checks);
    expect(() => data.write([{ name: 'more', value: 1, revision: 0 }], checks)).toThrow('holds 100 values at most');
    expect(data.view().values).toHaveLength(WORKSPACE_DATA_VALUES_MAX);
    expect(data.view().writes).toHaveLength(WORKSPACE_DATA_WRITES_KEPT);
    expect(() => { for (let n = 0; n < 17; n++) data.write([{ name: `v${n}`, value: 'x'.repeat(63 * 1024), revision: null }], checks); }).toThrow('take 1024 KiB together at most');
  }));

  it('tells an agent which values there are without them, and gives those it asks for', () => store((data) => {
    data.write([{ name: 'ovens', value: { four: 164 }, revision: 0 }], { kind: 'agent', name: null, person: 'Maya' }, 0);
    const listed = dataForAgent(data.view(), null);
    expect(listed).toMatchObject({ values: [{ name: 'ovens', revision: 1, bytes: 12, writtenAt: '1970-01-01T00:00:00.000Z', writtenBy: 'Agent, for Maya' }], writes: [{ name: 'ovens', did: 'changed' }] });
    expect(JSON.stringify(listed)).not.toContain('164');
    expect(dataForAgent(data.view(), ['ovens', 'vans'])).toMatchObject({ values: [{ name: 'ovens', value: { four: 164 }, before: null }], missing: ['vans'] });
  }));
});

describe('a script', () => {
  /** Runs `code` on a store of its own, writing as the oven checks; `meanwhile` happens before its first write. */
  const run = (code: string, options: { dryRun?: boolean; meanwhile?: (data: WorkspaceDataStore) => void; fetched?: () => void } = {}) => store(async (data) => {
    let { meanwhile } = options;
    data.write([{ name: 'ovens', value: { one: 230 }, revision: 0 }, { name: 'secretly', value: 1, revision: 0 }], byMaya);
    const result = await executeCodemodeUnit({
      loader: env.CODEMODE_LOADER, entry: 'onEvent', input: {}, state: undefined, meta: { projectId: 'p', unitId: 'u', channel: 'default', ...(options.dryRun ? { dryRun: true } : {}) },
      manifest: { code, allow: CodemodeAllowSchema.parse({ models: 'none', webFetch: true, data: { read: ['tonight'], write: ['ovens'] } }), maxModelCalls: 1, timeoutMs: 10_000 },
      services: {
        webFetch: async () => { options.fetched?.(); return { degrees: 164 }; },
        data: {
          read: async (names) => data.read(names),
          write: async (changes) => { meanwhile?.(data); meanwhile = undefined; return data.write(changes, checks); },
        },
      },
    });
    return { result, ovens: data.read(['ovens']).ovens?.value };
  });
  const CHECK = `export async function onEvent(event, state, ctx) {
    const { degrees } = await ctx.webFetch({ url: 'https://ovens.example/4' });
    let asked = 0;
    await ctx.data.update('ovens', (ovens) => { asked += 1; return { ...ovens, four: degrees }; });
    return { asked };
  }`;

  it('loses nobody’s change: its function gets what is there now, and what it fetched is not fetched again', async () => {
    const fetched = vi.fn();
    const { result, ovens } = await run(CHECK, { fetched, meanwhile: (data) => data.write([{ name: 'ovens', value: { one: 230, two: 229 }, revision: null }], byMaya) });
    expect(result).toMatchObject({ ok: true, value: { asked: 2 } });
    expect(ovens).toEqual({ one: 230, two: 229, four: 164 });
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it('reads and writes only the values it was granted, and in a trial run reads back what it would have written', async () => {
    expect((await run('export async function onEvent(e, s, ctx) { return { it: await ctx.data.get("secretly") }; }')).result).toMatchObject({ ok: false, error: 'secretly is not in allow.data.read' });
    expect((await run('export async function onEvent(e, s, ctx) { await ctx.data.set("tonight", 7); }')).result).toMatchObject({ ok: false, error: 'tonight is not in allow.data.write' });
    // Changing what it was given, and returning nothing, is a change too.
    const tried = await run('export async function onEvent(e, s, ctx) { await ctx.data.update("ovens", (ovens) => { ovens.four = 1; }); return { it: await ctx.data.get("ovens") }; }', { dryRun: true });
    expect(tried).toMatchObject({ result: { ok: true, value: { it: { one: 230, four: 1 } } }, ovens: { one: 230 } });
  });
});

describe('an automation and a route', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(midnight); });
  afterEach(() => { vi.useRealTimers(); });

  const draft = (workspaceId: string | undefined): AutomationDraftInput => ({
    name: 'Oven checks', trigger: { kind: 'schedule', cron: '*/5 * * * *' }, conditions: [], enabled: true,
    action: { kind: 'codemode', allow: CodemodeAllowSchema.parse({ models: 'none', data: { ...(workspaceId === undefined ? {} : { workspaceId }), write: ['ovens'] } }), code: `export async function onEvent(event, state, ctx) {
      const { checks } = await ctx.data.update('ovens', (now) => ({ checks: (now?.checks ?? 0) + 1 }));
      return { summary: checks + ' checks' };
    }` },
  });

  it('writes the one workspace it names, on its schedule, and stops while that is archived', async () => {
    const { projectId, workspaceId, id, authority, space, view, automations } = await bakery(), other = await bakery();
    for (const wrong of [undefined, other.workspaceId]) expect(await automations.create({ projectId, draft: draft(wrong), by: maya })).toMatchObject({ status: 'error', failure: { kind: 'invalid', field: 'action.allow' } });
    const created = automationValue(await automations.create({ projectId, draft: draft(workspaceId), by: maya }));
    const pass = async (minutes: number) => {
      vi.setSystemTime(midnight + minutes * MINUTE);
      await runDurableObjectAlarm(automations);
      return automationValue(await automations.runs({ projectId, limit: 1 }))[0];
    };
    await pass(5);
    expect(await pass(10)).toMatchObject({ state: 'finished', outcome: 'Checked: 2 checks' });
    expect(await view()).toMatchObject({ values: [{ name: 'ovens', value: { checks: 2 }, writtenAt: midnight + 10 * MINUTE, writtenBy: { kind: 'automation', automationId: created.id, name: 'Oven checks' }, before: { value: { checks: 1 } } }] });
    // Nobody of another project reaches it, whatever they say it belongs to.
    expect(await space.workspaceDataRead({ projectId: other.projectId, workspaceId }, ['ovens']).then(() => 'read', (error: Error) => error.message)).toContain('does not belong');
    await space.workspaceDataWrite(id, JSON.stringify([{ name: 'ovens', value: { checks: 9 }, revision: null }]), byMaya);
    await authority.commitWorkspaceLifecycle(workspaceId, 'archived');
    expect(await pass(15)).toMatchObject({ state: 'skipped', outcome: 'Skipped: Ovens is archived' });
    expect((await view()).values).toMatchObject([{ value: { checks: 9 } }]);
  });

  it('keeps a grant the release before doesn’t know beside the action, which that release reads and may change', async () => {
    const { projectId, workspaceId, automations } = await bakery();
    const { action, ...rest } = draft(workspaceId);
    if (action.kind !== 'codemode') throw new Error('The oven checks are a script');
    const allow = CodemodeAllowSchema.parse({ ...action.allow, webFetch: true, webFetchHosts: ['ovens.example.com'] });
    const created = automationValue(await automations.create({ projectId, draft: { ...rest, action: { ...action, allow } }, by: maya }));
    expect(created.action).toMatchObject({ allow });
    // What rc.161 and older read: a grant without what they refuse, which fetches nothing, since they would reach any host.
    const older = await runInDurableObject(automations, (_instance, { storage }) => z.object({ allow: z.record(z.string(), z.unknown()) }).parse(JSON.parse(storage.sql.exec<{ action_json: string }>('SELECT action_json FROM automations').one().action_json)).allow);
    expect(older).toMatchObject({ models: 'none', webFetch: false });
    expect(older).not.toHaveProperty('data');
    expect(older).not.toHaveProperty('webFetchHosts');
    // Edited there, that edit counts once this release is back.
    await runInDurableObject(automations, (_instance, { storage }) => { storage.sql.exec('UPDATE automations SET revision=revision+1'); });
    const [listed] = (await automations.list(projectId)).automations;
    expect(listed?.action).toMatchObject({ allow: older });
  });

  it('reads the team’s machines and those of whoever switched the check on, and is stored for the releases before', async () => {
    const { projectId, workspaceId, view, automations } = await bakery(), catalog = env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
    const names = { team: `team-${crypto.randomUUID()}`, mayas: `mayas-${crypto.randomUUID()}`, theos: `theos-${crypto.randomUUID()}` };
    for (const id of Object.values(names)) await catalog.putMachine({ id, label: id, kind: 'physical', provider: 'physical', state: 'offline', desiredState: 'online', rpcEndpoint: null, notes: '', lifecycleRevision: 0, operationId: null, error: null });
    await catalog.setMachineOwner(names.mayas, maya.principalId);
    await catalog.setMachineOwner(names.theos, 'p-theo');
    const bytes = { totalBytes: 100, usedBytes: 81, availableBytes: 19, percent: 81 }, cpu = { load1m: 1, cores: 4, percent: 25 };
    await catalog.recordMachineTelemetry(names.team, { measuredAt: new Date(midnight).toISOString(), cpu, memory: bytes, disk: bytes });
    const allow = CodemodeAllowSchema.parse({ models: 'none', gitspace: { machines: 'read' }, data: { workspaceId, write: ['machines'] } });
    const code = 'export async function onEvent(event, state, ctx) { const seen = await ctx.gitspace.machines(); await ctx.data.update("machines", () => seen); return { state, summary: seen.length + " machines" }; }';
    const asked = { conversationId: 'c', asked: 'Check my machines', reason: 'Every hour' };
    const propose = async (name: string) => automationValue(await automations.propose({ projectId, draft: { ...draft(workspaceId), name, enabled: false, action: { kind: 'codemode', code, allow } }, ...asked }));
    const checks = await propose('Machines'), there = await propose('Approved on rc.164');
    automationValue(await automations.approve({ projectId, automationId: checks.id, revision: checks.revision, by: maya }));
    // Nobody starts it and it isn't due: a check that writes values runs once as soon as it is approved, then as planned.
    await runDurableObjectAlarm(automations);
    await expect.poll(async () => (await view()).values).toHaveLength(1);
    const [seen] = (await view()).values, ours = z.array(z.looseObject({ id: z.string() })).parse(seen?.value).filter(({ id }) => Object.values(names).includes(id));
    expect(ours.map(({ id }) => id).toSorted()).toEqual([names.mayas, names.team].toSorted());
    expect(ours.find(({ id }) => id === names.team)).toMatchObject({ state: 'offline', cpu, memory: bytes, disk: bytes });
    expect(ours.find(({ id }) => id === names.mayas)).toMatchObject({ measuredAt: null, cpu: null });

    // rc.164 reads the values' grant beside the action and refuses `gitspace` there; what it approved it had shown without.
    const beside = await runInDurableObject(automations, (_instance, { storage }) => {
      storage.sql.exec("UPDATE automations SET proposal_json=NULL, allow_json=json_set(allow_json, '$.proposed', 0) WHERE id=?", there.id);
      return storage.sql.exec<{ allow_json: string }>('SELECT allow_json FROM automations').toArray().map(({ allow_json }) => z.object({ allow: CodemodeAllowSchema.omit({ gitspace: true }).strict() }).parse(JSON.parse(allow_json)).allow);
    });
    expect(beside).toEqual([expect.objectContaining({ data: allow.data }), expect.objectContaining({ data: allow.data })]);
    const listed = (await automations.list(projectId)).automations;
    expect(listed.find(({ id }) => id === checks.id)?.action).toMatchObject({ allow: { gitspace: { machines: 'read' } } });
    expect(listed.find(({ id }) => id === there.id)?.action).not.toHaveProperty('allow.gitspace');
  });

  it('counts a proposal as approved with its whole grant only where the whole grant was shown', async () => {
    const { projectId, workspaceId, automations } = await bakery();
    const asked = { conversationId: 'c', asked: 'Watch the ovens', reason: 'Asked' };
    const [here, there] = await Promise.all(['Here', 'There'].map(async (name) => automationValue(await automations.propose({ projectId, draft: { ...draft(workspaceId), name, enabled: false }, ...asked }))));
    if (!here || !there) throw new Error('Nothing was proposed');
    expect(automationValue(await automations.approve({ projectId, automationId: here.id, revision: here.revision, by: maya })).action).toMatchObject({ allow: { data: { write: ['ovens'] } } });
    // rc.161 and older show and approve the lesser one.
    await runInDurableObject(automations, (_instance, { storage }) => { storage.sql.exec('UPDATE automations SET proposal_json=NULL, enabled=1 WHERE id=?', there.id); });
    const approved = (await automations.list(projectId)).automations.find(({ id }) => id === there.id);
    expect(approved).toMatchObject({ enabled: true, proposal: null });
    expect(approved?.action).not.toHaveProperty('allow.data');
  });

  it('stores a Space API so that the release before reads its page, and takes nothing that one saved or approved for more', () => runInDurableObject(env.SPACE_AUTHORITY.getByName(`older-api:${crypto.randomUUID()}`), async (_instance, { storage }) => {
    const api = new SpaceApiController(storage, env.CODEMODE_LOADER, { projectId: 'riverbend', workspaceId: 'ovens' });
    api.initTables();
    // What rc.161 and older ask of a draft beyond this release's schema.
    const Older = SpaceApiDraftSchema.extend({ routes: z.array(z.string()).min(1), code: z.string().min(1), allow: CodemodeAllowSchema.omit({ data: true, webFetchHosts: true }).strict() });
    const row = () => storage.sql.exec<{ active_json: string | null; proposal_json: string | null }>('SELECT active_json, proposal_json FROM space_api_config').one();
    const shows = { description: 'The ovens', allow: { models: 'none' as const, data: { show: { '/ovens': ['ovens'] } } } };
    await api.saveDirect({ approvedBy: 'maya', draft: shows });
    expect(api.view().active).toMatchObject({ routes: [], code: '', allow: { data: { show: { '/ovens': ['ovens'] } } } });
    const served = Older.parse(JSON.parse(row().active_json ?? ''));
    expect(served).toMatchObject({ routes: ['/ovens'], code: expect.stringContaining('doesn’t know') });

    const { proposal } = await api.propose({ draft: { ...shows, description: 'The ovens, tonight' }, proposedBy: 'workspace:ovens', reason: 'Asked' });
    expect(proposal).toMatchObject({ draft: { routes: [], allow: { data: { show: { '/ovens': ['ovens'] } } } } });
    const waiting = Older.parse(z.object({ draft: z.unknown() }).parse(JSON.parse(row().proposal_json ?? '')).draft);
    // Approved there, the lesser one was approved.
    storage.sql.exec('UPDATE space_api_config SET revision=revision+1, active_json=?, proposal_json=NULL', JSON.stringify(waiting));
    expect(api.view()).toMatchObject({ proposal: null, active: { description: 'The ovens, tonight', routes: ['/ovens'] } });
    expect(api.view().active).not.toHaveProperty('allow.data');
    // Approved here, the whole one is.
    const again = await api.propose({ draft: shows, proposedBy: 'workspace:ovens', reason: 'Asked' });
    expect(await api.approve({ versionHash: again.proposal?.versionHash ?? '', approvedBy: 'maya' })).toMatchObject({ proposal: null, active: { routes: [], allow: { data: { show: { '/ovens': ['ovens'] } } } } });
    // A later release may keep a grant this one doesn't know: the page still reads, and shows the lesser one.
    await api.propose({ draft: { ...shows, description: 'The ovens, later' }, proposedBy: 'workspace:ovens', reason: 'Asked' });
    storage.sql.exec("UPDATE space_api_config SET active_whole_json=json_set(active_whole_json, '$.draft.allow.later', 1), proposal_whole_json=json_set(proposal_whole_json, '$.draft.allow.later', 1)");
    expect(api.view()).toMatchObject({ active: { routes: ['/ovens'] }, proposal: { draft: { description: 'The ovens, later', routes: ['/ovens'] } } });
  }));

  it('lets a route write its own workspace’s values in the name of who called, and a trial run none', async () => {
    const { id, space, view } = await bakery();
    const api = { description: 'Scores', routes: ['/score'], allow: { models: 'none' as const, data: { write: ['scores'] } }, code: `export async function onRequest({ body }, state, ctx) {
      return { response: await ctx.data.update('scores', (now) => ({ ...now, [body.loaf]: body.score })) };
    }` };
    expect(await space.spaceApiSaveDirect(id, { approvedBy: 'maya', draft: { ...api, allow: { ...api.allow, data: { ...api.allow.data, workspaceId: 'other' } } } }).then(() => 'saved', (error: Error) => error.message)).toContain('Leave allow.data.workspaceId out');
    const request = { route: '/score', method: 'POST', body: { loaf: 'rye', score: 5 } };
    expect(JSON.parse(await space.spaceApiTest(id, JSON.stringify({ draft: api, request })))).toMatchObject({ ok: true, response: { rye: 5 } });
    expect((await view()).values).toEqual([]);
    await space.spaceApiSaveDirect(id, { approvedBy: 'maya', draft: api });
    const caller = { kind: 'oidc', jti: 'j', sub: `workspace:${id.workspaceId}:service:till`, iss: 'i', aud: 'a', ...id, scopes: [], exp: 1 };
    expect(JSON.parse(await space.spaceApiInvoke(id, JSON.stringify({ ...request, caller })))).toMatchObject({ status: 200, body: { rye: 5 } });
    expect((await view()).values).toMatchObject([{ name: 'scores', value: { rye: 5 }, writtenBy: { kind: 'route', route: '/score', by: 'service:till' } }]);
  });
});
