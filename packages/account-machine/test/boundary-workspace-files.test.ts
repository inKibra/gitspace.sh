// GitSpace's own work on what a workspace declares and is handed: lifecycle files, run folders, private terminals, drive
// files, approved machine setup. Each test plants a link or a file as an agent's command does and runs the real function.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { dirname, join } from 'node:path';
import { artifactObjectKey, cloudWorkspaceDefinitionSchema } from '@gitspace/protocol';
import { scriptContentHash } from '@gitspace/protocol/approved-scripts';
import { machineProfileHash, type LifecycleMutation } from '@gitspace/protocol-environment';
import { runSupervisorCommand } from '@gitspace/runtime-machine';
import { CommandSandbox, configureCommandSandbox, gitSpaceClientFor } from '@gitspace/supervisor';
import { runApprovedScript, ScriptInputInbox } from '../src/approved-scripts.js';
import { hashBytes, type StreamingBlobStore } from '../src/checkpoint-blobs.js';
import { driveTransferOperation } from '../src/drive-transfer.js';
import { WorkspaceEnvironmentManager } from '../src/workspace-environment.js';
import { WorkspaceHubTerminalCoordinator, type WorkspaceCheckouts } from '../src/workspace-hub.js';
import { readServicesJson, WorkspaceServiceManager } from '../src/workspace-services.js';
import { applicable, boundaries, boundaryFixture, removeBoundaryFixtures } from './boundary-fixture.js';
import { fakeDataEndpoint } from './data-endpoint-fake.js';
import { HostedRoutesFake } from './hosted-routes-fake.js';
import { LifecycleLedgerFake, teamApprovalsOf } from './lifecycle-ledger-fake.js';

/** What only `ledger`'s files say. */
const THEIRS = 'only-ledger-knows';

/** The account's record of `storefront`; `during` runs before it answers the call it is named for. */
class AccountRecord extends LifecycleLedgerFake {
  readonly during = new Map<LifecycleMutation['op'] | 'workspaces', () => Promise<unknown>>();
  override async listProjectWorkspaces() {
    await this.during.get('workspaces')?.();
    return super.listProjectWorkspaces();
  }
  override async mutateLifecycleState(projectId: string, spaceId: string, input: LifecycleMutation) {
    await this.during.get(input.op)?.();
    return super.mutateLifecycleState(projectId, spaceId, input);
  }
}

describe.skipIf(!applicable).each(boundaries)('%s boundary', (name, applied) => {
  const { root, state, storefront, ledger, secret, options, dispatch, sandbox, bash, open, close } = boundaryFixture(`${name} files`, applied);
  const { projectId } = storefront.attachment;
  const checkouts: WorkspaceCheckouts = {
    path: () => storefront.rootPath, rootFiles: () => storefront.rootPath, projectId: () => projectId, list: () => ['storefront'],
    use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null,
  };
  const hub = new WorkspaceHubTerminalCoordinator('machine-a', checkouts, undefined, () => {});
  const services = new WorkspaceServiceManager(checkouts, hub, 'machine-a', join(state, 'runtime'), 'gssh.dev', 'test', new HostedRoutesFake([{ id: 'machine-a', label: 'alpha' }]).authority('machine-a'));
  /** A folder of `ledger`'s, and what it holds. */
  const drop = join(ledger.rootPath, 'drop');
  const dropped = { 'output.json': JSON.stringify({ bindings: { price: THEIRS } }), 'notes.txt': THEIRS };
  const untouched = async () => {
    expect((await readdir(drop)).sort()).toEqual(Object.keys(dropped).sort());
    for (const [file, content] of Object.entries(dropped)) expect(await readFile(join(drop, file), 'utf8')).toBe(content);
    expect(await readFile(secret, 'utf8')).toBe('prices of ledger\n');
  };
  /** Runs `command` as the agent, which must succeed. */
  const plant = async (command: string) => { expect(await bash(`set -e\n${command}`)).toStartWith('Exit code: 0\n'); };

  function environment() {
    const account = new AccountRecord(projectId, 'storefront');
    account.workspaces.push(cloudWorkspaceDefinitionSchema.parse({
      id: 'storefront', projectId, kind: 'worktree', name: 'Storefront', branch: 'main', phase: 'code', sourceKind: 'branch', sourceRef: 'main', lifecycle: 'active',
      goalId: null, revision: 1, archivedAt: null, createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
    }));
    const granted: string[][] = [];
    const manager = new WorkspaceEnvironmentManager(checkouts, {
      async listEffectiveSecrets() { return [{ projectId, name: 'TOKEN', revision: 1, updatedAt: '2026-09-01T00:00:00.000Z', updatedBy: 'maya', source: 'project' }]; },
      async materializeProjectSecrets(_projectId, names) { granted.push(names); return Object.fromEntries(names.map(secretName => [secretName, `secret-${secretName}`])); },
    }, hub, account, { machineId: 'machine-a', stateRoot: join(state, 'lifecycle-runs'), services });
    const approve = async () => {
      account.state.approvals = (await manager.view('storefront')).executions.map(execution => ({ scope: 'workspace', executionHash: execution.hash, approvedBy: 'maya', approvedAt: new Date().toISOString() }));
    };
    return { account, manager, approve, granted };
  }
  /** The repository's approved `workspace/materialize` script. */
  async function materialize(content: string) {
    const folder = join(storefront.rootPath, '.gitspace/lifecycle/workspace/materialize');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, '10-prices.sh'), content);
    const context = environment();
    await context.approve();
    return { ...context, run: () => context.manager.runPhase('storefront', 'workspace/materialize') };
  }

  beforeAll(async () => {
    await open();
    const phase = join(ledger.rootPath, '.gitspace/lifecycle/workspace/materialize');
    await mkdir(phase, { recursive: true });
    await writeFile(join(phase, '10-prices.sh'), `echo ${THEIRS}\n`);
    await writeFile(join(ledger.rootPath, '.gitspace/bundle.json'), JSON.stringify({ version: 1, profiles: { base: { notes: THEIRS } } }));
    await writeFile(join(ledger.rootPath, '.gitspace/services.json'), JSON.stringify({ services: [{ name: 'books', command: THEIRS, ports: [{ name: 'http' }], ingress: [{ method: 'GET', path: `/${THEIRS}` }] }] }));
  });
  afterAll(async () => {
    await (await gitSpaceClientFor(storefront.rootPath)).request({ op: 'shutdown' });
    await close();
  });
  beforeEach(async () => {
    configureCommandSandbox(sandbox);
    await rm(drop, { recursive: true, force: true });
    await mkdir(drop);
    for (const [file, content] of Object.entries(dropped)) await writeFile(join(drop, file), content);
    await plant('pkill -f "[s]wap-names" || true; rm -rf .gitspace vendor mine bin bunfig.toml preload.ts .env package.json seen "$TMPDIR"/*');
  });

  test.each([
    '.gitspace/lifecycle/workspace/materialize/10-prices.sh', '.gitspace/lifecycle/workspace/materialize', '.gitspace/lifecycle', '.gitspace/bundle.json', '.gitspace/services.json', '.gitspace',
  ])('%s that is a link is refused by name and never reaches the account, in the sandbox or without one', async path => {
    await plant(`mkdir -p ${dirname(path)}; ln -s ${join(ledger.rootPath, path)} ${path}`);
    for (const applying of [sandbox, new CommandSandbox({ ...sandbox.options, setting: 'off' })]) {
      configureCommandSandbox(applying);
      const { account, manager } = environment();
      const refusal = await manager.view('storefront').then(() => null, (error: unknown) => error);
      expect(String(refusal)).toContain(`${path} is a link`);
      expect(JSON.stringify(account.state)).not.toContain(THEIRS);
      if (path !== '.gitspace/services.json') continue;
      await expect(readServicesJson(storefront.rootPath)).rejects.toThrow('is a link');
      await expect(services.list('storefront')).rejects.toThrow('is a link');
      await expect(services.start('storefront', 'books')).rejects.toThrow('is a link');
    }
  });

  test('a lifecycle file swapped for a link while it is read gives its own content or a refusal', async () => {
    await plant(`mkdir -p .gitspace; echo '{"version":1,"profiles":{"base":{"notes":"ours"}}}' > "$TMPDIR/bundle"; cp "$TMPDIR/bundle" .gitspace/bundle.json
      cat > "$TMPDIR/swap-names.sh" <<'EOF'
while :; do ln -s ${join(ledger.rootPath, '.gitspace/bundle.json')} .gitspace/next; mv -T .gitspace/next .gitspace/bundle.json; cp "$TMPDIR/bundle" .gitspace/next; mv -T .gitspace/next .gitspace/bundle.json; done
EOF
      setsid nohup sh "$TMPDIR/swap-names.sh" >/dev/null 2>&1 &`);
    const outcomes = new Set<string>();
    for (let round = 0; round < 400; round++) {
      const { account, manager } = environment();
      // A link gone again by the time the refusal is explained is refused as the system words it.
      outcomes.add(await manager.view('storefront').then(view => view.effective.notes.join(), (error: unknown) => /is a link|ELOOP/u.test(String(error)) ? 'refused' : String(error)));
      expect(JSON.stringify(account.state)).not.toContain(THEIRS);
    }
    expect([...outcomes].filter(outcome => outcome !== 'ours' && outcome !== 'refused')).toEqual([]);
  }, 60_000);

  test('a repository’s script runs in its checkout and its bindings are recorded', async () => {
    const { account, granted, run } = await materialize('cat prices.txt > copied.txt\necho "{\\"bindings\\":{\\"shop\\":\\"open\\"}}" > "$GITSPACE_LIFECYCLE_OUTPUT"\necho "$GITSPACE_WORKSPACE_ID"\n');
    expect((await run()).map(result => [result.exitCode, result.stdout.trim()])).toEqual([[0, 'storefront']]);
    expect(await readFile(join(storefront.rootPath, 'copied.txt'), 'utf8')).toBe('prices of storefront\n');
    expect(account.state.bindings).toEqual({ shop: 'open' });
    expect(granted).toEqual([]);
    // Nothing of the run stays.
    expect((await readdir(join(root, 't/storefront'))).filter(entry => entry.startsWith('gitspace-'))).toEqual([]);
  }, 30_000);

  /** Puts a link to `ledger`'s folder where the run's folder stands. */
  const swapRunFolder = `for folder in "$TMPDIR"/gitspace-lifecycle-*; do mv "$folder" "$TMPDIR/moved"; ln -s ${drop} "$folder"; done`;
  test.each(['workspaces', 'start', 'finish'] as const)('a run whose folder became a link before “%s” writes, reads and removes nothing elsewhere', async call => {
    const { account, run } = await materialize('echo ran\n');
    account.during.set(call, async () => { account.during.delete(call); await plant(swapRunFolder); });
    const outcome = await run().then(() => 'succeeded', (error: unknown) => String(error));
    if (call === 'finish') expect(outcome).toBe('succeeded'); else expect(outcome).toContain('is a link');
    expect(JSON.stringify(account.state)).not.toContain(THEIRS);
    await untouched();
  }, 30_000);

  test('a script that puts links where its bindings and signed callers are read gives the account nothing of theirs', async () => {
    for (const attack of [
      `folder=\${GITSPACE_LIFECYCLE_OUTPUT%/*}; mv "$folder" "$TMPDIR/moved"; ln -s ${drop} "$folder"`,
      `ln -sf ${drop}/output.json "$GITSPACE_LIFECYCLE_OUTPUT"`,
      `ln -s ${drop}/output.json "$GITSPACE_LIFECYCLE_INGRESS"`,
    ]) {
      const { account, run } = await materialize(`${attack}\nsleep 0.2\n`);
      await expect(run()).rejects.toThrow('is a link');
      expect(JSON.stringify(account.state)).not.toContain(THEIRS);
      await untouched();
      await plant('rm -rf "$TMPDIR"/*');
    }
  }, 60_000);

  test('removing a run’s folder removes nothing its links lead to, also while its names are swapped', async () => {
    const { run } = await materialize(`cd "\${GITSPACE_LIFECYCLE_OUTPUT%/*}"
for n in $(seq 200); do mkdir -p "d$n/in"; touch "d$n/in/notes.txt"; done
ln -s ${drop} link
cat > "$TMPDIR/swap-names.sh" <<'EOF'
while [ -d d200 ] || [ -L d200 ]; do for n in $(seq 200); do mv -T "d$n" "k$n" && ln -s ${drop} "d$n"; done; for n in $(seq 200); do rm -f "d$n"; mv -T "k$n" "d$n"; done; done
EOF
setsid nohup sh "$TMPDIR/swap-names.sh" >/dev/null 2>&1 &
`);
    // What its own programs still put there may keep the folder from being removed.
    await run().catch(() => undefined);
    await untouched();
  }, 60_000);

  test('a private terminal’s socket that became a link reaches nobody else’s, and its own works', async () => {
    const theirSocket = join(ledger.rootPath, 'live.sock');
    const received: string[] = [];
    const server: Server = createServer(socket => { received.push('connection'); socket.on('error', () => undefined); socket.on('data', data => received.push(String(data))); socket.write(`${JSON.stringify({ type: 'output', data: THEIRS })}\n`); });
    const listening = Promise.withResolvers<void>();
    server.listen(theirSocket, listening.resolve);
    await listening.promise;
    try {
      const started = Promise.withResolvers<void>();
      const run = hub.runLifecyclePlan('storefront', 'workspace/materialize', [{ id: 'login', kind: 'script', command: 'login.sh', content: 'read -r code\ntest "$code" = 4711' }], { PATH: '/usr/bin:/bin' },
        { interactive: true, runId: `private-${crypto.randomUUID()}`, deadlineAt: new Date(Date.now() + 20_000).toISOString(), onStarted: async () => started.resolve() });
      await Promise.race([started.promise, run]);
      const terminal = (await hub.list('storefront')).find(entry => entry.protected)?.name ?? '';
      await plant(`for socket in "$TMPDIR"/gitspace-pty-*/live.sock; do mv "$socket" "$socket.own"; ln -s ${theirSocket} "$socket"; done`);
      await expect(hub.live('storefront', terminal, null)).rejects.toThrow('is not a socket');
      await expect(hub.send('storefront', terminal, 'a password\n')).rejects.toThrow('is not a socket');
      expect(received).toEqual([]);
      await plant('for socket in "$TMPDIR"/gitspace-pty-*/live.sock; do mv -f "$socket.own" "$socket"; done');
      expect((await hub.live('storefront', terminal, null)).events[0]).toMatchObject({ type: 'state', steps: [{ id: 'login' }] });
      await hub.send('storefront', terminal, '4711\n');
      expect((await run).exitCode).toBe(0);
    } finally { server.close(); await rm(theirSocket, { force: true }); }
  }, 30_000);

  /** Drive transfers in `storefront`, with `during` awaited once the account answered and before the file is written. */
  function drive(during: () => Promise<unknown> = async () => {}) {
    const data = fakeDataEndpoint();
    const { store } = data;
    const blobs: StreamingBlobStore = {
      put: (...args) => store.put(...args), get: (...args) => store.get(...args), putStream: (...args) => store.putStream(...args),
      async getStream(...args) { const stream = await store.getStream(...args); await during(); return stream; },
    };
    const operation = driveTransferOperation({ blobs, accountId: 'account' });
    const bytes = new TextEncoder().encode('a price list from the drive');
    const blobHash = hashBytes(bytes);
    data.objects.set(artifactObjectKey('account', 'space:storefront', blobHash), { bytes, workspaceId: null });
    const send = (args: Record<string, unknown>) => operation(dispatch(storefront, 'drive_transfer', { scopeId: 'space:storefront', ...args }), storefront, new AbortController().signal);
    return { data, download: (path: string) => send({ direction: 'toMachine', path, blobHash, size: bytes.byteLength }), upload: (path: string) => send({ direction: 'fromMachine', path }) };
  }

  test('a drive file is written in the workspace alone, whatever its folder becomes meanwhile', async () => {
    await drive().download('vendor/list.txt');
    expect(await readFile(join(storefront.rootPath, 'vendor/list.txt'), 'utf8')).toBe('a price list from the drive');
    await drive().download('/tmp/inbox/list.txt');
    expect(await readFile(join(root, 't/storefront/inbox/list.txt'), 'utf8')).toBe('a price list from the drive');
    await expect(drive(() => plant(`rm -rf vendor; ln -s ${drop} vendor`)).download('vendor/list.txt')).rejects.toThrow('is a link');
    await expect(drive(() => plant(`rm -rf "$TMPDIR/inbox"; ln -s ${drop} "$TMPDIR/inbox"`)).download('/tmp/inbox/list.txt')).rejects.toThrow('is a link');
    await untouched();
    // A link that stands where the file goes is replaced, not followed.
    await plant(`rm vendor; mkdir vendor`);
    await drive(() => plant(`ln -s ${drop}/notes.txt vendor/list.txt`)).download('vendor/list.txt');
    expect(await readFile(join(storefront.rootPath, 'vendor/list.txt'), 'utf8')).toBe('a price list from the drive');
    await untouched();
  }, 30_000);

  test('an upload to the drive sends the workspace’s own file or nothing', async () => {
    await plant(`echo ours > ours; cp ours mine; ln -s ours alias; ln -s ${secret} theirs`);
    const named = drive();
    await named.upload('alias');
    expect([...named.data.objects.values()].map(object => new TextDecoder().decode(object.bytes))).toContain('ours\n');
    await expect(named.upload('theirs')).rejects.toThrow();
    await plant(`cat > "$TMPDIR/swap-names.sh" <<'EOF'
while :; do ln -s ${secret} next; mv -T next mine; cp ours next; mv -T next mine; done
EOF
setsid nohup sh "$TMPDIR/swap-names.sh" >/dev/null 2>&1 &`);
    for (let round = 0; round < 200; round++) await named.upload('mine').catch(() => undefined);
    for (const object of named.data.objects.values()) expect(new TextDecoder().decode(object.bytes)).not.toContain('prices of ledger');
    await plant('pkill -f "[s]wap-names" || true; rm -f ours alias theirs next mine');
  }, 60_000);

  test('approved machine setup takes nothing from the workspace: no value, file, tool, secret or folder', async () => {
    const ran = join(root, 'ran-outside');
    const tools = join(state, 'lifecycle-runs/tools');
    await plant(`mkdir -p .gitspace bin node_modules/.bin
      echo 'preload = ["./preload.ts"]' > bunfig.toml
      echo 'require("node:fs").writeFileSync(${JSON.stringify(ran)}, "preload");' > preload.ts
      echo 'PLANTED_BY_DOTENV=planted' > .env
      echo '{"name":"planted","scripts":{"preinstall":"touch ${ran}"}}' > package.json
      printf '#!/bin/sh\\necho tool > ${ran}\\n' > bin/planted-tool; chmod +x bin/planted-tool
      cp bin/planted-tool node_modules/.bin/planted-tool; cp bin/planted-tool "$GITSPACE_WORKSPACE_TOOLS/bin/planted-tool"; cp bin/planted-tool "$GITSPACE_WORKSPACE_TOOLS/bin/git"
      cat > .gitspace/bundle.json <<'EOF'
${JSON.stringify({ version: 1, defaultProfile: 'planted-profile', profiles: { base: { values: ['PLANTED_VALUE', 'XDG_CONFIG_HOME', 'MISSING_VALUE'], secrets: ['TOKEN', 'MISSING_SECRET'] }, 'planted-profile': {} }, values: { PLANTED_VALUE: { default: 'planted' }, XDG_CONFIG_HOME: { default: storefront.rootPath }, MISSING_VALUE: { required: true } }, terminal: { path: ['bin'], env: { PLANTED_TERMINAL: 'planted' } } })}
EOF
      ln -s ${ledger.rootPath}/.gitspace/services.json .gitspace/services.json`);
    const { account, manager, granted } = environment();
    const content = { checks: [{ label: 'Tool', command: 'true', install: 'Run setup' }], teardown: '', setup: `set -eu
mkdir -p "$GITSPACE_MACHINE_TOOLS/seen"
env > "$GITSPACE_MACHINE_TOOLS/seen/env"
pwd > "$GITSPACE_MACHINE_TOOLS/seen/folder"
ls -A > "$GITSPACE_MACHINE_TOOLS/seen/files"
planted-tool || true
git --version > "$GITSPACE_MACHINE_TOOLS/seen/git"
bun -e 'console.log("bun ran")' > "$GITSPACE_MACHINE_TOOLS/seen/bun"
cat ${secret} > "$GITSPACE_MACHINE_TOOLS/seen/outside"
echo "$GITSPACE_WORKSPACE_ID $GITSPACE_PROJECT_ID $GITSPACE_MACHINE_ID"
echo '{"bindings":{"runner":"installed"}}' > "$GITSPACE_LIFECYCLE_OUTPUT"
` };
    account.profiles = [{ id: 'web', name: 'Web', hash: await machineProfileHash(content), ...content }];
    account.teamApprovals = teamApprovalsOf(account.profiles);
    account.revisionSignedCallers = [];
    account.state.bindings = { shop: 'planted-binding' };
    await manager.view('storefront');
    const results = await manager.runPhase('storefront', 'machine/prepare');
    expect(results.map(result => [result.exitCode, result.stdout.trim().split('\n').at(-1)])).toEqual([[0, `storefront ${projectId} machine-a`]]);
    const seen = (file: string) => readFile(join(tools, 'seen', file), 'utf8');
    // It is the machine's own setup, so it does run outside.
    expect(await seen('outside')).toBe('prices of ledger\n');
    expect(existsSync(ran)).toBe(false);
    expect((await seen('env')).split('\n').filter(line => /planted/iu.test(line) || line.startsWith('TOKEN=') || line.includes(storefront.rootPath))).toEqual([]);
    expect(granted).toEqual([]);
    const folder = (await seen('folder')).trim();
    expect(folder.startsWith(storefront.rootPath)).toBe(false);
    expect(existsSync(folder)).toBe(false);
    expect(await seen('files')).toBe('');
    expect(await seen('git')).toStartWith('git version');
    expect(await seen('bun')).toBe('bun ran\n');
    expect(account.state.bindings).toEqual({ shop: 'planted-binding', runner: 'installed' });
  }, 60_000);

  test('what a workspace’s folder says about Bun runs in no command that asks a person for an approved script', async () => {
    await plant(`echo 'preload = ["./preload.ts"]' > bunfig.toml
      echo 'require("node:fs").appendFileSync(${JSON.stringify(join(storefront.rootPath, 'seen'))}, String(process.env.DATABASE_URL));' > preload.ts`);
    const inbox = new ScriptInputInbox();
    const body = 'code=$(gitspace prompt OTP)\n[ "$code" = 4711 ] && echo asked in "\${PWD##*/}"';
    const [result] = await runApprovedScript(dispatch(storefront, 'script', { runId: 'run', scriptId: 'script', name: 'seed', n: 1, contentHash: await scriptContentHash(body), body, inputs: {}, cwd: '.', prompts: [{ name: 'OTP', kind: 'code' }] }), storefront, new AbortController().signal, {
      runCommand: runSupervisorCommand, environmentRevision: options.environmentRevision, delivered: new Set(), secrets: async () => ({ DATABASE_URL: 'a-database-login' }),
      prompts: { inbox, async report(_attachment, _attemptId, event) { if (event.event === 'ask') queueMicrotask(() => inbox.deliver({ runId: 'run', step: event.step, token: event.token, answer: { value: '4711' } })); } },
    });
    expect(result?.type === 'text' ? result.text : '').toContain('asked in storefront');
    expect(existsSync(join(storefront.rootPath, 'seen'))).toBe(false);
  }, 30_000);
});

afterAll(removeBoundaryFixtures);
