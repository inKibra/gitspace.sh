import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTOMATION_MAX_QUEUE_MS, type AutomationDraftInput, type AutomationMode } from '@gitspace/protocol/automations-contract';
import { AUTOMATION_SHIP_REFUSAL, CodemodeAllowSchema } from '@gitspace/protocol/codemode-unit';
import { automationEvent } from '../src/automation-events.js';
import { automationValue } from '../src/project-automations.js';
import { SpaceAuthorityDO } from '../src/space-authority.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A UTC midnight days ahead: the alarms these tests set never come due on the real clock, so only the tests run them. */
const midnight = Math.ceil(Date.now() / DAY) * DAY + 3 * DAY;
/** The person who saves the automations these tests create. */
const brad = { principalId: 'p-brad', name: 'Brad' };

/** A project with one active workspace, as the account knows it; `repositoryReference` names its GitHub remote. */
async function project(repositoryReference: string | null = null) {
  const projectId = `project-${crypto.randomUUID()}`;
  const workspaceId = `space-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name: `Automations ${projectId}`, repositoryReference, baseBranch: 'main', createdBy: 'human' });
  await env.USER_PROJECTS.getByName(env.ACCOUNT_ID).put(await authority.setProjectLifecycle(created.revision, 'active'));
  for (const [id, kind] of [[projectId, 'base'], [workspaceId, 'worktree']] as const) {
    await authority.putWorkspace({ id, projectId, kind, name: kind === 'base' ? 'Project' : 'release-work', branch: kind === 'base' ? 'main' : 'release', phase: kind === 'base' ? null : 'code', sourceKind: 'base', sourceRef: 'main', sourceCommit: null, lifecycle: 'active', goalId: null, expectedRevision: 0 });
  }
  const automations = env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const alarm = () => runInDurableObject(automations, (_instance, state) => state.storage.getAlarm());
  return { projectId, workspaceId, automations, alarm };
}

function manual(name: string, instruction = 'Check the project.'): AutomationDraftInput {
  return { name, trigger: { kind: 'manual' }, conditions: [], action: { kind: 'messageProjectAgent', instruction }, enabled: true };
}

describe('ProjectAutomationsDO', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(midnight + HOUR);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('runs a schedule at its next UTC time and messages its workspace', async () => {
    const submit = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationSubmit').mockResolvedValue({ conversationId: 'root' });
    const { projectId, workspaceId, automations, alarm } = await project();
    const created = automationValue(await automations.create({ projectId, draft: { name: 'Nightly audit', trigger: { kind: 'schedule', cron: '0 6 * * *' }, conditions: [], action: { kind: 'messageWorkspace', workspaceId, instruction: 'Audit dependencies as of {{scheduled_for}}.' }, enabled: true }, by: brad }));
    const six = midnight + 6 * HOUR;
    expect(created.nextRunAt?.getTime()).toBe(six);
    expect(await alarm()).toBe(six);
    vi.setSystemTime(six);
    expect(await runDurableObjectAlarm(automations)).toBe(true);
    const [run] = automationValue(await automations.runs({ projectId }));
    expect(run).toMatchObject({ automationId: created.id, trigger: 'schedule', state: 'running', workspaceId, scheduledFor: new Date(six) });
    expect(submit).toHaveBeenCalledTimes(1);
    // An action without `when` steers into the agent's running turn. What its turn asks waits for whoever set it up.
    expect(submit).toHaveBeenCalledWith({ projectId, workspaceId, requestId: `automation:${run?.id}`, text: expect.stringContaining(`Audit dependencies as of ${new Date(six).toISOString()}.`), whenBusy: 'steer', automation: { name: 'Nightly audit', setUpBy: brad.principalId } });
    // The run works in its workspace; the only deadline left is tomorrow's run.
    expect(await alarm()).toBe(six + DAY);
  });

  it('never runs a proposal until a person approves it, and refuses an approval of a revision since changed', async () => {
    const submit = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationSubmit').mockResolvedValue({ conversationId: 'root' });
    const { projectId, automations, alarm } = await project();
    const draft: AutomationDraftInput = { name: 'Heartbeat', trigger: { kind: 'schedule', cron: '*/5 * * * *' }, conditions: [], action: { kind: 'messageProjectAgent', instruction: 'Check in.' }, enabled: true };
    const asked = { conversationId: 'conversation-1', asked: 'Check in every five minutes', reason: 'A heartbeat finds a stuck project early' };
    const proposed = automationValue(await automations.propose({ projectId, draft, ...asked }));
    expect(proposed).toMatchObject({ createdBy: 'projectAgent', enabled: false, nextRunAt: null, proposal: { conversationId: 'conversation-1', tested: [{ result: 'Would message the project agent', runs: true }, { runs: true }, { runs: true }] } });
    expect(await alarm()).toBeNull();
    expect(await automations.runNow({ projectId, automationId: proposed.id, requestedBy: 'Brad' })).toMatchObject({ status: 'error', failure: { kind: 'invalid', field: 'proposal' } });
    vi.setSystemTime(midnight + DAY);
    expect(await runDurableObjectAlarm(automations)).toBe(false);
    expect(automationValue(await automations.runs({ projectId }))).toEqual([]);

    // The agent changes it after a person looked at revision 1: approving what they saw is refused.
    const changed = automationValue(await automations.propose({ projectId, automationId: proposed.id, draft: { ...draft, action: { kind: 'messageProjectAgent', instruction: 'Check in, briefly.' } }, ...asked }));
    expect(changed.revision).toBe(2);
    expect(await automations.approve({ projectId, automationId: proposed.id, revision: 1, by: brad })).toMatchObject({ status: 'error', failure: { kind: 'invalid', field: 'revision' } });
    expect((await automations.list(projectId)).automations).toMatchObject([{ id: proposed.id, enabled: false, proposal: { conversationId: 'conversation-1' } }]);

    const approved = automationValue(await automations.approve({ projectId, automationId: proposed.id, revision: 2, by: { principalId: 'p-maya', name: 'Maya' } }));
    expect(approved).toMatchObject({ enabled: true, proposal: null, nextRunAt: new Date(midnight + DAY + 5 * MINUTE), enabledBy: { principalId: 'p-maya', name: 'Maya' } });
    vi.setSystemTime(midnight + DAY + 5 * MINUTE);
    expect(await runDurableObjectAlarm(automations)).toBe(true);
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ projectId, workspaceId: projectId, text: expect.stringContaining('Check in, briefly.') }));
  });

  it('keeps an approved automation running while a proposed change to it waits, and dismisses only the change', async () => {
    const { projectId, automations, alarm } = await project();
    const draft = (cron: string, name = 'Heartbeat'): AutomationDraftInput => ({ name, trigger: { kind: 'schedule', cron }, conditions: [], action: { kind: 'messageProjectAgent', instruction: 'Check in.' }, enabled: true });
    const asked = { conversationId: 'conversation-1', asked: 'Less often', reason: 'Every five minutes is a lot' };
    const { id } = automationValue(await automations.create({ projectId, draft: draft('*/5 * * * *'), by: brad }));
    const due = await alarm();
    const propose = async (cron: string, automationId = id, name?: string) => automationValue(await automations.propose({ projectId, automationId, draft: draft(cron, name), ...asked }));
    const listed = async () => (await automations.list(projectId)).automations;
    const live = { id, name: 'Heartbeat', enabled: true, proposal: null, trigger: { cron: '*/5 * * * *' } };

    const change = await propose('0 * * * *');
    expect(change).toMatchObject({ name: 'Heartbeat', enabled: false, nextRunAt: null, changes: { automationId: id, name: 'Heartbeat' } });
    expect(change.id).not.toBe(id);
    expect((await listed()).find(entry => entry.id === id)).toMatchObject(live);
    expect(await alarm()).toBe(due);
    expect(await automations.runNow({ projectId, automationId: change.id, requestedBy: 'Brad' })).toMatchObject({ status: 'error' });
    automationValue(await automations.delete({ projectId, automationId: change.id }));
    expect(await listed()).toMatchObject([live]);

    // One change waits at a time, whichever of the two the agent names; approving it keeps the automation's id.
    const second = await propose('0 * * * *');
    const third = await propose('0 6 * * *', second.id, 'Morning check');
    expect(third).toMatchObject({ id: second.id, revision: 2, name: 'Morning check', changes: { name: 'Heartbeat' } });
    expect(automationValue(await automations.approve({ projectId, automationId: third.id, revision: 2, by: brad }))).toMatchObject({ id, name: 'Morning check', enabled: true, proposal: null, trigger: { cron: '0 6 * * *' } });
    expect(await listed()).toHaveLength(1);

    // Rejecting a card somebody left open does nothing to what was approved since.
    await automations.decline({ projectId, automationId: id });
    expect(await listed()).toHaveLength(1);

    // A person's own edit is never lost under an older change.
    const late = await propose('0 7 * * *');
    automationValue(await automations.update({ projectId, automationId: id, draft: draft('0 9 * * *'), by: brad }));
    expect(await automations.approve({ projectId, automationId: late.id, revision: 1, by: brad })).toMatchObject({ status: 'error', failure: { kind: 'invalid', field: 'revision' } });
    await automations.decline({ projectId, automationId: late.id });

    // Edited first: saved off it stays a proposal, saved on it takes effect. Deleting the automation ends its change.
    const edited = await propose('0 7 * * *');
    expect(automationValue(await automations.update({ projectId, automationId: edited.id, draft: { ...draft('0 8 * * *'), enabled: false }, by: brad }))).toMatchObject({ id: edited.id, proposal: { asked: 'Less often' }, changes: { automationId: id } });
    expect((await listed()).find(entry => entry.id === id)).toMatchObject({ enabled: true, trigger: { cron: '0 9 * * *' } });
    expect(automationValue(await automations.update({ projectId, automationId: edited.id, draft: draft('0 8 * * *'), by: brad }))).toMatchObject({ id, enabled: true, trigger: { cron: '0 8 * * *' } });
    await propose('0 7 * * *');
    automationValue(await automations.delete({ projectId, automationId: id }));
    expect(await listed()).toEqual([]);
  });

  it('takes a change the release before switched on, or left without its automation, for an automation of its own', async () => {
    const { projectId, automations } = await project();
    const asked = { conversationId: 'conversation-1', asked: 'Change it', reason: 'Asked' };
    const changes: string[] = [];
    for (const name of ['Ovens', 'Shelves']) {
      const { id } = automationValue(await automations.create({ projectId, draft: manual(name), by: brad }));
      changes.push(automationValue(await automations.propose({ projectId, automationId: id, draft: manual(name, 'Look twice.'), ...asked })).id);
    }
    // What rc.157 and older do: approve one where it stands, and delete the other's automation alone.
    await runInDurableObject(automations, (_instance, state) => {
      state.storage.sql.exec('UPDATE automations SET proposal_json=NULL, enabled=1 WHERE id=?', changes[0]);
      state.storage.sql.exec("DELETE FROM automations WHERE name='Shelves'");
    });
    await runInDurableObject(automations, (_instance, state) => { state.abort('restart'); }).catch(() => undefined);
    const listed = (await env.PROJECT_AUTOMATIONS.get(automations.id).list(projectId)).automations;
    expect(listed.map(({ name, enabled, changes: of }) => ({ name, enabled, of }))).toEqual([
      { name: 'Ovens', enabled: true, of: undefined },
      { name: `Ovens (change ${changes[0]?.slice(0, 8)})`, enabled: true, of: undefined },
      { name: `Shelves (change ${changes[1]?.slice(0, 8)})`, enabled: false, of: undefined },
    ]);
  });

  it('is switched on from its card in the conversation only by someone who may enable automations', async () => {
    const { projectId, automations } = await project();
    const proposed = automationValue(await automations.propose({ projectId, draft: manual('Heartbeat'), conversationId: 'c-main', asked: 'Check in', reason: 'Asked' }));
    const replies: string[] = [];
    const decide = (approved: boolean, automationsRefusal: string | null) => runInDurableObject(env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`), async (instance: SpaceAuthorityDO) => {
      const card = { id: 'card', conversationId: 'c-main', kind: 'approval', prompt: 'Heartbeat', choices: ['Approve', 'Reject'], answer: null, tool: { name: 'space_automations', args: { projectId, automationId: proposed.id, revision: proposed.revision, name: proposed.name } } };
      const answer = async (_input: unknown, _actor: unknown, reply: string) => { replies.push(reply); return {}; };
      Object.defineProperty(instance, 'getRuntime', { configurable: true, value: async () => ({ snapshot: async () => ({ questions: [card] }), answer }) });
      return instance.runtimeAnswer({ projectId, workspaceId: projectId, questionId: 'card', answer: { approved, note: null } }, { deviceId: 'device-eli', principalId: 'p-eli', via: null, kind: 'browser', canApprove: true, lifecycleControl: true, automationsRefusal }).then(() => 'decided', (error: Error) => error.message);
    });
    const refusal = 'Your project role in Crumb (Engineer) can\'t enable automations';
    expect(await decide(true, refusal)).toBe(refusal);
    expect((await automations.list(projectId)).automations).toMatchObject([{ id: proposed.id, enabled: false }]);
    expect(await decide(true, null)).toBe('decided');
    expect((await automations.list(projectId)).automations).toMatchObject([{ id: proposed.id, enabled: true, proposal: null }]);
    // The same card, still open somewhere else, no longer takes the automation away.
    expect(await decide(false, null)).toBe('decided');
    expect(replies.at(-1)).toContain('"Heartbeat" was already decided elsewhere');
    expect((await automations.list(projectId)).automations).toMatchObject([{ id: proposed.id, enabled: true }]);
  });

  it('queues runs past the project concurrency, and skips a run that waited a day for a slot', async () => {
    const submit = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationSubmit').mockResolvedValue({ conversationId: 'root' });
    const { projectId, automations, alarm } = await project();
    const runIds: string[] = [];
    for (const name of ['One', 'Two', 'Three']) {
      const automation = automationValue(await automations.create({ projectId, draft: manual(name), by: brad }));
      runIds.push(automationValue(await automations.runNow({ projectId, automationId: automation.id, requestedBy: 'Brad' })).id);
    }
    expect(await runDurableObjectAlarm(automations)).toBe(true);
    expect(submit).toHaveBeenCalledTimes(2);
    const runs = async () => automationValue(await automations.runs({ projectId }));
    expect((await runs()).map(run => [run.automationName, run.state])).toEqual([['Three', 'queued'], ['Two', 'running'], ['One', 'running']]);
    // The queued run's only deadline is its expiry.
    expect(await alarm()).toBe(midnight + HOUR + AUTOMATION_MAX_QUEUE_MS);
    vi.setSystemTime(midnight + HOUR + AUTOMATION_MAX_QUEUE_MS);
    expect(await runDurableObjectAlarm(automations)).toBe(true);
    expect((await runs()).find(run => run.id === runIds[2])).toMatchObject({ state: 'skipped', outcome: 'Skipped: waited more than a day for a slot' });
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('pauses what somebody who left had turned on, skipping its queued runs, until a person keeps it in their own name or leaves it off', async () => {
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationSubmit').mockResolvedValue({ conversationId: 'root' });
    const { projectId, automations, alarm } = await project();
    const theo = { principalId: 'p-theo', name: 'Theo' };
    const digest = automationValue(await automations.create({ projectId, draft: { ...manual('Digest'), trigger: { kind: 'schedule', cron: '0 6 * * *' } }, by: theo }));
    const triage = automationValue(await automations.create({ projectId, draft: manual('Triage'), by: theo }));
    const queued = automationValue(await automations.runNow({ projectId, automationId: digest.id, requestedBy: 'Theo' }));
    const both = [{ automationId: digest.id, name: 'Digest' }, { automationId: triage.id, name: 'Triage' }];
    expect(await automations.pauseEnabledBy({ projectId, ...brad })).toEqual([]);
    expect(await automations.pauseEnabledBy({ projectId, ...theo })).toEqual(both);
    expect(await automations.pauseEnabledBy({ projectId, ...theo })).toEqual(both);
    expect(automationValue(await automations.runs({ projectId }))).toMatchObject([{ id: queued.id, state: 'skipped', outcome: 'Skipped: Theo, who turned it on, left' }]);
    expect(await automations.pausedAutomations({ projectId, principalId: theo.principalId })).toEqual([
      { automationId: digest.id, revision: 1, name: 'Digest', when: 'Every day at 06:00 UTC', does: 'Messages the project agent' },
      { automationId: triage.id, revision: 1, name: 'Triage', when: 'Only when someone runs it', does: 'Messages the project agent' },
    ]);

    const settle = (automationId: string, revision: number, keep: boolean) => automations.settlePaused({ projectId, automationId, revision, keep, by: brad });
    expect(await settle(digest.id, 2, true)).toMatchObject({ status: 'error', failure: { kind: 'invalid', field: 'revision' } });
    expect(automationValue(await settle(digest.id, 1, true))).toMatchObject({ enabled: true, enabledBy: brad, nextRunAt: new Date(midnight + 6 * HOUR) });
    expect(await alarm()).toBe(midnight + 6 * HOUR);
    expect(await settle(digest.id, 1, false)).toMatchObject({ status: 'error', failure: { kind: 'invalid', field: 'paused' } });
    expect(automationValue(await settle(triage.id, 1, false))).toMatchObject({ enabled: false });
    expect(await automations.pausedAutomations({ projectId, principalId: theo.principalId })).toEqual([]);

    // It runs with the access of the person who kept it.
    const run = automationValue(await automations.runNow({ projectId, automationId: digest.id, requestedBy: 'Brad' }));
    expect(await runDurableObjectAlarm(automations)).toBe(true);
    expect(await automations.runEnabledBy({ projectId, runId: run.id, workspaceId: projectId })).toBe(brad.principalId);
  });

  it('skips an automation\'s runs past the daily run cap until the next UTC day', async () => {
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationSubmit').mockResolvedValue({ conversationId: 'root' });
    const { projectId, automations } = await project();
    expect(await automations.updateSettings({ projectId, settings: { concurrency: 2, dailyRunCap: 1, trusted: [] } })).toEqual({ concurrency: 2, dailyRunCap: 1, trusted: [] });
    const automation = automationValue(await automations.create({ projectId, draft: manual('Triage'), by: brad }));
    const first = automationValue(await automations.runNow({ projectId, automationId: automation.id, requestedBy: 'Brad' }));
    await runDurableObjectAlarm(automations);
    await automations.runTurnChanged({ projectId, workspaceId: projectId, requestId: `automation:${first.id}`, state: 'ended', outcome: 'finished', text: 'Triaged.' });
    expect(automationValue(await automations.runNow({ projectId, automationId: automation.id, requestedBy: 'Brad' }))).toMatchObject({ state: 'skipped', outcome: 'Skipped: daily run cap' });
    vi.setSystemTime(midnight + DAY + HOUR);
    expect(automationValue(await automations.runNow({ projectId, automationId: automation.id, requestedBy: 'Brad' }))).toMatchObject({ state: 'queued', outcome: null });
  });

  it('ends a run when its workspace reports the turn ended, and sets no alarm while the agent works', async () => {
    const submit = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationSubmit').mockResolvedValue({ conversationId: 'root' });
    const { projectId, workspaceId, automations, alarm } = await project();
    const automation = automationValue(await automations.create({ projectId, draft: { name: 'Summary', trigger: { kind: 'manual' }, conditions: [], action: { kind: 'messageWorkspace', workspaceId, instruction: 'Summarize what {{requested_by}} needs.' }, enabled: true }, by: brad }));
    const run = automationValue(await automations.runNow({ projectId, automationId: automation.id, requestedBy: 'Brad' }));
    expect(run.state).toBe('queued');
    await runDurableObjectAlarm(automations);
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ workspaceId, requestId: `automation:${run.id}`, text: expect.stringContaining('Summarize what Brad needs.') }));
    expect(await alarm()).toBeNull();
    vi.setSystemTime(midnight + HOUR + MINUTE);
    await automations.runTurnChanged({ projectId, workspaceId, requestId: `automation:${run.id}`, state: 'running' });
    expect(await alarm()).toBeNull();
    vi.setSystemTime(midnight + HOUR + 10 * MINUTE);
    await automations.runTurnChanged({ projectId, workspaceId, requestId: `automation:${run.id}`, state: 'ended', outcome: 'finished', text: 'Summary posted.' });
    const [ended] = automationValue(await automations.runs({ projectId, automationId: automation.id }));
    expect(ended).toMatchObject({ id: run.id, state: 'finished', outcome: 'Summary posted.', startedAt: new Date(midnight + HOUR + MINUTE), finishedAt: new Date(midnight + HOUR + 10 * MINUTE) });
    expect(ended?.timeline.map(entry => entry.label)).toEqual(['Started by Brad', 'Queued', 'Sent to release-work', 'The agent started working', 'Finished']);
    // A report the workspace sends again changes nothing.
    await automations.runTurnChanged({ projectId, workspaceId, requestId: `automation:${run.id}`, state: 'ended', outcome: 'failed', text: 'Again.' });
    expect(automationValue(await automations.runs({ projectId, automationId: automation.id }))[0]).toMatchObject({ state: 'finished', outcome: 'Summary posted.' });
    expect(await alarm()).toBeNull();
  });

  it('queues a message after the agent\'s running turn when its action says queue; one stored without `when` steers', async () => {
    const submit = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationSubmit').mockResolvedValue({ conversationId: 'root' });
    const { projectId, workspaceId, automations } = await project();
    const queued = automationValue(await automations.create({ projectId, draft: { name: 'Queued', trigger: { kind: 'manual' }, conditions: [], action: { kind: 'messageWorkspace', workspaceId, instruction: 'After the current work.', when: 'queue' }, enabled: true }, by: brad }));
    expect(queued.action).toEqual({ kind: 'messageWorkspace', workspaceId, instruction: 'After the current work.', when: 'queue' });
    const stored = automationValue(await automations.create({ projectId, draft: manual('Stored before when'), by: brad }));
    // As an automation saved before `when` existed holds its action.
    await runInDurableObject(automations, (_instance, state) => {
      state.storage.sql.exec('UPDATE automations SET action_json=? WHERE id=?', JSON.stringify({ kind: 'messageProjectAgent', instruction: 'Check the project.' }), stored.id);
    });
    expect((await automations.list(projectId)).automations.find(automation => automation.id === stored.id)?.action).toEqual({ kind: 'messageProjectAgent', instruction: 'Check the project.', when: 'steer' });
    const queuedRun = automationValue(await automations.runNow({ projectId, automationId: queued.id, requestedBy: 'Brad' }));
    const storedRun = automationValue(await automations.runNow({ projectId, automationId: stored.id, requestedBy: 'Brad' }));
    // As a run queued before runs recorded `when_busy` holds it.
    await runInDurableObject(automations, (_instance, state) => { state.storage.sql.exec('UPDATE automation_runs SET when_busy=NULL WHERE id=?', storedRun.id); });
    await runDurableObjectAlarm(automations);
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ requestId: `automation:${queuedRun.id}`, whenBusy: 'followUp' }));
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ requestId: `automation:${storedRun.id}`, whenBusy: 'steer' }));
  });

  it('records a dismissed run as cancelled when the workspace reports the withdrawal before the cancel returns', async () => {
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationSubmit').mockResolvedValue({ conversationId: 'root' });
    const { projectId, workspaceId, automations } = await project();
    const automation = automationValue(await automations.create({ projectId, draft: { name: 'Failed checks', trigger: { kind: 'manual' }, conditions: [], action: { kind: 'messageWorkspace', workspaceId, instruction: 'Fix the checks.' }, enabled: true }, by: brad }));
    const run = automationValue(await automations.runNow({ projectId, automationId: automation.id, requestedBy: 'Brad' }));
    await runDurableObjectAlarm(automations);
    // The withdrawal's own turn report reaches the run first, as it does live; then the cancel's receipt returns. The
    // workspace object reports through its own stub, as the real one does.
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationCancel').mockImplementation(async () => {
      await env.PROJECT_AUTOMATIONS.getByName(`${env.ACCOUNT_ID}:${projectId}`).runTurnChanged({ projectId, workspaceId, requestId: `automation:${run.id}`, state: 'ended', outcome: 'withdrawn', text: 'it was withdrawn before it started' });
      return { state: 'withdrawn', conversationId: 'root', message: 'Withdrawn before execution' };
    });
    expect(automationValue(await automations.cancelRun({ projectId, runId: run.id }))).toMatchObject({ id: run.id, state: 'skipped', outcome: 'Cancelled' });
  });

  it('refuses an instruction naming a field its trigger lacks, an invalid UTC schedule and a workspace outside the project', async () => {
    const { projectId, automations } = await project();
    const refused = (draft: AutomationDraftInput) => automations.create({ projectId, draft, by: brad });
    expect(await refused(manual('Pull requests', 'Review {{pull_request.html_url}}'))).toMatchObject({ status: 'error', failure: { kind: 'invalid', field: 'action.instruction' } });
    expect(await refused({ name: 'Nightly', trigger: { kind: 'schedule', cron: '0 6 * * *' }, conditions: [], action: { kind: 'messageProjectAgent', instruction: 'Asked by {{requested_by}}' }, enabled: true })).toMatchObject({ status: 'error', failure: { kind: 'invalid', field: 'action.instruction' } });
    for (const cron of ['61 * * * *', '0 0 30 2 *', 'every 5m']) {
      expect(await refused({ name: 'Nightly', trigger: { kind: 'schedule', cron }, conditions: [], action: { kind: 'messageProjectAgent', instruction: 'Audit.' }, enabled: true })).toMatchObject({ status: 'error', failure: { kind: 'invalid', field: 'trigger.cron' } });
    }
    expect(await refused({ name: 'Elsewhere', trigger: { kind: 'manual' }, conditions: [], action: { kind: 'messageWorkspace', workspaceId: 'not-in-project', instruction: 'Audit.' }, enabled: true })).toMatchObject({ status: 'error', failure: { kind: 'invalid', field: 'action.workspaceId' } });
    expect(await automations.testDraft({ projectId, draft: manual('Pull requests', 'Review {{pull_request.html_url}}'), requestedBy: 'Brad' })).toMatchObject({ status: 'error', failure: { kind: 'invalid', field: 'action.instruction' } });
    // Ship is no mode to start in, for a person's draft and the project agent's alike.
    const ships: AutomationDraftInput = { name: 'Ship it', trigger: { kind: 'github', events: [{ event: 'pull_request', actions: ['opened'] }] }, conditions: [], action: { kind: 'startWorkspace', mode: 'ship', instruction: 'Ship it.' }, enabled: true };
    const noShip = { status: 'error', failure: { kind: 'invalid', field: 'action.mode', message: AUTOMATION_SHIP_REFUSAL } };
    expect(await refused(ships)).toMatchObject(noShip);
    expect(await automations.propose({ projectId, draft: ships, conversationId: 'c', asked: 'Ship it', reason: 'Asked' })).toMatchObject(noShip);
    expect((await automations.list(projectId)).automations).toEqual([]);
  });

  it('turns a stored author condition into People and Bots conditions when the object starts', async () => {
    const { projectId, automations } = await project();
    const legacy: Array<[mode: string, values: string[]]> = [
      ['oneOf', ['dana', 'sam']], ['oneOf', ['coderabbitai[bot]']], ['noneOf', ['*[bot]']], ['oneOf', ['*[bot]']], ['noneOf', ['dana', 'github-actions[bot]']],
    ];
    for (const [index] of legacy.entries()) automationValue(await automations.create({ projectId, draft: manual(`Legacy ${index}`), by: brad }));
    await runInDurableObject(automations, (_instance, state) => {
      for (const [index, [mode, values]] of legacy.entries()) {
        state.storage.sql.exec('UPDATE automations SET trigger_json=?, conditions_json=? WHERE name=?', JSON.stringify({ kind: 'github', events: [{ event: 'issue_comment', actions: ['created'] }] }),
          JSON.stringify([{ kind: 'linked', linked: true }, { kind: 'author', mode, values }]), `Legacy ${index}`);
      }
    });
    await runInDurableObject(automations, (_instance, state) => { state.abort('restart'); }).catch(() => undefined);
    const listed = (await env.PROJECT_AUTOMATIONS.get(automations.id).list(projectId)).automations.sort((left, right) => left.name.localeCompare(right.name));
    expect(listed.map(automation => automation.conditions)).toEqual([
      [{ kind: 'linked', linked: true }, { kind: 'people', mode: 'oneOf', values: ['dana', 'sam'] }, { kind: 'bots', mode: 'none', values: [] }],
      [{ kind: 'linked', linked: true }, { kind: 'people', mode: 'none', values: [] }, { kind: 'bots', mode: 'oneOf', values: ['coderabbitai[bot]'] }],
      [{ kind: 'linked', linked: true }, { kind: 'bots', mode: 'none', values: [] }],
      [{ kind: 'linked', linked: true }, { kind: 'people', mode: 'none', values: [] }],
      [{ kind: 'linked', linked: true }, { kind: 'people', mode: 'noneOf', values: ['dana'] }, { kind: 'bots', mode: 'noneOf', values: ['github-actions[bot]'] }],
    ]);
  });

  it('tests a schedule as its next three UTC run times and renders its instruction', async () => {
    const { projectId, workspaceId, automations } = await project();
    expect(automationValue(await automations.testDraft({ projectId, draft: { name: 'Nightly', trigger: { kind: 'schedule', cron: '0 6 * * *' }, conditions: [], action: { kind: 'messageWorkspace', workspaceId, instruction: '{{automation.name}} for {{scheduled_for}}' }, enabled: true }, requestedBy: 'Brad' }))).toEqual({
      results: [0, 1, 2].map(day => ({ label: `${new Date(midnight + day * DAY).toISOString().slice(0, 10)} 06:00 UTC`, result: 'Would message release-work', runs: true })),
      instruction: `Nightly for ${new Date(midnight + 6 * HOUR).toISOString()}`, checks: [],
    });
    expect(automationValue(await automations.testDraft({ projectId, draft: manual('By hand', 'Started by {{requested_by}}'), requestedBy: 'Brad' }))).toEqual({
      results: [{ label: 'Manual', result: 'Runs only when someone starts it', runs: false }],
      instruction: 'Started by Brad', checks: [],
    });
  });

  it('delivers a pull request\'s batch 90 s after its latest event, and no later than 10 minutes after its first', async () => {
    const submit = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationSubmit').mockResolvedValue({ conversationId: 'root' });
    const { projectId, workspaceId, automations, alarm } = await project('https://github.com/acme/widgets.git');
    await automations.updateSettings({ projectId, settings: { concurrency: 2, dailyRunCap: 50, trusted: ['dana'] } });
    automationValue(await automations.create({ projectId, draft: { name: 'Comments to release', enabled: true, trigger: { kind: 'github', events: [{ event: 'issue_comment', actions: ['created'] }] }, conditions: [], action: { kind: 'messageWorkspace', workspaceId, instruction: 'Answer them.' } }, by: brad }));
    const comment = async (body: string) => {
      const event = automationEvent({ event: 'issue_comment', deliveryId: crypto.randomUUID(), slug: null, receivedAt: Date.now(), payload: {
        action: 'created', sender: { login: 'dana' }, repository: { full_name: 'acme/widgets', html_url: 'https://github.com/acme/widgets' },
        issue: { number: 9, title: 'Widgets jam', html_url: 'https://github.com/acme/widgets/pull/9', user: { login: 'dana' }, labels: [], pull_request: {} },
        comment: { html_url: 'https://github.com/acme/widgets/pull/9#issuecomment-1', body, user: { login: 'dana' } },
      } });
      if (!event) throw new Error('The comment is not an automation event');
      await automations.receive({ projectId, event, bot: null });
    };
    const first = midnight + HOUR;
    await comment('First');
    expect(await alarm()).toBe(first + 90_000);
    // A comment every 80 s keeps it waiting, never past 10 minutes after the first.
    for (let at = first + 80_000; at < first + 10 * MINUTE; at += 80_000) {
      vi.setSystemTime(at);
      await runDurableObjectAlarm(automations);
      await comment(`At ${at - first}`);
      expect(await alarm()).toBe(Math.min(at + 90_000, first + 10 * MINUTE));
    }
    expect(submit).not.toHaveBeenCalled();
    vi.setSystemTime(first + 10 * MINUTE);
    await runDurableObjectAlarm(automations);
    expect(submit).toHaveBeenCalledTimes(1);
    const [run, ...others] = automationValue(await automations.runs({ projectId }));
    expect(others).toEqual([]);
    expect(run).toMatchObject({ state: 'running', workspaceId, events: Array.from({ length: 8 }, () => expect.objectContaining({ event: 'issue_comment.created' })) });
    expect(run?.timeline.at(-1)?.label).toBe('Sent to release-work as one message: 8 comments');
    // Delivered, the message steers the running turn: a comment joins it until the turn's next tool boundary places it.
    const update = vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationUpdate').mockResolvedValue(true);
    await comment('While it waits');
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ requestId: `automation:${run?.id}`, text: expect.stringContaining('While it waits') }));
    const [grown, ...none] = automationValue(await automations.runs({ projectId }));
    expect(none).toEqual([]);
    expect(grown?.timeline.at(-1)?.label).toMatch(/joined the batch \(9 comments\); its message waits for the running turn's next tool boundary$/u);
    // Placed, it no longer changes: the next comment opens a batch of its own.
    update.mockResolvedValue(false);
    await comment('After it was placed');
    expect(automationValue(await automations.runs({ projectId }))).toHaveLength(2);
  });

  describe('phases', () => {
    /** A manual automation messaging the project's workspace (in Work), limited to `phases` when given. */
    const toWorkspace = (name: string, workspaceId: string, phases?: AutomationMode[]): AutomationDraftInput => ({
      name, trigger: { kind: 'manual' }, conditions: [], action: { kind: 'messageWorkspace', workspaceId, instruction: 'Check the release.' }, enabled: true, ...(phases ? { phases } : {}),
    });

    it('runs in every phase without phases, skips a workspace in a phase it does not name, and records the workspace\'s phase on its runs', async () => {
      const { projectId, workspaceId, automations } = await project();
      const run = async (draft: AutomationDraftInput) => {
        const automation = automationValue(await automations.create({ projectId, draft, by: brad }));
        return automationValue(await automations.runNow({ projectId, automationId: automation.id, requestedBy: 'Brad' }));
      };
      expect(await run(toWorkspace('Any phase', workspaceId))).toMatchObject({ state: 'queued', workspaceId, phase: 'code', skipReason: null, outcome: null, checks: [] });
      expect(await run(toWorkspace('Plan and review', workspaceId, ['plan', 'review']))).toMatchObject({ state: 'skipped', workspaceId, phase: 'code', skipReason: 'phase', outcome: 'Skipped: release-work is in Work; it runs in Plan, Review', checks: [{ label: 'release-work is in Work; it runs in Plan, Review', passed: false }] });
      await env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`).commitWorkspacePhase(workspaceId, 'review');
      expect(await run(toWorkspace('Review only', workspaceId, ['review']))).toMatchObject({ state: 'queued', workspaceId, phase: 'review', outcome: null });
      // The project agent has no phase, so phases do not limit a run to it.
      expect(await run({ ...manual('Project check'), phases: ['ship'] })).toMatchObject({ state: 'queued', workspaceId: projectId, phase: null });
      expect(await automations.create({ projectId, draft: toWorkspace('Twice', workspaceId, ['code', 'code']), by: brad })).toMatchObject({ status: 'error', failure: { kind: 'invalid', field: 'phases' } });
    });

    it('lets a person\'s exception for one workspace and phase decide over the automation\'s phases until it is removed, and deletes exceptions with the automation', async () => {
      const { projectId, workspaceId, automations } = await project();
      const codeOnly = automationValue(await automations.create({ projectId, draft: toWorkspace('Code only', workspaceId, ['code']), by: brad }));
      const planOnly = automationValue(await automations.create({ projectId, draft: toWorkspace('Plan only', workspaceId, ['plan']), by: brad }));
      const set = async (automationId: string, phase: AutomationMode, enabled: boolean | null) => automationValue(await automations.setException({ projectId, automationId, workspaceId, phase, enabled, by: 'device-1' }));
      /** One run now; a queued one is cancelled so the automation can run again. */
      const run = async (automationId: string) => {
        const started = automationValue(await automations.runNow({ projectId, automationId, requestedBy: 'Brad' }));
        if (started.state === 'queued') automationValue(await automations.cancelRun({ projectId, runId: started.id }));
        return started;
      };

      // An exception in another phase leaves this one to the automation's phases.
      await set(codeOnly.id, 'review', false);
      expect(await run(codeOnly.id)).toMatchObject({ state: 'queued', phase: 'code' });
      expect(await set(codeOnly.id, 'code', false)).toEqual({ automationId: codeOnly.id, workspaceId, phase: 'code', enabled: false, at: new Date(midnight + HOUR).toISOString(), by: 'device-1' });
      expect(await run(codeOnly.id)).toMatchObject({ state: 'skipped', phase: 'code', skipReason: 'phase', outcome: 'Skipped: a person switched it off for release-work in Work' });
      await set(planOnly.id, 'code', true);
      expect(await run(planOnly.id)).toMatchObject({ state: 'queued', phase: 'code', checks: [{ label: 'a person switched it on for release-work in Work', passed: true }] });
      expect(await set(codeOnly.id, 'code', null)).toBeNull();
      expect(await run(codeOnly.id)).toMatchObject({ state: 'queued', phase: 'code', checks: [{ label: 'release-work is in Work; it runs in Work', passed: true }] });
      expect(await automations.setException({ projectId, automationId: codeOnly.id, workspaceId: 'not-in-project', phase: 'code', enabled: true, by: 'device-1' })).toMatchObject({ status: 'error', failure: { kind: 'invalid', field: 'workspaceId' } });

      expect(await automations.exceptions(projectId)).toHaveLength(2);
      automationValue(await automations.delete({ projectId, automationId: planOnly.id }));
      expect(await automations.exceptions(projectId)).toEqual([expect.objectContaining({ automationId: codeOnly.id, workspaceId, phase: 'review', enabled: false })]);
    });
  });

  it('raises one Needs-you row for the staff, the Leads and the enabler when a run fails, updates it on the next failure, and resolves it when a run finishes', async () => {
    vi.spyOn(SpaceAuthorityDO.prototype, 'runtimeAutomationSubmit').mockResolvedValue({ conversationId: 'root' });
    const { projectId, workspaceId, automations } = await project();
    const vault = env.CREDENTIALS.getByName(env.ACCOUNT_ID);
    const theo = { principalId: `p-theo-${crypto.randomUUID()}`, name: 'Theo' };
    const automation = automationValue(await automations.create({ projectId, draft: { name: 'Nightly triage', trigger: { kind: 'manual' }, conditions: [], action: { kind: 'messageWorkspace', workspaceId, instruction: 'Triage.' }, enabled: true }, by: theo }));
    expect(automation.enabledBy).toEqual(theo);
    const end = async (outcome: 'finished' | 'failed', text: string) => {
      const run = automationValue(await automations.runNow({ projectId, automationId: automation.id, requestedBy: 'Theo' }));
      await runDurableObjectAlarm(automations);
      await automations.runTurnChanged({ projectId, workspaceId, requestId: `automation:${run.id}`, state: 'ended', outcome, text });
      return run.id;
    };
    const open = async () => (await vault.openAttention()).filter(row => row.kind === 'automation' && row.projectId === projectId);
    const failed = (runId: string, text: string, count: number) => [expect.objectContaining({
      kind: 'automation', subjectKey: `automation:${projectId}:${automation.id}`, count, audience: { staff: true, leadsOf: projectId, principals: [theo.principalId] },
      automation: { automationId: automation.id, name: 'Nightly triage', runId, outcome: `Failed: ${text}`, enabledBy: theo.principalId },
    })];

    const first = await end('failed', 'the test suite timed out');
    await vi.waitFor(async () => expect(await open()).toEqual(failed(first, 'the test suite timed out', 1)));
    const second = await end('failed', 'the lockfile is out of date');
    await vi.waitFor(async () => expect(await open()).toEqual(failed(second, 'the lockfile is out of date', 2)));
    await end('finished', 'Triaged.');
    await vi.waitFor(async () => expect(await open()).toEqual([]));
  });

  it('says a script on a clock that keeps data has checked: that settles its failure, and leaves the day\'s runs to those that reach an agent', async () => {
    const { projectId, automations } = await project();
    await automations.updateSettings({ projectId, settings: { concurrency: 2, dailyRunCap: 1, trusted: [] } });
    const script = (name: string, manual: string): AutomationDraftInput => ({
      name, trigger: { kind: 'schedule', cron: '*/5 * * * *' }, conditions: [], enabled: true,
      action: { kind: 'codemode', allow: CodemodeAllowSchema.parse({ models: 'none', workspaces: 'wake' }), code: `export async function onEvent(event, state = {}) {
        if (event.kind === 'manual') { ${manual} }
        const checks = (state.checks ?? 0) + 1;
        return { state: { checks }, summary: checks + ' ovens are fine' };
      }` },
    });
    const ovens = automationValue(await automations.create({ projectId, draft: script('Oven checks', 'throw new Error("The gateway did not answer");'), by: brad }));
    const lights = automationValue(await automations.create({ projectId, draft: script('Light checks', 'return { action: { kind: "messageProjectAgent", instruction: "Look at the lights." } };'), by: brad }));
    const open = async () => (await env.CREDENTIALS.getByName(env.ACCOUNT_ID).openAttention()).filter(row => row.kind === 'automation' && row.projectId === projectId);
    expect(automationValue(await automations.runNow({ projectId, automationId: ovens.id, requestedBy: 'Brad' }))).toMatchObject({ state: 'failed' });
    await vi.waitFor(async () => expect(await open()).toHaveLength(1));
    for (const minutes of [5, 10]) {
      vi.setSystemTime(midnight + HOUR + minutes * MINUTE);
      expect(await runDurableObjectAlarm(automations)).toBe(true);
    }
    expect(automationValue(await automations.runs({ projectId, automationId: ovens.id }))).toMatchObject([
      { trigger: 'schedule', state: 'finished', outcome: 'Checked: 2 ovens are fine' }, { state: 'finished', outcome: 'Checked: 1 ovens are fine' }, { trigger: 'manual', state: 'failed' },
    ]);
    await vi.waitFor(async () => expect(await open()).toEqual([]));
    await runInDurableObject(automations, async (instance) => {
      expect(await instance.codemodeChannels({ projectId, automationId: ovens.id })).toMatchObject([{ channel: 'default', state: { checks: 2 }, updatedAt: midnight + HOUR + 10 * MINUTE }]);
    });
    expect(automationValue(await automations.runNow({ projectId, automationId: lights.id, requestedBy: 'Brad' }))).toMatchObject({ state: 'queued' });
  });
});
