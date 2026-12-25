// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ServiceSharesViewSchema, type ServiceShareView } from '@gitspace/protocol/service-access';
import { ServiceShareControls } from './ServiceShareControls.js';

const rpc = vi.hoisted(() => ({ serviceShares: vi.fn(), createServiceShare: vi.fn(), revokeServiceShare: vi.fn() }));
vi.mock('./rpc-client.js', () => ({ rpcClient: { environment: rpc } }));

const HOST = 'web--workspace--test-srv.gssh.dev';
const REFUSED = 'Your project role in Crumb (Engineer) can\'t share a running service outside the team. An Owner or Admin gives a role “Share a running service outside the team” in Settings › People & roles.';
const share = (id: string, createdByName: string, revocable: boolean): ServiceShareView => ({
  id, hostname: HOST, mode: 'link', createdAt: '2026-12-25T10:00:00.000Z', createdBy: `p-${createdByName}`, createdByName, revocable,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(), revokedAt: null, repositories: [], label: id, shareUrl: null,
});
const view = (refusals: { public: string | null; link: string | null; github: string | null }, shares: ServiceShareView[] = []) =>
  ({ status: 'ok', value: ServiceSharesViewSchema.parse({ hostname: HOST, url: `https://${HOST}`, repositories: ['acme/crumb'], shares, refusals }) });

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); container = document.createElement('div'); document.body.append(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

const button = (label: string) => [...document.body.querySelectorAll('button')].find((entry) => entry.textContent === label);
async function openDialog(): Promise<void> {
  await act(async () => root.render(<ServiceShareControls spaceId="workspace" url={`https://${HOST}`} />));
  await act(async () => (button('Share') ?? button('Manage sharing'))?.click());
}
const option = (mode: string) => document.body.querySelector<HTMLInputElement>(`input[name="share-mode"][value="${mode}"]`);

it('says who may give the permission where a kind of share is refused, and starts on the kind this person may make', async () => {
  rpc.serviceShares.mockResolvedValue(view({ public: REFUSED, link: REFUSED, github: null }));
  await openDialog();
  expect([option('public')?.disabled, option('link')?.disabled, option('github')?.disabled]).toEqual([true, true, false]);
  expect(option('github')?.checked).toBe(true);
  expect(option('public')?.closest('label')?.textContent).toContain(REFUSED);
  rpc.createServiceShare.mockResolvedValue({ status: 'ok', value: { share: { ...share('new', 'Rina', true), mode: 'github' }, view: view({ public: REFUSED, link: REFUSED, github: null }).value } });
  await act(async () => button('Enable GitHub sign-in')?.click());
  expect(rpc.createServiceShare).toHaveBeenCalledWith({ spaceId: 'workspace', hostname: HOST, mode: 'github', ttlSeconds: null });
});

it('offers no share to someone who may make none', async () => {
  rpc.serviceShares.mockResolvedValue(view({ public: REFUSED, link: REFUSED, github: REFUSED }));
  await openDialog();
  expect(button('Enable public lease')?.disabled).toBe(true);
});

it('lists every share with who made it, and Revoke only on those this person may end', async () => {
  rpc.serviceShares.mockResolvedValue(view({ public: REFUSED, link: REFUSED, github: null }, [share('mine', 'Rina', true), share('theirs', 'Theo', false)]));
  await openDialog();
  const rows = [...document.body.querySelectorAll('[aria-label="Active shares"] li')];
  expect(rows.map((row) => [/by (\w+)/u.exec(row.textContent ?? '')?.[1], row.querySelector('button') !== null])).toEqual([['Rina', true], ['Theo', false]]);
});
