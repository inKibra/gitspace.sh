// People: everyone on the account and whether they're online now, its bots with their sponsors, and one person's page
// with everything they've connected (devices, passkeys, MCP clients, plugin sign-ins), each with Revoke. Presence
// follows TEAMS-DESIGN question 22: someone is online while a tab of theirs is open; the caller sees since when and
// which workspace for themself and people they share a project with, and only online or offline for anyone else. A
// Member opens only their own page.
import { Button, Card, CardDescription, CardHeader, CardTitle } from '@gitspace/ui';
import { Bell01, Key01, Link03, Monitor01, Settings01, Terminal, Users01 } from '@untitledui/icons';
import type { ReactElement, ReactNode } from 'react';
import type { PersonConnections, PersonPresence, PersonView, PrincipalNotice } from '@gitspace/protocol/rpc-contract';
import { accountRoleName, whyAccount, whyRevokeCredential, type AccountRole } from '@gitspace/protocol/teams';
import { EmptyState, PageCanvas, PageHeader, StatusDot } from './GitSpaceShell.js';
import { glyph } from './glyph.js';
import { formatRelativeTime } from './relative-time.js';
import { personName, type RevokeTarget } from './settings/team-flows.js';
import { Act, Note, Pill, Row, Rows, Section } from './settings/team-kit.js';

/** Who is looking. */
export interface PeopleViewer { principalId: string; accountRole: AccountRole }
/** A workspace's name and its project's, for "where" a person is; null when this tab's directory doesn't hold it. */
export type PlaceName = (where: NonNullable<PersonPresence['where']>) => string | null;
/** One project a person is in, as `people.get` reads it. */
export interface PersonProjectRole { projectId: string; project: string; role: string }

const LIMITED = 'you share no project, so only online or offline shows';

function Initials({ name, online }: { name: string; online: boolean }) {
  const letters = name.split(/[\s@.]+/u).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? '').join('');
  return <span className="relative inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-2 text-caption font-semibold text-foreground shadow-[inset_0_0_0_1px_var(--border)]" aria-hidden>
    {letters || '?'}<span className="absolute -bottom-0.5 -right-0.5 rounded-full bg-background p-[2px] leading-none"><StatusDot color={online ? 'green' : 'dim'} pulse={online} /></span>
  </span>;
}

/** One line of what `presence` lets the viewer see. */
function presenceLine(presence: PersonPresence | undefined, place: PlaceName, now: number): string {
  if (!presence) return 'Offline';
  if (presence.limited) return `${presence.online ? 'Online' : 'Offline'} · ${LIMITED}`;
  if (!presence.online) return presence.lastSeen ? `Offline · last connected ${formatRelativeTime(new Date(presence.lastSeen), now)}` : 'Offline';
  const where = presence.where ? place(presence.where) : null;
  return ['Online', where ? `in ${where}` : null, presence.since ? `since ${formatRelativeTime(new Date(presence.since), now)}` : null].filter((part) => part !== null).join(' · ');
}

/** Their passkey count and last passkey use (design question 30). */
function passkeyLine(person: PersonView, now: number): string {
  const count = `${person.passkeys} ${person.passkeys === 1 ? 'passkey' : 'passkeys'}`;
  return `${count} · ${person.lastPasskeyUse ? `passkey last used ${formatRelativeTime(new Date(person.lastPasskeyUse), now)}` : 'no passkey use yet'}`;
}

export interface PeoplePageProps {
  viewer: PeopleViewer;
  /** Undefined while they load. */
  people: readonly PersonView[] | undefined;
  presence: readonly PersonPresence[];
  place: PlaceName;
  error: string | null;
  now: number;
  onOpen(principalId: string): void;
  onConfigure(): void;
}

/** The account's people, online first, each with their presence, account role and passkeys; then its bots. */
export function PeoplePage({ viewer, people, presence, place, error, now, onOpen, onConfigure }: PeoplePageProps): ReactElement {
  const byId = new Map(presence.map((entry) => [entry.principalId, entry]));
  const shown = (people ?? []).filter((person) => person.kind === 'person' && person.status === 'active');
  const bots = (people ?? []).filter((person) => person.kind === 'bot' && person.status === 'active');
  const online = shown.filter((person) => byId.get(person.principalId)?.online);
  const ordered = [...online, ...shown.filter((person) => !byId.get(person.principalId)?.online)];
  const invited = (people ?? []).filter((person) => person.status === 'invited').length;
  return <PageCanvas>
    <PageHeader kicker="Team" title="People" description="Everyone on the team and who is online now. Open someone for everything they’ve connected."
      actions={<Button variant="secondary" leadingIcon={glyph(Settings01)} onClick={onConfigure}>People & roles</Button>} />
    {error ? <p role="alert" className="pb-4 text-caption text-destructive">{error}</p> : null}
    {people === undefined ? error ? null : <p className="text-body text-muted-foreground">Loading people…</p> : <>
      <p className="pb-4 text-caption text-muted-foreground">
        {online.length} of {shown.length} online{online.length ? `: ${online.map((person) => personName(person)).join(', ')}` : ''}{invited ? ` · ${invited} invited, not joined yet` : ''}
      </p>
      {shown.length === 0 ? <EmptyState icon={<Users01 width={24} height={24} strokeWidth={1.5} />} title="No one yet" description="Invite people from Settings › People & roles." />
        : <div className="grid grid-cols-[repeat(auto-fill,minmax(17rem,1fr))] gap-3">
          {ordered.map((person) => {
            const name = personName(person);
            const seen = byId.get(person.principalId);
            const opens = person.principalId === viewer.principalId || whyAccount(viewer.accountRole, 'account.team') === null;
            const body = <>
              <span className="flex min-w-0 items-center gap-2.5">
                <Initials name={name} online={seen?.online ?? false} />
                <span className="flex min-w-0 flex-col"><span className="truncate text-body font-semibold text-foreground">{name}{person.principalId === viewer.principalId ? ' (you)' : ''}</span>
                  <span className="truncate text-caption text-muted-foreground">{person.email ?? 'No email'}</span></span>
                <span className="ml-auto shrink-0"><Pill>{accountRoleName(person.accountRole)}</Pill></span>
              </span>
              <span className="text-caption text-foreground">{presenceLine(seen, place, now)}</span>
              <span className="text-caption text-muted-foreground">{passkeyLine(person, now)}</span>
            </>;
            const frame = `flex min-w-0 flex-col gap-2 rounded-2xl p-3.5 text-left shadow-[inset_0_0_0_1px_var(--border)] ${seen?.online ? '' : 'opacity-75'}`;
            return opens
              ? <button key={person.principalId} type="button" data-people-card={person.principalId} className={`${frame} hover:bg-hover`} onClick={() => onOpen(person.principalId)}>{body}</button>
              : <div key={person.principalId} data-people-card={person.principalId} title="Only Owners and Admins open someone else’s page" className={frame}>{body}</div>;
          })}
        </div>}
      {bots.length ? <section aria-label="Bots" className="flex flex-col gap-3 pt-8">
        <h2 className="text-subtitle font-semibold text-foreground">Bots</h2>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(17rem,1fr))] gap-3">
          {bots.map((bot) => <div key={bot.principalId} data-bot-card={bot.principalId} className="flex min-w-0 flex-col gap-2 rounded-2xl p-3.5 shadow-[inset_0_0_0_1px_var(--border)]">
            <span className="flex min-w-0 items-center gap-2.5">
              <Initials name={personName(bot)} online={false} />
              <span className="flex min-w-0 flex-col"><span className="truncate text-body font-semibold text-foreground">{personName(bot)}</span>
                <span className="truncate text-caption text-muted-foreground">{bot.bot?.handle}</span></span>
              <span className="ml-auto shrink-0"><Pill tone="violet">Bot</Pill></span>
            </span>
            <span className="text-caption text-foreground">{bot.bot?.sponsor ? `Sponsored by ${bot.bot.sponsor.principalId === viewer.principalId ? 'you' : bot.bot.sponsor.name}` : 'No sponsor'}</span>
            {bot.bot?.description ? <span className="text-caption text-muted-foreground">{bot.bot.description}</span> : null}
          </div>)}
        </div>
      </section> : null}
    </>}
  </PageCanvas>;
}

export interface PersonPageProps {
  viewer: PeopleViewer;
  /** Undefined while they load. */
  person: PersonView | undefined;
  projects: readonly PersonProjectRole[];
  presence: PersonPresence | undefined;
  connections: PersonConnections | undefined;
  /** The viewer's own notices, on their own page; null on anyone else's. */
  notices: readonly PrincipalNotice[] | null;
  place: PlaceName;
  error: string | null;
  now: number;
  onBack(): void;
  onConfigure(): void;
  onRevoke(target: RevokeTarget): void;
}

const NOTICE_NOUN: Readonly<Record<RevokeTarget['kind'], string>> = { device: 'device', passkey: 'passkey', 'mcp-client': 'MCP client', plugin: 'plugin sign-in' };
/** One notice as a sentence, as the People page and the Inbox show it. */
export function noticeTitle(notice: PrincipalNotice): string {
  switch (notice.kind) {
    case 'credential.revoked': return `${notice.actor} revoked your ${NOTICE_NOUN[notice.credential.kind]} ${notice.credential.label}`;
    case 'provider.signin-refused': return `The provider refused your own ${notice.account.provider} account ${notice.account.label}; it pays for nothing until you sign it in again in Settings › Inference, Yours`;
    case 'handle.requested': return `${notice.actor} asked you for the handle of ${notice.workspace.name}${notice.note ? `: “${notice.note}”` : ''}`;
    case 'handle.request-accepted': return notice.mode === 'add' ? `${notice.actor} gave you the handle of ${notice.workspace.name}; you hold it together` : `${notice.actor} handed ${notice.workspace.name} to you`;
    case 'handle.request-declined': return `${notice.actor} declined your request for the handle of ${notice.workspace.name}`;
    case 'handle.taken-over': return `${notice.actor} took over ${notice.workspace.name}; you no longer hold it`;
    case 'handle.assigned': return `${notice.actor} gave you the handle of ${notice.workspace.name}`;
    case 'handle.released': return `${notice.actor} let go of your handle of ${notice.workspace.name}`;
    case 'note.dismissed': return `Dismissed by ${notice.actor}: your note in ${notice.workspace.name}, “${notice.excerpt}”`;
    case 'note.answered': return `The agent in ${notice.workspace.name} answered your note: “${notice.excerpt}”`;
    case 'bot.sponsored': return `${notice.actor} made you the sponsor of ${notice.bot.name} (${notice.bot.handle}): your name goes on what it does`;
    case 'machine-profile.declined': return `${notice.actor} declined your proposed machine profile ${notice.profile.name}: “${notice.profile.reason}”`;
    case 'chromes.unpaired': return `GitSpace unpaired ${notice.count === 1 ? 'the 1 paired Chrome' : `all ${notice.count} paired Chromes`}: each Chrome is now someone’s own, or the team’s, so it is paired again by its person in Settings › Browsers (Owners and Admins pair team Chromes)`;
    case 'onboarding.reminded': return `${notice.actor} asks you to finish setting up. What is left is in the square at the bottom left`;
    case 'inference.asked': return `${notice.actor} has no Claude or ChatGPT of their own, and asks you to connect one for the team in Settings › Inference`;
    case 'chrome.unpaired': return `${notice.actor} unpaired your Chrome ${notice.name}; pair it again in Settings › Browsers to use it`;
    case 'sign-in-link.made': return notice.yours ? `${notice.actor} made a link that signs one browser in as you, for when you have no passkey` : `${notice.actor} made a sign-in link for ${notice.person.name}: it signs one browser in as them`;
    case 'sign-in-link.used': return notice.yours ? `${notice.browser} signed in as you with the link ${notice.actor} made; if that wasn’t you, revoke it in Settings › Passkeys and devices` : `${notice.browser} signed in as ${notice.person.name} with the link ${notice.actor} made`;
  }
}

/** An MCP client's projects as the viewer may name them: the whole account, or the projects they see and how many
 * others. */
function clientSlice(projectIds: readonly string[] | null, projects: readonly PersonProjectRole[]): string {
  if (projectIds === null) return 'Whole team';
  const named = projectIds.flatMap((projectId) => projects.find((entry) => entry.projectId === projectId)?.project ?? []);
  const others = projectIds.length - named.length;
  return [...named, ...(others > 0 ? [`${others} other project${others === 1 ? '' : 's'}`] : [])].join(', ') || 'No project';
}

/** One person's page: presence, roles, and what they've connected, each with Revoke for them, and for Owners and Admins
 * (Owners' only for Owners). */
export function PersonPage({ viewer, person, projects, presence, connections, notices, place, error, now, onBack, onConfigure, onRevoke }: PersonPageProps): ReactElement {
  const back = <Button variant="ghost" onClick={onBack}>All people</Button>;
  const staff = whyAccount(viewer.accountRole, 'account.team') === null;
  if (!person) return <PageCanvas>
    <PageHeader kicker="People" title={error ? 'Can’t open this page' : 'Loading…'} actions={back} />
    {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
  </PageCanvas>;
  const own = person.principalId === viewer.principalId;
  const name = personName(person);
  const refusal = whyRevokeCredential({ actor: viewer.accountRole, target: person.accountRole, own });
  const row = (key: string, title: ReactNode, description: string, target: RevokeTarget, current = false) => <Row key={key} title={title} description={description}>
    <Act reason={current ? 'This is the browser you’re using: sign out here instead' : refusal} variant="tertiary" size="compact" aria-label={`Revoke ${target.label}`} onClick={() => onRevoke(target)}>Revoke</Act>
  </Row>;
  const groups: ReadonlyArray<{ key: string; title: string; icon: ReactNode; empty: string; rows: readonly ReactElement[] }> = connections ? [
    { key: 'devices', title: 'Signed-in browsers and clients', icon: <Monitor01 width={16} height={16} strokeWidth={1.5} />, empty: 'No signed-in browser or client.',
      rows: connections.devices.map((device) => row(device.deviceId, <span className="inline-flex flex-wrap items-center gap-2">{device.label}{device.current ? <Pill tone="blue">This browser</Pill> : null}</span>,
        `${device.kind === 'browser' ? 'Signed-in browser' : 'API client'} · signed in ${formatRelativeTime(new Date(device.boundAt), now)}${device.lastUsed ? ` · last connected ${formatRelativeTime(new Date(device.lastUsed), now)}` : ''}`,
        { kind: 'device', id: device.deviceId, label: device.label }, device.current)) },
    { key: 'passkeys', title: 'Passkeys', icon: <Key01 width={16} height={16} strokeWidth={1.5} />, empty: 'No passkey.',
      rows: connections.passkeys.map((passkey) => row(passkey.credentialId, passkey.label,
        `Added ${formatRelativeTime(new Date(passkey.createdAt), now)} · ${passkey.lastUsedAt ? `last used ${formatRelativeTime(new Date(passkey.lastUsedAt), now)}` : 'never used'}`,
        { kind: 'passkey', id: passkey.credentialId, label: passkey.label })) },
    { key: 'mcp', title: 'MCP clients', icon: <Terminal width={16} height={16} strokeWidth={1.5} />, empty: 'No MCP client.',
      rows: connections.mcpClients.map((client) => row(client.connectionId, client.label,
        `${client.oauth ? 'Signed in with OAuth' : 'Token'} · ${clientSlice(client.projectIds, projects)} · ${client.capabilities.join(', ')} · ${client.expiresAt ? `expires ${formatRelativeTime(new Date(client.expiresAt), now)}` : 'no expiry'}`,
        { kind: 'mcp-client', id: client.connectionId, label: client.label })) },
    { key: 'plugins', title: 'Plugin sign-ins', icon: <Link03 width={16} height={16} strokeWidth={1.5} />, empty: 'No plugin sign-in.',
      rows: connections.pluginSignIns.map((plugin) => row(plugin.connectionId, plugin.label,
        `${plugin.via === 'composio' ? 'Composio' : 'OAuth'} · ${plugin.status === 'ready' ? 'connected' : plugin.status.replaceAll('-', ' ')}`,
        { kind: 'plugin', id: plugin.connectionId, label: plugin.label })) },
  ] : [];
  return <PageCanvas>
    <PageHeader kicker="People" title={`${name}${own ? ' (you)' : ''}`} description={`${person.email ?? 'No email'} · team role ${accountRoleName(person.accountRole)}`}
      actions={<>{back}{staff ? <Button variant="secondary" leadingIcon={glyph(Settings01)} onClick={onConfigure}>People & roles</Button> : null}</>} />
    {error ? <p role="alert" className="pb-4 text-caption text-destructive">{error}</p> : null}
    <div className="flex flex-col gap-6">
      <Card size="compact" data-person-page={person.principalId}>
        <CardHeader>
          <CardTitle><span className="inline-flex min-w-0 items-center gap-2.5"><Initials name={name} online={presence?.online ?? false} />{presenceLine(presence, place, now)}</span></CardTitle>
          <CardDescription>{projects.length ? projects.map((entry) => `${entry.role} in ${entry.project}`).join(' · ') : person.accountRole === 'owner' ? 'Lead in every project' : 'In no project you can see'} · {passkeyLine(person, now)}</CardDescription>
        </CardHeader>
      </Card>
      {!own && staff ? <Note>{refusal ? `${refusal}: you see what ${name} connected, and only an Owner revokes it.` : `Revoking signs ${name} out of that one thing at once; they get a notice naming you, and the team audit records it.`}</Note> : null}
      {connections === undefined ? error ? null : <Note>Loading what {own ? 'you’ve' : `${name} has`} connected…</Note> : groups.map((group) => <Section key={group.key} title={<span className="inline-flex items-center gap-2">{group.icon}{group.title}</span>}>
        <Rows label={group.title}>{group.rows.length ? group.rows : <Row title={group.empty} />}</Rows>
      </Section>)}
      {notices ? <Section title={<span className="inline-flex items-center gap-2"><Bell01 width={16} height={16} strokeWidth={1.5} />Notices</span>} description="What was revoked of yours, sign-in links Owners made, your own provider accounts a provider refused, handle requests (who asked you, and how yours were answered), and bots you were made the sponsor of.">
        <Rows label="Notices">{notices.length ? notices.map((notice) => <Row key={notice.id} title={noticeTitle(notice)}
          description={formatRelativeTime(new Date(notice.at), now)} />) : <Row title="No notices" description="When someone revokes something of yours or asks you for a handle, it shows here." />}</Rows>
      </Section> : null}
    </div>
  </PageCanvas>;
}
