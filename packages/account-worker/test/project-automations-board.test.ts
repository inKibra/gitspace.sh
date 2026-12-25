// Automations that start on the board (docs/AUTOMATIONS-DESIGN.md §4b): the account index sees a workspace come to what the
// trigger names and tells the project's automations, which start once per change, never on what their own run did, and
// under a webhook's loop guard. And `ctx.board()`, the project's own rows for a script granted `board: read`.
import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { parseAutomationMessage, type AutomationDraftInput, type AutomationTrigger } from '@gitspace/protocol/automations-contract';
import { CodemodeAllowSchema } from '@gitspace/protocol/codemode-unit';
import { project } from './assistant-fixtures.js';
import { ask, index, report, workspaces } from './board-fixtures.js';
import { automationValue } from '../src/project-automations.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';

const maya = { principalId: 'p-maya', name: 'Maya' };
const on = (states: ('question' | 'person_turn' | 'failed')[], workspaceIds: string[] | null = null): AutomationTrigger => ({ kind: 'board', on: { kind: 'state', states }, workspaceIds });
const tell = (name: string, trigger: AutomationTrigger, workspaceId: string | null = null): AutomationDraftInput => ({
  name, trigger, conditions: [], enabled: true,
  action: workspaceId === null ? { kind: 'messageProjectAgent', instruction: '{{workspace.name}} ({{workspace.url}}) is {{workspace.state}}: {{workspace.waiting_on}}' } : { kind: 'messageWorkspace', workspaceId, instruction: 'Look at {{workspace.name}}.' },
});

async function bakery(names: readonly string[] = ['oven', 'menu']) {
  const { projectId } = await project(maya.principalId, `Crumb ${crypto.randomUUID().slice(0, 8)}`);
  const id = await workspaces(projectId, names);
  const automations = env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const runs = async (automationId: string) => automationValue(await automations.runs({ projectId, automationId })).toReversed();
  /** As if everything the automations did so far were `minutes` earlier. */
  const later = (minutes: number) => runInDurableObject(automations, (_instance, state) => {
    const ms = minutes * 60_000;
    state.storage.sql.exec('UPDATE automation_runs SET created_at=created_at-?, started_at=started_at-?, finished_at=finished_at-?', ms, ms, ms);
    state.storage.sql.exec('UPDATE codemode_loop_guard SET last_wake_at=last_wake_at-?', ms);
  });
  const create = async (draft: AutomationDraftInput) => automationValue(await automations.create({ projectId, draft, by: maya }));
  return { projectId, id, automations, runs, later, create };
}

describe('automations on the board', () => {
  beforeEach(() => {
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationSubmit').mockResolvedValue({ conversationId: 'root' });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('starts once each time a workspace comes to the state, with the workspace in its message', async () => {
    const { projectId, id, runs, later, create } = await bakery();
    await report(projectId, id('menu'), 'orange', [ask('Asked before it was on')]);
    const automation = await create(tell('Questions', on(['question'])));
    await report(projectId, id('oven'), 'green');
    await report(projectId, id('oven'), 'orange', [ask('Rye or wheat?')]);
    await expect.poll(async () => (await runs(automation.id)).length).toBe(1);
    // The same state with another question, or another message, is no new arrival; nor is the one it already held.
    await report(projectId, id('oven'), 'orange', [ask('Rye, wheat or spelt?')]);
    await report(projectId, id('oven'), 'orange', [ask('Rye, wheat or spelt?')], { preview: 'Waiting' });
    await report(projectId, id('menu'), 'orange', [ask('Asked again')]);
    await later(5);
    await report(projectId, id('oven'), 'green');
    await report(projectId, id('oven'), 'orange', [ask('Seeds?')]);
    await expect.poll(async () => (await runs(automation.id)).length).toBe(2);

    const [first, second] = await runs(automation.id);
    expect(first).toMatchObject({ trigger: 'board', event: 'oven is waiting for an answer', workspaceId: projectId });
    expect(first?.timeline[0]?.label).toBe('On the board: oven is waiting for an answer');
    expect(second?.state).not.toBe('skipped');
    await expect.poll(() => vi.mocked(SpaceAuthorityDO.prototype.runtimeAutomationSubmit).mock.calls.length).toBeGreaterThan(0);
    const [submitted] = vi.mocked(SpaceAuthorityDO.prototype.runtimeAutomationSubmit).mock.calls[0] ?? [];
    const sent = parseAutomationMessage(z.object({ text: z.string() }).parse(submitted).text);
    expect(sent).toMatchObject({
      name: 'Questions', source: 'board', trigger: 'oven is waiting for an answer', events: [],
      instruction: `Automation "Questions" (on the board: oven is waiting for an answer):\n\noven (${new URL('/', env.ACCOUNT_URL).href}?project=${projectId}&workspace=${id('oven')}) is waiting for an answer: Rye or wheat?`,
    });
    // The project's runs reach the account's overview.
    expect((await index().automationOverview({ principalId: env.ACCOUNT_ID, accountRole: 'owner' }, 20)).runs.filter((run) => run.automationId === automation.id)).toHaveLength(2);
  });

  it('starts on a phase and only for the workspaces it names, and never while it is a proposal or off', async () => {
    const { projectId, id, automations, runs, create } = await bakery();
    const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
    const draft = tell('Reviews', { kind: 'board', on: { kind: 'phase', phases: ['review'] }, workspaceIds: [id('oven')] });
    const named = await create(draft);
    const proposed = automationValue(await automations.propose({ projectId, draft: { ...draft, name: 'Proposed' }, conversationId: 'c', asked: 'Tell me', reason: 'Asked' }));
    expect(proposed.proposal?.tested).toMatchObject([{ label: 'Board', runs: false }]);
    await authority.commitWorkspacePhase(id('menu'), 'review');
    await authority.commitWorkspacePhase(id('oven'), 'review');
    await expect.poll(async () => (await runs(named.id)).map((run) => run.event)).toEqual(['oven is in Review']);
    expect(await runs(proposed.id)).toEqual([]);

    await automations.disable({ projectId, automationId: named.id });
    await authority.commitWorkspacePhase(id('oven'), 'code');
    await authority.commitWorkspacePhase(id('oven'), 'review');
    await expect.poll(async () => (await index().directorySnapshot()).workspaces.find((workspace) => workspace.id === id('oven'))?.phase).toBe('review');
    expect(await runs(named.id)).toHaveLength(1);
    expect(await runInDurableObject(index(), (_instance, state) => state.storage.sql.exec('SELECT automation_id FROM board_triggers WHERE project_id=?', projectId).toArray())).toEqual([]);
  });

  it('does not start itself by waking the workspace it watches', async () => {
    const { projectId, id, automations, runs, create } = await bakery(['oven']);
    const automation = await create(tell('Nudge', on(['person_turn'], [id('oven')]), id('oven')));
    await report(projectId, id('oven'), 'green');
    await report(projectId, id('oven'), 'blue');
    await expect.poll(async () => (await runs(automation.id)).map((run) => run.state)).toEqual(['running']);
    const [first] = await runs(automation.id);
    const turn = { projectId, workspaceId: id('oven'), requestId: `automation:${first?.id}` };
    // Its message starts the agent, whose turn ends in the state it watches: reported before the turn's end, and after.
    await automations.runTurnChanged({ ...turn, state: 'running' });
    await report(projectId, id('oven'), 'green');
    await report(projectId, id('oven'), 'blue');
    await expect.poll(async () => (await runs(automation.id)).length).toBe(2);
    await automations.runTurnChanged({ ...turn, state: 'ended', outcome: 'finished', text: 'Done.' });
    await report(projectId, id('oven'), 'green');
    await report(projectId, id('oven'), 'blue');
    await expect.poll(async () => (await runs(automation.id)).length).toBe(3);
    expect((await runs(automation.id)).slice(1).map((run) => [run.state, run.outcome])).toEqual(Array.from({ length: 2 }, () => ['skipped', 'Skipped: its own run is why oven is a person\'s turn (the agent finished)']));

    // A person prompting the workspace makes the next turn theirs, the run having only just ended there.
    await runInDurableObject(automations, (_instance, state) => { state.storage.sql.exec('UPDATE codemode_loop_guard SET last_wake_at=0'); });
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${id('oven')}`), (_instance, state) => {
      state.storage.sql.exec('INSERT INTO turn_starters(request_id, principal_id, via, device_id, at) VALUES(?, ?, NULL, NULL, ?)', 'prompt-1', maya.principalId, Date.now());
    });
    await report(projectId, id('oven'), 'green');
    await report(projectId, id('oven'), 'blue');
    await expect.poll(async () => (await runs(automation.id)).length).toBe(4);
    expect((await runs(automation.id)).at(-1)?.state).not.toBe('skipped');
  });

  it('ends a chain of automations waking each other’s workspaces at the second hop', async () => {
    const { projectId, id, runs, create } = await bakery();
    const oven = await create(tell('Oven to menu', on(['person_turn'], [id('oven')]), id('menu')));
    const menu = await create(tell('Menu to oven', on(['person_turn'], [id('menu')]), id('oven')));
    await report(projectId, id('oven'), 'blue');
    await expect.poll(async () => (await runs(oven.id)).map((run) => run.state)).toEqual(['running']);
    await report(projectId, id('menu'), 'blue');
    await expect.poll(async () => (await runs(menu.id)).length).toBe(1);
    expect((await runs(menu.id))[0]).toMatchObject({ state: 'skipped', outcome: expect.stringContaining('LOOP_DEPTH_EXCEEDED') });
  });

  it('ends two scripts moving one workspace back and forth at the second move', async () => {
    const { projectId, id, runs, create } = await bakery(['oven']);
    const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
    vi.spyOn(SpaceAuthorityDO.prototype, 'setWorkspacePhase').mockImplementation(async (_identity, phase) => env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).commitWorkspacePhase(id('oven'), phase));
    const move = (from: 'code' | 'review', to: 'code' | 'review'): AutomationDraftInput => ({
      name: `${from} to ${to}`, trigger: { kind: 'board', on: { kind: 'phase', phases: [from] }, workspaceIds: null }, conditions: [], enabled: true,
      action: { kind: 'codemode', code: `export const onEvent = (event) => ({ action: { kind: "setPhase", workspaceId: event.workspace.workspaceId, phase: "${to}" } });`, allow: CodemodeAllowSchema.parse({ models: 'none', workspaces: 'manage-phase-and-wake' }) },
    });
    const back = await create(move('review', 'code'));
    const forth = await create(move('code', 'review'));
    await authority.commitWorkspacePhase(id('oven'), 'review');
    await expect.poll(async () => (await runs(back.id)).map((run) => run.state)).toEqual(['finished']);
    await expect.poll(async () => (await runs(forth.id)).map((run) => [run.state, run.outcome])).toEqual([['skipped', expect.stringContaining('LOOP_DEPTH_EXCEEDED')]]);
    expect((await authority.getWorkspace(id('oven')))?.phase).toBe('code');
  });

  it('holds wakes to a webhook’s limits per workspace until a person prompts it', async () => {
    const { projectId, id, runs, later, create } = await bakery();
    const automation = await create(tell('Questions', on(['question'])));
    const arrive = async (name: string, count: number) => {
      await report(projectId, id(name), 'green');
      await report(projectId, id(name), 'orange', [ask('Rye or wheat?')]);
      await expect.poll(async () => (await runs(automation.id)).length).toBe(count);
      return (await runs(automation.id)).at(-1);
    };
    expect((await arrive('oven', 1))?.state).not.toBe('skipped');
    expect(await arrive('oven', 2)).toMatchObject({ state: 'skipped', outcome: expect.stringContaining('COOLDOWN_ACTIVE') });
    // Another workspace has its own count.
    expect((await arrive('menu', 3))?.state).not.toBe('skipped');
    for (let wake = 2; wake <= 5; wake += 1) {
      await later(2);
      expect((await arrive('oven', 2 + wake))?.state, `wake ${wake}`).not.toBe('skipped');
    }
    await later(2);
    expect(await arrive('oven', 8)).toMatchObject({ state: 'skipped', outcome: expect.stringContaining('CIRCUIT_BREAKER_TRIPPED') });
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${id('oven')}`), (_instance, state) => {
      state.storage.sql.exec('INSERT INTO turn_starters(request_id, principal_id, via, device_id, at) VALUES(?, ?, NULL, NULL, ?)', 'prompt-1', maya.principalId, Date.now());
    });
    expect((await arrive('oven', 9))?.state).not.toBe('skipped');
  });

  it('refuses an action that needs a pull request, a workspace of another project, and a run by hand', async () => {
    const { projectId, id, automations, create } = await bakery();
    const other = await bakery(['mill']);
    const refused = async (draft: AutomationDraftInput) => (await automations.create({ projectId, draft, by: maya }));
    expect(await refused({ ...tell('Start', on(['failed'])), action: { kind: 'startWorkspace', mode: 'code', instruction: 'Fix it.' } })).toMatchObject({ status: 'error', failure: { field: 'action.kind' } });
    expect(await refused(tell('Other', on(['failed'], [id('oven'), other.id('mill')])))).toMatchObject({ status: 'error', failure: { field: 'trigger.workspaceIds', message: `${other.id('mill')} is not a workspace of this project` } });
    const automation = await create(tell('Failures', on(['failed'])));
    expect(await automations.runNow({ projectId, automationId: automation.id, requestedBy: 'Maya' })).toMatchObject({ status: 'error', failure: { field: 'trigger' } });
  });

  it('gives a script granted board: read its own project’s rows, and refuses one without the grant', async () => {
    const { projectId, id, automations, runs, create } = await bakery();
    const other = await project(maya.principalId, `Riverbend ${crypto.randomUUID().slice(0, 8)}`);
    await workspaces(other.projectId, ['secret-recipe']);
    await report(projectId, id('menu'), 'orange', [ask('Seeds?')]);
    const code = 'export async function onEvent(event, state, ctx) { const rows = await ctx.board(); return { action: { kind: "messageProjectAgent", instruction: event.workspace.name + " | " + JSON.stringify(rows) } }; }';
    const reads = (allow: Parameters<typeof CodemodeAllowSchema.parse>[0], script = code): AutomationDraftInput => ({ name: `Board ${crypto.randomUUID()}`, trigger: on(['failed']), conditions: [], enabled: true, action: { kind: 'codemode', code: script, allow: CodemodeAllowSchema.parse(allow) } });
    expect(await automations.create({ projectId, by: maya, draft: reads({ models: 'none', workspaces: 'wake' }) })).toMatchObject({ status: 'error', failure: { field: 'action.code', message: expect.stringContaining('allow.board') } });
    const granted = await create(reads({ models: 'none', workspaces: 'wake', board: 'read' }));
    // Written past the static check, the call is refused as it runs.
    const hidden = await create(reads({ models: 'none', workspaces: 'wake' }, code.replace('ctx.board()', 'ctx["bo" + "ard"]()')));
    await report(projectId, id('oven'), 'red');
    await expect.poll(async () => (await runs(granted.id)).length).toBe(1);
    await expect.poll(async () => (await runs(hidden.id)).map((run) => [run.state, run.outcome])).toEqual([['failed', 'Failed: ctx.board is not granted by allow.board']]);
    const message = await runInDurableObject(automations, (_instance, state) => state.storage.sql.exec<{ message: string }>('SELECT message FROM automation_runs WHERE automation_id=?', granted.id).one().message);
    const [, rows = ''] = parseAutomationMessage(message)?.instruction.split(' | ') ?? [];
    expect(JSON.parse(rows).toSorted((left: { name: string }, right: { name: string }) => left.name.localeCompare(right.name))).toEqual([
      expect.objectContaining({ projectId, workspaceId: id('menu'), name: 'menu', state: 'question', waitingOn: { kind: 'ask', title: 'Seeds?' } }),
      expect.objectContaining({ projectId, workspaceId: id('oven'), name: 'oven', state: 'failed' }),
    ]);
    expect(message).not.toContain('needsYou');
  });
});
