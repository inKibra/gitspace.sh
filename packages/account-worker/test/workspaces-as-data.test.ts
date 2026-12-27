// The open workspaces as data. A route shows each reader those they may see, of the projects that were approved. An
// automation reads as whoever switched it on, by what they may see at that moment, and passes on little of other projects.
import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { CodemodeAllowSchema, SpaceApiDraftSchema } from '@gitspace/protocol/codemode-unit';
import { automationValue } from '../src/project-automations.js';
import { bakery, member } from './bakery.js';
import { ask, index, report, workspaces } from './board-fixtures.js';

const AnswerSchema = z.object({ status: z.literal('ok'), value: z.object({ status: z.number(), workspaces: z.object({ projects: z.array(z.string()), lastMessages: z.boolean() }).optional(), body: z.unknown() }) });
const BodySchema = z.object({ more: z.number(), workspaces: z.array(z.looseObject({ name: z.string() })) });

/** Oven Ops and Storefront, each with workspaces that said something. Mina is in the first, Theo in both. */
async function shops() {
  const { projectId, spaceId } = await bakery(), other = (await bakery()).projectId;
  const here = await workspaces(projectId, ['timers']).catch(() => (name: string) => `${projectId}-${name}`), there = await workspaces(other, ['window']).catch(() => (name: string) => `${other}-${name}`);
  await report(projectId, here('timers'), 'orange', [ask('Which oven first?')], { preview: 'The timers count down now.', step: { index: 2, count: 3, title: 'Ring the bell' } });
  await report(other, there('window'), 'green', [], { preview: 'Painting the window.' });
  const mina = await member(projectId, 'lead', 'mina'), theo = await member(projectId, 'lead', 'theo');
  await index().putProjectMember({ projectId: other, principalId: theo.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
  return { projectId, spaceId, other, here, there, mina, theo };
}

it('shows each reader of a route the workspaces they may see, of the projects that were approved', async () => {
  const { projectId, spaceId, other, mina, theo } = await shops();
  const place = { projectId, workspaceId: spaceId }, space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${spaceId}`);
  const save = (gitspace: object) => space.spaceApiSaveDirect(place, { approvedBy: 'Theo', draft: { description: 'The board', allow: { models: 'none', github: 'none', gitspace } } });
  const read = async (call: typeof mina) => {
    const { value } = AnswerSchema.parse(await call('spaceApi.call', { projectId, spaceId, app: 'board', route: '/board', method: 'GET' }));
    return { ...value, rows: BodySchema.parse(value.body).workspaces };
  };

  await save({ workspaces: { projects: [projectId, other], lastMessages: true }, show: { '/board': 'workspaces' } });
  const theirs = await read(theo), hers = await read(mina);
  expect(theirs.rows.map(({ name }) => name).toSorted()).toEqual(['Ovens', 'Ovens', 'timers', 'window']);
  expect(theirs.workspaces).toEqual({ projects: expect.arrayContaining([projectId, other]), lastMessages: true });
  expect(hers.rows.map(({ name }) => name).toSorted()).toEqual(['Ovens', 'timers']);
  expect(hers.workspaces).toEqual({ projects: [projectId], lastMessages: true });
  expect(JSON.stringify(hers)).not.toContain(other);
  expect(hers.rows.find(({ name }) => name === 'timers')).toMatchObject({
    projectId, project: expect.stringContaining('Riverbend'), state: 'question', waitingOn: { kind: 'ask', title: 'Which oven first?' }, lastMessage: { text: 'The timers count down now.' }, phase: 'code',
  });

  // Not granted, the last messages stay out; nothing but reading, and nobody but a person.
  await save({ workspaces: { projects: 'this' }, show: { '/board': 'workspaces' } });
  const without = await read(theo);
  expect(without.rows.map(({ name }) => name).toSorted()).toEqual(['Ovens', 'timers']);
  expect(JSON.stringify(without)).not.toContain('count down');
  expect(AnswerSchema.parse(await mina('spaceApi.call', { projectId, spaceId, app: 'board', route: '/board', method: 'POST', body: {} })).value.status).toBe(405);
  const till = { route: '/board', method: 'GET', caller: { kind: 'oidc', sub: `workspace:${spaceId}:service:till` } };
  expect(JSON.parse(await space.spaceApiInvoke(place, JSON.stringify(till)))).toMatchObject({ status: 403, body: { error: expect.stringContaining('open it signed in') } });
  await expect(runInDurableObject(space, (instance) => instance.spaceApiSaveDirect(place, { approvedBy: 'Theo', draft: { description: 'A script', routes: ['/board'], code: 'export async function onRequest(request, state, ctx) { return { body: await ctx.gitspace.workspaces() }; }', allow: CodemodeAllowSchema.parse({ models: 'none', gitspace: { workspaces: {}, show: { '/other': 'workspaces' } } }) } })
    .then(() => 'saved', (error: Error) => error.message))).resolves.toContain('its script doesn\'t read them');

  // rc.164 refuses `gitspace` in the draft kept whole: it stands beside it there.
  await save({ workspaces: { projects: 'this' }, show: { '/board': 'workspaces' } });
  const kept = await runInDurableObject(space, (_instance, { storage }) => storage.sql.exec<{ active_whole_json: string }>('SELECT active_whole_json FROM space_api_config').one().active_whole_json);
  const Then = z.object({ revision: z.number(), draft: SpaceApiDraftSchema.extend({ allow: CodemodeAllowSchema.omit({ gitspace: true }).strict() }) });
  expect(Then.parse(JSON.parse(kept)).draft).toMatchObject({ routes: [] });
}, 60_000);

it('reads for an automation as whoever switched it on, tells little of other projects, and writes nothing once they see none', async () => {
  const { projectId, spaceId, other, theo } = await shops();
  const automations = env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${projectId}`), space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${spaceId}`);
  const code = 'export async function onEvent(event, state, ctx) { const seen = await ctx.gitspace.workspaces(); await ctx.data.update("board", () => seen); return { state, summary: seen.length + " workspaces" }; }';
  const allow = CodemodeAllowSchema.parse({ models: 'none', github: 'none', gitspace: { workspaces: { projects: [projectId, other], lastMessages: true } }, data: { workspaceId: spaceId, write: ['board'] } });
  const check = automationValue(await automations.create({ projectId, by: { principalId: theo.principalId, name: 'Theo' }, draft: { name: 'Board', trigger: { kind: 'manual' }, conditions: [], enabled: true, action: { kind: 'codemode', code, allow } } }));
  const run = async () => {
    automationValue(await automations.runNow({ projectId, automationId: check.id, requestedBy: 'Theo' }));
    return automationValue(await automations.runs({ projectId, automationId: check.id }))[0];
  };
  const written = async () => z.object({ values: z.array(z.object({ revision: z.number(), value: z.array(z.looseObject({ name: z.string(), projectId: z.string() })) })) }).parse(JSON.parse(await space.workspaceData({ projectId, workspaceId: spaceId }))).values[0];

  await run();
  await expect.poll(written).toBeDefined();
  const first = await written();
  expect(first?.value.find(({ name }) => name === 'timers')).toMatchObject({ lastMessage: { text: 'The timers count down now.' }, waitingOn: { title: 'Which oven first?' } });
  // Everybody in the project sees what the check makes of the other one.
  const window = first?.value.find(({ name }) => name === 'window');
  expect(window).toMatchObject({ projectId: other, state: 'working', heldBy: [] });
  expect(window).not.toHaveProperty('lastMessage');
  expect(first?.value[0]).not.toHaveProperty('needsYou');

  // Out of the one project, only the other is left; out of both, nothing is written over what is there.
  await index().removeProjectMember(other, theo.principalId);
  await run();
  await expect.poll(async () => (await written())?.value.map(({ name }) => name).toSorted()).toEqual(['Ovens', 'timers']);
  const before = (await written())?.revision;
  await index().removeProjectMember(projectId, theo.principalId);
  await run();
  await expect.poll(async () => automationValue(await automations.runs({ projectId, automationId: check.id }))[0]?.outcome).toContain('Theo, who switched it on, no longer sees the workspaces it reads');
  expect((await written())?.revision).toBe(before);
}, 60_000);
