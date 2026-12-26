// The approved-script calls the web client makes: the approval card, its page, the confirmation page and Settings ›
// Approved scripts read and decide scripts through these.
import type { ApprovedScriptView, OpenedScriptFile, ScriptAsks, ScriptReview, ScriptScopeKind, ScriptStanding, ScriptUsage } from '@gitspace/protocol/approved-scripts';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import { rpcClient, stepUpRpcClient } from '../rpc-client.js';
import { refusalOf } from '../settings/team-kit.js';

/** A version and the scope a decision names; `projectId` for a project scope. */
export interface ScriptTarget { scriptId: string; n: number; scope: ScriptScopeKind; projectId?: string }
/** A script and its own scope, as its keeper changes it; `projectId` for a project script. */
interface KeptScript { scriptId: string; scope: ScriptScopeKind; projectId?: string }
export type ApproveInput = ScriptTarget & { versionHash: string; revokeOld: boolean };
/** Version `n`, or the whole script. */
export type RevokeInput = KeptScript & { n?: number };
export interface AskInput { scriptId: string; n: number; kind: 'check' | 'help' | 'value'; about?: string; to: string[]; note?: string }

/** Each call answers with its value, or the refusal's own words. `proof`: the step-up a passkey confirmed. */
export interface ScriptActions {
  list(): Promise<readonly ApprovedScriptView[] | string>;
  people(): Promise<readonly PersonView[] | string>;
  /** `n`: null for the newest version. */
  review(scriptId: string, n: number | null): Promise<ScriptReview | string>;
  standing(scriptId: string, n: number): Promise<ScriptStanding | string>;
  openFile(scriptId: string, n: number, path: string): Promise<OpenedScriptFile | string>;
  /** Its last `SCRIPT_USAGE_MAX` runs in projects the viewer sees, newest first. */
  usage(scriptId: string): Promise<readonly ScriptUsage[] | string>;
  asks(): Promise<ScriptAsks | string>;
  /** The scripts with a version the viewer may approve now, by id. */
  approvable(): Promise<readonly string[] | string>;
  ask(input: AskInput): Promise<ScriptAsks | string>;
  answer(input: { askId: string; answer: 'yes' | 'no'; note?: string }): Promise<ScriptAsks | string>;
  /** Answers the script the version landed in, which another scope's may be. */
  approve(input: ApproveInput, proof: string | null): Promise<ApprovedScriptView | string>;
  decline(input: ScriptTarget & { reason: string }): Promise<ApprovedScriptView | string>;
  requestChanges(input: ScriptTarget & { note: string }): Promise<ApprovedScriptView | string>;
  revoke(input: RevokeInput, proof: string | null): Promise<ApprovedScriptView | string>;
  edit(input: KeptScript & { body: string }): Promise<ApprovedScriptView | string>;
}

const valueOr = <T,>(result: { status: 'ok'; value: T } | { status: 'error'; error: unknown }, operation: string): T | string =>
  result.status === 'ok' ? result.value : refusalOf(result.error, operation);
const client = (proof: string | null) => proof ? stepUpRpcClient(proof) : rpcClient;

export const liveScriptActions: ScriptActions = {
  list: async () => valueOr(await rpcClient.scripts.list({}), 'Read the approved scripts'),
  people: async () => valueOr(await rpcClient.people.list({}), 'Read people'),
  review: async (scriptId, n) => {
    if (n !== null) return valueOr(await rpcClient.scripts.review({ scriptId, n }), 'Read the script');
    const script = await rpcClient.scripts.get({ scriptId });
    if (script.status === 'error') return refusalOf(script.error, 'Read the script');
    const [newest] = script.value.versions;
    return newest === undefined ? `${script.value.name} has no version` : valueOr(await rpcClient.scripts.review({ scriptId, n: newest.n }), 'Read the script');
  },
  standing: async (scriptId, n) => valueOr(await rpcClient.scripts.standing({ scriptId, n }), 'Read the files it runs'),
  openFile: async (scriptId, n, path) => valueOr(await rpcClient.scripts.openFile({ scriptId, n, path }), `Open ${path}`),
  usage: async (scriptId) => {
    const found = await rpcClient.scripts.get({ scriptId });
    return found.status === 'ok' ? found.value.runs : refusalOf(found.error, 'Read the script’s runs');
  },
  asks: async () => valueOr(await rpcClient.scripts.asks({}), 'Read what people asked about scripts'),
  approvable: async () => {
    const found = await rpcClient.needsYou.list({});
    return found.status === 'ok' ? found.value.items.flatMap((item) => item.kind === 'script' && item.script.refusal === null ? [item.script.scriptId] : []) : refusalOf(found.error, 'Read what waits for you');
  },
  ask: async (input) => valueOr(await rpcClient.scripts.ask(input), 'Ask about the script'),
  answer: async (input) => valueOr(await rpcClient.scripts.answer(input), 'Answer about the script'),
  approve: async (input, proof) => valueOr(await client(proof).scripts.approve(input), 'Approve the script'),
  decline: async (input) => valueOr(await rpcClient.scripts.decline(input), 'Decline the script'),
  requestChanges: async (input) => valueOr(await rpcClient.scripts.requestChanges(input), 'Ask for changes'),
  revoke: async (input, proof) => valueOr(await client(proof).scripts.revoke(input), 'Stop the script'),
  edit: async (input) => valueOr(await rpcClient.scripts.edit(input), 'Edit the script'),
};
