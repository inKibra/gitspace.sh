// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workspaceLiveKey } from '@gitspace/protocol/live-notice';
import { MAIL_NOT_SET_UP } from '@gitspace/protocol/mail-contract';
import { liveNotices } from '../live-notices.js';
import { AccountMailPage, ProjectContactsPage } from '../settings/mail-contacts.js';
import { MailSurface } from './MailSurface.js';

const mail = vi.hoisted(() => ({
  config: vi.fn(), contacts: { list: vi.fn() }, addresses: { list: vi.fn(), create: vi.fn() },
  messages: { list: vi.fn(), read: vi.fn() }, blocked: { list: vi.fn() },
}));
vi.mock('../rpc-client.js', () => ({ rpcClient: { mail } }));

const configured = (...inboundDomains: string[]) => ({ status: 'ok', value: { inboundDomain: inboundDomains[0] ?? null, inboundDomains, inboundEnabled: inboundDomains.length > 0, outboundEnabled: false, inboundAdapter: null, outboundProvider: null } });
const message = {
  id: 'msg_1', folder: 'inbox', addressId: 'a1', tag: null, from: 'noreply@dev.example.com', fromName: 'Example', to: 'oven@inbox.example.com', cc: [], subject: 'Your code', snippet: '',
  authSummary: 'DKIM pass for another domain', authDetail: null, receivedAt: '2026-12-25T10:00:00.000Z', readAt: null, attachments: [], extractedCodes: [], extractedLinks: [],
};

let container: HTMLDivElement;
let root: Root;
// happy-dom has no animations; the scroll area asks for them.
Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  mail.addresses.list.mockResolvedValue({ status: 'ok', value: { domain: 'inbox.example.com', addresses: [{ id: 'a1', address: 'oven@inbox.example.com', localPart: 'oven', label: 'primary', state: 'active', createdAt: '2026-12-25T10:00:00.000Z', closedAt: null }] } });
  mail.messages.list.mockResolvedValue({ status: 'ok', value: { messages: [message] } });
  mail.blocked.list.mockResolvedValue({ status: 'ok', value: { blocked: [] } });
  mail.contacts.list.mockResolvedValue({ status: 'ok', value: { account: [], project: [] } });
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

it('says once that mail is not set up, on all three pages, and asks for nothing more', async () => {
  mail.config.mockResolvedValue(configured());
  for (const page of [<MailSurface projectId="p" workspaceId="w" />, <AccountMailPage canEdit />, <ProjectContactsPage projectId="p" projectName="Crumb" canEdit />]) {
    await act(async () => root.render(page));
    expect(container.textContent?.split(MAIL_NOT_SET_UP)).toHaveLength(2);
    expect(container.querySelectorAll('button')).toHaveLength(0);
  }
  for (const call of [mail.contacts.list, mail.addresses.list, mail.messages.list, mail.blocked.list]) expect(call).not.toHaveBeenCalled();
});

it('reads the mailbox again when its workspace says it changed, and shows an email that can load nothing', async () => {
  mail.config.mockResolvedValue(configured('inbox.example.com'));
  mail.messages.read.mockResolvedValue({ status: 'ok', value: { message: { ...message, text: null, html: '<img src="https://tracker.example/pixel">', headers: {}, raw: null } } });
  await act(async () => root.render(<MailSurface projectId="p" workspaceId="w" />));
  expect(mail.addresses.list).toHaveBeenCalledTimes(1);
  await act(async () => liveNotices.receive({ ...workspaceLiveKey('w', 'mail', 'p'), version: 1 }));
  expect(mail.addresses.list).toHaveBeenCalledTimes(2);

  await act(async () => [...container.querySelectorAll('button')].find((entry) => entry.textContent?.includes('Your code'))?.click());
  const frame = container.querySelector('iframe');
  expect(frame?.getAttribute('sandbox')).toBe('');
  expect(frame?.getAttribute('srcdoc')).toMatch(/^<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:;/u);
  expect(container.querySelector('.text-emerald-600')).toBeNull();
});

it('offers a choice of mail domains where there are several, and makes the first address at once where there is one', async () => {
  mail.addresses.list.mockResolvedValue({ status: 'ok', value: { domain: 'inbox.example.com', addresses: [] } });
  mail.addresses.create.mockResolvedValue({ status: 'ok', value: { address: { address: 'oven@visitors.example' } } });
  const press = (label: string) => act(async () => [...document.querySelectorAll('button')].find((entry) => entry.textContent === label)?.click());
  mail.config.mockResolvedValue(configured('inbox.example.com', 'visitors.example'));
  await act(async () => root.render(<MailSurface projectId="p" workspaceId="w" />));
  await press('Create primary address');
  expect(mail.addresses.create).not.toHaveBeenCalled();
  const choice = document.querySelector('select');
  expect([...choice?.options ?? []].map(({ value }) => value)).toEqual(['inbox.example.com', 'visitors.example']);
  await act(async () => { if (choice) { choice.value = 'visitors.example'; choice.dispatchEvent(new Event('change', { bubbles: true })); } });
  await press('Mint address');
  expect(mail.addresses.create).toHaveBeenLastCalledWith({ projectId: 'p', workspaceId: 'w', domain: 'visitors.example' });
  await act(async () => root.render(<AccountMailPage canEdit />));
  expect(container.textContent).toContain('visitors.example');

  mail.config.mockResolvedValue(configured('inbox.example.com'));
  await act(async () => root.render(<MailSurface projectId="p" workspaceId="other" />));
  await press('Create primary address');
  expect(mail.addresses.create).toHaveBeenLastCalledWith({ projectId: 'p', workspaceId: 'other', label: 'primary' });
});
