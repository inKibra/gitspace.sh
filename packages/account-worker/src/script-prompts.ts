// An approved script's prompts on the account (ENVIRONMENT-DESIGN §5, approvals map §4h). A run's `gitspace prompt NAME`
// reaches the account from its machine (`runtime.script.prompt`): the run's version must declare the prompt, and the
// run pauses. The prompt goes to the people the run acts for: a holder prompt to the workspace's holders (a bot's
// sponsor in its place), a scope prompt to the project's members and Owners. Each gets a Needs-you row linking to the
// prompt's secure-input page (`/secure-input/<id>/prompt`), and an MCP client following the workspace's task gets that
// page's URL. The page's answer goes through the relay to the machine (`/runtime/script-input`), which hands it to the
// one process that asked; the account records who answered and when, never the answer. Code and password answers take
// a `secure-input.answer` passkey step-up (Q-V14); choice and link answers need only a signed-in browser of a recipient.
import { promptAnswerRefusal, type ScriptPrompt } from '@gitspace/protocol/approved-scripts';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { STEP_UP_HEADER } from '@gitspace/protocol/device-grant';
import {
  SECURE_INPUT_TTL_MS, type RuntimeScriptInput, type RuntimeScriptPromptLink, type RuntimeScriptPromptOutcome, type RuntimeScriptPromptRequest,
  type RuntimeScriptPromptView, type RuntimeSecureInputPageRequest,
} from '@gitspace/protocol-runtime';
import { accountObject } from './account-objects.js';
import { dispatchRuntimeScriptInput } from './account-runtime-host.js';
import { workspaceHolders } from './acting-person.js';
import { stepUpConfirmation } from './passkeys.js';
import type { ScriptPromptInputRecord } from './secure-input.js';
import { acrossRelease } from './release-worker.js';

/** The Needs-you row of step `step` of run `runId`. */
const subjectKey = (runId: string, step: number): string => `script-prompt:${runId}:${step}`;

/** Who answers `prompt` for a run in `projectId`'s `workspaceId`: for `holder`, the workspace's holders, each bot
 * replaced by its sponsor; for `scope`, the project's members and the Owners (who lead every project). */
async function promptRecipients(env: Env, prompt: ScriptPrompt, place: { projectId: string; workspaceId: string }): Promise<string[]> {
  const people = await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).teamPeople();
  if (prompt.answeredBy === 'holder') {
    const holders = await workspaceHolders(env, place.workspaceId);
    return [...new Set(holders.flatMap((holder) => {
      const person = people.find((entry) => entry.principalId === holder);
      if (person?.kind !== 'bot') return [holder];
      const sponsor = person.bot?.sponsor?.principalId;
      return sponsor === undefined ? [] : [sponsor];
    }))];
  }
  const members = await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).projectMembers(place.projectId);
  const owners = people.filter((person) => person.accountRole === 'owner' && person.status === 'active').map((person) => person.principalId);
  return [...new Set([...members.map((member) => member.principalId), ...owners])];
}

/**
 * Step `step` of run `runId` asks prompt `name` (`runtime.script.prompt`, `ask`), from the machine the run's `script`
 * dispatch was sent to as `attemptId`. `ProjectSecretsDO` refuses a prompt the version doesn't declare and pauses the
 * run; the account then keeps the prompt's request (its page, until `SECURE_INPUT_TTL_MS` from now, and who may answer
 * it) and raises its Needs-you row. A script that unlocks a login asks the person it runs as alone, whose login it
 * becomes. A retried ask finds the step already asked and does nothing more.
 */
export async function askScriptPrompt(env: Env, input: { runId: string; attemptId: string; machineId: string; projectId: string; workspaceId: string; step: number; name: string; link: RuntimeScriptPromptLink | null; token: string }): Promise<void> {
  const requestId = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
  const secrets = accountObject(env.PROJECT_SECRETS, env.ACCOUNT_ID);
  const record = await acrossRelease(() => secrets.askScriptPrompt({ runId: input.runId, attemptId: input.attemptId, projectId: input.projectId, workspaceId: input.workspaceId, step: input.step, name: input.name, requestId, token: input.token }));
  if (record.requestId !== requestId || record.state !== 'open') return;
  const [workspace, machine, recipients] = await Promise.all([
    accountObject(env.PROJECT_AUTHORITY, `${env.ACCOUNT_ID}:${input.projectId}`).getWorkspace(input.workspaceId),
    accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).getMachine(input.machineId),
    record.unlocks.length > 0 ? [record.run.principalId] : promptRecipients(env, record.prompt, input),
  ]);
  const now = Date.now();
  const { prompt } = record;
  const request: RuntimeScriptPromptRequest = {
    requestId, url: new URL(`/secure-input/${requestId}/prompt`, env.ACCOUNT_URL).href, runId: input.runId, step: input.step, script: record.script, n: record.run.n,
    workspace: workspace?.name ?? input.workspaceId, machineId: input.machineId, machine: machine?.label ?? input.machineId,
    prompt: { name: prompt.name, label: prompt.label, kind: prompt.kind, choices: prompt.kind === 'choice' ? prompt.choices : [] },
    link: prompt.kind === 'link' ? input.link : null, recipients, askedAt: new Date(now).toISOString(), expiresAt: new Date(now + SECURE_INPUT_TTL_MS).toISOString(),
  };
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  await acrossRelease(() => vault.scriptPromptRecord({ id: requestId, projectId: input.projectId, workspaceId: input.workspaceId, prompt: request }));
  await vault.raiseScriptPrompt({
    projectId: input.projectId, recipients,
    prompt: { runId: input.runId, step: input.step, script: record.script, n: record.run.n, prompt: prompt.name, label: prompt.label, kind: prompt.kind, workspaceId: input.workspaceId, workspace: request.workspace, url: request.url, expiresAt: request.expiresAt },
  });
}

/** Step `step` of run `runId` ended on its machine (`runtime.script.prompt`): nobody answered in time (`expired`, which
 * ends the run failed) or a link prompt's command finished (`done`, which resumes it). Its Needs-you row resolves. */
export async function endScriptPromptStep(env: Env, input: { runId: string; step: number; event: 'expired' | 'done' }): Promise<void> {
  await accountObject(env.PROJECT_SECRETS, env.ACCOUNT_ID).settleScriptPrompt({ runId: input.runId, step: input.step, state: input.event, by: null, reason: input.event === 'expired' ? 'Nobody answered in time' : null });
  await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).resolveAttention({ subjectKey: subjectKey(input.runId, input.step), by: SYSTEM_ACTOR, resolution: input.event });
}

/** Closes run `runId`'s prompts still open when it ended, and resolves their Needs-you rows. */
export async function closeScriptPrompts(env: Env, runId: string): Promise<void> {
  const closed = await acrossRelease(() => accountObject(env.PROJECT_SECRETS, env.ACCOUNT_ID).closeScriptPrompts(runId));
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  for (const step of closed) await vault.resolveAttention({ subjectKey: subjectKey(runId, step.step), by: SYSTEM_ACTOR, resolution: 'run ended' });
}

function failure(status: number, code: string, message: string): Response {
  return Response.json({ status: 'error', error: { code, message } }, { status, headers: { 'cache-control': 'no-store' } });
}
function success(value: RuntimeScriptPromptView | RuntimeScriptPromptOutcome): Response {
  return Response.json({ status: 'ok', value }, { headers: { 'cache-control': 'no-store' } });
}
/** Why a prompt takes no answer, as its page shows it. */
const REFUSED: Record<'unknown' | 'expired' | 'used' | 'closed', { status: number; code: string; message: string }> = {
  unknown: { status: 404, code: 'SECURE_INPUT_UNKNOWN', message: 'This team has no such prompt' },
  expired: { status: 410, code: 'SECURE_INPUT_EXPIRED', message: 'This prompt expired; the script stopped' },
  used: { status: 410, code: 'SECURE_INPUT_USED', message: 'This prompt was already answered' },
  closed: { status: 410, code: 'SECURE_INPUT_CLOSED', message: 'This prompt is no longer open: its run moved on or ended' },
};

/**
 * A prompt page's request (`POST /api/secure-input`, `promptView`, `answer` or `decline`) from `signedIn`, a signed-in
 * GitSpace browser of this account, for prompt request `record`. Only a recipient reads or answers it. `answer` must
 * fit the prompt (`promptAnswerRefusal`); a code or password answer also takes a `secure-input.answer` step-up naming
 * the request. Each answers once (the vault's claim), then goes through the relay to the run's machine with the step's
 * token: the answer, or that the person declined (which ends the run). The step records who and when, its Needs-you
 * row resolves, and `script.prompt.answer` or `script.prompt.decline` is audited. No answer, error or log carries the
 * value.
 */
export async function serveScriptPrompt(env: Env, request: Request, signedIn: { deviceId: string; principalId: string; page: RuntimeSecureInputPageRequest }, record: ScriptPromptInputRecord): Promise<Response> {
  const { page } = signedIn;
  const asked = record.prompt;
  if (page.op !== 'promptView' && page.op !== 'answer' && page.op !== 'decline') return failure(400, 'SECURE_INPUT_KIND', 'This request is a script’s prompt: open it on its prompt page');
  const secrets = accountObject(env.PROJECT_SECRETS, env.ACCOUNT_ID);
  const step = await secrets.scriptPrompt(asked.runId, asked.step);
  if (!asked.recipients.includes(signedIn.principalId)) {
    if (step === null || step.unlocks.length === 0) return failure(403, 'SCRIPT_PROMPT_NOT_YOURS', `This prompt went to the people ${asked.script} asks, and you aren’t one of them`);
    const person = (await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).teamPeople()).find((entry) => entry.principalId === step.run.principalId);
    const name = person?.displayName ?? person?.email ?? 'somebody else';
    return failure(403, 'SCRIPT_PROMPT_NOT_YOURS', `This waits for ${name}. It unlocks ${step.unlocks.join(' and ')} for the person who answers, so only ${name} can`);
  }
  if (step === null) return failure(REFUSED.unknown.status, REFUSED.unknown.code, REFUSED.unknown.message);
  const state = record.state === 'used' ? 'used' : Date.parse(asked.expiresAt) <= Date.now() ? 'expired' : step.state === 'open' ? 'open' : 'closed';
  const passkey = step.prompt.kind === 'code' || step.prompt.kind === 'password';
  if (page.op === 'promptView') {
    if (state === 'open' && step.unlocks.length > 0) await secrets.scriptPromptOpened(asked.runId, asked.step, signedIn.principalId);
    return success({ id: record.id, state, workspace: asked.workspace, script: asked.script, n: asked.n, machine: asked.machine, prompt: asked.prompt, link: asked.link, passkey, expiresAt: asked.expiresAt, ...(step.unlocks.length === 0 ? {} : { unlocks: [...step.unlocks] }) });
  }
  if (state !== 'open') return failure(REFUSED[state].status, REFUSED[state].code, REFUSED[state].message);
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  let confirmedWith: string | null = null;
  if (page.op === 'answer') {
    const refused = promptAnswerRefusal(step.prompt, page.value);
    if (refused !== null) return failure(400, 'SCRIPT_PROMPT_INVALID', refused);
    if (passkey) {
      const stepped = await vault.consumeStepUp({ deviceId: signedIn.deviceId, action: { purpose: 'secure-input.answer', targets: [record.id] }, proof: request.headers.get(STEP_UP_HEADER) });
      if (stepped.status === 'error') return failure(403, stepped.error.code, stepped.error.message);
      confirmedWith = stepUpConfirmation(stepped.value);
    }
  }
  const claimed = await vault.secureInputClaim(record.id, signedIn.deviceId);
  if ('refused' in claimed) return failure(REFUSED[claimed.refused].status, REFUSED[claimed.refused].code, REFUSED[claimed.refused].message);
  const people = await vault.teamPeople();
  const person = people.find((entry) => entry.principalId === signedIn.principalId);
  const name = person?.displayName ?? person?.email ?? signedIn.principalId;
  const reason = `declined by ${name}`;
  const answer: RuntimeScriptInput['answer'] = page.op === 'answer' ? { value: page.value } : { declined: reason };
  const pushed = await dispatchRuntimeScriptInput(env, { machineId: asked.machineId, body: JSON.stringify({ runId: asked.runId, step: asked.step, token: step.token, answer } satisfies RuntimeScriptInput), signal: AbortSignal.timeout(30_000) })
    .then((response) => response.ok, () => false);
  if (!pushed) {
    await secrets.settleScriptPrompt({ runId: asked.runId, step: asked.step, state: 'declined', by: null, reason: `GitSpace could not reach ${asked.machine}` });
    await vault.resolveAttention({ subjectKey: subjectKey(asked.runId, asked.step), by: SYSTEM_ACTOR, resolution: 'machine unreachable' });
    return failure(502, 'SCRIPT_PROMPT_UNREACHABLE', `GitSpace could not reach ${asked.machine}, which runs ${asked.script}; the script will stop when its prompt expires`);
  }
  const answered = page.op === 'answer';
  await secrets.settleScriptPrompt({ runId: asked.runId, step: asked.step, state: answered ? 'answered' : 'declined', by: signedIn.principalId, reason: answered ? null : reason });
  await vault.resolveAttention({ subjectKey: subjectKey(asked.runId, asked.step), by: signedIn.principalId, resolution: answered ? 'answered' : 'declined' });
  await vault.appendAccountAudit({
    actor: signedIn.principalId, via: null, viaDevice: signedIn.deviceId, action: answered ? 'script.prompt.answer' : 'script.prompt.decline', subject: null,
    projectId: record.projectId, workspaceId: record.workspaceId === record.projectId ? null : record.workspaceId, confirmedWith,
    detail: { script: asked.script, n: String(asked.n), runId: asked.runId, prompt: asked.prompt.name, kind: asked.prompt.kind },
  });
  return success(answered ? { outcome: 'sent' } : { outcome: 'declined', reason });
}
