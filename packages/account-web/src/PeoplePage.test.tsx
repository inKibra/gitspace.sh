// @vitest-environment happy-dom
import type { PersonConnections, PersonPresence, PersonView } from '@gitspace/protocol/rpc-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { noticeTitle, PeoplePage, PersonPage, type PersonPageProps } from './PeoplePage.js';

let root: Root;
let container: HTMLDivElement;
let animationDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  animationDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations');
  if (!animationDescriptor) Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, value: () => [] });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  if (!animationDescriptor) Reflect.deleteProperty(Element.prototype, 'getAnimations');
});

const NOW = Date.parse('2026-11-30T12:00:00Z');
const person = (principalId: string, displayName: string, accountRole: PersonView['accountRole']): PersonView => ({
  principalId, kind: 'person', displayName, email: `${displayName.toLowerCase()}@studio.crumbco.example`, accountRole, status: 'active', createdAt: '2026-11-01T00:00:00Z', passkeys: 1, lastPasskeyUse: '2026-11-30T10:00:00Z', bot: null,
});
const owner = person('p-owner', 'Odile', 'owner');
const admin = person('p-admin', 'Ada', 'admin');
const member = person('p-member', 'Lin', 'member');
const place = () => 'Review in Crumb';
const seen = (principalId: string, entry: Partial<PersonPresence> = {}): PersonPresence => ({ principalId, online: true, limited: false, since: '2026-11-30T11:30:00Z', where: { projectId: 'crumb', workspaceId: 'review' }, lastSeen: '2026-11-30T11:30:00Z', ...entry });

it('opens only the viewer\'s own page for a Member, and says when presence is limited to online or offline', async () => {
  const onOpen = vi.fn<(principalId: string) => void>();
  await act(() => root.render(<PeoplePage viewer={{ principalId: member.principalId, accountRole: 'member' }} people={[owner, admin, member]} place={place} error={null} now={NOW} onOpen={onOpen} onConfigure={() => {}}
    presence={[seen(member.principalId), seen(admin.principalId, { limited: true, since: null, where: null, lastSeen: null }), seen(owner.principalId, { online: false, since: null, where: null })]} />));
  const card = (id: string) => container.querySelector<HTMLElement>(`[data-people-card="${id}"]`)!;
  expect(card(member.principalId).tagName).toBe('BUTTON');
  expect(card(admin.principalId).tagName).toBe('DIV');
  expect(card(admin.principalId).title).toBe('Only Owners and Admins open someone else’s page');
  expect(card(member.principalId).textContent).toContain('Online · in Review in Crumb · since 30m ago');
  expect(card(admin.principalId).textContent).toContain('Online · you share no project, so only online or offline shows');
  expect(card(owner.principalId).textContent).toContain('Offline · last connected 30m ago');
  expect(container.textContent).toContain('2 of 3 online: Ada, Lin');
  await act(() => card(member.principalId).click());
  expect(onOpen).toHaveBeenCalledWith(member.principalId);
});

it('lists bots apart from people, with their handle and sponsor, never counting them online', async () => {
  const bot: PersonView = { ...person('b-release', 'Release bot', 'member'), kind: 'bot', email: null, passkeys: 0, lastPasskeyUse: null, bot: { handle: 'release-bot', description: 'Cuts releases', sponsor: { principalId: admin.principalId, name: 'Ada' }, blocked: null } };
  await act(() => root.render(<PeoplePage viewer={{ principalId: admin.principalId, accountRole: 'admin' }} people={[owner, admin, bot]} place={place} error={null} now={NOW} onOpen={() => {}} onConfigure={() => {}} presence={[seen(admin.principalId)]} />));
  expect(container.querySelector('[data-people-card="b-release"]')).toBeNull();
  expect(container.querySelector('[data-bot-card="b-release"]')?.textContent).toBe('RBRelease botrelease-botBotSponsored by youCuts releases');
  expect(container.textContent).toContain('1 of 2 online: Ada');
});

const connections: PersonConnections = {
  devices: [{ deviceId: 'device-laptop', kind: 'browser', label: 'Laptop', boundAt: '2026-11-20T00:00:00Z', lastUsed: '2026-11-30T11:00:00Z', current: false }, { deviceId: 'device-here', kind: 'browser', label: 'Studio Chrome', boundAt: '2026-11-21T00:00:00Z', lastUsed: null, current: true }],
  passkeys: [{ credentialId: 'yubikey', label: 'YubiKey', createdAt: '2026-11-20T00:00:00Z', lastUsedAt: null }],
  mcpClients: [
    { connectionId: 'desk', label: 'Desk CLI', capabilities: ['rpc.read'], projectIds: ['crumb', 'ledger'], createdAt: '2026-11-20T00:00:00Z', expiresAt: null, oauth: false },
    { connectionId: 'agent', label: 'Agent', capabilities: ['rpc.read', 'rpc.write'], projectIds: null, createdAt: '2026-11-20T00:00:00Z', expiresAt: null, oauth: true },
  ],
  pluginSignIns: [{ connectionId: 'orchard', label: 'Orchard', via: 'oauth', status: 'ready' }],
};
const page = (props: Partial<PersonPageProps>): PersonPageProps => ({
  viewer: { principalId: admin.principalId, accountRole: 'admin' }, person: member, projects: [{ projectId: 'crumb', project: 'Crumb', role: 'Engineer' }], presence: seen(member.principalId), connections, notices: null,
  place, error: null, now: NOW, onBack: () => {}, onConfigure: () => {}, onRevoke: () => {}, ...props,
});
const revoke = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="Revoke ${label}"]`)!;

it('lets an Admin revoke each thing a Member connected, but never the browser asking', async () => {
  const onRevoke = vi.fn<PersonPageProps['onRevoke']>();
  await act(() => root.render(<PersonPage {...page({ onRevoke })} />));
  expect(container.textContent).toContain('Engineer in Crumb');
  for (const label of ['Laptop', 'YubiKey', 'Desk CLI', 'Orchard']) expect(revoke(label).disabled, label).toBe(false);
  expect(revoke('Studio Chrome').disabled).toBe(true);
  expect(revoke('Studio Chrome').closest('[data-refused]')?.getAttribute('data-refused')).toBe('This is the browser you’re using: sign out here instead');
  await act(() => revoke('YubiKey').click());
  expect(onRevoke).toHaveBeenCalledWith({ kind: 'passkey', id: 'yubikey', label: 'YubiKey' });
});

it('shows each MCP client\'s slice: the projects the viewer sees by name, the rest counted, or the whole team', async () => {
  await act(() => root.render(<PersonPage {...page({})} />));
  expect(container.textContent).toContain('Token · Crumb, 1 other project · rpc.read');
  expect(container.textContent).toContain('Signed in with OAuth · Whole team · rpc.read, rpc.write');
});

it('shows an Admin an Owner\'s connections with every Revoke refused, and a person their own notices', async () => {
  await act(() => root.render(<PersonPage {...page({ person: owner })} />));
  expect(revoke('Laptop').closest('[data-refused]')?.getAttribute('data-refused')).toBe('Your team role (Admin) can\'t change Owners');
  expect(container.textContent).toContain('only an Owner revokes it');
  expect(container.textContent).not.toContain('Notices');
  await act(() => root.render(<PersonPage {...page({ viewer: { principalId: member.principalId, accountRole: 'member' }, notices: [{ id: 1, at: '2026-11-30T11:00:00Z', actor: 'Ada', kind: 'credential.revoked', credential: { kind: 'device', label: 'Laptop' } }] })} />));
  expect(container.textContent).toContain('Ada revoked your device Laptop');
  expect(revoke('Laptop').disabled).toBe(false);
});

it('says who made a sign-in link and for whom, to the Owners and to the person it signs in', () => {
  const link = { id: 1, at: '2026-11-30T11:00:00Z', actor: 'Ines', person: { principalId: 'theo', name: 'Theo' } };
  expect([false, true].flatMap((yours) => [noticeTitle({ ...link, yours, kind: 'sign-in-link.made' }), noticeTitle({ ...link, yours, kind: 'sign-in-link.used', browser: 'New laptop' })])).toEqual([
    'Ines made a sign-in link for Theo: it signs one browser in as them', 'New laptop signed in as Theo with the link Ines made',
    'Ines made a link that signs one browser in as you, for when you have no passkey', 'New laptop signed in as you with the link Ines made; if that wasn’t you, revoke it in Settings › Passkeys and devices',
  ]);
});

it('says that a workspace\'s agent answered your note', () => {
  expect(noticeTitle({ id: 1, at: '2026-12-27T11:00:00Z', actor: 'Maya', kind: 'note.answered', workspace: { workspaceId: 'menu', name: 'Winter menu', projectId: 'bakery' }, excerpt: 'Make this shorter', noteId: 'note-1' }))
    .toBe('The agent in Winter menu answered your note: “Make this shorter”');
});
