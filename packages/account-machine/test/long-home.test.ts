// A home folder so long that the sockets GitSpace makes in it don't fit a socket's address (107 characters on Linux):
// what runs in a workspace, GitSpace's own git, the helpers git asks for a login, an approved script that asks a person,
// and a project's Docker.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { ControlOperation } from '@gitspace/protocol';
import { ContainedFiles, sandboxLevel, socketRoomRefusal } from '@gitspace/supervisor';
import { scriptContentHash } from '@gitspace/protocol/approved-scripts';
import { runApprovedScript, ScriptInputInbox } from '../src/approved-scripts.js';
import { createArtifactsCredentialHelper } from '../src/artifacts-credential-helper.js';
import { CloudRuntimeClient } from '../src/cloud-runtime-client.js';
import { ContainerEngines } from '../src/container-engines.js';
import { containerSystem, installContainerPrograms, type ContainerPrograms } from '../src/container-programs.js';
import { createGitIntermediateCheckpoint } from '../src/git-checkpoint.js';
import { WorkspaceGateway } from '../src/workspace-gateway.js';
import { boundaries, boundaryFixture, measured, removeBoundaryFixtures } from './boundary-fixture.js';

const LONG = 'maria-magdalena.von-hohenstaufen-weiler1/.config/gitspace/machine-of-the-riverbend-bakery';

describe.skipIf(!boundaries.length).each(boundaries)('%s boundary in a long home folder', (name, applied) => {
  const { state, storefront, secret, options, dispatch, sandbox, bash, open, close } = boundaryFixture(`${name} long`, applied, undefined, LONG);
  let gateway: WorkspaceGateway;
  beforeAll(async () => {
    await open();
    gateway = await WorkspaceGateway.open(join(state, 'workspace-gateway.key'), workspaceId => sandbox.handoff(workspaceId));
  });
  afterAll(async () => { await gateway.close(); await close(); });

  test('commands run, and GitSpace’s own git takes a snapshot, as anywhere else', async () => {
    expect(join(await sandbox.handoff('storefront'), 'gateway.sock').length).toBeGreaterThan(140);
    expect(await bash(`echo baked > bread.txt; cat bread.txt; cat ${secret}`)).toMatch(/^Exit code: 1\nbaked\ncat: .*prices\.txt: (?:No such file|Permission denied)/u);
    const taken = await createGitIntermediateCheckpoint({ repositoryPath: storefront.rootPath, spaceId: 'storefront', revision: 1 });
    expect(taken.worktreeTree).toMatch(/^[0-9a-f]{40}$/u);
  }, 60_000);

  test('git’s helpers reach GitSpace for a login', async () => {
    const remote = 'https://artifacts.invalid/storefront.git';
    class Cloud extends CloudRuntimeClient {
      override async call<S extends z.ZodType>(_operation: ControlOperation, _payload: Record<string, unknown>, schema: S): Promise<z.output<S>> {
        return schema.parse({ remote, plaintext: 'given', expiresAt: new Date(Date.now() + 900_000).toISOString() });
      }
    }
    const helper = createArtifactsCredentialHelper(gateway, new Cloud({ baseUrl: 'https://proof.invalid', userId: 'account', machineId: 'machine', signingPrivateKey: new Uint8Array(32) }));
    const answered = await bash(`printf 'url=${remote}\\n\\n' | git credential fill`, storefront, await helper.environment(storefront, remote));
    expect(answered).toContain('password=given');
  }, 60_000);

  test('an approved script asks a person for a code and gets it', async () => {
    const inbox = new ScriptInputInbox();
    const body = 'code=$(gitspace prompt OTP)\n[ "$code" = 4711 ] && echo asked in "${PWD##*/}"';
    const [result] = await runApprovedScript(dispatch(storefront, 'script', { runId: 'run', scriptId: 'script', name: 'seed', n: 1, contentHash: await scriptContentHash(body), body, inputs: {}, cwd: '.', prompts: [{ name: 'OTP', kind: 'code' }] }), storefront, new AbortController().signal, {
      ...options, delivered: new Set(), secrets: async () => ({}),
      prompts: { inbox, async report(_attachment, _attemptId, event) { if (event.event === 'ask') queueMicrotask(() => inbox.deliver({ runId: 'run', step: event.step, token: event.token, answer: { value: '4711' } })); } },
    });
    expect(result?.type === 'text' ? result.text : '').toContain('asked in storefront');
  }, 60_000);
});

const system = await containerSystem();
const possible = sandboxLevel(measured) === 'full' && process.getuid?.() !== 0 && system.packages.length === 0 && system.users !== null && system.groups !== null;
describe.skipIf(!possible || process.env.GITSPACE_REQUIRE_CONTAINERS !== '1')('a project’s Docker in a long home folder', () => {
  let programs: ContainerPrograms, engines: ContainerEngines;
  const { state, storefront, checkouts, sandbox, bash, open, close } = boundaryFixture('docker long', measured, { of: projectId => engines.of(projectId), open: projectId => engines.open(projectId) }, LONG);
  beforeAll(async () => {
    programs = await installContainerPrograms(process.env.GITSPACE_CONTAINER_PROGRAMS ?? join(homedir(), '.cache/gitspace/container-programs'));
    engines = new ContainerEngines({ environmentRoot: state, sandbox: () => sandbox, programs: async () => ({ programs, older: false }), checkouts: () => checkouts.map(({ attachment: { projectId, state: at }, rootPath }) => ({ projectId, rootPath, open: at !== 'detached' })) });
    await engines.look();
    await open();
  }, 600_000);
  afterAll(async () => {
    for (const local of checkouts) local.attachment.state = 'detached';
    const trash = (folder: string) => new ContainedFiles(dirname(folder)).remove(folder);
    await engines.settle(trash);
    await engines.remove('riverbend-bakery', trash);
    await close();
  }, 300_000);

  test('runs containers, answers on their ports, and is found again after something took its name', async () => {
    expect(await bash('docker run --rm -v "$PWD:/app" alpine:3.22 cat /app/prices.txt 2> /dev/null')).toBe('Exit code: 0\nprices of storefront\n');
    expect(await bash(`docker run -d --rm --name shop -p 127.0.0.1:47631:80 alpine:3.22 sh -c 'while true; do printf "HTTP/1.0 200 OK\\r\\n\\r\\nopen" | nc -l -p 80; done' > /dev/null
for i in $(seq 50); do [ "$(curl -s -m1 http://127.0.0.1:47631/)" = open ] && echo answered && break; sleep 0.1; done; docker rm -f shop > /dev/null`)).toBe('Exit code: 0\nanswered\n');
    await bash('rm /tmp/.gitspace-docker.sock; echo mine > /tmp/.gitspace-docker.sock');
    expect(await bash('docker version --format "{{.Server.Os}}"')).toBe('Exit code: 0\nlinux\n');
    expect(storefront.rootPath.length).toBeGreaterThan(107);
  }, 300_000);
});

test('a Mac whose home folder leaves no room for sockets is told so, with what to do', () => {
  const home = '/Users/maria-magdalena.von-hohenstaufen';
  expect(socketRoomRefusal('/Users/maya/.config/gitspace/machine', 'darwin', '/Users/maya/.gitspace/supervisor')).toBeNull();
  expect(socketRoomRefusal(`${home}/.config/gitspace/machine`, 'linux', `${home}/.gitspace/supervisor`)).toBeNull();
  expect(socketRoomRefusal(`${home}/.config/gitspace/machine`, 'darwin', `${home}/.gitspace/supervisor`)).toBe(`GitSpace can’t run from here: macOS allows a socket’s path 103 characters, and GitSpace’s would have 6 more under ${home}/.config/gitspace/machine. Set GITSPACE_CONFIG_HOME to a shorter folder that is yours alone, such as /Users/Shared/gitspace, in your shell’s profile, and run this again.`);
  // Characters of other scripts take more than one byte each.
  expect(socketRoomRefusal(`/Users/${'ü'.repeat(20)}/.config/gitspace/machine`, 'darwin', '/Users/maya/.gitspace/supervisor')).toContain('14 more');
  expect(socketRoomRefusal('/opt/gitspace/machine', 'darwin', `${home}/${'x'.repeat(20)}/.gitspace/supervisor`)).toContain('GITSPACE_SUPERVISOR_HOME');
});

afterAll(removeBoundaryFixtures);
