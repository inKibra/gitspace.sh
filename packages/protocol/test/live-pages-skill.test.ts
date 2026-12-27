/** The live-pages skill's own examples, run as an agent would copy them: its check and its route are drafts GitSpace
 * takes, the check writes what the page reads, and the script for servers that send does what the text says. */
import { expect, test } from 'bun:test';
import { SpaceApiDraftSchema, analyzeCodemodeScript } from '../src/codemode-unit.js';
import { DEFAULT_SKILLS } from '../src/default-skills.js';
import { requiredBlockAsks } from '../src/gitspace-ui.js';
import { RuntimeAutomationDraftSchema } from '../src/inspector-contract.js';

type Values = Record<string, unknown>;
type Step = (event: unknown, state: unknown, ctx: unknown) => Promise<{ summary: string }>;

const skill = DEFAULT_SKILLS['live-pages'] ?? '';
const examples = [...skill.matchAll(/```js\n([\s\S]*?)```/gu)].map(([, code = '']) => code);
const step = (code: string): Step => new Function(`${code.replace('export async function onEvent', 'return async function onEvent')}`)();

/** What a script sees of its values and machines, over `values`. */
function context(values: Values, machines: unknown[]) {
  return {
    gitspace: { machines: async () => machines },
    data: { update: async (names: string | string[], change: (now: unknown) => unknown) => {
      if (typeof names === 'string') values[names] = change(values[names] ?? null);
      else Object.assign(values, Object.fromEntries((change(names.map((name) => values[name] ?? null)) as unknown[]).map((value, index) => [names[index], value])));
    } },
  };
}

test('its check and its route are drafts GitSpace takes, and the page reads what the check writes', async () => {
  const proposed: { check?: unknown; route?: unknown } = {};
  const tools = {
    space_automations: async ({ method, draft }: { method: string; draft: unknown }) => { if (method === 'propose') proposed.check = draft; },
    space_api: async ({ draft }: { draft: unknown }) => { proposed.route = draft; },
  };
  for (const example of examples.slice(0, 2)) await new Function('tools', `return (async () => { ${example} })()`)(tools);

  const { action } = RuntimeAutomationDraftSchema.parse(proposed.check);
  if (action.kind !== 'codemode') throw new Error('The check is a script');
  expect(analyzeCodemodeScript(action.code, action.allow)).toMatchObject({ ok: true, violations: [] });
  const { allow } = SpaceApiDraftSchema.parse(proposed.route);
  const shown = allow.data?.show?.['/machines'] ?? [];
  expect(shown).toEqual(action.allow.data?.write ?? []);
  expect(skill).toContain(`gitspace.on('/machines', ({ machines })`);

  const values: Values = {}, machines = [{ id: 'a', label: 'oven-1', state: 'online' }, { id: 'b', label: 'oven-2', state: 'offline' }];
  for (let run = 0; run < 50; run += 1) expect(await step(action.code)({ kind: 'schedule' }, null, context(values, machines))).toMatchObject({ summary: '2 machines, 1 not online' });
  expect(values).toMatchObject({ machines, checks: { length: 48 } });
});

test('its script for servers at an address says which one does not answer, and its question is a card', async () => {
  const values: Values = {}, webFetch = async ({ url }: { url: string }) => {
    if (url.includes('orders')) throw new Error('503');
    return { content: '{ "ok": true }' };
  };
  expect(await step(examples[2] ?? '')({ kind: 'schedule' }, null, { ...context(values, []), webFetch })).toMatchObject({ summary: '1 of 2 not answering' });
  expect(values['servers']).toMatchObject([{ name: 'shop', fine: true }, { name: 'orders', fine: false }]);
  expect(requiredBlockAsks(skill)).toMatchObject([{ id: 'which-machines', choices: { length: 3 } }]);
});

test('its script for servers that send keeps each server beside the others', async () => {
  const values: Values = {}, script = step(examples[3] ?? '');
  await script({ body: { name: 'oven-1', disk: 71 } }, null, context(values, []));
  await script({ body: { name: 'oven-2', disk: 12 } }, null, context(values, []));
  expect(values['servers']).toMatchObject({ 'oven-1': { disk: 71, at: expect.any(String) }, 'oven-2': { disk: 12 } });
});

test('its card for buttons and what people save is a draft GitSpace takes', async () => {
  let proposed: unknown;
  await new Function('tools', `return (async () => { ${examples[5] ?? ''} })()`)({ space_api: async ({ draft }: { draft: unknown }) => { proposed = draft; } });
  expect(SpaceApiDraftSchema.parse(proposed).allow).toMatchObject({ data: { write: ['scores'] }, gitspace: { act: ['message', 'start'], scripts: ['repair-oven'] } });
});

test('its route for a page of the workspaces is a draft GitSpace takes, and the page reads it', async () => {
  let proposed: unknown;
  await new Function('tools', `return (async () => { ${examples[4] ?? ''} })()`)({ space_api: async ({ draft }: { draft: unknown }) => { proposed = draft; } });
  expect(SpaceApiDraftSchema.parse(proposed).allow.gitspace).toEqual({ workspaces: { projects: 'this' }, show: { '/board': 'workspaces' } });
  expect(skill).toContain(`gitspace.on('/board', ({ workspaces })`);
});
