// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import { CreateProjectDialog, type CreateProjectInput } from './GitSpaceShell.js';

const rpc = vi.hoisted(() => ({ remoteAccess: vi.fn<(input: { url: string }) => Promise<unknown>>(), installStart: vi.fn<() => Promise<unknown>>() }));
vi.mock('./rpc-client.js', () => ({ rpcClient: { github: { remoteAccess: rpc.remoteAccess, install: { start: rpc.installStart } } } }));

let root: Root;
let container: HTMLDivElement;
let onSubmit: Mock<(input: CreateProjectInput) => Promise<void>>;
let animationDescriptor: PropertyDescriptor | undefined;
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  rpc.remoteAccess.mockReset();
  rpc.installStart.mockReset();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  onSubmit = vi.fn(async () => undefined);
  await act(() => root.render(<CreateProjectDialog open onOpenChange={vi.fn()} onSubmit={onSubmit} pending={false} error={null} />));
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
  vi.unstubAllGlobals();
});

const inputs = () => document.body.querySelectorAll<HTMLInputElement>('#create-project-form input');
async function type(index: number, value: string) {
  const input = inputs()[index];
  if (!input) throw new Error(`Missing input ${index}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  await act(() => input.dispatchEvent(new Event('input', { bubbles: true })));
}
const button = (text: string) => [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.textContent === text) ?? null;
async function press(text: string) {
  const target = button(text);
  if (!target) throw new Error(`Missing button: ${text}`);
  await act(async () => { target.click(); });
}
const panel = () => document.body.querySelector('[aria-label="Repository access"]')?.textContent ?? '';

it('checks a public GitHub repository, fills its default branch, and creates the project', async () => {
  rpc.remoteAccess.mockResolvedValue({ status: 'ok', value: { url: 'https://github.com/example/public.git', defaultBranch: 'trunk', access: { state: 'ready' } } });
  await type(0, 'Public');
  await type(1, 'example/public');
  expect(button('Create project')).toBeNull();
  await press('Check repository');
  expect(rpc.remoteAccess).toHaveBeenCalledWith({ url: 'example/public' });
  expect(panel()).toContain('GitSpace Cloud');
  expect(inputs()[2]?.value).toBe('trunk');
  await press('Create project');
  expect(onSubmit).toHaveBeenCalledWith({ name: 'Public', baseBranch: 'trunk', repositoryUrl: 'https://github.com/example/public.git' });
});

const privateUrl = 'git@github.com:example/private.git';
const blocked = { url: privateUrl, defaultBranch: null, access: { state: 'needs-app', repository: 'example/private', organization: 'example', appName: 'GitSpace tenant', bridge: null, branches: [], awaitsCopy: false } };
async function checkPrivate() {
  rpc.remoteAccess.mockResolvedValue({ status: 'ok', value: blocked });
  await type(0, 'Private');
  await type(1, privateUrl);
  await press('Check repository');
  expect(panel()).toContain('Not connected');
  await type(2, 'release');
  expect(button('Create project')?.disabled).toBe(true);
}

it('holds a private GitHub repository without the App until Check again finds the App covers it', async () => {
  rpc.installStart.mockResolvedValue({ status: 'ok', value: { url: 'https://github.com/apps/gitspace-tenant/installations/new?state=s' } });
  const opened = vi.fn();
  vi.stubGlobal('open', opened);
  await checkPrivate();
  await press('Install on example');
  expect(rpc.installStart).toHaveBeenCalledWith({});
  expect(opened).toHaveBeenCalledWith('https://github.com/apps/gitspace-tenant/installations/new?state=s', '_blank', 'noopener,noreferrer');
  await press('Create project');
  expect(onSubmit).not.toHaveBeenCalled();

  await press('Check again');
  expect(button('Create project')?.disabled).toBe(true);
  rpc.remoteAccess.mockResolvedValue({ status: 'ok', value: { url: privateUrl, defaultBranch: 'main', access: { state: 'ready' } } });
  await press('Check again');
  expect(panel()).toContain('GitSpace Cloud');
  await press('Create project');
  expect(onSubmit).toHaveBeenCalledWith({ name: 'Private', baseBranch: 'release', repositoryUrl: privateUrl });
});

it('creates a private GitHub repository without the App once a machine is chosen instead', async () => {
  await checkPrivate();
  await press('Use one of my machines instead');
  expect(panel()).toContain('Needs a machine');
  await press('Create project');
  expect(onSubmit).toHaveBeenCalledWith({ name: 'Private', baseBranch: 'release', repositoryUrl: privateUrl });
});

it('shows the machine path for an SSH origin off GitHub and asks for its base branch', async () => {
  const url = 'git@git.example.org:acme/vault.git';
  rpc.remoteAccess.mockResolvedValue({ status: 'ok', value: { url, defaultBranch: null, access: { state: 'needs-machine', origin: url, bridge: null, branches: [], awaitsCopy: false } } });
  await type(0, 'Vault');
  await type(1, url);
  await press('Check repository');
  expect(panel()).toContain('Needs a machine');
  expect(panel()).toContain('only through one of your machines');
  expect(button('Create project')?.disabled).toBe(true);
  await type(2, 'develop');
  await press('Create project');
  expect(onSubmit).toHaveBeenCalledWith({ name: 'Vault', baseBranch: 'develop', repositoryUrl: url });
});

it('creates a new empty repository without a check', async () => {
  await type(0, 'Scratch');
  await press('Create project');
  expect(rpc.remoteAccess).not.toHaveBeenCalled();
  expect(onSubmit).toHaveBeenCalledWith({ name: 'Scratch', baseBranch: null, repositoryUrl: null });
});

it('connects more repositories the cloud reads, each in its own folder, and refuses one it cannot read', async () => {
  const reach: Record<string, unknown> = {
    'meadowlark/api': { url: 'https://github.com/meadowlark/api.git', defaultBranch: 'main', access: { state: 'ready' } },
    'meadowlark/ledger': { url: 'https://github.com/meadowlark/ledger.git', defaultBranch: null, access: { state: 'needs-app', repository: 'meadowlark/ledger', organization: 'meadowlark', appName: 'GitSpace tenant', bridge: null, branches: [], awaitsCopy: false } },
    'riverbend/api': { url: 'https://github.com/riverbend/api.git', defaultBranch: 'trunk', access: { state: 'ready' } },
  };
  rpc.remoteAccess.mockImplementation(async ({ url }) => ({ status: 'ok', value: reach[url] }));
  await type(0, 'Meadowlark');
  await type(1, 'meadowlark/api');
  await press('Check repository');
  const section = () => document.body.querySelector('[aria-label="More repositories"]')?.textContent ?? '';
  await type(3, 'meadowlark/ledger');
  await press('Connect');
  expect(section()).toContain("GitSpace Cloud can't read https://github.com/meadowlark/ledger.git");
  await type(3, 'riverbend/api');
  await press('Connect');
  // Two repositories named api: the second's folder is api-2.
  expect(section()).toContain('api/ · https://github.com/meadowlark/api.git · first');
  expect(section()).toContain('api-2/ · https://github.com/riverbend/api.git · trunk');
  await press('Create project');
  expect(onSubmit).toHaveBeenCalledWith({ name: 'Meadowlark', baseBranch: 'main', repositoryUrl: 'https://github.com/meadowlark/api.git', extraRepositoryUrls: ['https://github.com/riverbend/api.git'] });
});
