// You › MCP clients: the apps and scripts that act as the viewer. One list, each client with how it works with GitSpace,
// where and until when; its panel says the rest and changes it (`mcp-client-flows.tsx`). Only the viewer's own: Owners and
// Admins see everyone's on People & roles, and can disconnect them all here too (`disconnect-apps.tsx`). A token is shown
// once, by the dialog that made it, and is never in what the page keeps.
import type { McpAccessView, McpConnectionView } from '@gitspace/protocol/mcp-access';
import { MCP_STEP_UP_CAPABILITIES } from '@gitspace/protocol/mcp-authorization';
import { MCP_TOOL_GROUPS } from '@gitspace/protocol/mcp-way';
import { whyAccount } from '@gitspace/protocol/teams';
import { Button, InputCopy } from '@gitspace/ui';
import { Plus } from '@untitledui/icons';
import { useEffect, useState, type ReactNode } from 'react';
import { CLIENT_CAPABILITIES } from '../client-options.js';
import { EmptyState, StatusDot } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import type { McpAccessValue } from '../mcp-access.js';
import { choiceOf, reachSaid, upTo, useMcpPlugins, waySaid, type McpPlugins } from '../McpWayEditor.js';
import { useViewer } from '../SynchronizationProvider.js';
import { DisconnectAppsDialog } from './disconnect-apps.js';
import { SettingsCanvas, useChangeLine, useSettingsProject, type SettingsHeading } from './frame.js';
import { ItemList, ListBar, ListFilter, PanelSection, SidePanel, useOpenItem, type ListColumn, type ListItem } from './list.js';
import { McpDialog, type McpFlow } from './mcp-client-flows.js';
import { dateText, PageLink } from './page-parts.js';
import type { SettingsPageProps } from './props.js';
import { Act, Callout, FlowError, Hint, Note, Pill, refusalOf, Summary } from './team-kit.js';

interface ClientItem extends ListItem { client: McpConnectionView; /** Null for the whole team. */ projectIds: readonly string[] | null; may: string; where: string; until: string }

/** How it signs in, and what is known of who it is. */
function connectsBy({ oauth }: McpConnectionView): string {
  if (!oauth) return 'Token';
  if (oauth.client.registration === 'metadata-document') return `Signs in, from ${oauth.client.host ?? oauth.client.clientId}`;
  return /^(localhost|127\.|\[::1\])/u.test(oauth.redirectHost) ? 'Signs in, from your computer' : 'Signs in, unverified';
}
function untilText({ active, expiresAt }: McpConnectionView): string {
  if (!active) return 'Expired';
  if (expiresAt === null) return 'Until you revoke it';
  const days = Math.ceil((expiresAt - Date.now()) / 86_400_000);
  return days <= 1 ? 'Expires within a day' : `Expires in ${days} days`;
}

export function McpClientsPage({ heading, projects, ...calls }: Pick<SettingsPageProps, 'projects' | 'canManageMcp' | 'canCreateMcp' | 'onMcpStatus' | 'onMcpCreate' | 'onMcpRotate' | 'onMcpDisable' | 'onMcpRegrant'> & { heading: SettingsHeading }) {
  const { canManageMcp, canCreateMcp, onMcpStatus } = calls;
  const viewer = useViewer();
  const { project, pick, picker } = useSettingsProject(projects);
  const { item: openId, open, close } = useOpenItem();
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const [view, setView] = useState<McpAccessView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [flow, setFlow] = useState<McpFlow | null>(null);
  const [disconnecting, setDisconnecting] = useState<'mine' | 'everybody' | null>(null);
  const [filter, setFilter] = useState('');
  const plugins = useMcpPlugins(canManageMcp);
  const keep = ({ token: _token, connectionId: _connectionId, ...next }: McpAccessValue) => setView(next);
  const read = async (): Promise<void> => {
    try { keep(await onMcpStatus()); setProblem(null); }
    catch (error) { setProblem(refusalOf(error, 'Read your MCP clients')); }
  };
  useEffect(() => { if (canManageMcp) void read(); }, [canManageMcp]);
  /** One request. A refused one is never sent again by itself: the list is read again, which says what stands. */
  const change = async (request: () => Promise<McpAccessValue>, done: string): Promise<McpAccessValue> => {
    try {
      const answer = await request();
      keep(answer);
      said(done);
      return answer;
    } catch (error) { await read(); throw error; }
  };
  const projectName = (id: string) => projects.find((entry) => entry.id === id)?.name ?? view?.ceiling?.projects.find((entry) => entry.id === id)?.name ?? 'A project you left';
  const items = (view?.connections ?? []).map((client): ClientItem => {
    const { scope } = client;
    const projectIds = scope?.kind === 'project' ? [scope.projectId] : scope?.kind === 'projects' ? scope.projectIds : null;
    return {
      id: client.connectionId, name: client.label, client, projectIds, detail: connectsBy(client), until: untilText(client),
      may: client.way === null ? `${waySaid(client)}: ${CLIENT_CAPABILITIES.filter(({ id }) => client.capabilities.includes(id)).map(({ label }) => label).join(', ')}` : waySaid(client),
      where: projectIds === null ? 'Whole team' : projectIds.length === 1 ? projectName(projectIds[0] ?? '') : `${projectIds.length} projects`,
    };
  });
  const typed = filter.trim().toLowerCase();
  const shown = items.filter((item) => (project === null || item.projectIds === null || item.projectIds.includes(project))
    && [item.name, connectsBy(item.client), item.may, item.where, ...(item.projectIds ?? []).map(projectName)].join(' ').toLowerCase().includes(typed));
  const columns: ListColumn<ClientItem>[] = [
    { id: 'may', label: 'What it may do', width: 280, cell: (item) => item.may, by: (item) => item.may },
    { id: 'where', label: 'Where', width: 150, cell: (item) => item.where, by: (item) => item.where },
    { id: 'until', label: 'Status', width: 170, stays: true, cell: (item) => item.client.active ? item.until : <span className="inline-flex items-center gap-1.5"><StatusDot color="dim" />{item.until}</span>, by: (item) => item.client.active ? item.client.expiresAt ?? Number.MAX_SAFE_INTEGER : 0 },
  ];
  const refusal = canCreateMcp ? null : 'This browser can’t give access. Use one that you signed in with a passkey or your recovery key.';
  const connect = <Act reason={refusal} variant="primary" leadingIcon={glyph(Plus)} disabled={view === null} onClick={() => setFlow({ kind: 'connect' })}>Connect a client…</Act>;
  const at = items.find((item) => item.id === openId);
  // A revoked client takes its panel along.
  useEffect(() => { if (view && openId !== null && !at) close(); }, [view, at === undefined]);
  const empty = problem !== null ? <FlowError>{problem}</FlowError> : view === null ? <EmptyState title="Loading your MCP clients…" />
    : typed ? <EmptyState title={`No client matches “${filter.trim()}”.`} action={<Button variant="tertiary" size="compact" onClick={() => setFilter('')}>Clear filter</Button>} />
    : items.length && project !== null ? <EmptyState title={`No client can reach ${projectName(project)}.`} action={<Button variant="tertiary" size="compact" onClick={() => pick(null)}>Show all projects</Button>} />
    : <EmptyState title="No app acts as you yet." description="Connect Claude, ChatGPT or another app to ask about your work and message agents from there." action={connect} />;
  if (!canManageMcp) return <SettingsCanvas {...heading}><EmptyState title="This browser can’t manage MCP clients." description="Open this page in a browser you signed in with a passkey or your recovery key." /></SettingsCanvas>;
  const managesTeam = viewer !== null && whyAccount(viewer.accountRole, 'account.team') === null;
  return <SettingsCanvas {...heading} picker={picker} line={line} actions={managesTeam || items.length || typed ? <div className="flex max-w-[calc(100vw-2rem)] flex-wrap gap-2">
    {managesTeam ? <Button variant="ghost" className="text-destructive max-md:order-last" onClick={() => setDisconnecting('everybody')}>Disconnect everybody’s…</Button> : null}
    {items.length ? <Button variant="ghost" className="text-destructive max-md:order-last" onClick={() => setDisconnecting('mine')}>Disconnect all of mine…</Button> : null}
    {shown.length || typed ? connect : null}
  </div> : undefined}
    panel={at ? <ClientPanel item={at} plugins={plugins} projectName={projectName} roleIn={(id) => view?.ceiling?.projects.find((entry) => entry.id === id)?.roleName ?? null} refusal={refusal} line={line} onFlow={setFlow} onClose={close} /> : null}>
    {view ? <div className="mb-5"><InputCopy label="Address" value={view.endpoint} /></div> : null}
    <ListBar><ListFilter rows={items.length} value={filter} onChange={setFilter} label="Filter MCP clients" /></ListBar>
    {/* Beside a panel, which says what its client may do, the names need that column's room. */}
    {shown.length ? <ItemList label="MCP clients" columns={at ? columns.filter(({ id }) => id !== 'may') : columns} groups={[{ title: null, items: shown }]} openId={openId} onOpen={open} /> : empty}
    <div className="mt-4"><Note>{viewer !== null && viewer.accountRole !== 'member' ? <>Other people’s are on their own pages in <PageLink page="people">People & roles</PageLink>.</> : 'Only you see yours. Owners and Admins can revoke them.'}</Note></div>
    {flow && view ? <McpDialog key={flow.kind} flow={flow} view={view} projects={projects} plugins={plugins} calls={calls} change={change} onClose={() => setFlow(null)} /> : null}
    {disconnecting ? <DisconnectAppsDialog everyone={disconnecting === 'everybody'} line={{ said, failed }} onChanged={() => void read()} onClose={() => setDisconnecting(null)} /> : null}
  </SettingsCanvas>;
}

/** `refusal`: why this browser may not give access, or null. */
function ClientPanel({ item, plugins, projectName, roleIn, refusal, line, onFlow, onClose }: { item: ClientItem; plugins: McpPlugins; projectName(id: string): string; roleIn(id: string): string | null; refusal: string | null; line: ReactNode; onFlow(flow: McpFlow): void; onClose(): void }) {
  const { client, projectIds } = item;
  const { active, oauth, expiresAt, way } = client;
  const tools = way?.kind === 'tools' ? [
    ...MCP_TOOL_GROUPS.map(({ id, name }) => { const reach = upTo(way.groups[id] ?? 'off', false, id); return { id, name, reach, said: reachSaid(reach, id) }; }),
    ...(plugins.list ?? []).map(({ id, name }) => { const reach = way.plugins[id] ?? 'off'; return { id: `plugin:${id}`, name, reach, said: reachSaid(reach, null) }; }),
  ].filter(({ reach }) => reach !== 'off') : [];
  // The way says what the permissions without a passkey come to; one from before there was a choice has only permissions.
  const permissions = CLIENT_CAPABILITIES.filter(({ id }) => client.capabilities.includes(id) && (way === null || MCP_STEP_UP_CAPABILITIES[id]));
  // What its way would use, and its permissions leave out.
  const lacking = way === null ? [] : CLIENT_CAPABILITIES.filter(({ id }) => choiceOf(client).lacks?.capabilities.includes(id)).map(({ label }) => label);
  return <SidePanel id={item.id} title={item.name} badge={<Pill tone={oauth ? 'blue' : 'gray'}>{oauth ? 'Signs in' : 'Token'}</Pill>} detail={active ? 'Active' : 'Expired'} line={line} onClose={onClose} footer={<>
    {active ? <Act reason={refusal} variant="tertiary" size="compact" onClick={() => onFlow({ kind: 'edit', connection: client })}>Edit access…</Act> : null}
    {active && !oauth ? <Button variant="tertiary" size="compact" onClick={() => onFlow({ kind: 'rotate', connection: client })}>Replace token…</Button> : null}
    <Button variant="ghost" size="compact" className="ml-auto text-destructive" onClick={() => onFlow({ kind: 'revoke', connection: client })}>Revoke…</Button>
  </>}>
    {active ? null : <Callout title="It no longer works."><span>What you gave it was revoked or ran out. {oauth ? 'Revoke it, then connect the app again.' : 'Revoke it, then connect a new one.'}</span></Callout>}
    <PanelSection title="What it may do">
      <p>{way?.kind === 'tools' ? 'Straight to the tools.' : `${waySaid(client)}.`}</p>
      {tools.length ? <ul className="mt-2 flex flex-col gap-1.5">{tools.map(({ id, name, said }) => <li key={id} className="flex items-baseline justify-between gap-3"><span className="min-w-0 truncate">{name}</span><span className="shrink-0 text-caption text-muted-foreground">{said}</span></li>)}</ul> : null}
      {permissions.length ? <ul className="mt-3 flex flex-col gap-2">{permissions.map(({ id, label, description }) => <li key={id} className="flex flex-col"><span className="font-medium">{label}</span><Hint>{description}</Hint></li>)}</ul> : null}
      {lacking.length ? <Hint>Not allowed: {lacking.join(', ')}.</Hint> : null}
    </PanelSection>
    <PanelSection title="Where">{projectIds === null ? <p>The whole team: every project you’re in, new ones too, and the team’s settings your role can reach.</p>
      : <ul className="flex flex-col gap-1.5">{projectIds.map((id) => <li key={id} className="flex items-baseline justify-between gap-3"><span className="min-w-0 truncate">{projectName(id)}</span>{roleIn(id) ? <span className="shrink-0 text-caption text-muted-foreground">as {roleIn(id)}</span> : null}</li>)}</ul>}</PanelSection>
    <PanelSection title="Details"><Summary rows={[
      ['Until', expiresAt === null ? 'You revoke it' : active ? `${dateText(expiresAt)}. Then it stops by itself` : `Ended ${dateText(Math.min(expiresAt, Date.now()))}`],
      ['Added', dateText(client.createdAt)],
      ['Connects by', oauth ? 'Signing in through your browser' : 'A token it sends each time'],
      ...(oauth ? [['Who it is', oauth.client.registration === 'metadata-document' ? `Identified by ${oauth.client.host ?? oauth.client.clientId}` : 'It registered itself. Nothing confirms its name'] as const, ['Returns to', oauth.redirectHost] as const] : []),
    ]} /></PanelSection>
  </SidePanel>;
}
