// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { JoinRequest } from '@gitspace/protocol/people-contract';
import { JoinAdmissions } from './JoinAdmissions.js';

const helpers = vi.hoisted(() => ({ waiting: vi.fn(), admit: vi.fn(), sign: vi.fn(), role: { accountRole: 'owner' }, changes: { count: 0 } }));
vi.mock('./rpc-client.js', () => ({ rpcClient: { team: { join: { waiting: helpers.waiting, admit: helpers.admit } } } }));
vi.mock('./passkeys.js', () => ({ signJoinAdmission: helpers.sign }));
vi.mock('./live-notices.js', () => ({ useLiveChanges: () => helpers.changes.count }));
vi.mock('./SynchronizationProvider.js', () => ({ useViewer: () => ({ principalId: 'maya', ...helpers.role }) }));

const asks = (login: string): JoinRequest => ({ requestId: `r-${login}`, githubId: 1, login, name: login, organization: 'crumbco', since: '2026-11-01T00:00:00.000Z', passkey: { credentialId: `c-${login}`, publicKey: 'k', algorithm: -7, backupEligible: true, transports: [] } });
const ok = <T,>(value: T) => ({ status: 'ok', value });

let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  for (const mock of [helpers.waiting, helpers.admit, helpers.sign]) mock.mockReset();
  helpers.role.accountRole = 'owner';
  helpers.changes.count = 0;
  helpers.waiting.mockResolvedValue(ok({ open: true, requests: [] }));
  helpers.admit.mockImplementation(async ({ requestId }: { requestId: string }) => ok({ requestId, status: 'in' }));
  helpers.sign.mockImplementation(async (asked: JoinRequest) => `signed ${asked.login}`);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  root = createRoot(document.createElement('div'));
});
afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const render = async () => { await act(async () => root.render(<JoinAdmissions />)); await act(async () => { await vi.advanceTimersByTimeAsync(0); }); };

it('signs for everybody who waits as GitSpace opens, and for whoever asks while it is open', async () => {
  helpers.waiting.mockResolvedValueOnce(ok({ open: true, requests: [asks('theolind'), asks('minasato')] }));
  await render();
  expect(helpers.admit.mock.calls.map(([input]) => input)).toEqual([{ requestId: 'r-theolind', admission: 'signed theolind' }, { requestId: 'r-minasato', admission: 'signed minasato' }]);
  helpers.waiting.mockResolvedValueOnce(ok({ open: true, requests: [asks('samode')] }));
  helpers.changes.count = 1;
  await render();
  expect(helpers.admit).toHaveBeenLastCalledWith({ requestId: 'r-samode', admission: 'signed samode' });
});

it('signs nothing for a Member, or while joining is off', async () => {
  helpers.waiting.mockResolvedValue(ok({ open: false, requests: [asks('theolind')] }));
  await render();
  expect(helpers.waiting).toHaveBeenCalledOnce();
  helpers.role.accountRole = 'member';
  helpers.changes.count = 1;
  await render();
  expect(helpers.waiting).toHaveBeenCalledOnce();
  expect(helpers.sign).not.toHaveBeenCalled();
});

it('tries again a minute later for somebody who could not be let in', async () => {
  helpers.waiting.mockResolvedValue(ok({ open: true, requests: [asks('theolind')] }));
  helpers.admit.mockResolvedValueOnce({ status: 'error', error: new Error('GitHub did not answer') });
  await render();
  expect(helpers.admit).toHaveBeenCalledOnce();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(helpers.admit).toHaveBeenCalledTimes(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000); });
  expect(helpers.admit).toHaveBeenCalledTimes(2);
});
