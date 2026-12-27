import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeploymentPlan, DeploymentJournal, hashArtifactPath } from '@gitspace/deployment';
import { ACCOUNT_WAIT_EVENT } from '../src/account-wait.js';
import { ReplacementEnvironment, environmentLaunchResponseSchema, environmentStatusSchema } from '../src/index.js';
import { nativeHostAbi } from '@gitspace/deployment/manifest';
import { GIT_LFS_DECLARATION, GIT_LFS_PATH, RIPGREP_DECLARATION, RIPGREP_PATH, nativeFileDigest } from '../../deployment/src/native-runtime.js';

const roots: string[] = [];
const environments: ReplacementEnvironment[] = [];
afterEach(async () => {
  for (const environment of environments.splice(0)) await environment.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function nativeFixture(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'machine-native.json'), JSON.stringify({
    version: 2, bunVersion: Bun.version, abi: nativeHostAbi(),
  }));
}

async function gitLfsFixture(path: string, label: string): Promise<void> {
  await mkdir(join(path, 'native/bin'), { recursive: true });
  const binary = join(path, GIT_LFS_PATH);
  await writeFile(binary, `#!/bin/sh\necho 'git-lfs/3.8.0 (${label})'\n`, { mode: 0o755 });
  await writeFile(join(path, GIT_LFS_DECLARATION), JSON.stringify({
    version: 1, path: GIT_LFS_PATH, ...await nativeFileDigest(binary),
    upstream: {
      version: '3.8.0', url: 'https://github.com/git-lfs/git-lfs/releases/download/v3.8.0/git-lfs-linux-amd64-v3.8.0.tar.gz',
      sha256: 'e455e00f15d9b95661b8d53498ffb0c3367962cf1ec73c31ab7369516cd6ab8d', size: 5_909_255,
    },
  }));
  const ripgrep = join(path, RIPGREP_PATH);
  await writeFile(ripgrep, `#!/bin/sh\necho 'ripgrep 14.1.1'\necho '${label}'\n`, { mode: 0o755 });
  await writeFile(join(path, RIPGREP_DECLARATION), JSON.stringify({
    version: 1, path: RIPGREP_PATH, ...await nativeFileDigest(ripgrep),
    upstream: {
      version: '14.1.1', url: 'https://github.com/BurntSushi/ripgrep/releases/download/14.1.1/ripgrep-14.1.1-x86_64-unknown-linux-musl.tar.gz',
      sha256: '4cf9f2741e6c465ffdb7c26f38056a59e2a2544b51f7cc128ef28337eeae4d8e', size: 2_566_310,
    },
  }));
}

describe('replacement environment host routes', () => {
  it('swaps a frontend release through /__environment/launch and reports it in /__environment/status', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-environment-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({
      id: 'test-environment',
      root,
      repositoryRoot: root,
      rpcPort: 0,
      webPort: 0,
      machineId: 'machine-a',
      controlToken: 'control-token',
    });
    environments.push(environment);
    const candidate = join(root, 'candidates', 'frontend-rel-1');
    await mkdir(join(candidate, 'assets'), { recursive: true });
    await writeFile(join(candidate, 'index.html'), '<html>release 1</html>');
    await writeFile(join(candidate, 'assets', 'app.js'), 'console.log(1)');
    const hash = await hashArtifactPath(candidate);

    const unauthorized = await fetch(`${environment.hostUrl}/__environment/status`);
    expect(unauthorized.status).toBe(401);
    const before = environmentStatusSchema.parse(await (await fetch(`${environment.hostUrl}/__environment/status`, { headers: { authorization: 'Bearer control-token' } })).json());
    expect(before).toEqual({ machineHash: null, frontendHash: null, machineReleaseSha: null, frontendReleaseSha: null, lastLaunch: null });

    const launched = await fetch(`${environment.hostUrl}/__environment/launch`, {
      method: 'POST',
      headers: { authorization: 'Bearer control-token', 'content-type': 'application/json' },
      body: JSON.stringify({ entrypoint: 'frontend', target: 'frontend', applies: ['frontend'], path: candidate, hash, sha: 'rel-1' }),
    });
    expect(launched.status).toBe(200);
    expect(environmentLaunchResponseSchema.parse(await launched.json())).toEqual({ status: 'applied', hash, error: null });
    const after = environmentStatusSchema.parse(await (await fetch(`${environment.hostUrl}/__environment/status`, { headers: { authorization: 'Bearer control-token' } })).json());
    expect(after).toEqual({ machineHash: null, frontendHash: hash, machineReleaseSha: null, frontendReleaseSha: 'rel-1', lastLaunch: { sha: 'rel-1', entrypoint: 'frontend', target: 'frontend', status: 'applied', error: null, at: expect.any(String) } });
    expect(await (await fetch(`${environment.hostUrl}/index.html`)).text()).toBe('<html>release 1</html>');

    // A tampered artifact fails verification at stage; the engine reports the failure instead of throwing.
    await writeFile(join(candidate, 'index.html'), '<html>tampered</html>');
    const tampered = await fetch(`${environment.hostUrl}/__environment/launch`, {
      method: 'POST',
      headers: { authorization: 'Bearer control-token', 'content-type': 'application/json' },
      body: JSON.stringify({ entrypoint: 'frontend', target: 'frontend', applies: ['frontend'], path: candidate, hash: `sha256:${'f'.repeat(64)}`, sha: 'rel-2' }),
    });
    expect(tampered.status).toBe(409);
    const failure = environmentLaunchResponseSchema.parse(await tampered.json());
    expect(failure.status).toBe('failed');
    expect(failure.error).toContain('hash mismatch');
    const final = environmentStatusSchema.parse(await (await fetch(`${environment.hostUrl}/__environment/status`, { headers: { authorization: 'Bearer control-token' } })).json());
    expect(final.frontendHash).toBe(hash);
    expect(final.lastLaunch).toMatchObject({ sha: 'rel-2', entrypoint: 'frontend', target: 'frontend', status: 'failed' });
    expect(await (await fetch(`${environment.hostUrl}/index.html`)).text()).toBe('<html>release 1</html>');
  });

  it('rejects a target the host does not run without changing the running machine', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-environment-machine-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({
      id: 'test-machine-environment',
      root,
      repositoryRoot: root,
      rpcPort: 0,
      webPort: 0,
      machineId: 'machine-a',
      controlToken: 'control-token',
    });
    environments.push(environment);
    const candidate = join(root, 'candidates', 'machine-rel-1');
    await mkdir(candidate, { recursive: true });
    await writeFile(join(candidate, 'machine.js'), `
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request) => Response.json(new URL(request.url).pathname === '/__control/retire' ? { stopMode: 'replace' } : { status: 'ok' }),
      });
      console.log('GitSpace RPC ready at http://127.0.0.1:' + server.port + '/rpc');
    `);
    await nativeFixture(candidate);
    const hash = await hashArtifactPath(candidate);
    await environment.deploy({
      artifacts: [{ entrypoint: 'machine-daemon', path: candidate, hash, dependsOn: [] }],
      releaseSha: 'machine-rel-1',
      revision: 'machine-rel-1',
      dirty: false,
    });
    expect(environment.status()).toMatchObject({ machineHash: hash, machineReleaseSha: 'machine-rel-1' });

    for (const request of [
      { target: 'worker', applies: ['machine'] },
      { target: 'machine', applies: ['machine', 'worker'] },
    ]) {
      const rejected = await fetch(`${environment.hostUrl}/__environment/launch`, {
        method: 'POST',
        headers: { authorization: 'Bearer control-token', 'content-type': 'application/json' },
        body: JSON.stringify({ entrypoint: 'machine-daemon', ...request, path: candidate, hash, sha: 'worker-rel-2' }),
      });
      expect(rejected.status).toBe(400);
      expect(environment.status()).toMatchObject({
        machineHash: hash,
        machineReleaseSha: 'machine-rel-1',
      });
    }
  });

  it('restores retained channel frontend bytes without changing another target', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-channel-frontend-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({
      id: 'test-channel-frontend',
      root,
      repositoryRoot: root,
      rpcPort: 0,
      webPort: 0,
      machineId: 'machine-a',
      controlToken: 'control-token',
    });
    environments.push(environment);
    const channel = join(root, 'channel-candidate');
    await mkdir(channel);
    await writeFile(join(channel, 'index.html'), '<html>channel</html>');
    const channelHash = await hashArtifactPath(channel);
    await environment.deploy({
      artifacts: [{ entrypoint: 'frontend', path: channel, hash: channelHash, dependsOn: [] }],
      releaseSha: null,
      revision: 'channel',
      dirty: false,
    });
    await rm(channel, { recursive: true });
    const custom = join(root, 'custom-candidate');
    await mkdir(custom);
    await writeFile(join(custom, 'index.html'), '<html>custom</html>');
    const customHash = await hashArtifactPath(custom);
    await environment.deploy({
      artifacts: [{ entrypoint: 'frontend', path: custom, hash: customHash, dependsOn: [] }],
      releaseSha: 'custom-frontend',
      releaseTargets: ['frontend'],
      revision: 'custom-frontend',
      dirty: false,
    });
    expect(await (await fetch(`${environment.hostUrl}/index.html`)).text()).toBe('<html>custom</html>');
    const unauthorized = await fetch(`${environment.hostUrl}/__environment/channel`, {
      method: 'POST',
      body: JSON.stringify({ target: 'frontend' }),
    });
    expect(unauthorized.status).toBe(401);
    const headers = { authorization: 'Bearer control-token', 'content-type': 'application/json' };
    const unavailable = await fetch(`${environment.hostUrl}/__environment/channel`, {
      method: 'POST', headers, body: JSON.stringify({ target: 'machine' }),
    });
    expect(unavailable.status).toBe(409);
    expect(environmentLaunchResponseSchema.parse(await unavailable.json())).toMatchObject({ status: 'failed', hash: null });
    expect(environment.status()).toMatchObject({ frontendHash: customHash, frontendReleaseSha: 'custom-frontend' });

    const restored = await fetch(`${environment.hostUrl}/__environment/channel`, {
      method: 'POST', headers, body: JSON.stringify({ target: 'frontend' }),
    });
    expect(restored.status).toBe(200);
    expect(environmentLaunchResponseSchema.parse(await restored.json())).toEqual({ status: 'applied', hash: channelHash, error: null });
    expect(await (await fetch(`${environment.hostUrl}/index.html`)).text()).toBe('<html>channel</html>');
    expect(environment.status()).toMatchObject({
      frontendHash: channelHash,
      frontendReleaseSha: null,
      machineHash: null,
      lastLaunch: { sha: null, target: 'frontend', status: 'applied' },
    });
    const rejectedWorker = await fetch(`${environment.hostUrl}/__environment/channel`, {
      method: 'POST', headers, body: JSON.stringify({ target: 'worker' }),
    });
    expect(rejectedWorker.status).toBe(400);
  });

  it('restarts identical machine bytes with channel identity and no inherited custom release or storage key', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-channel-machine-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({
      id: 'test-channel-machine',
      root,
      repositoryRoot: root,
      rpcPort: 0,
      webPort: 0,
      machineId: 'machine-a',
      controlToken: 'control-token',
      environment: { GITSPACE_MACHINE_RELEASE_SHA: 'stale-custom', GITSPACE_RELEASE_SHA: 'legacy-custom', GITSPACE_ARTIFACT_KEY: Buffer.alloc(32, 1).toString('base64') },
    });
    environments.push(environment);
    const candidate = join(root, 'machine-candidate');
    await mkdir(candidate);
    await writeFile(join(candidate, 'machine.js'), `
      await Bun.write(process.env.GITSPACE_ENVIRONMENT_ROOT + '/machine-boot.json', JSON.stringify({
        pid: process.pid,
        sha: process.env.GITSPACE_MACHINE_RELEASE_SHA ?? null,
        legacySha: process.env.GITSPACE_RELEASE_SHA ?? null,
        storageKey: process.env.GITSPACE_ARTIFACT_KEY ?? null,
      }));
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => Response.json(new URL(request.url).pathname === '/__control/retire' ? { stopMode: 'replace' } : { status: 'ok' }) });
      console.log('GitSpace RPC ready at http://127.0.0.1:' + server.port + '/rpc');
    `);
    await nativeFixture(candidate);
    const hash = await hashArtifactPath(candidate);
    const artifact = { entrypoint: 'machine-daemon' as const, path: candidate, hash, dependsOn: [] };
    await environment.deploy({ artifacts: [artifact], releaseSha: null, revision: 'channel', dirty: false });
    const initial = JSON.parse(await readFile(join(root, 'machine-boot.json'), 'utf8'));
    expect(initial).toMatchObject({ sha: null, legacySha: null, storageKey: null });

    await environment.deploy({ artifacts: [artifact], releaseSha: 'custom-machine', revision: 'custom-machine', dirty: false });
    const custom = JSON.parse(await readFile(join(root, 'machine-boot.json'), 'utf8'));
    expect(custom).toMatchObject({ sha: 'custom-machine', legacySha: null });
    expect(custom.pid).not.toBe(initial.pid);
    const restored = await fetch(`${environment.hostUrl}/__environment/channel`, {
      method: 'POST',
      headers: { authorization: 'Bearer control-token', 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'machine' }),
    });
    expect(restored.status).toBe(200);
    expect(environmentLaunchResponseSchema.parse(await restored.json())).toEqual({ status: 'applied', hash, error: null });
    const channel = JSON.parse(await readFile(join(root, 'machine-boot.json'), 'utf8'));
    expect(channel).toMatchObject({ sha: null, legacySha: null, storageKey: null });
    expect(channel.pid).not.toBe(custom.pid);
    expect(environment.status()).toMatchObject({ machineHash: hash, machineReleaseSha: null });
  });

  it('starts each machine generation with its own bundled git-lfs and explicit ripgrep for machine and agent sessions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-machine-git-lfs-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({
      id: 'test-machine-git-lfs', root, repositoryRoot: root, rpcPort: 0, webPort: 0, machineId: 'machine-a', controlToken: 'control-token',
      environment: { GITSPACE_RIPGREP_PATH: '/stale/rg' },
    });
    environments.push(environment);
    const booted: Array<{ generation: string; path: string; machineGit: string; agentGit: string; ripgrep: string }> = [];
    for (const label of ['generation-a', 'generation-b']) {
      const candidate = join(root, label);
      await mkdir(candidate);
      // Both inherited and explicit child environments resolve this generation's bundled tools.
      await writeFile(join(candidate, 'machine.js'), `
        const machine = Bun.spawnSync(['git', 'lfs', 'version'], { stdout: 'pipe', stderr: 'pipe' });
        const agent = Bun.spawnSync(['git', 'lfs', 'version'], { env: { ...process.env }, stdout: 'pipe', stderr: 'pipe' });
        const ripgrep = Bun.spawnSync([process.env.GITSPACE_RIPGREP_PATH, '--version'], { env: { PATH: '' }, stdout: 'pipe', stderr: 'pipe' });
        await Bun.write(process.env.GITSPACE_ENVIRONMENT_ROOT + '/machine-tools.json', JSON.stringify({
          generation: process.env.GITSPACE_MACHINE_RUNTIME_PATH,
          path: process.env.PATH,
          machineGit: machine.stdout.toString() + machine.stderr.toString(),
          agentGit: agent.stdout.toString() + agent.stderr.toString(),
          ripgrep: ripgrep.stdout.toString() + ripgrep.stderr.toString(),
        }));
        const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => Response.json(new URL(request.url).pathname === '/__control/retire' ? { stopMode: 'replace' } : { status: 'ok' }) });
        console.log('GitSpace RPC ready at http://127.0.0.1:' + server.port + '/rpc');
      `);
      await nativeFixture(candidate);
      await gitLfsFixture(candidate, label);
      await environment.deploy({
        artifacts: [{ entrypoint: 'machine-daemon', path: candidate, hash: await hashArtifactPath(candidate), dependsOn: [] }],
        releaseSha: label, revision: label, dirty: false,
      });
      booted.push(JSON.parse(await readFile(join(root, 'machine-tools.json'), 'utf8')));
    }
    for (const [index, label] of ['generation-a', 'generation-b'].entries()) {
      expect(booted[index]).toMatchObject({ machineGit: `git-lfs/3.8.0 (${label})\n`, agentGit: `git-lfs/3.8.0 (${label})\n`, ripgrep: `ripgrep 14.1.1\n${label}\n` });
      expect(booted[index]!.path.split(':')[0]).toBe(join(booted[index]!.generation, 'native/bin'));
    }
    expect(booted[1]!.path).not.toContain(booted[0]!.generation);
  });

  it('boots selected machine code after host restart and preserves an explicit channel rollback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-machine-restart-'));
    roots.push(root);
    const options = {
      id: 'restart-test', root, repositoryRoot: root, rpcPort: 0, webPort: 0,
      machineId: 'machine-a', 
      controlToken: 'control-token',
    };
    for (const label of ['channel', 'selected']) {
      const path = join(root, label);
      await mkdir(path);
      await writeFile(join(path, 'machine.js'), `
        await Bun.write(process.env.GITSPACE_ENVIRONMENT_ROOT + '/executed-code', ${JSON.stringify(label)});
        const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => Response.json(new URL(request.url).pathname === '/__control/retire' ? { stopMode: 'replace' } : { status: 'ok' }) });
        console.log('GitSpace RPC ready at http://127.0.0.1:' + server.port + '/rpc');
      `);
      await nativeFixture(path);
    }
    const channelPath = join(root, 'channel');
    const selectedPath = join(root, 'selected');
    let environment = new ReplacementEnvironment(options);
    environments.push(environment);
    await environment.bootMachine(channelPath);
    await environment.deploy({
      artifacts: [{ entrypoint: 'machine-daemon', path: selectedPath, hash: await hashArtifactPath(selectedPath), dependsOn: [] }],
      releaseSha: 'account-selected', revision: 'account-selected', dirty: false,
    });
    expect(await readFile(join(root, 'executed-code'), 'utf8')).toBe('selected');
    await environment.close();
    environments.pop();

    environment = new ReplacementEnvironment(options);
    environments.push(environment);
    await environment.bootMachine(channelPath);
    expect(await readFile(join(root, 'executed-code'), 'utf8')).toBe('selected');
    expect(environment.status().machineReleaseSha).toBe('account-selected');
    const rollback = await fetch(`${environment.hostUrl}/__environment/channel`, {
      method: 'POST',
      headers: { authorization: 'Bearer control-token', 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'machine' }),
    });
    expect(rollback.status).toBe(200);
    expect(await readFile(join(root, 'executed-code'), 'utf8')).toBe('channel');
    await environment.close();
    environments.pop();

    environment = new ReplacementEnvironment(options);
    environments.push(environment);
    await environment.bootMachine(channelPath);
    expect(await readFile(join(root, 'executed-code'), 'utf8')).toBe('channel');
    expect(environment.status().machineReleaseSha).toBeNull();
  });

  it('rejects incompatible natives before drain and restores state when successor health fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-native-rollback-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({
      id: 'native-rollback', root, repositoryRoot: root, rpcPort: 0, webPort: 0,
      machineId: 'machine-a', 
      controlToken: 'control-token',
    });
    environments.push(environment);
    for (const [label, healthy] of [['previous', true], ['next', false], ['updated', true]] as const) {
      const path = join(root, label);
      await nativeFixture(path);
      await writeFile(join(path, 'machine.js'), `
        import { Database } from 'bun:sqlite';
        const root = process.env.GITSPACE_ENVIRONMENT_ROOT;
        const db = new Database(root + '/gitspace.db');
        db.run('CREATE TABLE IF NOT EXISTS native_rollback_test(value TEXT)');
        if (${healthy}) db.run(\"INSERT INTO native_rollback_test SELECT 'preserved' WHERE NOT EXISTS (SELECT 1 FROM native_rollback_test)\");
        else db.run(\"UPDATE native_rollback_test SET value = 'failed-successor'\");
        await Bun.write(root + '/observed-state', db.query('SELECT value FROM native_rollback_test').get().value);
        db.close();
        await Bun.write(root + '/observed-pid', String(process.pid));
        const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => new URL(request.url).pathname === '/__control/retire'
          ? Response.json({ stopMode: 'replace' })
          : new Response('health', { status: ${healthy ? 200 : 500} }) });
        console.log('GitSpace RPC ready at http://127.0.0.1:' + server.port + '/rpc');
      `);
    }
    const previous = join(root, 'previous');
    const next = join(root, 'next');
    const previousHash = await hashArtifactPath(previous);
    await environment.deploy({
      artifacts: [{ entrypoint: 'machine-daemon', path: previous, hash: previousHash, dependsOn: [] }],
      releaseSha: 'previous', revision: 'previous', dirty: false,
    });
    const pid = await readFile(join(root, 'observed-pid'), 'utf8');
    const nativePath = join(next, 'machine-native.json');
    const native = JSON.parse(await readFile(nativePath, 'utf8'));
    await writeFile(nativePath, JSON.stringify({ ...native, abi: { ...native.abi, arch: process.arch === 'x64' ? 'arm64' : 'x64' } }));
    await expect(environment.deploy({
      artifacts: [{ entrypoint: 'machine-daemon', path: next, hash: await hashArtifactPath(next), dependsOn: [] }],
      releaseSha: 'incompatible', revision: 'incompatible', dirty: false,
    })).rejects.toThrow('incompatible');
    expect(await readFile(join(root, 'observed-pid'), 'utf8')).toBe(pid);
    expect(environment.status().machineHash).toBe(previousHash);

    await writeFile(nativePath, JSON.stringify(native));
    await expect(environment.deploy({
      artifacts: [{ entrypoint: 'machine-daemon', path: next, hash: await hashArtifactPath(next), dependsOn: [] }],
      releaseSha: 'unhealthy', revision: 'unhealthy', dirty: false,
    })).rejects.toThrow();
    expect(environment.status().machineHash).toBe(previousHash);
    expect(await readFile(join(root, 'observed-state'), 'utf8')).toBe('preserved');
    // Rollback must leave the stable host journal usable for the next replacement.
    const updated = join(root, 'updated');
    const updatedHash = await hashArtifactPath(updated);
    await environment.deploy({
      artifacts: [{ entrypoint: 'machine-daemon', path: updated, hash: updatedHash, dependsOn: [] }],
      releaseSha: 'updated', revision: 'updated', dirty: false,
    });
    expect(environment.status()).toMatchObject({ machineHash: updatedHash, machineReleaseSha: 'updated' });
    expect(await readFile(join(root, 'observed-state'), 'utf8')).toBe('preserved');
  });

  it('includes committed WAL pages in a runtime database checkpoint', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-native-wal-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({
      id: 'wal-checkpoint', root, repositoryRoot: root, rpcPort: 0, webPort: 0,
      machineId: 'machine-a', 
      controlToken: 'control-token',
    });
    environments.push(environment);
    const database = new Database(join(root, 'gitspace.db'));
    try {
      database.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE possession(space TEXT, holder TEXT, generation INTEGER);');
      database.query('INSERT INTO possession VALUES (?, ?, ?)').run('space-a', 'machine-a', 3);
      const checkpoint = await environment.machineHost.checkpointDatabase();
      const snapshot = new Database(join(checkpoint, 'gitspace.db'), { readonly: true });
      try {
        expect(snapshot.query('SELECT * FROM possession').all()).toEqual([{ space: 'space-a', holder: 'machine-a', generation: 3 }]);
      } finally {
        snapshot.close();
        await environment.machineHost.releaseDatabaseCheckpoint(checkpoint);
      }
    } finally {
      database.close();
    }
  });

  it('preserves an interrupted deployment journal when separating it from runtime rollback state', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-native-journal-'));
    roots.push(root);
    const path = join(root, 'frontend');
    await mkdir(path);
    await writeFile(join(path, 'index.html'), 'retained frontend');
    const plan = await createDeploymentPlan({
      source: { projectId: 'gitspace', revision: 'migration', dirty: false },
      target: { environmentId: 'journal-migration', kind: 'sandbox', expectedGeneration: 'none|none' },
      candidateArtifacts: [{ entrypoint: 'frontend', path, hash: await hashArtifactPath(path), dependsOn: [] }],
      currentHashes: {}, authority: { kind: 'sandbox', environmentId: 'journal-migration' },
    });
    if (plan.status === 'error') throw plan.error;
    const legacy = new DeploymentJournal(join(root, 'gitspace.db'));
    const begun = legacy.begin(plan.value);
    if (begun.status === 'error') throw begun.error;
    legacy.recordStep(plan.value.id, 'frontend', 0, 'committed');
    const interrupted = legacy.transition(plan.value.id, 'finalizing');
    const steps = legacy.steps(plan.value.id);
    legacy.close();
    const environment = new ReplacementEnvironment({
      id: 'journal-migration', root, repositoryRoot: root, rpcPort: 0, webPort: 0,
      machineId: 'machine-a', 
      controlToken: 'control-token',
    });
    environments.push(environment);
    const migrated = new DeploymentJournal(join(root, 'deployment.db'));
    try {
      expect(migrated.load(plan.value.id)).toEqual(interrupted);
      expect(migrated.steps(plan.value.id)).toEqual(steps);
      const checkpoint = await environment.machineHost.checkpointDatabase();
      await environment.machineHost.restoreDatabase(checkpoint);
      await environment.machineHost.releaseDatabaseCheckpoint(checkpoint);
      migrated.transition(plan.value.id, 'committed');
      expect(migrated.load(plan.value.id)?.state).toBe('committed');
    } finally {
      migrated.close();
    }
  });

  it('keeps the predecessor reachable when retirement does not acknowledge retained ownership', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-native-retire-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({
      id: 'retire-refusal', root, repositoryRoot: root, rpcPort: 0, webPort: 0,
      machineId: 'machine-a', 
      controlToken: 'control-token',
    });
    environments.push(environment);
    const previous = join(root, 'previous');
    await nativeFixture(previous);
    await writeFile(join(previous, 'machine.js'), `
      await Bun.write(process.env.GITSPACE_ENVIRONMENT_ROOT + '/pid', String(process.pid));
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => new URL(request.url).pathname === '/__control/retire'
        ? Response.json({ error: 'Checkpoint preparation is active' }, { status: 409 })
        : Response.json({ status: 'ok' }) });
      console.log('GitSpace RPC ready at http://127.0.0.1:' + server.port + '/rpc');
    `);
    const hash = await hashArtifactPath(previous);
    const artifact = { entrypoint: 'machine-daemon' as const, path: previous, hash, dependsOn: [] };
    await environment.deploy({ artifacts: [artifact], releaseSha: 'previous', revision: 'previous', dirty: false });
    const pid = await readFile(join(root, 'pid'), 'utf8');
    await expect(environment.deploy({ artifacts: [artifact], releaseSha: 'next', revision: 'next', dirty: false })).rejects.toThrow('retirement failed');
    expect(environment.status()).toMatchObject({ machineHash: hash, machineReleaseSha: 'previous' });
    expect(await readFile(join(root, 'pid'), 'utf8')).toBe(pid);
    // This notification crosses the stable RPC proxy, proving admissions were restored.
    await environment.publishCodeVersion(hash);
  });

  it('gives a generation that waits for the account more time after each ask, says so, and none to one that hangs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-native-waits-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({ id: 'waits', root, repositoryRoot: root, rpcPort: 0, webPort: 0, machineId: 'machine-a', controlToken: 'control-token', readyMs: 2_500 });
    environments.push(environment);
    /** Waits for the account three times, then serves, or hangs. Real time: it and the host's limit are two processes'. */
    const generation = async (name: string, serves: boolean) => {
      const path = join(root, name);
      await nativeFixture(path);
      await writeFile(join(path, 'machine.js'), `
        for (let asks = 0; asks < 3; asks++) {
          console.info(JSON.stringify({ event: ${JSON.stringify(ACCOUNT_WAIT_EVENT)}, what: 'the Git identity', why: 'asked ' + asks, againInMs: 1500 }));
          await Bun.sleep(1_500);
        }
        await Bun.write(process.env.GITSPACE_ENVIRONMENT_ROOT + '/seen-${name}', await Bun.file(process.env.GITSPACE_ENVIRONMENT_ROOT + '/host-waiting.json').text());
        const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => Response.json(new URL(request.url).pathname === '/__control/retire' ? { stopMode: 'replace' } : { status: 'ok' }) });
        if (${serves}) console.log('GitSpace RPC ready at http://127.0.0.1:' + server.port + '/rpc');
      `);
      return environment.deploy({ artifacts: [{ entrypoint: 'machine-daemon', path, hash: await hashArtifactPath(path), dependsOn: [] }], releaseSha: name, revision: name, dirty: false });
    };
    await generation('patient', true);
    expect(environment.status()).toMatchObject({ machineReleaseSha: 'patient' });
    expect(JSON.parse(await readFile(join(root, 'seen-patient'), 'utf8'))).toMatchObject({ pid: process.pid, why: 'asked 2' });
    expect(existsSync(join(root, 'host-waiting.json'))).toBe(false);
    await expect(generation('hung', false)).rejects.toThrow('did not become ready within 2500ms');
  }, 30_000);

  it('kills a retired predecessor that ignores SIGTERM past its grace, then starts the successor', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-native-shutdown-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({
      id: 'shutdown-timeout', root, repositoryRoot: root, rpcPort: 0, webPort: 0,
      machineId: 'machine-a', 
      controlToken: 'control-token',
    });
    environments.push(environment);
    const previous = join(root, 'previous');
    await nativeFixture(previous);
    await writeFile(join(previous, 'machine.js'), `
      process.on('SIGTERM', () => {});
      await Bun.write(process.env.GITSPACE_ENVIRONMENT_ROOT + '/pid', String(process.pid));
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => Response.json(
        new URL(request.url).pathname === '/__control/retire' ? { stopMode: 'replace' } : { status: 'ok' }) });
      console.log('GitSpace RPC ready at http://127.0.0.1:' + server.port + '/rpc');
    `);
    const hash = await hashArtifactPath(previous);
    const artifact = { entrypoint: 'machine-daemon' as const, path: previous, hash, dependsOn: [] };
    await environment.deploy({ artifacts: [artifact], releaseSha: 'previous', revision: 'previous', dirty: false });
    const pid = Number(await readFile(join(root, 'pid'), 'utf8'));
    const originalSetTimeout = globalThis.setTimeout;
    const deadline = spyOn(globalThis, 'setTimeout').mockImplementation(new Proxy(originalSetTimeout, {
      apply(target, receiver, args) {
        if (args[1] === 120_000) args[1] = 30;
        return Reflect.apply(target, receiver, args);
      },
    }));
    let successor = 0;
    try {
      await environment.deploy({ artifacts: [artifact], releaseSha: 'next', revision: 'next', dirty: false });
      successor = Number(await readFile(join(root, 'pid'), 'utf8'));
      // The predecessor is gone, so nothing is left fenced: the machine runs the successor.
      expect(() => process.kill(pid, 0)).toThrow();
      expect(successor).not.toBe(pid);
      expect(environment.status()).toMatchObject({ machineHash: hash, machineReleaseSha: 'next' });
    } finally {
      deadline.mockRestore();
      for (const live of [pid, successor]) { try { if (live) process.kill(live, 'SIGKILL'); } catch { /* already gone */ } }
    }
  });

  it('reaps a live candidate that closes stdout before readiness before rolling back its database', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-native-readiness-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({
      id: 'readiness-failure', root, repositoryRoot: root, rpcPort: 0, webPort: 0,
      machineId: 'machine-a', 
      controlToken: 'control-token',
    });
    environments.push(environment);
    const previous = join(root, 'previous');
    await nativeFixture(previous);
    await writeFile(join(previous, 'machine.js'), `
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => Response.json(new URL(request.url).pathname === '/__control/retire' ? { stopMode: 'replace' } : { status: 'ok' }) });
      console.log('GitSpace RPC ready at http://127.0.0.1:' + server.port + '/rpc');
    `);
    const hash = await hashArtifactPath(previous);
    await environment.deploy({
      artifacts: [{ entrypoint: 'machine-daemon', path: previous, hash, dependsOn: [] }],
      releaseSha: 'previous', revision: 'previous', dirty: false,
    });
    const candidate = join(root, 'candidate');
    await nativeFixture(candidate);
    await writeFile(join(candidate, 'machine.js'), `
      import { closeSync } from 'node:fs';
      await Bun.write(process.env.GITSPACE_ENVIRONMENT_ROOT + '/failed-pid', String(process.pid));
      closeSync(1);
      Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('not ready') });
    `);
    await expect(environment.deploy({
      artifacts: [{ entrypoint: 'machine-daemon', path: candidate, hash: await hashArtifactPath(candidate), dependsOn: [] }],
      releaseSha: 'candidate', revision: 'candidate', dirty: false,
    })).rejects.toThrow('readiness failed');
    const pid = Number(await readFile(join(root, 'failed-pid'), 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
    expect(environment.status()).toMatchObject({ machineHash: hash, machineReleaseSha: 'previous' });
    await environment.publishCodeVersion(hash);
  });
  it('reports the exact SQLite boundary of a blocked frontend launch and retries after the writer releases', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-host-lock-evidence-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({
      id: 'lock-evidence', root, repositoryRoot: root, rpcPort: 0, webPort: 0,
      machineId: 'lock-proof-machine', 
      controlToken: 'control-token',
    });
    environments.push(environment);
    const candidate = join(root, 'candidate');
    await mkdir(candidate);
    await writeFile(join(candidate, 'index.html'), '<html>lock proof</html>');
    const hash = await hashArtifactPath(candidate);
    const launch = () => fetch(`${environment.hostUrl}/__environment/launch`, {
      method: 'POST',
      headers: { authorization: 'Bearer control-token', 'content-type': 'application/json' },
      body: JSON.stringify({ entrypoint: 'frontend', target: 'frontend', applies: ['frontend'], path: candidate, hash, sha: 'lock-proof-release' }),
    });
    const writer = new Database(join(root, 'deployment.db'));
    writer.exec('BEGIN IMMEDIATE');
    const messages: string[] = [];
    const logging = spyOn(process.stderr, 'write').mockImplementation((message) => { messages.push(String(message)); return true; });
    try {
      const blocked = await launch();
      expect(blocked.status).toBe(409);
      expect(environmentLaunchResponseSchema.parse(await blocked.json()).status).toBe('failed');
      expect(environment.status().frontendHash).toBeNull();
      const events = messages.filter((message) => message.startsWith('{')).map((message) => JSON.parse(message));
      const sqlite = events.find((event) => event.event === 'deployment_sqlite_failure');
      expect(sqlite).toMatchObject({
        operation: 'journal.run.insert', releaseSha: 'lock-proof-release', target: 'frontend',
        error: { code: 'SQLITE_BUSY', errno: 5 },
      });
      expect(sqlite.deploymentId).toEqual(expect.any(String));
      expect(sqlite.databases).toContainEqual(expect.objectContaining({ path: join(root, 'deployment.db') }));
      expect(sqlite.error.stack).toContain('journal.ts');
      writer.exec('ROLLBACK');
      const retried = await launch();
      expect(environmentLaunchResponseSchema.parse(await retried.json())).toMatchObject({ status: 'applied', error: null });
      expect(retried.status).toBe(200);
      expect(await (await fetch(`${environment.hostUrl}/index.html`)).text()).toBe('<html>lock proof</html>');
    } finally {
      logging.mockRestore();
      if (writer.inTransaction) writer.exec('ROLLBACK');
      writer.close();
    }
  });

  it('starts the active generation again when it crashes, instead of proxying into nothing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-generation-crash-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({
      id: 'test-generation-crash', root, repositoryRoot: root, rpcPort: 0, webPort: 0,
      machineId: 'machine-a', controlToken: 'control-token',
    });
    environments.push(environment);
    const candidate = join(root, 'candidates', 'machine-crashes');
    await mkdir(candidate, { recursive: true });
    await writeFile(join(candidate, 'machine.js'), `
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
        if (new URL(request.url).pathname === '/crash') setTimeout(() => process.exit(1), 10);
        return Response.json({ pid: process.pid });
      } });
      console.log('GitSpace RPC ready at http://127.0.0.1:' + server.port + '/rpc');
    `);
    await nativeFixture(candidate);
    const hash = await hashArtifactPath(candidate);
    await environment.deploy({ artifacts: [{ entrypoint: 'machine-daemon', path: candidate, hash, dependsOn: [] }], releaseSha: 'crash-1', revision: 'crash-1', dirty: false });
    const rpc = `http://127.0.0.1:${environment.options.rpcPort}`;
    const first: { pid: number } = await (await fetch(`${rpc}/pid`)).json();
    await fetch(`${rpc}/crash`);

    let served: { pid: number } | null = null;
    for (let attempt = 0; attempt < 100 && !served; attempt += 1) {
      await Bun.sleep(100);
      const response = await fetch(`${rpc}/pid`).catch(() => null);
      if (response?.ok) served = await response.json();
    }
    expect(served?.pid).toBeNumber();
    expect(served?.pid).not.toBe(first.pid);
  });

  it('answers for a generation that ends during a call as the relay answers for a lost connection, never as a refusal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-generation-lost-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({
      id: 'test-generation-lost', root, repositoryRoot: root, rpcPort: 0, webPort: 0,
      machineId: 'machine-a', controlToken: 'control-token',
    });
    environments.push(environment);
    const candidate = join(root, 'candidates', 'machine-lost');
    await mkdir(candidate, { recursive: true });
    await writeFile(join(candidate, 'machine.js'), `
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
        if (new URL(request.url).pathname !== '/runtime/execute') return Response.json({});
        process.kill(process.pid, 'SIGKILL');
        return new Promise(() => {});
      } });
      console.log('GitSpace RPC ready at http://127.0.0.1:' + server.port + '/rpc');
    `);
    await nativeFixture(candidate);
    const hash = await hashArtifactPath(candidate);
    await environment.deploy({ artifacts: [{ entrypoint: 'machine-daemon', path: candidate, hash, dependsOn: [] }], releaseSha: 'lost-1', revision: 'lost-1', dirty: false });
    const call = () => fetch(`http://127.0.0.1:${environment.options.rpcPort}/runtime/execute`, { method: 'POST', body: '{}' });
    const lost = await call();
    expect(lost.status).toBe(502);
    expect(await lost.json()).toMatchObject({ error: { code: 'TUNNEL_TRANSPORT_FAILED' } });
    // Until it runs again, a call starts nothing.
    expect((await call()).status).toBe(503);
  });

  it('hands on a generation\'s compressed body as the encoded bytes it sent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-generation-gzip-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({
      id: 'test-generation-gzip', root, repositoryRoot: root, rpcPort: 0, webPort: 0,
      machineId: 'machine-a', controlToken: 'control-token',
    });
    environments.push(environment);
    const page = 'body{color:red}\n'.repeat(500);
    const candidate = join(root, 'candidates', 'machine-gzip');
    await mkdir(candidate, { recursive: true });
    await writeFile(join(candidate, 'machine.js'), `
      const gzipped = Bun.gzipSync(new TextEncoder().encode(${JSON.stringify(page)}));
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(new Blob([gzipped]).stream(), { headers: { 'content-encoding': 'gzip', 'content-type': 'text/css' } }) });
      console.log('GitSpace RPC ready at http://127.0.0.1:' + server.port + '/rpc');
    `);
    await nativeFixture(candidate);
    const hash = await hashArtifactPath(candidate);
    await environment.deploy({ artifacts: [{ entrypoint: 'machine-daemon', path: candidate, hash, dependsOn: [] }], releaseSha: 'gzip-1', revision: 'gzip-1', dirty: false });

    for (const url of [`http://127.0.0.1:${environment.options.rpcPort}/site.css`, `${environment.hostUrl}/rpc`]) {
      const response = await fetch(url, { headers: { 'accept-encoding': 'gzip' }, decompress: false });
      expect(response.headers.get('content-encoding')).toBe('gzip');
      expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await response.arrayBuffer())))).toBe(page);
    }
  });

  it('passes 3xx redirects from the active generation through without following them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gitspace-generation-redirect-'));
    roots.push(root);
    const environment = new ReplacementEnvironment({
      id: 'test-generation-redirect', root, repositoryRoot: root, rpcPort: 0, webPort: 0,
      machineId: 'machine-a', controlToken: 'control-token',
    });
    environments.push(environment);
    const candidate = join(root, 'candidates', 'machine-redirect');
    await mkdir(candidate, { recursive: true });
    await writeFile(join(candidate, 'machine.js'), `
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
        if (new URL(request.url).pathname === '/sso/callback/oidc') {
          return new Response(null, { status: 302, headers: { location: 'https://service.invalid/auth/callback?code=123' } });
        }
        return new Response('ok');
      } });
      console.log('GitSpace RPC ready at http://127.0.0.1:' + server.port + '/rpc');
    `);
    await nativeFixture(candidate);
    const hash = await hashArtifactPath(candidate);
    await environment.deploy({ artifacts: [{ entrypoint: 'machine-daemon', path: candidate, hash, dependsOn: [] }], releaseSha: 'redirect-1', revision: 'redirect-1', dirty: false });

    const response = await fetch(`http://127.0.0.1:${environment.options.rpcPort}/sso/callback/oidc?code=123`, { redirect: 'manual' });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://service.invalid/auth/callback?code=123');
  });
});
