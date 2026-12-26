// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import type { ScriptReview } from '@gitspace/protocol/approved-scripts';
import type { StepUp } from '../passkeys.js';
import { ScriptApprovalCard, type ScriptCardActions } from './ScriptApprovalCard.js';

// Step-ups the card asks for: each proof names its purpose.
const stepUps = vi.hoisted(() => ({ requested: new Array<StepUpAction>() }));
vi.mock('../passkeys.js', () => ({
  requestStepUp: async (action: StepUpAction): Promise<StepUp> => {
    stepUps.requested.push(action);
    return { action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: async () => `${action.purpose}:passkey`, withRecoveryKey: async (key: string) => `${action.purpose}:${key}` };
  },
}));

const DESIGNER_REFUSAL = 'DATABASE_URL is for Leads and Engineers in Crumb; Sam is Designer in Crumb, so can’t approve a script that uses it';
const version = (n: number, state: 'pending' | 'approved', body: string) => ({
  n, state, contentHash: `sha256:${String(n).repeat(64)}`, versionHash: `sha256:v${n}`, body,
  manifest: { secrets: ['DATABASE_URL'], inputs: [{ name: 'TARGET', kind: 'enum' as const, values: ['staging', 'preview'] }], prompts: [], network: ['db.example.com'], profile: null },
  requestedScope: 'project' as const, submittedBy: 'sam', submittedVia: 'agent in seed-db', projectId: 'crumb', workspaceId: 'seed-db', conversationId: null,
  submittedAt: '2026-12-01T10:00:00.000Z', forwardedTo: [], decidedBy: null, decidedAt: null, note: null,
});
/** A pending v2 of seed-staging-db replacing approved v1, as `scopes` and `secretRefusal` let the viewer decide it. */
function reviewFor(scopes: ScriptReview['scopes'], secretRefusal: string | null = null): ScriptReview {
  return {
    script: { id: 'script-1', name: 'seed-staging-db', description: 'Seeds the staging database', scope: 'project', scopeId: 'crumb', createdBy: 'sam', createdAt: '2026-11-01T10:00:00.000Z', revokedAt: null, revokedBy: null, revokeReason: null,
      versions: [version(2, 'pending', 'psql "$DATABASE_URL" -f seed.sql --set target=$TARGET'), version(1, 'approved', 'psql "$DATABASE_URL" -f seed.sql')] },
    n: 2, viewer: 'Sam', projectName: 'Crumb', workspaceName: 'seed-db', submittedBy: 'Sam', personalFor: { principalId: 'sam', name: 'Sam' },
    scopes, secrets: [{ name: 'DATABASE_URL', refusal: secretRefusal, rule: 'Leads and Engineers in Crumb · only while holding · only to approved scripts' }],
    previous: { n: 1, body: 'psql "$DATABASE_URL" -f seed.sql' }, canForward: secretRefusal !== null,
  };
}
const LEAD_SCOPES: ScriptReview['scopes'] = [
  { scope: 'personal', refusal: 'Only a holder of the workspace, or a bot holder’s sponsor, approves a script for themselves', secretBlock: false },
  { scope: 'project', refusal: null, secretBlock: false },
  { scope: 'team', refusal: 'Only Owners and Admins approve for the team', secretBlock: false },
];

let calls: { method: string; input: unknown; proof?: string | null }[];
let actions: ScriptCardActions;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  calls = [];
  stepUps.requested = [];
  actions = {
    review: async () => 'unused',
    approvers: async (input) => { calls.push({ method: 'approvers', input }); return [{ principalId: 'theo', name: 'Theo' }]; },
    approve: async (input, proof) => { calls.push({ method: 'approve', input, proof }); return null; },
    decline: async (input) => { calls.push({ method: 'decline', input }); return null; },
    requestChanges: async (input) => { calls.push({ method: 'requestChanges', input }); return null; },
    forward: async (input) => { calls.push({ method: 'forward', input }); return null; },
  };
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
async function settle() { await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; }); }
async function show(review: ScriptReview) { await act(async () => root.render(<ScriptApprovalCard review={review} actions={actions} />)); await settle(); }
async function press(label: string) {
  const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
  if (!button) throw new Error(`Missing ${label}`);
  await act(async () => { button.click(); });
  await settle();
}
const choice = (scope: string) => container.querySelector<HTMLButtonElement>(`[data-choice="${scope}"]`);

it('offers only the scopes the viewer may decide, each refused one saying why in the mock’s words', async () => {
  await show(reviewFor(LEAD_SCOPES));
  expect(choice('project')?.disabled).toBe(false);
  expect(choice('project')?.getAttribute('aria-checked')).toBe('true');
  expect(choice('personal')?.disabled).toBe(true);
  expect(choice('personal')?.textContent).toContain('Only a holder of the workspace, or a bot holder’s sponsor, approves a script for themselves');
  expect(choice('team')?.disabled).toBe(true);
  expect(choice('team')?.textContent).toContain('Only Owners and Admins approve for the team');
  expect(container.textContent).toContain('Approve with passkey');
});

it('shows a Designer holding the workspace the secret that refuses them, by name, and Forward to the listed approvers instead of Approve', async () => {
  const scopes: ScriptReview['scopes'] = [
    { scope: 'personal', refusal: DESIGNER_REFUSAL, secretBlock: true },
    { scope: 'project', refusal: 'Only Crumb’s Leads, and Owners and Admins, approve for the project', secretBlock: false },
    { scope: 'team', refusal: 'Only Owners and Admins approve for the team', secretBlock: false },
  ];
  await show(reviewFor(scopes, DESIGNER_REFUSAL));
  const secret = container.querySelector('[data-script-secret="DATABASE_URL"]')?.textContent;
  expect(secret).toContain('Sam can’t use it');
  expect(secret).toContain(DESIGNER_REFUSAL);
  expect(container.textContent).toContain('Only Crumb’s Leads, and Owners and Admins, approve for the project. Forward it to Theo, who can.');
  expect(calls).toEqual([{ method: 'approvers', input: { scriptId: 'script-1', n: 2, scope: 'project', projectId: 'crumb' } }]);
  expect(container.textContent).not.toContain('Approve with passkey');
  await press('Forward to Theo');
  expect(calls.at(-1)).toEqual({ method: 'forward', input: { scriptId: 'script-1', n: 2, scope: 'project', projectId: 'crumb', to: ['theo'] } });
  expect(container.textContent).toContain('Forwarded to Theo');
});

it('tells a Lead refused only by a secret why, as an error naming it, and offers Forward', async () => {
  const leadRefusal = 'DATABASE_URL is for Engineers in Crumb; Maya is Lead in Crumb, so can’t approve a script that uses it';
  const scopes = LEAD_SCOPES.map((entry) => entry.scope === 'project' ? { scope: 'project' as const, refusal: leadRefusal, secretBlock: true } : entry);
  await show({ ...reviewFor(scopes, leadRefusal), canForward: true });
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(`${leadRefusal}. Forward it to Theo, who can approve it for Crumb.`);
  expect(container.textContent).toContain('Forward to Theo');
  expect(container.textContent).not.toContain('Approve with passkey');
});

it('approves with a passkey step-up naming the version’s hash and scope, revoking the old version by default', async () => {
  await show(reviewFor(LEAD_SCOPES));
  const revokeOld = container.querySelector('[data-revoke-old="1"]');
  expect(revokeOld?.getAttribute('aria-checked')).toBe('true');
  expect(stepUps.requested).toEqual([{ purpose: 'script.approve', targets: ['script-1', '2', 'sha256:v2', 'project'] }]);
  await press('Approve with passkey');
  expect(calls).toEqual([{ method: 'approve', input: { scriptId: 'script-1', n: 2, scope: 'project', projectId: 'crumb', versionHash: 'sha256:v2', revokeOld: true }, proof: 'script.approve:passkey' }]);
  expect(container.textContent).toContain('Approved seed-staging-db v2 for Crumb');
});

it('keeps the old version approved when the viewer unticks revoke-old', async () => {
  await show(reviewFor(LEAD_SCOPES));
  await act(async () => { container.querySelector<HTMLButtonElement>('[data-revoke-old="1"]')?.click(); });
  expect(container.textContent).toContain('v1 and v2 both stay approved');
  await press('Approve with passkey');
  expect(calls.at(-1)).toMatchObject({ method: 'approve', input: { revokeOld: false } });
});

it('declines only with a reason, for the requested scope', async () => {
  await show(reviewFor(LEAD_SCOPES));
  await press('Decline');
  await press('Decline');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('Say why, so the agent knows what to do instead.');
  const note = container.querySelector<HTMLTextAreaElement>('[data-script-note]');
  if (!note) throw new Error('Missing the note');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(note, 'Use the fixture');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await press('Decline');
  expect(calls.at(-1)).toEqual({ method: 'decline', input: { scriptId: 'script-1', n: 2, scope: 'project', projectId: 'crumb', reason: 'Use the fixture' } });
});

it('shows the facts: the hash, the diff from the approved version, inputs and declared network', async () => {
  await show(reviewFor(LEAD_SCOPES));
  expect(container.querySelector('[data-script-hash]')?.textContent).toBe(`sha256 #${'2'.repeat(64)}`);
  expect(container.textContent).toContain('Changes since v1');
  expect(container.textContent).toContain('one of staging · preview');
  expect(container.textContent).toContain('Declared, not enforced.');
  expect(container.querySelector('[data-script-submitted]')?.textContent).toContain('submitted by Sam (agent in seed-db) from seed-db in Crumb');
});

it('says that approving project-home lets this script alone use each secret while nobody holds a workspace, who may read it after, and where it runs', async () => {
  const review = reviewFor(LEAD_SCOPES);
  await show({ ...review, script: { ...review.script, name: 'project-home' } });
  const note = container.querySelector('[data-unheld-secrets]')?.textContent;
  expect(note).toContain('while nobody holds a workspace. Approving lets it use DATABASE_URL then');
  expect(note).toContain('for this script only: each secret’s rule stays as it is');
  expect(container.querySelector('[data-shared-secrets]')?.textContent).toContain('Everyone who can work in this project may end up able to read DATABASE_URL');
  expect(container.textContent).toContain('A sandbox of its own with a fresh checkout of the base branch');
  expect(container.textContent).not.toContain('The agent’s working copy');
  await show(review);
  expect(container.querySelector('[data-unheld-secrets], [data-shared-secrets]')).toBeNull();
});
