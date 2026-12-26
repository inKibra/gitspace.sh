// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CONFIRM_API_PATH, ConfirmationPageRequestSchema, type ConfirmationPageRequest, type ConfirmationView } from '@gitspace/protocol/confirmations';
import { STEP_UP_HEADER, type StepUpAction } from '@gitspace/protocol/device-grant';
import type { StepUp } from './passkeys.js';
import { ConfirmPage } from './ConfirmPage.js';
import type { ScriptReview } from '@gitspace/protocol/approved-scripts';
import { scriptActions, standingOf } from './scripts/script-fixture.js';

// The page's signed fetch, answered by each test through `answer`.
const api = vi.hoisted(() => ({ handle: async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => { throw new Error('No API in this test'); } }));
vi.mock('./device.js', () => ({
  DeviceRejectedError: class extends Error {},
  loadDevice: async () => null,
  createDeviceSignedFetch: () => (input: RequestInfo | URL, init?: RequestInit) => api.handle(input, init),
}));
// Step-ups the page asks for: each proof names its purpose and how it was given.
const stepUps = vi.hoisted(() => ({ requested: new Array<StepUpAction>() }));
vi.mock('./passkeys.js', () => ({
  requestStepUp: async (action: StepUpAction): Promise<StepUp> => {
    stepUps.requested.push(action);
    return {
      action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000,
      withPasskey: async () => `${action.purpose}:passkey`, withRecoveryKey: async (key: string) => `${action.purpose}:${key}`,
    };
  },
}));

const id = 'C'.repeat(43);
let view: ConfirmationView;
/** The account's answer to each op: the view after it, or an error. */
let answer: (request: ConfirmationPageRequest) => Response;
let requests: ConfirmationPageRequest[];
let proofs: (string | null)[];
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  view = {
    id, procedure: 'project.delete', change: 'Delete project Orchard and its workspaces', input: '{"projectId":"orchard-1","expectedRevision":4}',
    client: 'Studio laptop agent', createdAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 9 * 60_000).toISOString(), state: 'open', outcome: null,
  };
  answer = (request) => Response.json({ status: 'ok', value: request.op === 'view' ? view : { ...view, state: request.op === 'cancel' ? 'cancelled' : 'done' } });
  requests = [];
  proofs = [];
  stepUps.requested = [];
  api.handle = async (input, init) => {
    expect(String(input)).toBe(CONFIRM_API_PATH);
    const sent = ConfirmationPageRequestSchema.parse(JSON.parse(String(init?.body)));
    requests.push(sent);
    proofs.push(new Headers(init?.headers).get(STEP_UP_HEADER));
    return answer(sent);
  };
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
async function settle() { await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; }); }
async function open() {
  await act(async () => root.render(<ConfirmPage id={id} />));
  await settle();
}
async function press(label: string) {
  const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
  if (!button) throw new Error(`Missing ${label}`);
  await act(async () => { button.click(); });
  await settle();
}

it('shows the change, the client that asked, the procedure, the call in full and the time left, and prefetches the passkey naming it', async () => {
  await open();
  expect(requests).toEqual([{ op: 'view', id }]);
  expect(container.querySelector('[data-confirmation-change]')?.textContent).toBe('Delete project Orchard and its workspaces');
  expect(container.querySelector('[data-confirmation-client]')?.textContent).toBe('Studio laptop agent');
  expect(container.textContent).toContain('project.delete');
  expect(container.querySelector('[data-confirmation-input]')?.textContent).toBe('{\n  "projectId": "orchard-1",\n  "expectedRevision": 4\n}');
  expect(container.textContent).toMatch(/[89]:\d\d left/u);
  expect(container.textContent).toContain('Confirming runs this call once, as you, through Studio laptop agent.');
  expect(stepUps.requested).toEqual([{ purpose: 'confirm.action', targets: [id] }]);
});

it('confirms with the passkey in the step-up header and shows the change was made', async () => {
  await open();
  await press('Confirm with passkey');
  expect(requests.at(-1)).toEqual({ op: 'confirm', id });
  expect(proofs.at(-1)).toBe('confirm.action:passkey');
  expect(container.querySelector('[data-confirmation-state]')?.getAttribute('data-confirmation-state')).toBe('done');
  expect(container.textContent).toContain('Done: GitSpace made this change, as you, through Studio laptop agent.');
  expect(container.textContent).not.toContain('Confirm with passkey');
});

it('shows why a confirmed change failed', async () => {
  answer = (request) => Response.json({ status: 'ok', value: request.op === 'view' ? view : { ...view, state: 'failed', outcome: 'Delete project: This project changed since you loaded it.' } });
  await open();
  await press('Confirm with passkey');
  expect(container.querySelector('[data-confirmation-outcome]')?.textContent).toBe('Delete project: This project changed since you loaded it.');
});

it('says a refused passkey in the step-up’s own words and renews the challenge', async () => {
  answer = (request) => request.op === 'view' ? Response.json({ status: 'ok', value: view }) : Response.json({ status: 'error', error: { code: 'STEP_UP_EXPIRED', message: 'expired' } }, { status: 403 });
  await open();
  await press('Confirm with passkey');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('That confirmation expired. Confirm again.');
  expect(stepUps.requested).toHaveLength(2);
});

it('cancels without a step-up', async () => {
  await open();
  await press('Cancel');
  expect(requests.at(-1)).toEqual({ op: 'cancel', id });
  expect(proofs.at(-1)).toBeNull();
  expect(container.textContent).toContain('You cancelled this confirmation. The change was not made.');
});

it('shows another person’s link as not found, with nothing to confirm', async () => {
  answer = () => Response.json({ status: 'error', error: { code: 'CONFIRMATION_NOT_FOUND', message: 'No confirmation with this link is waiting for you' } }, { status: 404 });
  await open();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('No confirmation with this link is waiting for you');
  expect(container.textContent).not.toContain('Confirm with passkey');
  expect(stepUps.requested).toEqual([]);
});

it('shows an MCP client’s script approval with the version’s whole card, read-only, the passkey confirming it here', async () => {
  const body = 'psql "$DATABASE_URL" -f seed.sql';
  const manifest = { secrets: ['DATABASE_URL'], inputs: [], prompts: [], network: ['db.example.com'], profile: null };
  const pending = { n: 2, state: 'pending' as const, contentHash: `sha256:${'2'.repeat(64)}`, versionHash: 'sha256:v2', body, manifest, requestedScope: 'project' as const, submittedBy: 'sam', submittedVia: null,
    projectId: 'crumb', workspaceId: 'seed-db', conversationId: null, submittedAt: '2026-12-01T10:00:00.000Z', forwardedTo: [], decidedBy: null, decidedAt: null, note: null };
  const read: [string, number | null][] = [];
  const review: ScriptReview = {
    script: { id: 'script-1', name: 'seed-staging-db', description: 'Seeds the staging database', scope: 'project', scopeId: 'crumb', createdBy: 'sam', createdAt: '2026-11-01T10:00:00.000Z', revokedAt: null, revokedBy: null, revokeReason: null,
      versions: [pending, { ...pending, n: 1, state: 'approved', versionHash: 'sha256:v1', body: 'psql -f seed.sql' }] },
    n: 2, viewer: 'Theo', projectName: 'Crumb', workspaceName: 'seed-db', submittedBy: 'Sam', personalFor: null,
    scopes: [{ scope: 'personal', refusal: 'Only a holder', secretBlock: false }, { scope: 'project', refusal: null, secretBlock: false }, { scope: 'team', refusal: null, secretBlock: false }],
    secrets: [{ name: 'DATABASE_URL', refusal: null, rule: 'Leads and Engineers in Crumb · only while holding · only to approved scripts' }],
    previous: { n: 1, body: 'psql -f seed.sql' }, canForward: false,
  };
  const scripts = scriptActions({
    review: async (scriptId, n) => { read.push([scriptId, n]); return review; }, standing: async () => standingOf({ files: [{ path: 'seed.sql', hash: 'sha256:f', bytes: 9, opened: false, change: null }] }),
    openFile: async (_scriptId, _n, path) => ({ path, hash: 'sha256:f', text: 'select 1', before: null }),
  });
  view = { ...view, procedure: 'scripts.approve', change: 'Approve version 2 of approved script script-1 for Crumb',
    input: JSON.stringify({ scriptId: 'script-1', n: 2, scope: 'project', projectId: 'crumb', versionHash: 'sha256:v2', revokeOld: true }) };
  await act(async () => root.render(<ConfirmPage id={id} scripts={scripts} />));
  await settle();
  expect(read).toEqual([['script-1', 2]]);
  expect(container.querySelector('[data-confirmation-script="script-1"]')?.textContent).toContain('Approves version 2 for Crumb, and stops version 1.');
  expect(container.querySelector('[data-script-card="script-1"]')).not.toBeNull();
  expect(container.querySelector('[data-script-secret="DATABASE_URL"]')?.textContent).toContain('you can use it');
  expect(container.textContent).toContain('Changes since v1');
  expect(container.textContent).not.toContain('Approve for');
  // Nothing is confirmed before the file it runs was read.
  expect(container.querySelector('[data-script-gate]')?.textContent).toBe('Open seed.sql first.');
  await press('Confirm with passkey');
  expect(requests.filter((request) => request.op === 'confirm')).toEqual([]);
  await press('Open…');
  await act(async () => [...document.body.querySelectorAll('button')].find((candidate) => candidate.textContent === 'Close')?.click());
  await press('Confirm with passkey');
  expect(requests.at(-1)).toEqual({ op: 'confirm', id });
});

it('signs a team invitation token with the confirming browser when confirming invites.create or invites.resend', async () => {
  view = { ...view, procedure: 'invites.create', change: 'Invite eliot@studio.crumbco.example as member',
    input: JSON.stringify({ email: 'eliot@studio.crumbco.example', accountRole: 'member', projects: [] }) };
  const signed: string[] = [];
  await act(async () => root.render(<ConfirmPage id={id} signInvite={async () => { signed.push('called'); return 'signed-invite-token-123'; }} />));
  await settle();
  await press('Confirm with passkey');
  expect(signed).toEqual(['called']);
  expect(requests.at(-1)).toEqual({ op: 'confirm', id, invite: 'signed-invite-token-123' });
  expect(proofs.at(-1)).toBe('confirm.action:passkey');
});
