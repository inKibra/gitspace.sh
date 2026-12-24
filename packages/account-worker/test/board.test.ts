// `board` (`gitspace_board` over MCP): the open workspaces its caller sees, each with its state and what it waits on, from
// stored rows. Its projects are the caller's own and inside the device's scope, archived workspaces are only counted, and
// no workspace object is ever called.
import { env, listDurableObjectIds } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { procedureJsonRepresentation } from '@gitspace/protocol/json-representation';
import { emptyWorkspaceStatus, type WaitingItem, type WorkspaceStatusColor } from '@gitspace/protocol-workspace';
import { client, project, rpc, type TestClient } from './assistant-fixtures.js';

const RowSchema = z.object({
  projectId: z.string(), workspaceId: z.string(), name: z.string(), state: z.string(), stateText: z.string(), needsYou: z.boolean(), heldBy: z.array(z.string()), since: z.string().nullable(), url: z.string(),
  waitingOn: z.object({ kind: z.string(), title: z.string(), characters: z.number().optional(), more: z.number().optional() }).optional(),
}).loose();
const BoardSchema = z.object({
  asOf: z.iso.datetime(), open: z.number(), needsYou: z.number(), totals: z.record(z.string(), z.number()),
  projects: z.array(z.object({ projectId: z.string(), name: z.string(), open: z.number(), archived: z.number() })), moreProjects: z.number(),
  workspaces: z.array(RowSchema), nextOffset: z.number().nullable(),
});
const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);

async function board(from: TestClient, input: { projectId?: string; offset?: number } = {}) {
  const answered = await rpc(from, 'board', input);
  expect(answered.status, JSON.stringify(answered.body)).toBe(200);
  return BoardSchema.parse(z.object({ status: z.literal('ok'), value: z.unknown() }).parse(answered.body).value);
}

/** Workspaces of `projectId` by name, in the account's directory; `archived` names the archived ones. */
async function workspaces(projectId: string, names: readonly string[], archived: readonly string[] = []): Promise<(name: string) => string> {
  // The directory's one-time migration reads every workspace it knows: it has run before these exist.
  await index().directorySnapshot();
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const idOf = (name: string) => `${projectId}-${name.slice(0, 20)}`;
  for (const name of [...names, ...archived]) {
    await authority.putWorkspace({ id: idOf(name), projectId, kind: 'worktree', name, branch: name, phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: archived.includes(name) ? 'archived' : 'active', goalId: null, expectedRevision: 0 });
  }
  await expect.poll(async () => (await index().directorySnapshot()).workspaces.filter((workspace) => workspace.projectId === projectId && workspace.kind === 'worktree').length).toBe(names.length + archived.length);
  return idOf;
}

let cursor = 0;
/** What a workspace's object reports of itself. */
async function report(projectId: string, workspaceId: string, color: WorkspaceStatusColor, items: WaitingItem[] = [], more: { preview?: string; conflicts?: number; step?: { index: number; count: number; title: string } } = {}): Promise<void> {
  cursor += 1;
  await index().setWorkspaceStatus({
    projectId, workspaceId, status: { ...emptyWorkspaceStatus, primaryColor: color, sync: { conflicts: more.conflicts ?? 0, problems: 0 } },
    waiting: { items, more: 0 }, preview: more.preview ?? null, planStep: more.step ?? null, lastReply: null, cursor,
  });
}
const base = { since: '2026-12-01T10:00:00.000Z', characters: 24 };
const main = { id: '1', agent: null };
const ask = (title: string): WaitingItem => ({ kind: 'ask', key: 'q-ask', ...base, title, characters: title.length, conversation: main, choices: [] });

describe('board', () => {
  it('holds only a Member’s projects, and through a scoped device only the projects of its scope', async () => {
    const maya = await client();
    const [crumb, riverbend, other] = [await project(maya.principalId, 'Crumb'), await project(maya.principalId, 'Riverbend'), await project('p-sam', 'Sam only')];
    await workspaces(crumb.projectId, ['menu']);
    await workspaces(riverbend.projectId, ['oven']);
    await workspaces(other.projectId, ['secret']);

    const whole = await board(maya);
    expect(whole.projects.map((entry) => entry.name).sort()).toEqual(['Crumb', 'Riverbend']);
    expect(whole.workspaces.map((row) => row.name).sort()).toEqual(['menu', 'oven']);
    expect((await board(maya, { projectId: riverbend.projectId })).workspaces.map((row) => row.name)).toEqual(['oven']);
    const refused = await rpc(maya, 'board', { projectId: other.projectId });
    expect(refused.status).toBe(404);
    expect(JSON.stringify(refused.body)).not.toContain('secret');

    const scoped = await client(['rpc.read'], { kind: 'project', projectId: crumb.projectId });
    for (const projectId of [crumb.projectId, riverbend.projectId]) await index().putProjectMember({ projectId, principalId: scoped.principalId, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    const inScope = await board(scoped);
    expect(inScope.projects.map((entry) => entry.name)).toEqual(['Crumb']);
    expect(inScope.workspaces.map((row) => row.name)).toEqual(['menu']);
    expect((await rpc(scoped, 'board', { projectId: riverbend.projectId })).status).toBe(404);
  });

  it('counts archived workspaces without listing them, and says each open one’s state and what it waits on', async () => {
    const maya = await client(['rpc.read']);
    const { projectId } = await project(maya.principalId);
    const id = await workspaces(projectId, ['baking', 'finished', 'asks', 'approves', 'clashes', 'broken', 'subagent', 'new'], ['old-menu', 'old-oven']);
    await report(projectId, id('baking'), 'green');
    await report(projectId, id('finished'), 'blue');
    await report(projectId, id('asks'), 'orange', [ask('Which flour goes in the rye loaf?')]);
    await report(projectId, id('approves'), 'orange', [{ ...base, kind: 'plan', key: 'q-plan', title: 'Move orders to a queue', conversation: main, choices: [] }, ask('And the oven?')]);
    await report(projectId, id('clashes'), 'orange', [{ ...base, kind: 'conflict', key: 'conflict', title: 'src/menu.ts', paths: 1 }], { conflicts: 1 });
    await report(projectId, id('broken'), 'red', [{ ...base, kind: 'failed', key: 'failed:1', title: 'The model request failed', conversation: main }]);
    await report(projectId, id('subagent'), 'orange', [{ ...base, kind: 'approval', key: 'q-sub', title: 'Attach the bakery machine', conversation: { id: '7', agent: 'Mina' }, choices: [] }]);

    const read = await board(maya, { projectId });
    expect(read.projects).toEqual([expect.objectContaining({ projectId, open: 8, archived: 2 })]);
    expect(read.open).toBe(8);
    expect(read.totals).toEqual({ working: 1, person_turn: 1, question: 1, approval: 2, conflict: 1, failed: 1, not_started: 1 });
    const rows = Object.fromEntries(read.workspaces.map((row) => [row.name, [row.state, row.waitingOn?.kind ?? null, row.waitingOn?.title ?? null]]));
    expect(rows).toEqual({
      baking: ['working', null, null],
      finished: ['person_turn', null, null],
      asks: ['question', 'ask', 'Which flour goes in the rye loaf?'],
      approves: ['approval', 'plan', 'Move orders to a queue'],
      clashes: ['conflict', 'conflict', 'src/menu.ts'],
      broken: ['failed', 'failed', 'The model request failed'],
      subagent: ['approval', 'approval', 'Attach the bakery machine'],
      new: ['not_started', null, null],
    });
    expect(read.workspaces.find((row) => row.name === 'approves')?.waitingOn?.more).toBe(1);
  });

  it('puts what needs the caller first, then the latest change, and calls no workspace object', async () => {
    const maya = await client(['rpc.read']);
    const sam = await client(['rpc.read']);
    const { projectId } = await project(maya.principalId);
    await index().putProjectMember({ projectId, principalId: sam.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    const id = await workspaces(projectId, ['mayas', 'sams', 'base', 'stacked']);
    await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).setWorkspaceRelations(id('stacked'), { dependsOn: [], relatedTo: [], stackedOn: id('base') });
    await expect.poll(async () => (await index().directorySnapshot()).workspaces.find((workspace) => workspace.id === id('stacked'))?.relations?.stackedOn).toBe(id('base'));
    await env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${projectId}`).link({ projectId, subject: { kind: 'pullRequest', number: 42 }, workspaceId: id('stacked'), source: 'person', detail: 'Maya' });
    await index().claimHandle({ workspaceId: id('mayas'), principalId: maya.principalId, via: 'claim' });
    await index().claimHandle({ workspaceId: id('sams'), principalId: sam.principalId, via: 'claim' });
    const long = `${'Proofed overnight. '.repeat(20)}`;
    await report(projectId, id('mayas'), 'blue');
    await report(projectId, id('sams'), 'orange', [ask('Seeds or no seeds?')]);
    await report(projectId, id('base'), 'green');
    await index().setWorkspaceGoal({ projectId, workspaceId: id('stacked'), goal: { title: 'Loyalty stamps', emoji: null, met: 0, total: 2 } });
    await report(projectId, id('stacked'), 'green', [], { preview: `${long.slice(0, 159)}…`, step: { index: 2, count: 3, title: 'Print the stamp' } });

    const read = await board(maya, { projectId });
    expect(read.workspaces.map((row) => [row.name, row.needsYou])).toEqual([['mayas', true], ['stacked', false], ['base', false], ['sams', false]]);
    expect(read.workspaces[0]).toMatchObject({ heldBy: [maya.principalId], url: `${new URL('/', env.ACCOUNT_URL).href}?project=${projectId}&workspace=${id('mayas')}` });
    expect(read.workspaces[1]).toMatchObject({
      goal: 'Loyalty stamps', step: { index: 2, count: 3, title: 'Print the stamp' }, lastMessage: { text: `${long.slice(0, 159)}…`, cutTo: 159 },
      stackedOn: { workspaceId: id('base'), name: 'base' }, pullRequests: [{ number: 42, state: null, checks: null }],
    });
    // The same rows need Sam where he is the holder.
    expect((await board(sam, { projectId })).workspaces.filter((row) => row.needsYou).map((row) => row.name)).toEqual(['sams']);

    const called = new Set((await listDurableObjectIds(env.SPACE_AUTHORITY)).map(String));
    for (const name of ['mayas', 'sams', 'base', 'stacked']) expect(called.has(env.SPACE_AUTHORITY.idFromName(`${env.ACCOUNT_ID}:${id(name)}`).toString()), name).toBe(false);
  });

  it('gives pages of at most 24 KB that together hold every workspace once, every text cut, and counts them all', async () => {
    const maya = await client(['rpc.read']);
    const { projectId } = await project(maya.principalId, 'Riverbend Bakery');
    const names = Array.from({ length: 32 }, (_, at) => `${at}-${'w'.repeat(150)}`);
    const id = await workspaces(projectId, names);
    for (const name of names) {
      await index().claimHandle({ workspaceId: id(name), principalId: maya.principalId, via: 'claim' });
      await index().setWorkspaceGoal({ projectId, workspaceId: id(name), goal: { title: 'g'.repeat(120), emoji: null, met: 0, total: 2 } });
      await report(projectId, id(name), 'orange', [{ ...ask('q'.repeat(200)), characters: 900 }], { preview: `${'m'.repeat(159)}…`, step: { index: 1, count: 2, title: 's'.repeat(80) } });
    }
    const pages = [await board(maya, { projectId })];
    for (let next = pages[0]?.nextOffset ?? null; next !== null && pages.length < 5; next = pages.at(-1)?.nextOffset ?? null) pages.push(await board(maya, { projectId, offset: next }));
    expect(pages[0]).toMatchObject({ open: 32, needsYou: 32 });
    expect(pages[0]?.workspaces[0]?.name).toHaveLength(80);
    expect(pages[0]?.workspaces[0]?.waitingOn).toEqual({ kind: 'ask', title: `${'q'.repeat(119)}…`, characters: 900 });
    const read = pages.flatMap((page) => page.workspaces.map((row) => row.workspaceId));
    expect(read).toHaveLength(32);
    expect(new Set(read).size).toBe(32);
    for (const page of pages) expect(new TextEncoder().encode(JSON.stringify(procedureJsonRepresentation('board').encodeOutput(page))).byteLength).toBeLessThanOrEqual(24_100);
  });
});
