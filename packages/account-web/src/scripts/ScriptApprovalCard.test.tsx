// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ScriptAsks, ScriptReview, ScriptStanding } from '@gitspace/protocol/approved-scripts';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import type { StepUp } from '../passkeys.js';
import type { ScriptActions } from './script-actions.js';
import { askOf, reviewOf, scriptActions, scriptVersion, scriptView, standingOf } from './script-fixture.js';
import { ScriptApprovalPage } from './ScriptApprovalCard.js';

// Step-ups the page asks for: each proof names its purpose and targets.
const stepUps = vi.hoisted(() => ({ requested: new Array<StepUpAction>() }));
vi.mock('../passkeys.js', () => ({
  requestStepUp: async (action: StepUpAction): Promise<StepUp> => {
    stepUps.requested.push(action);
    return { action, required: true, passkeyAvailable: true, expiresAt: Date.now() + 120_000, withPasskey: async () => `${action.purpose}:${action.targets.join('/')}:passkey`, withRecoveryKey: async (key: string) => `${action.purpose}:${key}` };
  },
}));

let calls: unknown[];
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!('getAnimations' in Element.prototype)) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  calls = [];
  stepUps.requested = [];
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); document.body.innerHTML = ''; vi.unstubAllGlobals(); });
async function settle() { for (let round = 0; round < 4; round += 1) await act(async () => { const tick = Promise.withResolvers<void>(); setTimeout(tick.resolve, 0); await tick.promise; }); }
/** The last button called `text`: a dialog's is after the page's. */
function button(text: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll<HTMLButtonElement>('button')].filter((entry) => entry.textContent?.trim() === text || entry.getAttribute('aria-label') === text).at(-1);
  if (!found) throw new Error(`No button ${text}: ${document.body.textContent ?? ''}`);
  return found;
}
const has = (text: string) => [...document.body.querySelectorAll('button')].some((entry) => entry.textContent?.trim() === text);
async function press(text: string) { await act(async () => button(text).click()); await settle(); }
async function type(label: string, value: string) {
  const field = [...document.body.querySelectorAll('label')].find((entry) => entry.firstChild?.textContent === label)?.querySelector('textarea');
  if (!field) throw new Error(`No field ${label}`);
  await act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set?.call(field, value); field.dispatchEvent(new Event('input', { bubbles: true })); });
}

// v2 of a project's script waits, v1 is in use.
const seed = scriptView('seed', 'project', 'crumb', [scriptVersion(2, 'pending', 'bash load.sh "$TARGET"'), scriptVersion(1, 'approved', 'bash load.sh')]);
const lead = reviewOf(seed, 2, ['project']);
const file = (path: string, change: Partial<NonNullable<ScriptStanding['files']>[number]> = {}) => ({ path, hash: 'sha256:f', bytes: 9, opened: false, change: null, ...change });
const NO_ASKS: ScriptAsks = { asks: [], stuck: [], blocked: [] };
async function show(review: ScriptReview, standing: ScriptStanding, change: Partial<ScriptActions> = {}) {
  let now = standing;
  const actions = scriptActions({
    review: async () => review, standing: async () => now,
    openFile: async (_id, _n, path) => { now = { ...now, files: now.files?.map((entry) => entry.path === path ? { ...entry, opened: true } : entry) ?? null }; return { path, hash: 'sha256:f', text: 'echo rye\necho spelt', before: 'echo rye' }; },
    approve: async (input, proof) => { calls.push({ approve: input, proof }); return seed; },
    decline: async (input) => { calls.push({ decline: input }); return seed; },
    ask: async (input) => { calls.push({ ask: input }); return NO_ASKS; },
    answer: async (input) => { calls.push({ answer: input }); return NO_ASKS; }, ...change,
  });
  await act(async () => root.render(<ScriptApprovalPage scriptId="s-seed" n={2} actions={actions} />));
  await settle();
}

it('approves only once every file it runs was opened, naming the version, its scope and that the old one stops', async () => {
  await show(lead, standingOf({ files: [file('lib/names.sh', { opened: true, change: 'same' }), file('load.sh', { change: 'changed' })] }));
  const approve = () => button('Approve for Crumb with passkey');
  expect(approve().disabled).toBe(true);
  expect(container.querySelector('[data-script-gate]')?.textContent).toBe('Open load.sh first.');
  expect(container.querySelector('[data-script-file="load.sh"]')?.textContent).toContain('Changed since v1');
  await press('Open load.sh');
  const dialog = document.body.querySelector('[data-flow="script-file"]')?.textContent;
  expect(dialog).toContain('From Menu, as it was when the agent submitted v2.');
  expect(dialog).toContain('+ echo spelt');
  await press('Close');
  expect(approve().disabled).toBe(false);
  await press('Approve for Crumb with passkey');
  await press('Approve with passkey');
  const input = { scriptId: 's-seed', n: 2, scope: 'project', projectId: 'crumb', versionHash: 'sha256:v2', revokeOld: true };
  expect(calls).toEqual([{ approve: input, proof: 'script.approve:s-seed/2/sha256:v2/project:passkey' }]);
  expect(container.textContent).toContain('seed v2 is approved. Every agent in Crumb can run it. v1 stops.');
});

it('keeps the old version when its box is unticked, and offers only the scopes the viewer may approve', async () => {
  await show(reviewOf(seed, 2, ['project', 'team']), standingOf());
  expect([...container.querySelectorAll('[data-choice]')].map((entry) => entry.getAttribute('data-choice'))).toEqual(['project', 'team']);
  await act(async () => container.querySelector<HTMLElement>('[data-revoke-old="1"]')?.click());
  await press('Approve for Crumb with passkey');
  await press('Approve with passkey');
  expect(calls).toEqual([{ approve: expect.objectContaining({ scope: 'project', revokeOld: false }), proof: expect.any(String) }]);
});

it('can’t approve a version whose files nobody kept', async () => {
  await show(lead, standingOf({ files: null, unkept: ['load.sh'] }));
  expect(button('Approve for Crumb with passkey').disabled).toBe(true);
  expect(container.textContent).toContain('It runs load.sh, which can’t be read here.');
});

it('declines with the reason the agent reads', async () => {
  await show(lead, standingOf());
  await press('Decline…');
  expect(button('Decline').disabled).toBe(true);
  await type('Why? The agent reads this.', 'Use the fixtures');
  await press('Decline');
  expect(calls).toEqual([{ decline: { scriptId: 's-seed', n: 2, scope: 'project', projectId: 'crumb', reason: 'Use the fixtures' } }]);
});

it('asks a colleague to check it, and shows what they answered while the decision stays with whoever asked', async () => {
  await show(lead, standingOf({ asks: [askOf({ from: { principalId: 'theo', name: 'Theo' }, to: [{ principalId: 'ines', name: 'Ines' }], state: 'no', by: { principalId: 'ines', name: 'Ines' }, answer: 'It drops the table' })] }));
  expect(container.textContent).toContain('Ines found a problem.“It drops the table”');
  expect(button('Approve for Crumb with passkey').disabled).toBe(false);
  await press('Ask someone to check it…');
  expect(button('Ask').disabled).toBe(true);
  await press('Sam');
  await type('Anything they should know?', 'Is it safe on staging?');
  await press('Ask Sam');
  expect(calls).toEqual([{ ask: { scriptId: 's-seed', n: 2, kind: 'check', to: ['sam'], note: 'Is it safe on staging?' } }]);
});

it('lets whoever is asked answer, and decide nothing', async () => {
  await show(reviewOf(seed, 2, []), standingOf({ asks: [askOf({ note: 'Is it safe?' })] }));
  expect(container.textContent).toContain('Maya asks you to check this.“Is it safe?”');
  expect(has('Decline…')).toBe(false);
  expect([...document.body.querySelectorAll('button')].some((entry) => entry.textContent?.startsWith('Approve'))).toBe(false);
  await press('It has a problem…');
  await type('The problem', 'It drops the table');
  await press('Tell Maya');
  await press('It looks right');
  expect(calls).toEqual([{ answer: { askId: 'ask-1', answer: 'no', note: 'It drops the table' } }, { answer: { askId: 'ask-1', answer: 'yes' } }]);
});

it('tells someone whose agent is stuck why, and asks whoever can help', async () => {
  const stuck = { why: 'needs DATABASE_URL, which Designers can’t use', helpers: [{ principalId: 'maya', name: 'Maya' }] };
  await show(reviewOf(seed, 2, [], { personalFor: { principalId: 'theo', name: 'Theo' } }), standingOf({ stuck }));
  expect(container.textContent).toContain('Your agent in Menu is stuck.It needs DATABASE_URL, which Designers can’t use.');
  await press('Ask Maya…');
  await press('Ask Maya');
  expect(calls).toEqual([{ ask: { scriptId: 's-seed', n: 2, kind: 'help', to: ['maya'] } }]);
});

it('says one doesn’t have a value it asks for, to whoever submitted it unless somebody else is picked', async () => {
  const rotate = scriptView('seed', 'project', 'crumb', [scriptVersion(2, 'pending', 'gitspace prompt VENDOR_CODE', { manifest: { secrets: [], inputs: [], prompts: [{ name: 'VENDOR_CODE', label: 'The oven vendor’s code', kind: 'code', answeredBy: 'scope' }], network: [], profile: null } })]);
  await show(reviewOf(rotate, 2, ['project'], { secrets: [] }), standingOf());
  await press('I don’t have VENDOR_CODE');
  await press('Ask Sam');
  expect(calls).toEqual([{ ask: { scriptId: 's-seed', n: 2, kind: 'value', about: 'VENDOR_CODE', to: ['sam'] } }]);
});

it('says that a script unlocks a login, how far it goes and whose it is, and again in the passkey dialog; a new version says only what is new', async () => {
  const aws = { name: 'AWS', variables: ['AWS_ACCESS_KEY_ID', 'AWS_SESSION_TOKEN'], until: 'AWS_CREDENTIAL_EXPIRATION' };
  const manifest = { ...scriptVersion(1, 'pending', '').manifest, prompts: [{ name: 'AWS_CODE', label: 'The code from your phone', kind: 'code' as const, answeredBy: 'holder' as const }] };
  const login = (n: number, state: 'pending' | 'approved', unlocks?: typeof aws[]) => scriptVersion(n, state, 'gitspace unlock AWS', { manifest: { ...manifest, ...(unlocks === undefined ? {} : { unlocks }) } });
  const after = 'Whoever’s agent runs it gets asked first. Once they answer, every command in their turns has AWS, not only this script, for up to 12 hours. Those commands can use it for everything it allows, and can copy it.';
  await show(reviewOf(scriptView('aws-login', 'project', 'crumb', [login(2, 'pending', [aws])]), 2, ['project']), standingOf());
  expect(container.textContent).toContain(`It unlocks AWS.${after}`);
  expect(container.textContent).toContain('UnlocksAWS: AWS_ACCESS_KEY_ID, AWS_SESSION_TOKENOnly these names. Until the time AWS gives it, 12 hours at most. Each person gets their own, sees it under Environment and can end it there.');
  expect(container.textContent).toContain('The code from your phone, answered by the person whose agent runs it, nobody else');
  await press('Approve for Crumb with passkey');
  expect(document.body.textContent).toContain('Each time somebody answers it, it unlocks AWS for them for up to 12 hours.');
  const versions: ReadonlyArray<readonly [typeof aws[] | undefined, string | null]> = [[undefined, 'New in v2: it unlocks AWS.'], [[{ ...aws, variables: ['AWS_ACCESS_KEY_ID'] }], 'New in v2: it also unlocks AWS_SESSION_TOKEN.'], [[aws], null]];
  for (const [before, title] of versions) {
    await act(async () => root.unmount());
    root = createRoot(container);
    await show(reviewOf(scriptView('aws-login', 'project', 'crumb', [login(2, 'pending', [aws]), login(1, 'approved', before)]), 2, ['project']), standingOf());
    expect(container.textContent?.includes(after)).toBe(title !== null);
    if (title !== null) expect(container.textContent).toContain(`${title}${after}`);
  }
});
