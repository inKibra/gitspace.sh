import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { commandSandboxFeature, commandSandboxLabel, commandSandboxWarns, homeCopiesFeature, MACHINE_FEATURES, reportedCommandSandbox, reportedHomeCopies, reportedOutside } from '@gitspace/protocol/deployment';
import { checkoutGit, CommandSandbox, commandSandbox, configureCommandSandbox, measureCommandSandbox, sandboxLevel, type SandboxMeasurement } from '@gitspace/supervisor';
import { allInside, allowedCommandSandbox, applyCommandSandboxSetting, commandSandboxReport, hostCommandSandboxReport, reportedMachineFeatures, showOutside, sourcePrograms, startCommandSandbox, type MachineSandboxOptions } from '../src/command-sandbox.js';
import { clonesFiles } from '../src/project-home-files.js';
import { startGitSpaceRpcHttpServer } from '../src/rpc-http-server.js';

const folders: string[] = [];
async function machine(): Promise<MachineSandboxOptions> {
  const environmentRoot = await mkdtemp(join(tmpdir(), 'gitspace-sandbox-setting-'));
  folders.push(environmentRoot);
  return { environmentRoot, workspaceOf: () => null, checkoutRoots: () => [], temporaryFolder: async () => environmentRoot, shared: [] };
}
afterEach(async () => {
  configureCommandSandbox(null);
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});
/** As `BoundaryRenewal` does once nothing from before runs. */
const makeSure = async () => { const strength = commandSandbox()?.strength; if (strength) await allInside(strength); };
/** Where the sandbox is on until somebody chooses. */
const LINUX = { platform: 'linux' } as const;

test('a machine reports what it applies, to the relay, its health answer and the host that started it', async () => {
  const options = await machine();
  await startCommandSandbox(options, measureCommandSandbox, LINUX);
  const level = sandboxLevel(await measureCommandSandbox(join(options.environmentRoot, 'sandbox')));
  await makeSure();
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
  await startCommandSandbox(options, measureCommandSandbox, LINUX);
  expect(await applyCommandSandboxSetting('on')).toBe(false);
  expect(await applyCommandSandboxSetting('off')).toBe(true);
  expect(commandSandbox()?.applies).toBe(false);
  expect(commandSandboxReport()).toBe('off');
  expect(hostCommandSandboxReport(options.environmentRoot)).toBe('off');
  configureCommandSandbox(null);
  await startCommandSandbox(options, measureCommandSandbox, LINUX);
  expect(commandSandboxReport()).toBe('off');
  // Nobody's choice is on again.
  expect(await applyCommandSandboxSetting(undefined)).toBe(true);
  expect(commandSandbox()?.options.setting).toBe('on');
  await startCommandSandbox(options, measureCommandSandbox, LINUX);
  expect(commandSandbox()?.options.setting).toBe('on');
});

test('a Mac’s sandbox stays off, untried, until somebody turns it on, and is tried first', async () => {
  const options = await machine(), tried: string[][] = [];
  let held = true;
  const start = () => startCommandSandbox(options, async () => ({ namespaces: false, landlock: 0, sockets: false, seatbelt: true }), { platform: 'darwin', tryBoundary: async ({ programs }) => { tried.push([...programs]); return { results: [{ name: 'Can’t read another workspace’s checkout', held, detail: '' }] }; } });
  await start();
  // What an account answers for a machine nobody chose for.
  expect(await applyCommandSandboxSetting(undefined)).toBe(false);
  expect([commandSandboxReport(), hostCommandSandboxReport(options.environmentRoot), commandSandbox()?.workspace(options.environmentRoot), commandSandbox()?.strength, tried]).toEqual(['untried', 'untried', null, null, []]);
  expect(reportedMachineFeatures().at(-1)).toBe('command-sandbox:untried');
  // A chosen off is somebody's choice, and says so.
  expect(await applyCommandSandboxSetting('off')).toBe(true);
  expect(commandSandboxReport()).toBe('off');
  await start();
  expect([commandSandboxReport(), tried]).toEqual(['off', []]);
  // One that doesn't hold is never applied, nor counted as one the computer had.
  held = false;
  expect(await applyCommandSandboxSetting('on')).toBe(true);
  expect([commandSandboxReport(), commandSandbox()?.workspace(options.environmentRoot), tried.length]).toEqual(['none', null, 1]);
  await applyCommandSandboxSetting('off');
  held = true;
  await applyCommandSandboxSetting('on');
  await makeSure();
  expect([commandSandboxReport(), commandSandbox()?.strength?.level, tried.length]).toEqual(['restart', 'full', 2]);
  await start();
  expect([commandSandbox()?.options.setting, tried.length]).toEqual(['on', 3]);
});

test('a machine says what still runs outside until nothing does, and a start remembers that', async () => {
  const options = await machine(), full: SandboxMeasurement = { namespaces: true, landlock: 7, sockets: true, seatbelt: false };
  const start = () => startCommandSandbox(options, async () => full, LINUX);
  const told = () => { const features = reportedMachineFeatures(hostCommandSandboxReport(options.environmentRoot), options.environmentRoot); return [reportedCommandSandbox(features), reportedOutside(features)]; };
  await start();
  expect(told()).toEqual(['earlier', []]);
  expect(await showOutside([{ workspaceId: 'storefront', programs: 2 }, { workspaceId: 'x'.repeat(80), programs: 1 }], ['riverbend-bakery'])).toBe(true);
  // One whose name is too long to report is counted all the same.
  expect(told()).toEqual(['earlier', [{ workspaceId: 'storefront', programs: 2 }, { workspaceId: '?', programs: 1 }]]);
  expect(await showOutside([{ workspaceId: 'storefront', programs: 2 }], [])).toBe(true);
  expect(await showOutside([{ workspaceId: 'storefront', programs: 2 }], [])).toBe(false);
  expect(told()).toEqual(['earlier', [{ workspaceId: 'storefront', programs: 2 }]]);
  await start();
  expect(told()).toEqual(['earlier', [{ workspaceId: 'storefront', programs: 2 }]]);
  await makeSure();
  expect(told()).toEqual(['full', []]);
  await start();
  expect(told()).toEqual(['full', []]);
  // Whatever starts while it is off is outside when it is on again, after a start too. What goes unnoticed ends with the
  // computer's next restart.
  await applyCommandSandboxSetting('off');
  await applyCommandSandboxSetting('on');
  await start();
  expect(told()).toEqual(['earlier', []]);
  await makeSure();
  await start();
  expect(told()).toEqual(['restart', []]);
  await writeFile(join(options.environmentRoot, 'command-sandbox-bare'), 'an earlier start of the computer');
  await start();
  expect(told()).toEqual(['full', []]);
});

test('a machine says Full only once the computer restarted since a release without a sandbox ran', async () => {
  const options = await machine(), former = join(options.environmentRoot, 'github-credentials');
  const run = async () => {
    await startCommandSandbox(options, async () => ({ namespaces: true, landlock: 7, sockets: true, seatbelt: false }), LINUX);
    const first = commandSandboxReport();
    await makeSure();
    return [first, hostCommandSandboxReport(options.environmentRoot)];
  };
  // Such a release makes this folder at every start.
  await mkdir(former);
  expect(await run()).toEqual(['earlier', 'restart']);
  expect(await run()).toEqual(['restart', 'restart']);
  await writeFile(join(options.environmentRoot, 'command-sandbox-bare'), 'an earlier start of the computer');
  expect(await run()).toEqual(['full', 'full']);
  // It ran again: a release that was not kept, or went back.
  await mkdir(former);
  expect(await run()).toEqual(['earlier', 'restart']);
  // One with a sandbox that kept no such record.
  await rm(join(options.environmentRoot, 'command-sandbox-bare'));
  expect(await run()).toEqual(['earlier', 'restart']);
});

test('a computer that can apply none says so, and one set to require the whole sandbox refuses commands without it', async () => {
  const options = await machine();
  const measured = { namespaces: false, landlock: 0, sockets: false, seatbelt: false }, partial = { ...measured, landlock: 4, sockets: true };
  configureCommandSandbox(new CommandSandbox({ ...options, measured, setting: 'on' }));
  expect(commandSandboxReport()).toBe('none');
  for (const [level, text] of [[measured, 'applies none'], [partial, 'applies only part of it']] as const) {
    configureCommandSandbox(new CommandSandbox({ ...options, measured: level, setting: 'required' }));
    expect([commandSandboxReport(), commandSandbox()?.applies]).toEqual(['refused', false]);
    expect(() => commandSandbox()?.workspace(options.environmentRoot)).toThrow(text);
  }
});

test('a machine run from a source checkout shares its programs, not what lies beside them', async () => {
  const { environmentRoot: root } = await machine();
  const logins = ['.env', 'packages/menu/.dev.vars', 'packages/.env'], programs = ['packages/menu/src/index.ts', 'packages/menu/package.json', 'node_modules/oven/index.js'];
  for (const path of [...logins, ...programs]) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), ''); }
  const shared = await sourcePrograms(root);
  const reads = (path: string) => shared.some(entry => join(root, path) === entry || join(root, path).startsWith(`${entry}/`));
  expect([logins.filter(reads), programs.filter(reads)]).toEqual([[], programs]);
});

test('a computer that keeps part of the sandbox from GitSpace says so, and applies the whole once it is allowed', async () => {
  const options = await machine();
  const partial: SandboxMeasurement = { namespaces: false, landlock: 4, sockets: true, seatbelt: false, restricted: true };
  await startCommandSandbox(options, async () => partial, LINUX);
  await makeSure();
  expect([commandSandboxReport(), hostCommandSandboxReport(options.environmentRoot)]).toEqual(['restricted', 'restricted']);
  expect(reportedHomeCopies(reportedMachineFeatures())).not.toBeNull();
  expect(await allowedCommandSandbox(async () => partial)).toBe(false);
  await applyCommandSandboxSetting('required');
  expect(await allowedCommandSandbox(async () => ({ namespaces: true, landlock: 4, sockets: true, seatbelt: false }))).toBe(true);
  // What ran in part of it is not in the whole.
  expect(commandSandboxReport()).toBe('earlier');
  await makeSure();
  expect([commandSandboxReport(), commandSandbox()?.options.setting]).toEqual(['full', 'required']);
  // Nothing more to look for.
  expect(await allowedCommandSandbox(async () => { throw new Error('measured again'); })).toBe(false);
});

test('a computer that could sandbox commands before, or could from elsewhere, runs none without', async () => {
  const none = { namespaces: false, landlock: 0, sockets: false, seatbelt: false };
  const start = (options: MachineSandboxOptions, measured: SandboxMeasurement) => startCommandSandbox(options, async () => measured, LINUX);
  // One that never could runs them as before.
  const never = await machine();
  await start(never, none);
  await start(never, none);
  expect([commandSandboxReport(), commandSandbox()?.workspace(never.environmentRoot)]).toEqual(['none', null]);
  const before = await machine();
  await start(before, { ...none, namespaces: true, landlock: 7, sockets: true });
  expect(commandSandbox()?.level).toBe('full');
  await start(before, none);
  expect([commandSandboxReport(), hostCommandSandboxReport(before.environmentRoot)]).toEqual(['lost', 'lost']);
  expect(() => commandSandbox()?.workspace(before.environmentRoot)).toThrow('restart GitSpace from an ordinary terminal');
  await expect(checkoutGit(before.environmentRoot, ['status'])).rejects.toThrow('the command did not run');
  // A person's choice to do without one stands.
  await applyCommandSandboxSetting('off');
  expect([commandSandboxReport(), commandSandbox()?.workspace(before.environmentRoot)]).toEqual(['off', null]);
  // Something that watches this process already, as another sandbox does.
  await start(await machine(), { ...none, namespaces: true, landlock: 7, watched: true });
  expect(commandSandboxReport()).toBe('lost');
  expect(() => commandSandbox()?.workspace('/')).toThrow('started from inside another sandbox');
});

test('labels say what applies, and a release that only named a kernel feature applied nothing', () => {
  const label = (feature: string) => commandSandboxLabel(reportedCommandSandbox(['repositories', feature]));
  expect(['full', 'partial', 'restricted', 'none', 'off', 'untried', 'refused', 'lost'].map(value => label(`command-sandbox:${value}`))).toEqual(['Full', 'Partial', 'Partial', 'Not sandboxed', 'Off', 'Off', 'Commands refused', 'Commands stopped']);
  expect(['landlock-abi-7', 'seatbelt', 'unavailable'].map(value => label(`command-sandbox:${value}`))).toEqual(['Not sandboxed', 'Not sandboxed', 'Not sandboxed']);
  expect(commandSandboxLabel(reportedCommandSandbox(['repositories']))).toBe('Unknown');
  expect(['full', 'partial', 'restricted', 'refused', 'untried'].some(value => commandSandboxWarns(reportedCommandSandbox([`command-sandbox:${value}`])))).toBe(false);
  expect(['none', 'off'].every(value => commandSandboxWarns(reportedCommandSandbox([`command-sandbox:${value}`])))).toBe(true);
  // Where any project's work can run, part of it is not enough, nor is a Mac's that nobody turned on.
  expect((['full', 'partial', 'restricted', 'untried'] as const).map(value => [commandSandboxLabel(value, true), commandSandboxWarns(value, true)])).toEqual([['Full', false], ['Not enough for several projects', true], ['Not enough for several projects', true], ['Off', true]]);
  // Whatever the sandbox keeps in, a program outside it doesn't.
  expect([commandSandboxLabel('earlier'), commandSandboxWarns('earlier')]).toEqual(['Not everything is inside yet', true]);
});
