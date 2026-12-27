// Every procedure that names a project or a workspace, asked with a whole input as somebody of another project: also one
// that names the place further inside its input or in a list, and a workspace of another project together with one's own.
// `outside-project.test.ts` asks with the place alone, which the procedure policy decides before anything runs.
import { env } from 'cloudflare:test';
import { accountRpcAuthority } from '@gitspace/protocol/account-rpc';
import { procedureJsonRepresentation } from '@gitspace/protocol/json-representation';
import { gitspaceContract } from '@gitspace/protocol/rpc-contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { z } from 'zod';
import { bakery, member } from './bakery.js';

/** What isn't refused to somebody outside the project, and why that is right. */
const ANSWERED: Record<string, string> = {
  'assistant.chat.ask': 'keeps the question in their own chat; a place they don’t see is told to nobody, the model included',
  'assistant.chat.ask (in their own project)': 'the same, for a workspace of another project',
  'inference.profile.create': 'takes a team role; no input here leads to one',
  'people.setStar': 'keeps no star, and says so as for what doesn’t exist',
  'personal.models.set': 'keeps their own choice, which only they use',
  'secrets.bot.rule.set': 'is a bot’s, for its own secrets',
  'team.onboarding.set': 'refuses in words of its own, which say what a Lead may change',
};

/** Input the schema alone doesn't lead to. `principalId`: who calls. */
const inputsOf = (principalId: string): Record<string, object> => ({
  'environment.putBundle': { bundleJson: '{"version":1,"profiles":{"base":{}}}' },
  'personal.models.set': { role: 'default', model: 'provider/model' },
  'projects.members.add': { principalId, roleId: 'lead' },
  'projects.members.remove': { principalId },
  'projects.members.setRole': { principalId, roleId: 'lead' },
  'runtime.services': { command: { op: 'list' } },
  'runtime.session': { command: { type: 'stop' } },
  'secrets.rule.get': { scope: 'project', name: 'X' },
});

const REFUSED = [
  // What takes a team role, whichever the project.
  'ACCOUNT_ROLE_FORBIDDEN', 'Only Owners and Admins',
  'workspace-not-found', 'project-not-found',
  'does not belong to this team', 'does not belong to the requested project', 'does not belong to this project', 'Runtime workspace is unavailable',
  'No workspace of this project is at this address', 'is not a workspace of this project', 'not in this project',
];

const Schema = z.looseObject({
  $ref: z.string().optional(), enum: z.array(z.unknown()).optional(), type: z.union([z.string(), z.array(z.string())]).optional(),
  anyOf: z.array(z.unknown()).optional(), oneOf: z.array(z.unknown()).optional(), allOf: z.array(z.unknown()).optional(),
  properties: z.record(z.string(), z.unknown()).optional(), required: z.array(z.string()).optional(), items: z.unknown().optional(),
  minItems: z.number().optional(), minimum: z.number().optional(), exclusiveMinimum: z.number().optional(),
  format: z.string().optional(), pattern: z.string().optional(),
});
interface Place { projectId: string; workspaceId: string }

/** The least input `schema` takes that names `place`. */
function inputFor(schema: unknown, place: Place, key = '', root: unknown = schema): unknown {
  const at = Schema.parse(schema);
  if (key === 'projectId') return place.projectId;
  if (key === 'spaceId' || key === 'workspaceId') return place.workspaceId;
  if (at.$ref !== undefined && at.properties === undefined) return inputFor(at.$ref.split('/').slice(1).reduce((node, part) => z.record(z.string(), z.unknown()).parse(node)[part], root), place, key, root);
  if ('const' in at) return at.const;
  if (at.enum) return at.enum[0];
  if ('default' in at) return at.default;
  const choice = at.anyOf ?? at.oneOf;
  if (choice && at.properties === undefined) return inputFor(choice.find(entry => Schema.parse(entry).type !== 'null') ?? choice[0], place, key, root);
  if (at.allOf) return Object.assign({}, ...at.allOf.map(entry => inputFor(entry, place, key, root)));
  const type = Array.isArray(at.type) ? at.type[0] : at.type;
  if (at.properties) {
    return Object.fromEntries(Object.entries(at.properties).filter(([name]) => at.required?.includes(name) || ['projectId', 'spaceId', 'workspaceId', 'workspaceIds'].includes(name))
      .map(([name, value]) => [name, inputFor(value, place, name, root)]));
  }
  switch (type) {
    case 'object': return {};
    case 'array': return key === 'workspaceIds' ? [place.workspaceId] : key === 'projectIds' ? [place.projectId] : at.minItems ? [inputFor(at.items, place, '', root)] : [];
    case 'integer': case 'number': return at.minimum ?? (at.exclusiveMinimum === undefined ? 0 : at.exclusiveMinimum + 1);
    case 'boolean': return true;
    case 'null': return null;
    default:
      if (at.format === 'date-time' || /^(?:at|until|since)$/u.test(key)) return new Date().toISOString();
      if (at.format === 'uuid') return crypto.randomUUID();
      if (/hash|sha|commit/iu.test(key)) return `${at.pattern?.includes('sha256:') ? 'sha256:' : ''}${'a'.repeat(64)}`;
      if (/url/iu.test(key)) return 'drive://workspace/a.md';
      return key === 'cron' ? '0 6 * * *' : at.pattern?.includes('A-Z_') ? 'X' : 'x';
  }
}

const mailDomain = env.INBOUND_MAIL_DOMAIN;
beforeEach(() => { env.INBOUND_MAIL_DOMAIN = 'inbox.example.com'; });
afterEach(() => { env.INBOUND_MAIL_DOMAIN = mailDomain; });

it('is refused by every procedure to somebody who isn’t in the project, whichever project they name with its workspace', async () => {
  const ovens = await bakery(), storefront = await bakery();
  const mina = await member(storefront.projectId, 'lead', 'mina');
  const inputs = inputsOf(mina.principalId), answered = new Map<string, string>(), asked: string[] = [];
  for (const [path] of gitspaceContract.procedures) {
    if (accountRpcAuthority(path) !== 'cloud') continue;
    const { inputSchema, decodeInput } = procedureJsonRepresentation(path), names = JSON.stringify(inputSchema);
    const project = /"projectIds?"/u.test(names), workspace = /"(?:spaceId|workspaceIds?)"/u.test(names);
    if (!project && !workspace) continue;
    asked.push(path);
    for (const [whose, projectId] of [['', ovens.projectId], [' (in their own project)', storefront.projectId]] as const) {
      const input = { ...z.record(z.string(), z.unknown()).parse(inputFor(inputSchema, { projectId, workspaceId: ovens.spaceId })), ...inputs[path] };
      // Naming their own project alone is theirs to do; naming it with a workspace of another is not.
      if (whose !== '' && !(project && JSON.stringify(input).includes(ovens.spaceId))) continue;
      try { decodeInput(input); } catch (error) { answered.set(path + whose, `takes other input: put it in INPUT (${String(error)})`); continue; }
      const answer = JSON.stringify(await mina(path, input));
      if (!REFUSED.some(words => answer.includes(words))) answered.set(path + whose, answer.slice(0, 300));
    }
  }
  expect(asked.length).toBeGreaterThan(200);
  expect(Object.fromEntries([...answered].filter(([call]) => !(call in ANSWERED)))).toEqual({});
  expect(Object.keys(ANSWERED).filter(call => !answered.has(call)), 'refused by now').toEqual([]);
}, 240_000);
