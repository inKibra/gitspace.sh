// What the page of an app does and an automation's script does to workspaces: each as the person who clicked or who
// switched it on, only as approved, and only in the project.
import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CodemodeAllowSchema } from '@gitspace/protocol/codemode-unit';
import { automationValue } from '../src/project-automations.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';
import { bakery, member } from './bakery.js';

afterEach(() => { vi.restoreAllMocks(); });

/** Oven Ops with its app's workspace, Ovens, and another, Timers. */
async function shop() {
  const place = await bakery(), { projectId, spaceId } = place, timers = `space-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  await authority.putWorkspace({ id: timers, projectId, kind: 'worktree', name: 'Timers', branch: 'timers', phase: 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).putWorkspaceLocation(timers, projectId);
  const theo = await member(projectId, 'lead', 'theo'), sam = await member(projectId, 'engineer', 'sam'), mina = await member(projectId, 'viewer', 'mina');
  const act = (caller: typeof theo, input: object) => caller('spaceApi.act', { projectId, spaceId, app: 'stuck', act: input });
  const nameOf = async (id: string) => (await authority.getWorkspace(id))?.name;
  return { projectId, spaceId, timers, theo, sam, mina, act, nameOf, space: env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${spaceId}`) };
}

it('does to a workspace of the project what was approved, as whoever clicked', async () => {
  const { projectId, spaceId, timers, theo, sam, mina, act, nameOf } = await shop(), elsewhere = await bakery();
  const submitted = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeSubmit').mockResolvedValue({ accepted: true, cursor: 1 });
  const moved = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeSession').mockImplementation(() => Promise.reject(new Error('reached the session')));
  // A message to the app's own agent needs no approval.
  expect(await act(theo, { act: 'message', text: 'Look at the ovens' })).toMatchObject({ status: 'ok' });
  expect(submitted.mock.lastCall).toMatchObject([{ projectId, workspaceId: spaceId, text: 'Look at the ovens' }, { principalId: theo.principalId }]);
  expect(JSON.stringify(await act(theo, { act: 'message', workspaceId: timers, text: 'Go on' }))).toContain('not approved for this');
  expect(JSON.stringify(await act(theo, { act: 'rename', workspaceId: timers, name: 'Bells' }))).toContain('not approved for this');

  expect(await theo('spaceApi.save', { projectId, spaceId, draft: { description: 'Stuck', allow: { models: 'none', github: 'none', gitspace: { act: ['message', 'rename', 'move', 'putOff', 'start'] } } } })).toMatchObject({ status: 'ok' });
  expect(await act(theo, { act: 'message', workspaceId: timers, text: 'Go on', when: 'queue' })).toMatchObject({ status: 'ok' });
  expect(submitted.mock.lastCall).toMatchObject([{ workspaceId: timers, text: 'Go on', whenBusy: 'followUp' }, { principalId: theo.principalId }]);
  // As in the chat, writing to a workspace nobody held made it Theo's, so somebody else is told to ask him.
  expect(await theo('workspace.handle.read', { workspaceId: timers })).toMatchObject({ value: { holders: [{ principalId: theo.principalId }] } });
  expect(JSON.stringify(await act(sam, { act: 'message', workspaceId: timers, text: 'And me?' }))).toContain('ask for the handle');
  expect(await act(theo, { act: 'rename', workspaceId: timers, name: 'Bells' })).toMatchObject({ status: 'ok' });
  expect(await nameOf(timers)).toBe('Bells');
  expect(JSON.stringify(await act(theo, { act: 'move', workspaceId: timers, phase: 'review' }))).toContain('reached the session');
  expect(moved.mock.lastCall).toMatchObject([{ workspaceId: timers, command: { type: 'setWorkspacePhase', phase: 'review' } }, { by: { principalId: theo.principalId } }]);
  expect(await act(theo, { act: 'putOff', workspaceId: timers })).toMatchObject({ status: 'ok' });
  expect(await theo('needsYou.workspaces', {})).toMatchObject({ value: { later: [{ workspaceId: timers, until: null }] } });
  const started = z.object({ status: z.literal('ok'), value: z.object({ workspaceId: z.string() }) }).parse(await act(theo, { act: 'start', name: 'Repair oven four', message: 'It is too cold' }));
  expect(await nameOf(started.value.workspaceId)).toBe('Repair oven four');

  expect(JSON.stringify(await act(theo, { act: 'archive', workspaceId: timers }))).toContain('not approved for this');
  expect(JSON.stringify(await act(theo, { act: 'rename', workspaceId: elsewhere.spaceId, name: 'Mine' }))).toContain('No workspace of this project');
  // Who only looks renames nothing here either.
  expect(await act(mina, { act: 'rename', workspaceId: timers, name: 'Mina’s' })).toMatchObject({ status: 'error' });
  expect(await nameOf(timers)).toBe('Bells');
}, 60_000);

it('saves a value its page changed, runs only scripts it names, and tells its agent of an error once for each version of the page', async () => {
  const { projectId, spaceId, theo, mina, act, space } = await shop(), place = { projectId, workspaceId: spaceId };
  await theo('spaceApi.save', { projectId, spaceId, draft: { description: 'Scores', allow: { models: 'none', github: 'none', data: { write: ['scores'], show: { '/scores': ['scores'] } }, gitspace: { scripts: ['repair-oven'] } } } });
  expect(await act(theo, { act: 'save', name: 'scores', value: { rye: 5 }, revision: 0 })).toMatchObject({ status: 'ok', value: {} });
  expect(await act(theo, { act: 'save', name: 'scores', value: { rye: 1 }, revision: 0 })).toMatchObject({ value: { moved: { value: { rye: 5 }, revision: 1 } } });
  expect(JSON.parse(await space.workspaceData(place))).toMatchObject({ values: [{ name: 'scores', value: { rye: 5 }, writtenBy: { kind: 'person', principalId: theo.principalId } }] });
  expect(JSON.stringify(await act(theo, { act: 'save', name: 'other', value: 1, revision: 0 }))).toContain('allow.data.write');
  expect(JSON.stringify(await act(mina, { act: 'save', name: 'scores', value: 1, revision: 1 }))).toContain('only looks');

  const ran = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeRunScript').mockResolvedValue({ exitCode: 0, output: 'Exit code: 0' });
  expect(await act(theo, { act: 'run', script: 'repair-oven', inputs: { OVEN: 'four' } })).toMatchObject({ value: { ran: { exitCode: 0 } } });
  expect(ran.mock.lastCall).toMatchObject([place, { principalId: theo.principalId, script: 'repair-oven', inputs: { OVEN: 'four' } }]);
  expect(JSON.stringify(await act(theo, { act: 'run', script: 'drop-tables', inputs: {} }))).toContain('allow.gitspace.scripts');
  expect(ran).toHaveBeenCalledTimes(1);

  await runInDurableObject(space, async (instance) => {
    const told: { text: string }[] = [];
    Reflect.set(instance, 'submitPrompt', async (input: { text: string }) => { told.push(input); });
    const broke = (page: string) => instance.runtimeAppBroke(place, { app: 'scores', page, why: 'rye is not defined' });
    for (const page of ['v1', 'v1', 'v2']) await broke(page);
    expect(told.map(({ text }) => text)).toEqual([expect.stringContaining('drive://workspace/apps/scores.html'), expect.stringContaining('rye is not defined')]);
    for (const page of ['v3', 'v4', 'v5', 'v6', 'v7']) await broke(page);
    expect(told).toHaveLength(5);
  });
}, 60_000);

it('lets an automation act as whoever switched it on, only as granted, and never into Ship', async () => {
  const { projectId, timers, theo, nameOf } = await shop(), automations = env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const run = async (input: string, act: string[] = ['rename', 'move', 'message']) => {
    const code = `export async function onEvent(event, state, ctx) { await ctx.gitspace.act(${input}); return { state, summary: 'Done' }; }`;
    const draft = { name: `Tidy ${crypto.randomUUID()}`, trigger: { kind: 'manual' as const }, conditions: [], enabled: true, action: { kind: 'codemode' as const, code, allow: CodemodeAllowSchema.parse({ models: 'none', github: 'none', gitspace: { act } }) } };
    const { id } = automationValue(await automations.create({ projectId, by: { principalId: theo.principalId, name: 'Theo' }, draft }));
    automationValue(await automations.runNow({ projectId, automationId: id, requestedBy: 'Theo' }));
    let outcome: string | null | undefined;
    await expect.poll(async () => { outcome = automationValue(await automations.runs({ projectId, automationId: id }))[0]?.outcome; return outcome; }).toBeTruthy();
    return outcome;
  };
  expect(await run(`'rename', { workspaceId: '${timers}', name: 'Bells' }`)).toContain('Done');
  expect(await nameOf(timers)).toBe('Bells');
  expect(await run(`'move', { workspaceId: '${timers}', phase: 'ship' }`)).toMatch(/Ship/u);
  expect(await run(`'archive', { workspaceId: '${timers}' }`)).toContain('not granted');
  const sent = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationMessage').mockResolvedValue(undefined);
  expect(await run(`'message', { workspaceId: '${timers}', text: 'Still stuck?' }`)).toContain('Done');
  expect(sent.mock.lastCall).toMatchObject([{ workspaceId: timers }, { text: expect.stringContaining('Still stuck?'), whenBusy: 'steer' }]);
  // Nobody comes to hold what an automation wrote to.
  expect(await theo('workspace.handle.read', { workspaceId: timers })).toMatchObject({ value: { holders: [] } });
}, 60_000);
