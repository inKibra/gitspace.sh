/// <reference types="vite/client" />
import { cloudResourceId } from '@gitspace/protocol/project-authority';
import { expect, it } from 'vitest';
import { browserSessionName, personalObjectName, spaceContextNames } from '../src/account-objects.js';
import { workspaceMailboxName } from '../src/account-mail-inbound.js';
import { assistantThreadId, assistantThreadName } from '../src/assistant-thread.js';

// No Durable Object name may be longer than Cell takes (160 characters as a cell key): one that is works on Cloudflare
// only. Changing the name of an object that exists opens an empty one beside it, so a new kind of object gets a name
// that fits from the start. A failure here means: build the name in `account-objects.ts`, through `compactObjectName`
// where it can be long, and list it below.

/** The length of `name` as Cell's key for it: the name itself, or base64url after `b.` where it has other characters. */
const keyLength = (name: string) => /^(?![bu]\.)[A-Za-z0-9_.-]+$/u.test(name) ? name.length : 2 + Buffer.from(name).toString('base64url').length;

const account = `u-${'0'.repeat(32)}`, person = `p-${crypto.randomUUID()}`, id = cloudResourceId('Riverbend Bakery '.repeat(12));
const inProject = [`${account}:${id}`, `${account}:gitspace-source-${crypto.randomUUID()}`], personal = [account, person, personalObjectName(account, account), personalObjectName(account, person)];
/** The longest names each binding's objects get. */
const LONGEST: Record<string, string[] | (() => Promise<string[]>)> = {
  RELAY: ['m'.repeat(63)],
  // One DNS label under the install's own service domain.
  HOSTED_ROUTES: [`${'s'.repeat(63)}.services.riverbend-bakery.example`],
  ACCOUNT_STATE: ['account', account],
  CREDENTIALS: [account], USER_STORAGE: [account], FLEET_CATALOG: [account], PROJECT_SECRETS: [account], USER_PROJECTS: [account],
  TENANT_RELEASES: [account], GITHUB_APP: [account], STORAGE_MIGRATION: [account], AUDIT_LOG: [account], MAILBOX_REGISTRY: [account],
  USER_SETTINGS: personal, USER_SKILLS: personal, USER_MCP_CONNECTIONS: personal,
  PROJECT_AUTHORITY: inProject, PROJECT_AUTOMATIONS: inProject, PROJECT_CHATTER: inProject, SPACE_AUTHORITY: inProject,
  GHOSTS: [`${account}:ghost:${crypto.randomUUID()}`],
  ASSISTANT_THREADS: async () => [`${account}:assistant-chat:${person}`, assistantThreadName(account, await assistantThreadId({ surface: 'mcp', principalId: person, client: 'c'.repeat(200) }))],
  WORKSPACE_MAILBOX: [workspaceMailboxName(account, id, id)],
  // Their compact names. On Cloudflare these two are still called by their old ones, which a later release ends (750).
  SPACE_CONTEXT: [spaceContextNames(account, id, id).compact],
  BROWSER_SESSION: [browserSessionName({ CELL_OBJECT_KEYS: 'true' }, account, id, id)],
};

it('every binding\'s longest names fit', async () => {
  const [config = ''] = Object.values(import.meta.glob<string>('../wrangler.jsonc', { query: '?raw', import: 'default', eager: true }));
  const bindings = [...config.matchAll(/"name":\s*"(\w+)",\s*"class_name"/gu)].flatMap(([, name]) => name ?? []);
  expect(bindings).toHaveLength(config.split('"class_name"').length - 1);
  expect(bindings.sort()).toEqual(Object.keys(LONGEST).sort());
  for (const [binding, names] of Object.entries(LONGEST)) {
    for (const name of typeof names === 'function' ? await names() : names) expect(keyLength(name), `${binding}: ${name}`).toBeLessThanOrEqual(160);
  }
});

const SOURCES = import.meta.glob<string>('../src/**/*.ts', { query: '?raw', import: 'default', eager: true });
/** Files that called a namespace directly before `accountObject` was the one way; they go with the switch (750). */
const DIRECT = [
  'account-first-steps-rpc', 'account-team-rpc', 'application', 'browser-capture-share', 'browser-relay', 'browser-session', 'browser-share', 'browser-watch', 'hosted-route-registry',
  'index', 'leaving', 'machine-notices', 'needs-you/browsers', 'project-authority', 'relay-request', 'release-worker', 'runtime-browser', 'runtime-browser-account', 'runtime-services', 'secure-input',
  'service-access', 'service-ingress', 'service-shares', 'service-tokens', 'space-authority', 'storage-quarantine', 'tenant-releases',
];
const NAME_FUNCTIONS = /^(?:assistantThreadName|browserSessionName|personalObjectName|spaceContextName|workspaceMailboxName)\(|^spaceContextNames\(.*\)\.(?:old|compact)$/su;

/** The arguments of a call whose opening parenthesis ends at `start`. */
function callArguments(source: string, start: number): string[] {
  const found = [''];
  for (let depth = 0, at = start; at < source.length; at++) {
    const character = source.charAt(at);
    if ('([{'.includes(character)) depth++;
    if (')]}'.includes(character) && depth-- === 0) break;
    if (character === ',' && depth === 0) found.push('');
    else found[found.length - 1] += character;
  }
  return found.map(argument => argument.trim());
}

/** Why `name`, as written where an object is called, could be a long name; null when it cannot. */
function doubt(name: string): string | null {
  // An id, a hostname or a constant by itself.
  if (/^(?:'[^']*'|[\w.]+(?: \?\? [\w.]+)?)$/u.test(name) || NAME_FUNCTIONS.test(name)) return null;
  // An id under the account's, the longest of which is above.
  if (/^`\$\{[^}]+\}:(?:ghost:|assistant-chat:)?\$\{[^}]+\}`$/u.test(name)) return null;
  return 'is a name made on the spot';
}

it('no name is made where it is used, and new code calls objects through accountObject or principalObject', () => {
  const found: string[] = [];
  let names = 0;
  for (const [path, source] of Object.entries(SOURCES)) {
    const file = path.slice('../src/'.length, -'.ts'.length);
    for (const call of source.matchAll(/\b(accountObject|principalObject|getByName|idFromName)\(/gu)) {
      const start = call.index + call[0].length, written = callArguments(source, start), direct = call[1] === 'getByName' || call[1] === 'idFromName';
      const name = (direct ? written[0] : written[1]) ?? '', before = source.slice(0, start);
      // A type's method, not a call.
      if (/^\w+: string$/u.test(name)) continue;
      names++;
      const line = `${file}.ts:${before.split('\n').length} ${name}`;
      const why = doubt(name);
      if (why) found.push(`${line} ${why}`);
      if (direct && !DIRECT.includes(file) && file !== 'account-objects' && file !== 'space-context-move') found.push(`${line} is called directly`);
      if (/\bSPACE_CONTEXT\b/u.test(direct ? before.slice(-40) : written[0] ?? '') && file !== 'space-context-move' && file !== 'storage-quarantine') found.push(`${line} is a context not called through spaceContext`);
    }
  }
  expect(names).toBeGreaterThan(400);
  expect(found).toEqual([]);
  expect(doubt('`${env.ACCOUNT_ID}:${projectId}:${workspaceId}`')).not.toBeNull();
  expect(doubt('JSON.stringify([accountId, projectId])')).not.toBeNull();
});
