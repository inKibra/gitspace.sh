// Scripts and the calls about them, for the tests of the pages that show them. A test replaces the calls it is about; any
// other write is refused.
import { widerScope, type ApprovedScriptView, type ScriptAsk, type ScriptReview, type ScriptScopeKind, type ScriptStanding, type ScriptVersionView } from '@gitspace/protocol/approved-scripts';
import type { ScriptActions } from './script-actions.js';

export const STAMP = '2026-12-01T10:00:00.000Z';
export function scriptVersion(n: number, state: ScriptVersionView['state'], body: string, change: Partial<ScriptVersionView> = {}): ScriptVersionView {
  return {
    n, state, contentHash: `sha256:${String(n).repeat(64)}`, versionHash: `sha256:v${n}`, body,
    manifest: { secrets: ['DATABASE_URL'], inputs: [{ name: 'TARGET', kind: 'enum', values: ['staging', 'preview'] }], prompts: [], network: ['db.example.com'], profile: null },
    requestedScope: 'project', submittedBy: 'sam', submittedVia: 'agent in Menu', projectId: 'crumb', workspaceId: 'menu', conversationId: null, submittedAt: STAMP, forwardedTo: [],
    decidedBy: state === 'pending' ? null : 'theo', decidedAt: state === 'pending' ? null : STAMP, note: null, ...change,
  };
}
export function scriptView(name: string, scope: ScriptScopeKind, scopeId: string, versions: ScriptVersionView[], change: Partial<ApprovedScriptView> = {}): ApprovedScriptView {
  return { id: `s-${name}`, name, description: `${name} does its job`, scope, scopeId, createdBy: 'sam', createdAt: STAMP, revokedAt: null, revokedBy: null, revokeReason: null, versions, ...change };
}
/** Version `n` of `script` as Theo sees it, who may approve it for `allowed` only. */
export function reviewOf(script: ApprovedScriptView, n: number, allowed: readonly ScriptScopeKind[], change: Partial<ScriptReview> = {}): ScriptReview {
  const scopes: ScriptScopeKind[] = ['personal', 'project', 'team'];
  const previous = script.versions.find((version) => version.state === 'approved' && version.n < n);
  return {
    script, n, viewer: 'Theo', projectName: 'Crumb', workspaceName: 'Menu', submittedBy: 'Sam', personalFor: null,
    scopes: scopes.map((scope) => ({ scope, refusal: allowed.includes(scope) && (scope === script.scope || widerScope(scope, script.scope) || script.versions.every(({ state }) => state === 'pending')) ? null : `Not for ${scope}`, secretBlock: false })),
    secrets: [{ name: 'DATABASE_URL', refusal: null, rule: 'Leads and Engineers in Crumb' }], previous: previous === undefined ? null : { n: previous.n, body: previous.body }, canForward: false, ...change,
  };
}
export const standingOf = (change: Partial<ScriptStanding> = {}): ScriptStanding => ({ viewer: 'theo', files: [], unkept: [], asks: [], colleagues: [{ principalId: 'ines', name: 'Ines' }, { principalId: 'sam', name: 'Sam' }], stuck: null, ...change });
export function askOf(change: Partial<ScriptAsk>): ScriptAsk {
  return {
    id: 'ask-1', kind: 'check', scriptId: 's-seed', n: 2, script: 'seed', about: null, projectId: 'crumb', projectName: 'Crumb', workspaceName: 'Menu',
    from: { principalId: 'maya', name: 'Maya' }, to: [{ principalId: 'theo', name: 'Theo' }], note: null, at: STAMP, state: 'open', by: null, answer: null, ...change,
  };
}

const unexpected = async (): Promise<string> => 'Unexpected call';
export function scriptActions(change: Partial<ScriptActions> = {}): ScriptActions {
  return {
    list: async () => [], people: async () => [], review: unexpected, standing: async () => standingOf(), openFile: unexpected, usage: async () => [],
    asks: async () => ({ asks: [], stuck: [], blocked: [] }), approvable: async () => [], ask: unexpected, answer: unexpected, approve: unexpected, decline: unexpected, requestChanges: unexpected, revoke: unexpected, edit: unexpected, ...change,
  };
}
