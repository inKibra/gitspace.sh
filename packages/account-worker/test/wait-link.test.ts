// A wait's link (`GET /wait/<ticket>`) and the `curl` line that reads it: how an agent whose client has no MCP Tasks hears
// of its wait in the background. The ticket is the only credential, so what it does not open matters as much as what it
// does.
import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { WaitUntil } from '@gitspace/protocol/board-watch';
import { UNREAD_MS } from '../src/board-watches.js';
import { invalidateDeviceAuthority } from '../src/device-authority.js';
import { client, project, rpc, vault, type TestClient } from './assistant-fixtures.js';
import { ask, index, report, workspaces } from './board-fixtures.js';

const AnswerSchema = z.looseObject({ outcome: z.string(), handle: z.string().optional(), command: z.string().optional(), workspaces: z.array(z.looseObject({ name: z.string(), met: z.boolean() })) });
interface WaitInput { projectId?: string; until?: WaitUntil; timeoutSeconds?: number; callSeconds?: number; handle?: string; cancel?: boolean }
async function waitFor(from: TestClient, input: WaitInput) {
  const answered = await rpc(from, 'waitFor', { callSeconds: 0, ...input });
  return AnswerSchema.parse(z.object({ status: z.literal('ok'), value: z.unknown() }).parse(answered.body).value);
}
const question: WaitUntil = { kind: 'state', states: ['question'] };
/** The link at the end of a wait's command. */
const LINK = /'(https:\/\/[^'/]+\/wait\/[A-Za-z0-9_-]+)'$/u;

/** A wait that does not hold yet: its handle, the command it answers with, and the link in it. */
async function begin(from: TestClient, input: WaitInput) {
  const answer = await waitFor(from, input);
  expect(answer.outcome).toBe('still waiting');
  const command = z.string().parse(answer.command);
  return { handle: z.string().parse(answer.handle), command, link: z.string().parse(LINK.exec(command)?.[1]) };
}
const get = (link: string) => SELF.fetch(link);
/** All a response shows its reader. */
async function shown(response: Response) {
  return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
}
async function bakery() {
  const maya = await client(['rpc.read']);
  const { projectId } = await project(maya.principalId, 'Crumb');
  const id = await workspaces(projectId, ['oven', 'menu']);
  const asks = () => report(projectId, id('oven'), 'orange', [ask('Rye or wheat?')]);
  return { maya, projectId, id, asks };
}
/** What a link that was never one shows; every ended one shows the same. */
const never = async () => shown(await get(new URL(`/wait/${'A'.repeat(180)}`, env.ACCOUNT_URL).href));
/** Resolves once `count` requests hold for the wait. */
const holding = (handle: string, count: number) => expect.poll(() => runInDurableObject(index(), (instance) => instance['watches']['linkHolds'].get(handle) ?? 0)).toBe(count);

describe('GET /wait/<ticket>', () => {
  it('asks again after 25 seconds, holds for two at most, and answers what came between two requests as the tool does', async () => {
    const { maya, projectId, asks } = await bakery();
    const { handle, link } = await begin(maya, { projectId, until: question });
    const started = Date.now();
    const two = [get(link), get(link)];
    await holding(handle, 2);
    const third = await shown(await get(link));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(third).toMatchObject({ status: 503, headers: { 'retry-after': '1', 'cache-control': 'no-store' } });
    for (const held of await Promise.all(two)) expect(await shown(held)).toEqual(third);
    expect(Date.now() - started).toBeGreaterThan(24_000);

    await asks();
    const answered = await shown(await get(link));
    expect(answered).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store', 'content-type': 'application/json' } });
    expect(JSON.parse(answered.body)).toMatchObject({ outcome: 'happened', workspaces: [{ name: 'oven', met: true }] });
    expect(JSON.parse(answered.body)).toEqual(await waitFor(maya, { handle }));
    // A reply lost on the way is read again.
    expect(await shown(await get(link))).toEqual(answered);
  }, 45_000);

  it('answers a request that is holding as it happens, when the time is up, and when the script failed', async () => {
    const { maya, projectId, asks } = await bakery();
    const { handle, link } = await begin(maya, { projectId, until: question });
    const short = await begin(maya, { projectId, until: { kind: 'phase', phases: ['review'] }, timeoutSeconds: 2 });
    const broken = await begin(maya, { projectId, until: { kind: 'script', script: '(before, now) => { if (now.some((row) => row.needsYou)) throw new Error("burnt"); return false; }' } });
    const started = Date.now();
    const held = get(link);
    await holding(handle, 1);
    await asks();
    expect(await (await held).json()).toMatchObject({ outcome: 'happened' });
    expect(await (await get(broken.link)).json()).toMatchObject({ outcome: 'script failed', error: expect.stringContaining('burnt') });
    expect(await (await get(short.link)).json()).toMatchObject({ outcome: 'time is up' });
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('is over once the wait is cancelled or its answer is forgotten, and shows then what a wrong link shows', async () => {
    const { maya, projectId, asks } = await bakery();
    const cancelled = await begin(maya, { projectId, until: question });
    const read = await begin(maya, { projectId, until: question });
    const held = get(cancelled.link);
    await holding(cancelled.handle, 1);
    await waitFor(maya, { handle: cancelled.handle, cancel: true, callSeconds: undefined });
    const over = await never();
    expect(over).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' }, body: '{"outcome":"over","message":"This wait is over, or this is not its link."}\n' });
    expect(await shown(await held)).toEqual(over);
    expect(await shown(await get(cancelled.link))).toEqual(over);

    await asks();
    const answer = await shown(await get(read.link));
    expect(JSON.parse(answer.body)).toMatchObject({ outcome: 'happened' });
    const later = (ms: number) => runInDurableObject(index(), (_instance, state) => { state.storage.sql.exec('UPDATE board_waits SET drop_at=drop_at-? WHERE id=?', ms, read.handle); });
    // A computer that slept through the reply reads it when it wakes, for a day.
    await later(UNREAD_MS - 60_000);
    expect(await shown(await get(read.link))).toEqual(answer);
    await later(60_000);
    expect(await shown(await get(read.link))).toEqual(over);
  });

  it('opens only the wait it was made for: not altered, not as a handle, nor the handle as a ticket', async () => {
    const { maya, projectId, asks } = await bakery();
    const mine = await begin(maya, { projectId, until: question });
    const other = await begin(maya, { projectId, until: { kind: 'phase', phases: ['review'] } });
    const ticket = mine.link.slice(mine.link.lastIndexOf('/') + 1);
    const last = ticket.endsWith('A') ? 'Q' : 'A';
    const over = await never();
    for (const wrong of [`${ticket.slice(0, 40)}${ticket[40] === 'A' ? 'B' : 'A'}${ticket.slice(41)}`, `${ticket.slice(0, -1)}${last}`, `${ticket}AAAA`, ticket.slice(0, -4), mine.handle, '', `${ticket}/x`]) {
      expect(await shown(await get(new URL(`/wait/${wrong}`, env.ACCOUNT_URL).href)), wrong).toEqual(over);
    }
    expect((await rpc(maya, 'waitFor', { handle: ticket, callSeconds: 0 })).body).toMatchObject({ status: 'error' });
    // It says nothing of what it opens, even decoded.
    const bytes = Buffer.from(ticket, 'base64url').toString('latin1');
    for (const secret of [mine.handle, projectId, maya.principalId, maya.deviceId]) expect(`${ticket} ${bytes}`).not.toContain(secret);

    await asks();
    expect(await (await get(mine.link)).json()).toMatchObject({ outcome: 'happened' });
    expect((await waitFor(maya, { handle: other.handle })).outcome).toBe('still waiting');
    await waitFor(maya, { handle: other.handle, cancel: true, callSeconds: undefined });
    expect(await shown(await get(other.link))).toEqual(over);
    expect(await (await get(mine.link)).json()).toMatchObject({ outcome: 'happened' });
  });

  it('is over once the connection that asked is revoked, even for a request already holding', async () => {
    const { maya, projectId, asks } = await bakery();
    const { handle, link } = await begin(maya, { projectId, until: question });
    const held = get(link);
    await holding(handle, 1);
    expect(await vault().revokeDeviceGrant(maya.deviceId)).toMatchObject({ status: 'ok' });
    await asks();
    const over = await never();
    expect(await shown(await held)).toEqual(over);
    expect(await shown(await get(link))).toEqual(over);
  });

  it('is over once the person has left the project it names, or the team', async () => {
    const { maya, projectId, asks } = await bakery();
    const sam = await client(['rpc.read']);
    await index().putProjectMember({ projectId, principalId: sam.principalId, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    const left = await begin(maya, { projectId, until: question });
    const removed = await begin(sam, { projectId, until: question });
    await asks();
    await index().removeProjectMember(projectId, maya.principalId);
    await runInDurableObject(vault(), (_instance, state) => { state.storage.sql.exec("UPDATE principals SET status='removed' WHERE principal_id=?", sam.principalId); });
    invalidateDeviceAuthority();
    const over = await never();
    expect(await shown(await get(left.link))).toEqual(over);
    expect(await shown(await get(removed.link))).toEqual(over);
  });

  it('sees only what the connection that asked may see', async () => {
    const { projectId, id, asks } = await bakery();
    const scoped = await client(['rpc.read'], { kind: 'project', projectId });
    const second = await project(scoped.principalId, 'Till');
    const secondId = await workspaces(second.projectId, ['drawer']);
    await index().putProjectMember({ projectId, principalId: scoped.principalId, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
    const { handle, link } = await begin(scoped, { until: question });
    const held = get(link);
    await holding(handle, 1);
    await report(second.projectId, secondId('drawer'), 'orange', [ask('Float?')]);
    await asks();
    expect(await (await held).json()).toMatchObject({ outcome: 'happened', workspaces: [{ workspaceId: id('oven') }], moreWorkspaces: 0 });
  });

  it('is only read', async () => {
    const { maya, projectId } = await bakery();
    const { handle, link } = await begin(maya, { projectId, until: question });
    for (const method of ['POST', 'DELETE', 'PUT', 'HEAD']) {
      const refused = await SELF.fetch(link, { method });
      expect([refused.status, refused.headers.get('allow')], method).toEqual([405, 'GET']);
      await refused.body?.cancel();
    }
    expect((await waitFor(maya, { handle })).outcome).toBe('still waiting');
  });
});

/** The computer's own `curl` (`curl-bridge.ts`), a binding only the tests have. */
const bridge = (path: string, init?: RequestInit) => z.custom<Fetcher>((value) => value !== undefined).parse(Reflect.get(env, 'CURL')).fetch(`http://curl${path}`, init);

/** Runs the command with the real `curl`, answering its requests from the Worker: how it ended, how long it took, and
 * each status it was given. `answered` runs after each. The first requests meet `faults` instead: one is never answered
 * (`hang`), or its connection is dropped and the server is gone for three seconds (`drop`). */
async function runCommand(command: string, { answered = async () => {}, faults = [] }: { answered?: (status: number) => Promise<void>; faults?: Array<'hang' | 'drop'> } = {}) {
  const started = Date.now();
  await bridge(`/run?origin=${encodeURIComponent(new URL(env.ACCOUNT_URL).origin)}`, { method: 'POST', body: command });
  const statuses: number[] = [];
  for (let asked = 0; ; asked++) {
    const next = await bridge('/next');
    if (next.status === 204) break;
    const { method, path } = z.object({ method: z.string(), path: z.string() }).parse(await next.json());
    const fault = faults[asked];
    if (fault === 'drop') await bridge('/drop?ms=3000');
    if (fault !== undefined) continue;
    const response = await SELF.fetch(new URL(path, env.ACCOUNT_URL).href, { method });
    statuses.push(response.status);
    await bridge(`/answer?status=${response.status}`, { method: 'POST', headers: { 'retry-after': response.headers.get('retry-after') ?? '' }, body: await response.text() });
    await answered(response.status);
  }
  return { ...z.object({ code: z.number(), output: z.string() }).parse(await (await bridge('/exit')).json()), statuses, ms: Date.now() - started };
}

describe('the command a wait answers with', () => {
  it('goes on asking until the answer comes, prints it and exits 0', async () => {
    const { maya, projectId, asks } = await bakery();
    const { handle, command, link } = await begin(maya, { projectId, until: question, timeoutSeconds: 600 });
    // It goes on for as long as an answer nobody read is kept: a day past the wait's own time.
    const seconds = Number(/^curl -fs -m 60 --retry 100000 --retry-delay 1 --retry-all-errors --retry-max-time (\d+) 'https:/u.exec(command)?.[1]);
    expect(seconds).toBeGreaterThan(86_965);
    expect(seconds).toBeLessThanOrEqual(87_000);
    // Two others hold, so the command's first requests are each told to ask again.
    const two = [get(link), get(link)];
    await holding(handle, 2);
    let told = 0;
    const ran = await runCommand(command, { answered: async (status) => { if (status === 503 && ++told === 2) await asks(); } });
    expect(ran).toMatchObject({ code: 0, statuses: [503, 503, 200] });
    expect(JSON.parse(ran.output)).toEqual(await waitFor(maya, { handle }));
    for (const held of await Promise.all(two)) expect(await held.text()).toBe(ran.output);
  }, 20_000);

  it('rides out a dropped connection and a server that is gone for a while', async () => {
    const { maya, projectId, asks } = await bakery();
    const { command } = await begin(maya, { projectId, until: question });
    await asks();
    const ran = await runCommand(command, { faults: ['drop'] });
    expect(ran).toMatchObject({ code: 0, statuses: [200] });
    expect(JSON.parse(ran.output)).toMatchObject({ outcome: 'happened' });
    expect(ran.ms).toBeGreaterThan(2_900);
  }, 40_000);

  it('gives up a request left hanging and asks again, each with its own time', async () => {
    const { maya, projectId, asks } = await bakery();
    const { command } = await begin(maya, { projectId, until: question });
    await asks();
    const ran = await runCommand(command.replace(' -m 60 ', ' -m 2 '), { faults: ['hang', 'hang'] });
    expect(ran).toMatchObject({ code: 0, statuses: [200] });
    expect(JSON.parse(ran.output)).toMatchObject({ outcome: 'happened' });
    expect(ran.ms).toBeGreaterThan(3_900);
  }, 40_000);

  it('prints that the wait is over, and exits 0, once it is', async () => {
    const { maya, projectId } = await bakery();
    const { handle, command, link } = await begin(maya, { projectId, until: question });
    // Going on with the handle gives the command again.
    expect((await waitFor(maya, { handle })).command).toContain(`'${link}'`);
    const cancelled = await waitFor(maya, { handle, cancel: true, callSeconds: undefined });
    expect(cancelled).toMatchObject({ outcome: 'cancelled' });
    expect(cancelled.command).toBeUndefined();
    expect(await runCommand(command)).toMatchObject({ code: 0, output: '{"outcome":"over","message":"This wait is over, or this is not its link."}\n', statuses: [200] });
  }, 40_000);
});
