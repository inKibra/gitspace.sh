import { expect, test } from 'bun:test';
import { commandSandboxFeature, commandSandboxLabel, MACHINE_FEATURES, reportedCommandSandbox } from '@gitspace/protocol/deployment';
import { commandSandbox, landlockAbi, reportedMachineFeatures } from '../src/command-sandbox.js';
import { startGitSpaceRpcHttpServer } from '../src/rpc-http-server.js';

/** Whether this kernel runs Landlock, read without the probe under test: from the security modules it booted with
 * (`/sys/kernel/security/lsm`), else from its build configuration (`/proc/config.gz`) and its boot's `lsm=` list. */
async function kernelHasLandlock(): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  const modules = await Bun.file('/sys/kernel/security/lsm').text().catch(() => null);
  if (modules !== null) return modules.split(',').includes('landlock');
  const config = await Bun.file('/proc/config.gz').bytes().then(bytes => new TextDecoder().decode(Bun.gunzipSync(bytes))).catch(() => null);
  if (config === null || !/^CONFIG_SECURITY_LANDLOCK=y$/mu.test(config)) return false;
  const boot = /(?:^|\s)lsm=(\S+)/u.exec(await Bun.file('/proc/cmdline').text().catch(() => ''))?.[1];
  const enabled = boot ?? /^CONFIG_LSM="([^"]*)"$/mu.exec(config)?.[1] ?? '';
  return enabled.split(',').includes('landlock');
}

test('on Linux with Landlock the probe answers the kernel\'s ABI version, and the machine reports it', async () => {
  if (!await kernelHasLandlock()) {
    console.warn(`SKIPPED: this kernel (${process.platform}) runs no Landlock, so the probe's ABI version can't be checked here`);
    expect(landlockAbi()).toBeNull();
    return;
  }
  const abi = landlockAbi();
  if (abi === null) throw new Error('The kernel runs Landlock but the probe answered no ABI version');
  expect(abi).toBeGreaterThanOrEqual(1);
  expect(commandSandbox()).toBe(`landlock-abi-${abi}`);
});

test('the machine reports its command sandbox after its build\'s features, and in /health', async () => {
  const sandbox = commandSandbox();
  const features = reportedMachineFeatures();
  expect(features).toEqual([...MACHINE_FEATURES, commandSandboxFeature(sandbox)]);
  expect(reportedCommandSandbox(features)).toBe(sandbox);
  expect(commandSandboxLabel(reportedCommandSandbox(features))).not.toBe('unknown');
  expect(reportedCommandSandbox([...MACHINE_FEATURES])).toBeNull();
  const server = startGitSpaceRpcHttpServer({ handler: async () => new Response(null, { status: 404 }), port: 0, machineStatus: () => ({ machineRelease: null, commandSandbox: commandSandbox() }) });
  try {
    expect(await (await fetch(`${server.url}/health`)).json()).toMatchObject({ status: 'ok', machineRelease: null, commandSandbox: sandbox });
  } finally { await server.stop(); }
});
