import { mainQuestion, WaitingAutomationSchema, type WaitingAutomation, type WorkspaceReport } from '@gitspace/protocol-workspace';
import type { RuntimeTurn, WorkspaceRuntime } from '@gitspace/runtime-workspace-do';
import type { RuntimeAutomationInput, RuntimeRequestStatus } from '@gitspace/runtime-core';
import type { RuntimeIdentity } from './runtime-services.js';
import { AUTOMATION_REQUEST_PREFIX, type AutomationTurnReport } from './project-automations.js';

/** Request ids of a prompt the GitSpace assistant's asker confirmed (`assistant:<threadId>:<nonce>`, assistant-tasks.ts):
 * its turn is watched like an automation run's and reports to that thread's object. */
export const ASSISTANT_REQUEST_PREFIX = 'assistant:';

/** Whether a request id's turn is watched here: an automation run's or an assistant task's. */
export function watchedRequest(requestId: string): boolean {
  return requestId.startsWith(AUTOMATION_REQUEST_PREFIX) || requestId.startsWith(ASSISTANT_REQUEST_PREFIX);
}

/**
 * A watched instruction to this workspace (as `startFromProject` watches the project agent's): the watch is armed
 * before the submission exists, so the turn that submission starts is the one that reports. A retried submission names
 * the same request and delivers nothing new.
 */
export async function submitWatchedTurn<T>(storage: DurableObjectStorage, runtime: Pick<WorkspaceRuntime, 'turn'>, requestId: string, submit: () => Promise<T>): Promise<T> {
  if (await runtime.turn(requestId) !== null) return submit();
  storage.sql.exec('INSERT OR IGNORE INTO workspace_automation_turns(request_id) VALUES(?)', requestId);
  try { return await submit(); } catch (error) {
    if (await runtime.turn(requestId) === null) storage.sql.exec('DELETE FROM workspace_automation_turns WHERE request_id=?', requestId);
    throw error;
  }
}

/** An automation run's instruction to this workspace, watched (`submitWatchedTurn`). */
export function submitAutomationTurn(storage: DurableObjectStorage, runtime: WorkspaceRuntime, input: RuntimeAutomationInput): Promise<{ conversationId: string }> {
  return submitWatchedTurn(storage, runtime, input.requestId, () => runtime.automationSubmit(input));
}

/** A question nobody answered for this long no longer says which automation led to it. */
const AUTOMATION_KEPT_MS = 90 * 24 * 60 * 60_000;
/** Keeps which automation the message `requestId` is of (`automationOf`). */
export function recordAutomation(storage: DurableObjectStorage, requestId: string, automation: WaitingAutomation): void {
  const now = Date.now();
  storage.sql.exec('DELETE FROM automation_messages WHERE at<?', now - AUTOMATION_KEPT_MS);
  storage.sql.exec('INSERT OR REPLACE INTO automation_messages(request_id,automation,at) VALUES(?,?,?)', requestId, JSON.stringify(automation), now);
}
/** The automation whose message an input with this request id is; null for any other input. */
export function automationOf(storage: DurableObjectStorage, requestId: string): WaitingAutomation | null {
  if (!requestId.startsWith(AUTOMATION_REQUEST_PREFIX)) return null;
  const row = storage.sql.exec<{ automation: string }>('SELECT automation FROM automation_messages WHERE request_id=?', requestId).toArray()[0];
  return row ? WaitingAutomationSchema.parse(JSON.parse(row.automation)) : null;
}

/** A person's cancel of a run: its instruction is withdrawn before it starts, or the workspace agent is stopped. A
 * withdrawn instruction starts no turn, so its watch ends here. */
export async function cancelAutomationTurn(storage: DurableObjectStorage, runtime: WorkspaceRuntime, requestId: string): Promise<RuntimeRequestStatus> {
  const receipt = await runtime.automationCancel(requestId);
  if (receipt.state === 'withdrawn') storage.sql.exec('DELETE FROM workspace_automation_turns WHERE request_id=?', requestId);
  return receipt;
}

export type AutomationTurnHooks = {
  turnChanged(requestId: string, turn: RuntimeTurn): void;
  published(report: WorkspaceReport): void;
};

/**
 * A watched turn reports through `send` when it starts, and once when it ends or stops to ask a person (a run waiting
 * for a person holds no slot). The watch ends only once that report is delivered: a runtime that opens later sends it
 * again (`reconcileAutomationTurns`), and the object it reports to (the automations object for an automation run, the
 * assistant thread's for an assistant task; `send` routes it) ignores a report it already has.
 */
export function automationTurnHooks(storage: DurableObjectStorage, identity: RuntimeIdentity, send: (report: AutomationTurnReport) => Promise<void>, waitUntil: (label: string, promise: Promise<unknown>) => void): AutomationTurnHooks {
  const deliver = (report: AutomationTurnReport) => waitUntil('automation report', send(report).then(() => {
    if (report.state === 'ended') storage.sql.exec('DELETE FROM workspace_automation_turns WHERE request_id=?', report.requestId);
  }).catch((error: unknown) => console.error('Automation report was not sent', { workspaceId: identity.workspaceId, requestId: report.requestId, error })));
  return {
    turnChanged: (requestId, turn) => {
      if (!watchedRequest(requestId) || !storage.sql.exec('SELECT 1 FROM workspace_automation_turns WHERE request_id=?', requestId).toArray().length) return;
      if (turn.state === 'running') {
        storage.sql.exec('UPDATE workspace_automation_turns SET started=1 WHERE request_id=?', requestId);
        deliver({ ...identity, requestId, state: 'running' });
      } else if (turn.state === 'ended') deliver({ ...identity, requestId, state: 'ended', outcome: turn.outcome, text: turn.text });
    },
    // A question only counts once the watched turn runs: one still pending from an earlier turn is not this turn's.
    published: report => {
      const question = mainQuestion(report.waiting);
      if (!question) return;
      for (const { request_id: requestId } of storage.sql.exec<{ request_id: string }>('SELECT request_id FROM workspace_automation_turns WHERE started=1').toArray()) {
        deliver({ ...identity, requestId, state: 'ended', outcome: 'asked', text: question.prompt });
      }
    },
  };
}

/** Turns that started or ended while no runtime was open to hear them, or whose report was not delivered, are read
 * once as the runtime opens. */
export async function reconcileAutomationTurns(storage: DurableObjectStorage, runtime: WorkspaceRuntime, hooks: AutomationTurnHooks): Promise<void> {
  for (const { request_id: requestId } of storage.sql.exec<{ request_id: string }>('SELECT request_id FROM workspace_automation_turns').toArray()) {
    const turn = await runtime.turn(requestId);
    if (turn) hooks.turnChanged(requestId, turn);
  }
}
