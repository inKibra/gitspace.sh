import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { mkdir, readFile } from 'node:fs/promises';
import {
  executableManifestPath,
  parseExecutableArtifactManifest,
  validateExecutableArtifact,
} from '@gitspace/deployment/manifest';
import { readJson, settleInterruptedUpdate, useSelectionRuntime, verifyMachine } from './machine-update.js';
import type { MachineSelection } from './machine-update.js';

/** Distribution trust anchors are compiled into host.js, not downloaded runtime code. */
export async function startMachineHost(): Promise<void> {
  const environment = process.env;
  const root = environment.GITSPACE_ENVIRONMENT_ROOT;
  if (!root) throw new Error('GITSPACE_ENVIRONMENT_ROOT is required');
  await mkdir(root, { recursive: true });
  environment.GITSPACE_CONTROL_TOKEN ??= (await readJson<{ token: string }>(join(root, 'host-control.json')))?.token;
  const bundleRoot = environment.GITSPACE_BUNDLE_ROOT ?? import.meta.dir;
  environment.GITSPACE_BUNDLE_ROOT = bundleRoot;
  environment.GITSPACE_INITIAL_MACHINE_MANIFEST_HASH ??= process.env.GITSPACE_INITIAL_MACHINE_MANIFEST_HASH;
  const update = await settleInterruptedUpdate(root);
  if (update === 'running') return;
  if (update === 'interrupted') {
    const { candidate } = JSON.parse(await readFile(join(root, 'machine-update.json'), 'utf8')) as { candidate: MachineSelection };
    const updater = await import(join(candidate.path, 'machine-update.js'));
    await updater.runMachineUpdate();
    return;
  }
  let selection = await readJson<MachineSelection>(join(root, 'host-selection.json'));
  if (!selection) {
    const path = join(bundleRoot, 'machine');
    const manifestHash = environment.GITSPACE_INITIAL_MACHINE_MANIFEST_HASH;
    if (!manifestHash) throw new Error('Initial machine manifest trust anchor is required');
    const manifest = parseExecutableArtifactManifest(await readFile(executableManifestPath(path)), {
      target: 'machine',
      manifestHash,
    });
    await validateExecutableArtifact(path, { target: 'machine', hash: manifest.treeHash, manifestHash });
    selection = { version: 1, path, hash: manifest.treeHash, releaseSha: null };
  }
  await verifyMachine(selection);
  environment.GITSPACE_HOST_SELECTION = JSON.stringify(selection);
  if (selection.bun && realpathSync(selection.bun) !== realpathSync(process.execPath)) {
    // A generation selected on another Bun (a machine that moved to its release's Bun, started by a bootstrap on the
    // earlier one) runs there, as its runtime: this process stays its parent, passes on signals and ends with it.
    await useSelectionRuntime(selection, environment);
    const host = spawn(selection.bun, [join(selection.path, 'host-runtime.js')], { env: environment, stdio: 'inherit' });
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] satisfies NodeJS.Signals[]) process.on(signal, () => host.kill(signal));
    const exited = Promise.withResolvers<number>();
    host.once('error', exited.reject);
    host.once('exit', (code, signal) => exited.resolve(code ?? (signal === 'SIGTERM' ? 143 : 1)));
    process.exit(await exited.promise);
  }
  await import(join(selection.path, 'host-runtime.js'));
}
if (import.meta.main) await startMachineHost();
