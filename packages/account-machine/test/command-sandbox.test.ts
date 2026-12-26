import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandSandboxFeature, commandSandboxLabel, commandSandboxWarns, homeCopiesFeature, MACHINE_FEATURES, reportedCommandSandbox, reportedHomeCopies } from '@gitspace/protocol/deployment';
import { CommandSandbox, commandSandbox, configureCommandSandbox, measureCommandSandbox, sandboxLevel } from '@gitspace/supervisor';
import { applyCommandSandboxSetting, commandSandboxReport, hostCommandSandboxReport, reportedMachineFeatures, startCommandSandbox } from '../src/command-sandbox.js';
import { clonesFiles } from '../src/project-home-files.js';
import { startGitSpaceRpcHttpServer } from '../src/rpc-http-server.js';

const folders: string[] = [];
async function machine() {
  const environmentRoot = await mkdtemp(join(tmpdir(), 'gitspace-sandbox-setting-'));
  folders.push(environmentRoot);
  return { environmentRoot, workspaceOf: () => null, temporaryFolder: async () => environmentRoot, shared: [] };
}
afterEach(async () => {
  configureCommandSandbox(null);
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

test('a machine reports what it applies, to the relay, its health answer and the host that started it', async () => {
  const options = await machine();
  await startCommandSandbox(options);
  const level = sandboxLevel(await measureCommandSandbox(join(options.environmentRoot, 'sandbox')));
  expect(commandSandboxReport()).toBe(level);
  expect(hostCommandSandboxReport(options.environmentRoot)).toBe(level);
  // One with a sandbox says how it copies project homes, as the folders themselves answer; the host says the same.
  const copies = level === 'none' ? [] : [homeCopiesFeature(clonesFiles(options.environmentRoot, options.environmentRoot) ? 'instant' : 'full')];
  expect(reportedMachineFeatures()).toEqual([...MACHINE_FEATURES, commandSandboxFeature(level), ...copies]);
  expect(reportedMachineFeatures(level, options.environmentRoot)).toEqual(reportedMachineFeatures());
  expect(reportedHomeCopies(reportedMachineFeatures('off', options.environmentRoot))).toBeNull();
  const server = startGitSpaceRpcHttpServer({ handler: async () => new Response(null, { status: 404 }), port: 0, machineStatus: () => ({ machineRelease: null, commandSandbox: commandSandboxReport() }) });
  try {
    expect(await (await fetch(`${server.url}/health`)).json()).toMatchObject({ status: 'ok', machineRelease: null, commandSandbox: level });
  } finally { await server.stop(); }
});

test('the setting applies at once, stays for a start that can’t read the account, and is reported as off', async () => {
  const options = await machine();
  await startCommandSandbox(options);
  expect(await applyCommandSandboxSetting('on')).toBe(false);
  expect(await applyCommandSandboxSetting('off')).toBe(true);
  expect(commandSandbox()?.applies).toBe(false);
  expect(commandSandboxReport()).toBe('off');
  expect(hostCommandSandboxReport(options.environmentRoot)).toBe('off');
  configureCommandSandbox(null);
  await startCommandSandbox(options);
  expect(commandSandboxReport()).toBe('off');
});

test('a computer that can apply none says so, or refuses commands when it is set to', async () => {
  const options = await machine();
  const measured = { namespaces: false, landlock: 0, sockets: false, seatbelt: false };
  configureCommandSandbox(new CommandSandbox({ ...options, measured, setting: 'on' }));
  expect(commandSandboxReport()).toBe('none');
  configureCommandSandbox(new CommandSandbox({ ...options, measured, setting: 'required' }));
  expect(commandSandboxReport()).toBe('refused');
});

test('labels say what applies, and a release that only named a kernel feature applied nothing', () => {
  const label = (feature: string) => commandSandboxLabel(reportedCommandSandbox(['repositories', feature]));
  expect(['full', 'partial', 'none', 'off', 'refused'].map(value => label(`command-sandbox:${value}`))).toEqual(['Full', 'Partial', 'Not sandboxed', 'Off', 'Commands refused']);
  expect(['landlock-abi-7', 'seatbelt', 'unavailable'].map(value => label(`command-sandbox:${value}`))).toEqual(['Not sandboxed', 'Not sandboxed', 'Not sandboxed']);
  expect(commandSandboxLabel(reportedCommandSandbox(['repositories']))).toBe('Unknown');
  expect(['full', 'partial', 'refused'].some(value => commandSandboxWarns(reportedCommandSandbox([`command-sandbox:${value}`])))).toBe(false);
  expect(['none', 'off'].every(value => commandSandboxWarns(reportedCommandSandbox([`command-sandbox:${value}`])))).toBe(true);
});
