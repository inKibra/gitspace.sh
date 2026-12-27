// `waitFor` (`gitspace_wait_for` over MCP): a person's agent asks once and is told when the board comes to something, or
// what changed by the time it is up. The object that receives the rows' changes watches, so these tests change rows and
// read what the wait answers; a call given `callSeconds: 0` only looks.
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { OPEN_WAITS_MAX, type WaitUntil } from '@gitspace/protocol/board-watch';
import { emptyWorkspaceStatus } from '@gitspace/protocol-workspace';
import { ANSWERS_MAX } from '../src/board-watches.js';
import { client, project, rpc, type TestClient } from './assistant-fixtures.js';
import { ask, index, report, workspaces } from './board-fixtures.js';

const SideSchema = z.object({ state: z.string(), stateText: z.string(), phase: z.string().nullable(), needsYou: z.boolean(), waitingOn: z.object({ kind: z.string(), title: z.string() }).loose().optional() }).nullable();
const AnswerSchema = z.object({
  outcome: z.string(), already: z.boolean().optional(), handle: z.string().optional(), message: z.string().optional(), error: z.string().optional(), asked: z.iso.datetime(), until: z.iso.datetime(), asOf: z.iso.datetime(),
  workspaces: z.array(z.object({ projectId: z.string(), workspaceId: z.string(), name: z.string(), met: z.boolean(), before: SideSchema, now: SideSchema, between: z.array(z.string()).optional(), url: z.string() })), moreWorkspaces: z.number(),
});
type Answer = z.infer<typeof AnswerSchema>;
interface WaitInput { projectId?: string; workspaceIds?: string[]; until?: WaitUntil; all?: boolean; timeoutSeconds?: number; callSeconds?: number; handle?: string; cancel?: boolean }

async function waitFor(from: TestClient, input: WaitInput): Promise<Answer> {
  const answered = await rpc(from, 'waitFor', input);
  expect(answered.status, JSON.stringify(answered.body)).toBe(200);
  return AnswerSchema.parse(z.object({ status: z.literal('ok'), value: z.unknown() }).parse(answered.body).value);
}
/** Starts a wait that does not hold yet, and answers its handle. */
async function begin(from: TestClient, input: WaitInput): Promise<string> {
  const answer = await waitFor(from, { ...input, callSeconds: 0 });
  expect(answer).toMatchObject({ outcome: 'still waiting', workspaces: [] });
  return z.string().parse(answer.handle);
}
const look = (from: TestClient, handle: string) => waitFor(from, { handle, callSeconds: 0 });
const question: WaitUntil = { kind: 'state', states: ['question'] };
const script = (source: string): WaitUntil => ({ kind: 'script', script: source });
const stored = () => runInDurableObject(index(), (_instance, state) => state.storage.sql.exec<{ id: string; before_json: string | null; answer_json: string | null }>('SELECT id,before_json,answer_json FROM board_waits').toArray());
/** Moves a wait's deadline `ms` into the past, as if it had been asked that much earlier. */
const age = (handle: string, ms: number) => runInDurableObject(index(), (_instance, state) => { state.storage.sql.exec('UPDATE board_waits SET expires_at=? WHERE id=?', Date.now() - ms, handle); });

async function bakery(names: readonly string[] = ['oven', 'menu', 'till']) {
  const maya = await client(['rpc.read']);
  const { projectId } = await project(maya.principalId, 'Crumb');
  const id = await workspaces(projectId, names);
  return { maya, projectId, id };
}

describe('waitFor', () => {
  it('reports a state that came and went between two calls, with the workspace before and then', async () => {
    const { maya, projectId, id } = await bakery();
    await report(projectId, id('oven'), 'green');
    const handle = await begin(maya, { projectId, until: question });
    await report(projectId, id('oven'), 'orange', [ask('Rye or wheat?')]);
    await report(projectId, id('oven'), 'green');

    const answer = await look(maya, handle);
    expect(answer).toMatchObject({ outcome: 'happened', moreWorkspaces: 0 });
    expect(answer.already).toBeUndefined();
    expect(answer.workspaces).toEqual([{
      projectId, workspaceId: id('oven'), name: 'oven', met: true, url: `${new URL('/', env.ACCOUNT_URL).href}?project=${projectId}&workspace=${id('oven')}`,
      before: { state: 'working', stateText: 'working', phase: 'code', needsYou: false },
      now: { state: 'question', stateText: 'waiting for an answer', phase: 'code', needsYou: true, waitingOn: { kind: 'ask', title: 'Rye or wheat?' } },
    }]);
    // A reply lost on the way is read again; the wait itself, with its board, is gone.
    expect(await look(maya, handle)).toEqual(answer);
    expect(await stored()).toEqual([{ id: handle, before_json: null, answer_json: expect.any(String) }]);
  });

  it('answers a call that is holding when it happens, not when the call would end', async () => {
    const { maya, projectId, id } = await bakery();
    const started = Date.now();
    const holding = waitFor(maya, { projectId, until: question, callSeconds: 20 });
    await expect.poll(async () => (await stored()).length).toBe(1);
    await report(projectId, id('menu'), 'orange', [ask('Seeds?')]);
    expect(await holding).toMatchObject({ outcome: 'happened', workspaces: [{ name: 'menu', met: true }] });
    expect(Date.now() - started).toBeLessThan(10_000);

    // A phase is changed in another object, which publishes it to this one.
    const moved = Date.now();
    const reviewing = waitFor(maya, { projectId, until: { kind: 'phase', phases: ['review'] }, callSeconds: 20 });
    await expect.poll(async () => (await stored()).filter((row) => row.answer_json === null).length).toBe(1);
    await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).commitWorkspacePhase(id('oven'), 'review');
    expect(await reviewing).toMatchObject({ outcome: 'happened', workspaces: [{ name: 'oven', met: true }] });
    expect(Date.now() - moved).toBeLessThan(10_000);
  });

  it('ends with what had changed when its time was up, and nothing that changed after', async () => {
    const { maya, projectId, id } = await bakery();
    await report(projectId, id('oven'), 'green');
    await report(projectId, id('menu'), 'green');
    const handle = await begin(maya, { projectId, timeoutSeconds: 600 });
    await report(projectId, id('oven'), 'orange', [ask('Rye or wheat?')]);
    await report(projectId, id('oven'), 'green');
    await report(projectId, id('menu'), 'blue');
    await age(handle, 1_000);
    await report(projectId, id('till'), 'red');

    const answer = await look(maya, handle);
    expect(answer.outcome).toBe('time is up');
    expect(answer.asOf).toBe(answer.until);
    expect(answer.workspaces.map((row) => [row.name, row.before?.state, row.between ?? [], row.now?.state]).sort()).toEqual([
      ['menu', 'working', [], 'person_turn'], ['oven', 'working', ['waiting for an answer'], 'working'],
    ]);
  });

  it('lets a call hold until the wait’s own deadline when that comes first', async () => {
    const { maya, projectId } = await bakery();
    expect(await waitFor(maya, { projectId, until: question, timeoutSeconds: 1, callSeconds: 20 })).toMatchObject({ outcome: 'time is up', workspaces: [] });
  });

  it('answers at once, saying so and keeping nothing, when it holds already', async () => {
    const { maya, projectId, id } = await bakery();
    await report(projectId, id('oven'), 'orange', [ask('Rye or wheat?')]);
    const answer = await waitFor(maya, { projectId, until: question });
    expect(answer).toMatchObject({ outcome: 'happened', already: true, workspaces: [{ name: 'oven', met: true, before: { state: 'question' }, now: { state: 'question' } }] });
    expect(answer.workspaces).toHaveLength(1);
    expect(answer.handle).toBeUndefined();
    expect(await waitFor(maya, { projectId, until: { kind: 'needsYou' } })).toMatchObject({ outcome: 'happened', already: true });
    expect(await waitFor(maya, { projectId, until: script('(before, now) => ({ happened: now.some((row) => row.name === "oven"), message: "The oven is there" })') })).toMatchObject({ outcome: 'happened', already: true, message: 'The oven is there', workspaces: [] });
    expect((await stored()).filter((row) => row.before_json !== null)).toEqual([]);
  });

  it('waits for every named workspace to reach a phase with `all`', async () => {
    const { maya, projectId, id } = await bakery();
    const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
    const named = { workspaceIds: [id('oven'), id('menu')], until: { kind: 'phase', phases: ['review'] } } satisfies WaitInput;
    const every = await begin(maya, { ...named, all: true });
    const any = await begin(maya, named);
    await authority.commitWorkspacePhase(id('oven'), 'review');
    await expect.poll(async () => (await look(maya, any)).outcome).toBe('happened');
    expect((await look(maya, every)).outcome).toBe('still waiting');
    await authority.commitWorkspacePhase(id('menu'), 'review');
    await expect.poll(async () => (await look(maya, every)).outcome).toBe('happened');
    expect((await look(maya, every)).workspaces.map((row) => [row.name, row.met, row.before?.phase, row.now?.phase]).sort()).toEqual([['menu', true, 'code', 'review'], ['oven', true, 'code', 'review']]);
  });

  it('counts a workspace joining or leaving the board as a change, and its latest message as none', async () => {
    const { maya, projectId, id } = await bakery(['oven']);
    await report(projectId, id('oven'), 'green');
    const handle = await begin(maya, { projectId, until: { kind: 'change' } });
    await report(projectId, id('oven'), 'green', [], { preview: 'Preheating' });
    expect((await look(maya, handle)).outcome).toBe('still waiting');
    await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).commitWorkspaceLifecycle(id('oven'), 'archived');
    await expect.poll(async () => (await look(maya, handle)).outcome).toBe('happened');
    expect((await look(maya, handle)).workspaces).toMatchObject([{ name: 'oven', before: { state: 'working' }, now: null }]);
  });

  it('never tells a Member of a project they are not in, by condition, name or script', async () => {
    const { maya, projectId, id } = await bakery();
    const other = await project('p-sam', 'Riverbend');
    const secret = await workspaces(other.projectId, ['secret-recipe']);
    for (const input of [{ projectId: other.projectId }, { workspaceIds: [secret('secret-recipe')] }]) {
      const refused = await rpc(maya, 'waitFor', { ...input, until: { kind: 'change' }, callSeconds: 0 });
      // A project named is refused before the wait begins; a list of workspaces is the wait's to read.
      expect(refused.status).toBe('projectId' in input ? 403 : 404);
      expect(JSON.stringify(refused.body)).not.toContain('Riverbend');
    }
    const everything = await begin(maya, { until: { kind: 'change' } });
    const named = await begin(maya, { until: script('(before, now) => before.some((row, at) => row.since !== now.find((other) => other.workspaceId === row.workspaceId)?.since) && { happened: true, message: now.map((row) => `${row.project}/${row.name}`).sort().join() }') });
    await report(other.projectId, secret('secret-recipe'), 'orange', [ask('Which butter?')]);
    expect((await look(maya, everything)).outcome).toBe('still waiting');
    expect((await look(maya, named)).outcome).toBe('still waiting');
    await report(projectId, id('oven'), 'green');
    expect((await look(maya, everything)).workspaces.map((row) => row.name)).toEqual(['oven']);
    expect(await look(maya, named)).toMatchObject({ outcome: 'happened', message: 'Crumb/menu,Crumb/oven,Crumb/till' });
  });

  it('tells someone removed from a project nothing more of it, nor what was answered before they read it', async () => {
    const { maya, projectId, id } = await bakery(['oven']);
    const second = await project(maya.principalId, 'Riverbend');
    const mill = await workspaces(second.projectId, ['mill']);
    const before = {
      change: await begin(maya, { until: { kind: 'change' } }), state: await begin(maya, { until: question }), time: await begin(maya, {}), only: await begin(maya, { projectId: second.projectId, until: question }),
      script: await begin(maya, { until: script('(before, now) => now.some((row) => row.state === "question") && { happened: true, message: now.map((row) => row.waitingOn?.title ?? row.name).join() }') }),
    };
    await report(second.projectId, mill('mill'), 'orange', [ask('Spelt or emmer?')]);
    await age(before.time, 0);
    await report(second.projectId, mill('mill'), 'orange', [ask('Emmer or spelt?')]);
    await expect.poll(async () => (await stored()).filter((row) => row.answer_json !== null).length).toBe(5);
    await index().removeProjectMember(second.projectId, maya.principalId);

    expect(await look(maya, before.change)).toMatchObject({ outcome: 'still waiting' });
    expect(await look(maya, before.state)).toMatchObject({ outcome: 'still waiting' });
    expect(await look(maya, before.script)).toMatchObject({ outcome: 'still waiting' });
    expect(await look(maya, before.time)).toMatchObject({ outcome: 'time is up', workspaces: [], moreWorkspaces: 0 });
    expect((await rpc(maya, 'waitFor', { handle: before.only, callSeconds: 0 })).status).toBe(404);
    await report(second.projectId, mill('mill'), 'red');
    expect(await look(maya, before.change)).toMatchObject({ outcome: 'still waiting' });
    // What they still see goes on being watched.
    await report(projectId, id('oven'), 'orange', [ask('Rye or wheat?')]);
    expect((await look(maya, before.change)).workspaces.map((row) => row.name)).toEqual(['oven']);
    expect((await look(maya, before.state)).workspaces.map((row) => row.name)).toEqual(['oven']);
    expect(await look(maya, before.script)).toMatchObject({ outcome: 'happened', message: 'Rye or wheat?' });
  });

  it('watches only the projects of a scoped device, and answers a wait to its own person alone', async () => {
    const { maya, projectId, id } = await bakery(['oven']);
    const second = await project(maya.principalId, 'Riverbend');
    const mill = await workspaces(second.projectId, ['mill']);
    const scoped = await client(['rpc.read'], { kind: 'project', projectId });
    for (const target of [projectId, second.projectId]) await index().putProjectMember({ projectId: target, principalId: scoped.principalId, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    const handle = await begin(scoped, { until: { kind: 'change' } });
    await report(second.projectId, mill('mill'), 'red');
    expect((await look(scoped, handle)).outcome).toBe('still waiting');
    for (const input of [{ handle }, { handle, cancel: true }]) expect((await rpc(maya, 'waitFor', { ...input, ...('cancel' in input ? {} : { callSeconds: 0 }) })).status).toBe(404);
    await report(projectId, id('oven'), 'red');
    expect((await look(scoped, handle)).workspaces.map((row) => row.name)).toEqual(['oven']);
  });

  it('gives a script the board before and now for every change, in order, and its message to the caller', async () => {
    const { maya, projectId, id } = await bakery(['oven']);
    await report(projectId, id('oven'), 'green');
    const handle = await begin(maya, { projectId, until: script(`(before, now) => {
      // Comments, a trailing semicolon and a helper are fine.
      const of = (rows) => rows.find((row) => row.name === 'oven');
      return of(before).state === 'working' && of(now).state === 'failed' ? { happened: true, message: of(now).waitingOn?.title ?? of(before).stateText + ' then ' + of(now).stateText } : false;
    };`) });
    await report(projectId, id('oven'), 'red');
    await report(projectId, id('oven'), 'green');
    await expect.poll(async () => (await look(maya, handle)).outcome).toBe('happened');
    expect(await look(maya, handle)).toMatchObject({ message: 'working then failed', workspaces: [{ name: 'oven', now: { state: 'failed' } }] });
  });

  it('ends the wait for a merge once the workspace has worked and stopped, not on the state it was in before the prompt', async () => {
    const { maya, projectId, id } = await bakery(['oven']);
    await report(projectId, id('oven'), 'blue');
    // The script of `MERGE_CALLS` (`mcp-server/src/descriptions/workspaces.ts`).
    const handle = await begin(maya, { workspaceIds: [id('oven')], until: script('(before, now) => now[0].since !== before[0].since && now[0].state !== \'working\'') });
    expect(await look(maya, handle)).toMatchObject({ outcome: 'still waiting' });
    await report(projectId, id('oven'), 'green');
    expect(await look(maya, handle)).toMatchObject({ outcome: 'still waiting' });
    await report(projectId, id('oven'), 'blue');
    await expect.poll(async () => (await look(maya, handle)).outcome).toBe('happened');
  });

  it('gives a script no network, secret, model or other capability', async () => {
    const { maya, projectId } = await bakery(['oven']);
    const outside = vi.spyOn(globalThis, 'fetch');
    const said = async (source: string) => waitFor(maya, { projectId, until: script(source), callSeconds: 5 });
    expect(await said('async () => { await fetch("https://example.com"); return true; }')).toMatchObject({ outcome: 'script failed', error: expect.stringContaining('fetch') });
    // Written past the static check, it still has no way out.
    expect(await said('async () => { const name = ["fe", "tch"].join(""); const answer = await globalThis[name]("https://example.com"); return { happened: true, message: await answer.text() }; }')).toMatchObject({ outcome: 'script failed' });
    expect(await said('async (before, now, ctx) => ({ happened: true, message: JSON.stringify([typeof ctx, typeof process, typeof require]) })')).toMatchObject({ message: '["undefined","undefined","undefined"]' });
    // One that closes the function and exports its own handler gets the handler's context, with every capability refused.
    const refusals: [string, string][] = [
      ['ctx.judge({})', 'without declaring'], ['ctx.board()', 'without declaring'], ['ctx["jud" + "ge"]({})', 'model call limit (0)'],
      ['ctx["bo" + "ard"]()', 'is not granted'], ['ctx["web" + "Fetch"]({ url: "https://example.com" })', 'is not granted'],
    ];
    for (const [call, error] of refusals) {
      expect(await said(`() => true); export const onEvent = async (event, state, ctx) => { await ${call}; return true; }; (0`), call).toMatchObject({ outcome: 'script failed', error: expect.stringContaining(error) });
    }
    expect(await said('() => true); import { env } from "cloudflare:workers"; export const onEvent = () => ({ happened: true, message: JSON.stringify(Object.keys(env)) }); (0')).toMatchObject({ outcome: 'happened', message: '[]' });
    expect(outside.mock.calls.filter(([target]) => String(target).includes('example.com'))).toEqual([]);
    outside.mockRestore();
  });

  it('ends with the error of a script that throws, answers something else or runs too long', async () => {
    const { maya, projectId, id } = await bakery(['oven']);
    const handle = await begin(maya, { projectId, until: script('(before, now) => { if (now[0].state === "failed") throw new Error("No oven left"); return false; }') });
    await report(projectId, id('oven'), 'red');
    await expect.poll(async () => (await look(maya, handle)).outcome).toBe('script failed');
    expect(await look(maya, handle)).toMatchObject({ error: 'No oven left' });
    expect(await waitFor(maya, { projectId, until: script('() => "yes"'), callSeconds: 5 })).toMatchObject({ outcome: 'script failed', error: expect.stringContaining('must return') });
    expect(await waitFor(maya, { projectId, until: script('() => new Promise(() => {})'), callSeconds: 10 })).toMatchObject({ outcome: 'script failed', error: expect.stringContaining('2000 ms') });
    expect(await waitFor(maya, { projectId, until: script('not a function ('), callSeconds: 5 })).toMatchObject({ outcome: 'script failed' });
  });

  it('forgets a cancelled wait, ending the call that holds for it', async () => {
    const { maya, projectId, id } = await bakery(['oven']);
    const handle = await begin(maya, { projectId, until: question });
    const holding = rpc(maya, 'waitFor', { handle, callSeconds: 20 });
    expect(await waitFor(maya, { handle, cancel: true })).toMatchObject({ outcome: 'cancelled' });
    expect((await holding).status).toBe(404);
    expect(await stored()).toEqual([]);
    await report(projectId, id('oven'), 'orange', [ask('Rye or wheat?')]);
    expect((await rpc(maya, 'waitFor', { handle, callSeconds: 0 })).status).toBe(404);
  });

  it('keeps at most twenty open waits a person, and forgets answers nobody read in a day', async () => {
    const { maya, projectId, id } = await bakery(['oven']);
    const handles: string[] = [];
    for (let open = 0; open < OPEN_WAITS_MAX; open += 1) handles.push(await begin(maya, { projectId, until: question }));
    const refused = await rpc(maya, 'waitFor', { projectId, until: question, callSeconds: 0 });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain('20 waits open');
    // Another person has their own.
    const sam = await client(['rpc.read']);
    await index().putProjectMember({ projectId, principalId: sam.principalId, roleId: 'engineer', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    await begin(sam, { projectId, until: question });
    // One whose time is up, read or not, makes room; so does one cancelled.
    await age(z.string().parse(handles[1]), 1);
    await begin(maya, { projectId, until: question });
    await waitFor(maya, { handle: z.string().parse(handles[0]), cancel: true });
    await begin(maya, { projectId, until: question });
    await runInDurableObject(index(), (_instance, state) => { state.storage.sql.exec('UPDATE board_waits SET drop_at=?', Date.now() - 1); });
    await report(projectId, id('oven'), 'green');
    expect(await stored()).toEqual([]);
  });

  it('keeps a person’s newest hundred answers, and every wait still open', async () => {
    const { maya, projectId } = await bakery(['oven']);
    const open = await begin(maya, { projectId, until: question });
    const answered = await begin(maya, { projectId, until: question });
    await runInDurableObject(index(), (_instance, state) => {
      state.storage.sql.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<=${ANSWERS_MAX})
        INSERT INTO board_waits SELECT 'old-'||i,principal_id,wait_json,NULL,'[]','[]','{}',created_at,expires_at,drop_at-i FROM board_waits,n WHERE id=?`, answered);
    });
    await begin(maya, { projectId, until: question });
    const kept = await runInDurableObject(index(), (_instance, state) => state.storage.sql.exec<{ id: string }>('SELECT id FROM board_waits').toArray().map((row) => row.id));
    expect(kept.filter((handle) => handle.startsWith('old-'))).toHaveLength(ANSWERS_MAX);
    expect(kept).not.toContain(`old-${ANSWERS_MAX + 1}`);
    expect(kept).toContain(open);
  });

  it('refuses a handle with a new question, a cancel without one, and more workspaces than it may name', async () => {
    const { maya, projectId } = await bakery(['oven']);
    const handle = await begin(maya, { projectId, until: question });
    for (const input of [{ handle, until: question }, { cancel: true }, { workspaceIds: [] }, { workspaceIds: Array.from({ length: 51 }, (_, at) => `w-${at}`) }]) {
      expect((await rpc(maya, 'waitFor', input)).status, JSON.stringify(input)).toBe(409);
    }
  });

  it('survives a restart of the object, a script’s unread boards included', async () => {
    const { maya, projectId, id } = await bakery(['oven']);
    await report(projectId, id('oven'), 'green');
    const state = await begin(maya, { projectId, until: question });
    const scripted = await begin(maya, { projectId, until: script('(before, now) => now[0].state === "question" && { happened: true, message: now[0].waitingOn.title }') });
    let unread = 0;
    await runInDurableObject(index(), async (instance, object) => {
      const status = { projectId, workspaceId: id('oven'), preview: null, planStep: null, lastReply: null };
      instance.setWorkspaceStatus({ ...status, status: { ...emptyWorkspaceStatus, primaryColor: 'orange' }, waiting: { items: [ask('Rye or wheat?')], more: 0 }, cursor: 1_000_000 });
      instance.setWorkspaceStatus({ ...status, status: { ...emptyWorkspaceStatus, primaryColor: 'green' }, waiting: { items: [], more: 0 }, cursor: 1_000_001 });
      unread = z.array(z.unknown()).parse(JSON.parse(object.storage.sql.exec<{ steps_json: string }>('SELECT steps_json FROM board_waits WHERE id=?', scripted).one().steps_json)).length;
      await object.storage.sync();
      object.abort('restart');
    }).catch(() => undefined);
    expect(unread).toBe(2);
    expect(await look(maya, state)).toMatchObject({ outcome: 'happened', workspaces: [{ now: { state: 'question' } }] });
    expect(await look(maya, scripted)).toMatchObject({ outcome: 'happened', message: 'Rye or wheat?' });
  });

  it('adds its tables to an object written before them, keeping its rows', async () => {
    const { maya, projectId, id } = await bakery(['oven']);
    await report(projectId, id('oven'), 'green');
    await runInDurableObject(index(), (_instance, state) => { state.storage.sql.exec('DROP TABLE board_waits; DROP TABLE board_triggers'); });
    await runInDurableObject(index(), (_instance, state) => { state.abort('restart'); }).catch(() => undefined);
    const handle = await begin(maya, { projectId, until: question });
    await report(projectId, id('oven'), 'orange', [ask('Rye or wheat?')]);
    expect(await look(maya, handle)).toMatchObject({ outcome: 'happened', workspaces: [{ before: { state: 'working' }, now: { state: 'question' } }] });
  });
});
