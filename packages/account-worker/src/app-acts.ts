// What the page of an app asks for (`@gitspace/protocol/app-acts`), done as the person who has it open. What it may do is
// what was approved for the Space API of its workspace.
import type { AppAct } from '@gitspace/protocol/app-acts';
import type { CodemodeAllow, CodemodeJson } from '@gitspace/protocol/codemode-unit';
import type { Caller } from './account-cloud-rpc.js';
import { accountObject } from './account-objects.js';
import { principalRefusal } from './turn-starters.js';
import { performAct } from './workspace-acts.js';
import type { WriteOutcome } from './workspace-data.js';

/** `workspaceId`: the one it started. `ran`: how a script ended. `moved`: what a value is by now, so nothing was saved. */
export interface AppActDone {
  workspaceId?: string;
  ran?: { exitCode: number | null; output: string };
  moved?: { value: CodemodeJson; revision: number };
}

export async function performAppAct(env: Env, caller: Caller, name: string, app: string, place: { projectId: string; workspaceId: string }, act: AppAct, allow: CodemodeAllow | undefined): Promise<AppActDone> {
  switch (act.act) {
    case 'run': case 'save': case 'broke': break;
    default: return performAct(env, { ...caller, via: `the app ${app}` }, place.projectId, act, allow?.gitspace?.act ?? [], place.workspaceId);
  }
  const space = accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${place.workspaceId}`);
  const looks = await principalRefusal(env, caller.principalId, place.projectId, 'workspace.claim') !== null;
  if (act.act === 'broke') {
    if (!looks) await space.runtimeAppBroke(place, { app, page: act.page, why: act.why });
    return {};
  }
  if (looks) throw new Error('Your role in this project only looks, so you can\'t use this');
  if (act.act === 'run') {
    if (!allow?.gitspace?.scripts?.includes(act.script)) throw new Error(`The script ${act.script} is not approved for this: name it in allow.gitspace.scripts`);
    return { ran: await space.runtimeRunScript(place, { requestId: `app-run:${crypto.randomUUID()}`, principalId: caller.principalId, script: act.script, inputs: act.inputs }) };
  }
  if (!allow?.data?.write.includes(act.name)) throw new Error(`The value ${act.name} is not approved for this: name it in allow.data.write`);
  const { name: value, revision } = act;
  const outcome: WriteOutcome = JSON.parse(await space.workspaceDataWrite(place, JSON.stringify([{ name: value, value: act.value, revision }]), { kind: 'person', principalId: caller.principalId, name }));
  return outcome.status === 'moved' ? { moved: outcome.now[value] ?? { value: null, revision: 0 } } : {};
}
