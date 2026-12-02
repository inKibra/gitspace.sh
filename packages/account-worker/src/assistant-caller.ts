// The GitSpace assistant's calls, made in-process as the person who asked (TEAMS-DESIGN §7). It holds no credential of
// its own. For a Slack user it acts through a device no grant holds (`slackDeviceId`), labelled "GitSpace in Slack",
// which may only read, write and prompt; for an MCP client, through that client's device, its grant verified again on
// every call. Each call then meets the procedure policy the person meets, and a `PROCEDURE_STEP_UP` call becomes a
// pending confirmation the person confirms in their browser (`pending-confirmations.ts`, `confirm-action.ts`).
import { stringify } from 'devalue';
import { accountRpcAuthority } from '@gitspace/protocol/account-rpc';
import type { ConfirmationRequired } from '@gitspace/protocol/confirmations';
import { gitspaceContract } from '@gitspace/protocol/rpc-contract';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { accountObject } from './account-objects.js';
import { answerAdmitted, askStepUp, clientCaller, deviceAllows, procedurePolicyRefusal, slackPersonCaller, type Caller } from './account-cloud-rpc.js';
import { slackDeviceId } from './slack-app.js';

/** Who the assistant acts for: a Slack user of the installed team, or the person an MCP client's device acts for. */
export type AssistantActor =
  | { surface: 'slack'; teamId: string; slackUserId: string }
  | { surface: 'mcp'; deviceId: string };

/** One call the assistant makes. */
export interface AssistantCall { path: string; input: unknown }

/** How the assistant's calls went: the account's answer as the RPC sends it; the confirmation a step-up call waits on,
 * whose page (`confirmation.url`) the person opens; or why they were refused before running. */
export type AssistantOutcome =
  | { status: 'answered'; response: Response }
  | { status: 'confirm'; confirmation: ConfirmationRequired }
  | { status: 'refused'; code: string; message: string };

const CONTENT_TYPE = 'application/result-rpc+devalue; sv=1';
const MAX_CALLS = 32;

type Admitted = { status: 'ok'; caller: Caller } | { status: 'refused'; code: string; message: string };

/** The caller `actor`'s calls run as. A Slack user is read for as the active person they are mapped to by a link or
 * by their confirmed email; a change (`writes`, a Do it) needs a link that person confirmed in GitSpace. An MCP
 * client's device must still be granted, with the capabilities and scope `calls` need. */
export async function assistantCaller(env: Env, actor: AssistantActor, calls: readonly AssistantCall[], writes: boolean): Promise<Admitted> {
  if (actor.surface === 'mcp') {
    const admitted = await clientCaller(env, actor.deviceId, calls);
    return admitted.status === 'ok' ? { status: 'ok', caller: admitted.value } : { status: 'refused', code: admitted.error.code, message: admitted.error.message };
  }
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const deviceId = slackDeviceId(actor.teamId, actor.slackUserId);
  if (writes) {
    const linked = await vault.slackLinkedPerson(actor.teamId, actor.slackUserId);
    if (linked === null) return { status: 'refused', code: 'SLACK_LINK_REQUIRED', message: 'GitSpace makes changes from Slack only for a Slack account its person linked to themselves in GitSpace, and this one is not linked' };
    return { status: 'ok', caller: slackPersonCaller(deviceId, linked) };
  }
  const asker = await vault.slackAsker(actor.teamId, actor.slackUserId);
  if (asker.status !== 'mapped') return { status: 'refused', code: 'SLACK_USER_UNKNOWN', message: 'GitSpace does not know who this Slack user is' };
  return { status: 'ok', caller: slackPersonCaller(deviceId, asker.viewer) };
}

/** Runs `calls` as `actor` (`assistantCaller`), through the procedure policy, as one batch. A `PROCEDURE_STEP_UP` call
 * goes alone and waits on the person's passkey confirmation; asked again after it ran, it is answered once. */
export async function runAssistantCalls(env: Env, actor: AssistantActor, calls: readonly AssistantCall[]): Promise<AssistantOutcome> {
  if (calls.length === 0 || calls.length > MAX_CALLS) return { status: 'refused', code: 'RPC_ENVELOPE_INVALID', message: `The assistant makes 1 to ${MAX_CALLS} calls at once` };
  let writes = false;
  for (const call of calls) {
    const procedure = gitspaceContract.procedures.get(call.path);
    if (procedure === undefined || accountRpcAuthority(call.path) !== 'cloud') return { status: 'refused', code: 'RPC_PROCEDURE_UNKNOWN', message: `The assistant cannot call ${call.path}` };
    if (procedure._def.kind !== 'query') writes = true;
  }
  const admitted = await assistantCaller(env, actor, calls, writes);
  if (admitted.status === 'refused') return admitted;
  const { caller } = admitted;
  if (!deviceAllows(caller.device, calls)) return { status: 'refused', code: 'RPC_FORBIDDEN', message: `${caller.device.label} does not have the permission for this` };
  const body = stringify(calls.length === 1 ? { v: 1, ...calls[0] } : { v: 1, batch: calls.map((call, position) => ({ id: String(position), ...call })) });
  const stepped = calls.flatMap((call) => {
    const stepUp = procedureStepUp(call.path, call.input);
    return stepUp ? [{ item: call, stepUp }] : [];
  })[0];
  if (stepped === undefined) return { status: 'answered', response: await answerAdmitted(env, env.ACCOUNT_ID, { body, contentType: CONTENT_TYPE }, calls, caller, null) };
  if (calls.length > 1) return { status: 'refused', code: 'STEP_UP_SEPARATE_BATCH', message: `${stepped.item.path} is confirmed with a passkey, so it is made on its own` };
  const refused = await procedurePolicyRefusal(env, env.ACCOUNT_ID, calls, caller);
  if (refused) return { status: 'refused', ...refused };
  const asked = await askStepUp(env, env.ACCOUNT_ID, { body, contentType: CONTENT_TYPE, item: stepped.item, stepUp: stepped.stepUp }, caller);
  return 'answered' in asked ? { status: 'answered', response: asked.answered } : { status: 'confirm', confirmation: asked.pending };
}
