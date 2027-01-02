// Settings › Plugins: the apps and MCP servers agents can use. You › Plugins lists the viewer's own, and for a Member the
// team's that are on in their projects too; Team › Plugins, for Owners and Admins, lists the team's. A plugin's panel says
// what is wrong with it, where it is on, what agents may do with it and how it is connected. Anyone turns on their own in
// the projects they are in; the team's takes a project's `connections.edit`, which Leads have.
import { composioToolGroup, type ComposioPluginToolRpcView } from '@gitspace/protocol/mcp-contract';
import { whyAccount } from '@gitspace/protocol/teams';
import { Button, DropdownContent, DropdownMenu, DropdownTrigger, InputCopy, MenuItem, Switch } from '@gitspace/ui';
import { ChevronDown, Plus } from '@untitledui/icons';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { COMPOSIO_TOOL_GROUPS, pruneComposioToolPolicy, setComposioTool, setComposioToolGroup } from '../composio-tool-policy.js';
import { EmptyState, StatusDot } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { navigateProductUrl, settingsForUrl } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import type { SettingsMachineView, SettingsPageProps } from './props.js';
import { valueOf } from './page-parts.js';
import { DisconnectAppsDialog } from './disconnect-apps.js';
import { useDifference } from './difference.js';
import { SettingsCanvas, useAddressParam, useChangeLine, useSettingsProject, type SettingsHeading } from './frame.js';
import { ItemList, ListBar, ListFilter, ListTabs, PanelSection, SidePanel, useOpenItem, type ListColumn, type ListItem } from './list.js';
import { OffEverywhere, OnIn, onInText } from './on-in.js';
import { inWindow, onProjects, placeIn, usePlugins, type Plugin, type PluginData } from './plugin-data.js';
import { AnywayDialog, ComposioDialog, ConnectApp, ConnectComputerServer, ConnectServer, RemoveDialog, ToolsDialog, type ConnectProps } from './plugin-flows.js';
import { ScopeBadge } from './scope.js';
import { Callout, FlowError, Hint, Note, refusalOf, Summary } from './team-kit.js';
import { TurnOnDialog, useLedProjects } from './turn-on.js';

interface NamedProject { id: string; name: string }
/** `tone` null: nothing to notice, so no dot. */
interface Status { text: string; tone: 'blue' | 'orange' | 'red' | 'dim' | null }
interface PluginItem extends ListItem { plugin: Plugin; status: Status; on: ReadonlySet<string> }
type Scope = 'all' | 'yours' | 'team';
const SCOPE_LABEL: Readonly<Record<Scope, string>> = { all: 'All', yours: 'Yours', team: 'Team' };
type Open = 'app' | 'server' | 'computer' | 'tools' | 'turn-on' | 'composio' | 'disconnect-mine' | 'disconnect-everybody' | { remove: Plugin } | null;

const GROUP_DOES = { readOnly: ['read', 'Looks things up'], write: ['change', 'Creates and changes things'], destructive: ['delete', 'Deletes things'] } as const;
/** What agents may do with a plugin, in a few words. */
export function pluginCan({ transport }: Plugin['connection']): string {
  if (transport.type !== 'composio') return 'Can use all its tools';
  const { groups, allow } = transport.toolPolicy;
  const can = COMPOSIO_TOOL_GROUPS.filter(({ group }) => groups[group]).map(({ group }) => GROUP_DOES[group][0]);
  if (can.length) return `Can ${can.length === 3 ? 'read, change and delete' : can.join(' and ')}`;
  return allow.length ? `Can use ${allow.length} of its tools` : 'Can’t use any tool';
}
/** `composio`: whether Composio has a key. `away`: the plugin's machine isn't running. `manages`: what is wrong with it is
 * the viewer's to fix. */
export function pluginStatus({ connection }: Plugin, { composio, away, manages }: { composio: boolean; away: boolean; manages: boolean }): Status {
  const wrong = manages ? 'orange' : 'dim';
  if (!connection.enabled) return { text: 'Off everywhere', tone: null };
  if (away) return { text: 'Machine offline', tone: 'dim' };
  if (connection.transport.type === 'composio' && !composio) return { text: 'No Composio key', tone: wrong };
  switch (connection.status) {
    case 'connecting': return { text: 'Connecting', tone: 'blue' };
    case 'sign-in-required': return { text: manages ? 'Sign in needed' : 'Not signed in', tone: wrong };
    case 'expired': return { text: manages ? 'Sign in again' : 'Signed out', tone: wrong };
    case 'failed': return { text: 'Failed', tone: 'red' };
    case 'ready': case 'offline': case 'disabled': return { text: pluginCan(connection), tone: null };
  }
}
function StatusText({ status: { text, tone } }: { status: Status }) {
  return <span className="inline-flex items-center gap-1.5">{tone === null ? null : <StatusDot color={tone} />}{text}</span>;
}
/** Where a server is: its address, or the command that starts it. */
function serverAt({ transport }: Plugin['connection']): string {
  return transport.type === 'stdio' ? [transport.command, ...transport.args].join(' ') : transport.type === 'composio' ? transport.toolkit : transport.url;
}
const listed = new Intl.ListFormat('en');

/** `whose`: You › Plugins (`yours`) or Team › Plugins (`team`). */
export function PluginsSettings({ whose, heading, projects, machines, machineViewer, deployment }: Pick<SettingsPageProps, 'projects' | 'machines' | 'machineViewer' | 'deployment'> & { whose: 'yours' | 'team'; heading: SettingsHeading }) {
  const viewerId = machineViewer?.principalId ?? null;
  // Owners and Admins connect the team's plugins (`account.connections`).
  const manager = machineViewer === null || whyAccount(machineViewer.accountRole, 'account.connections') === null;
  const led = useLedProjects(projects, machineViewer?.accountRole ?? null);
  const { project, pick, picker } = useSettingsProject(projects);
  const { item: openId, open, close } = useOpenItem();
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const data = usePlugins(projects, { said, failed });
  const { button, answer } = useDifference(heading.learnMore);
  const [picked, setPicked] = useState<Scope>('all');
  const [filter, setFilter] = useState('');
  const setup = useAddressParam('setup');
  const [flow, setFlow] = useState<Open>(() => whose === 'team' && manager && setup === 'composio' ? 'composio' : null);
  const { reload } = data;
  useEffect(() => {
    // The window a sign-in opened says when it is done.
    const signedIn = (event: MessageEvent<unknown>) => {
      const { data: message } = event;
      if (event.origin === window.location.origin && typeof message === 'object' && message !== null && 'type' in message && (message.type === 'gitspace:mcp-sign-in' || message.type === 'gitspace:composio-connected')) void reload();
    };
    window.addEventListener('message', signedIn);
    return () => window.removeEventListener('message', signedIn);
  }, [reload]);

  const projectName = (id: string) => projects.find((entry) => entry.id === id)?.name ?? id;
  const machineOf = ({ connection: { target } }: Plugin): SettingsMachineView | null => target.kind === 'machine' ? machines.find(({ id }) => id === target.machineId) ?? null : null;
  const isAway = (plugin: Plugin) => {
    const machine = machineOf(plugin);
    return plugin.connection.target.kind === 'machine' && (machine?.state !== 'online' || machine.desiredState !== 'online');
  };
  const manages = (plugin: Plugin) => plugin.mine || manager;
  const isOn = ({ plugin, on }: PluginItem, projectId: string | null) => plugin.connection.enabled && (projectId === null ? on.size > 0 : on.has(projectId));
  const items = (data.plugins ?? []).filter(({ mine }) => whose === 'team' ? !mine : mine || !manager).map((plugin): PluginItem => {
    const { connection } = plugin;
    const { transport } = connection;
    const app = transport.type === 'composio' ? data.apps?.find(({ slug }) => slug === transport.toolkit) : undefined;
    return {
      id: plugin.key, name: connection.label, plugin, on: onProjects(plugin), status: pluginStatus(plugin, { composio: data.composio?.configured !== false, away: isAway(plugin), manages: manages(plugin) }),
      detail: transport.type === 'composio' ? app?.description ?? 'Through Composio' : connection.target.kind === 'machine' ? `Server on ${machineOf(plugin)?.label ?? 'a removed computer'} · ${serverAt(connection)}` : serverAt(connection),
    };
    // What is off is no news to a Member, unless it is their own or open in front of them.
  }).filter((item) => manager || item.plugin.mine || item.id === openId || isOn(item, null));
  const asked = filter.trim().toLowerCase();
  const found = items.filter((item) => `${item.name} ${String(item.detail)} ${item.plugin.mine ? 'yours' : 'team'} ${item.status.text} ${projects.filter(({ id }) => item.on.has(id)).map(({ name }) => name).join(' ')}`.toLowerCase().includes(asked));
  const scopes: readonly Scope[] = whose === 'team' || manager ? [] : ['all', 'yours', 'team'];
  const scope = scopes.includes(picked) ? picked : 'all';
  const here = (item: PluginItem) => project === null || isOn(item, project) || item.id === openId;
  const within = (which: Scope) => found.filter(({ plugin }) => which === 'all' || plugin.mine === (which === 'yours'));
  const needs = ({ status }: PluginItem) => status.tone === 'orange' || status.tone === 'red' ? 0 : 1;
  const sorted = [...within(scope)].sort((left, right) => needs(left) - needs(right) || left.name.localeCompare(right.name));
  const shown = sorted.filter(here);
  const off = sorted.filter((item) => !here(item) && (manager || item.plugin.mine));
  const badge = (plugin: Plugin) => <ScopeBadge whose={plugin.mine ? 'yours' : 'team'} />;
  const columns: ListColumn<PluginItem>[] = [
    ...(scopes.length ? [{ id: 'whose', label: 'Belongs to', width: 110, cell: ({ plugin }: PluginItem) => badge(plugin), by: ({ plugin }: PluginItem) => plugin.mine ? 0 : 1 }] : []),
    // A narrow list has room for the status column alone, so whose it is and where it is on sit under the status there.
    { id: 'status', label: 'Status', width: 200, stays: true, by: ({ status }) => status.text, cell: (item) => <><StatusText status={item.status} />
      <div className="hidden flex-wrap items-center gap-x-2 gap-y-1 pt-1 @max-[620px]:flex">{scopes.length ? badge(item.plugin) : null}{item.plugin.connection.enabled ? onInText(projects, item.on) : null}</div></> },
    { id: 'on', label: 'On in', width: 170, cell: (item) => item.plugin.connection.enabled ? onInText(projects, item.on) : 'Off', by: (item) => item.plugin.connection.enabled ? onInText(projects, item.on) : 'Off' },
  ];
  const groups = [{ title: null, items: shown }, ...(off.length && project !== null ? [{ title: `Off in ${projectName(project)}`, items: off }] : [])];

  /** The team's plugins that are off in a project, for a Lead who never sees those in their list. */
  const teamOff = (projectId: string) => (data.plugins ?? []).filter((plugin) => !plugin.mine && plugin.connection.enabled && (placeIn(plugin, projectId) ?? 'off') === 'off');
  const lead = manager ? undefined : led.find(({ id }) => id === project) ?? led[0];
  const leadOff = lead === undefined ? 0 : teamOff(lead.id).length;
  const connect = <DropdownMenu>
    <DropdownTrigger render={<Button variant="primary" leadingIcon={glyph(Plus)} trailingIcon={glyph(ChevronDown)}>Connect a plugin</Button>} />
    <DropdownContent className="w-[260px]" align="end" sideOffset={4}>
      <MenuItem index={0} label="An app…" onSelect={() => setFlow('app')} />
      <MenuItem index={1} label="MCP server…" onSelect={() => setFlow('server')} />
      <MenuItem index={2} label="MCP server on a computer…" onSelect={() => setFlow('computer')} />
    </DropdownContent>
  </DropdownMenu>;
  const seeYours = <Button variant="tertiary" aria-label="See your plugins" onClick={() => navigateProductUrl(settingsForUrl('my-plugins', null))}>See yours</Button>;
  const managesTeam = machineViewer !== null && whyAccount(machineViewer.accountRole, 'account.team') === null;
  const own = whose === 'yours' && (data.plugins ?? []).some(({ mine }) => mine), shows = items.length > 0 || project !== null;
  // Somebody else may have plugins of their own where this list is empty.
  const actions = managesTeam || own || shows ? <div className="flex max-w-[calc(100vw-2rem)] flex-wrap gap-2">
    {managesTeam ? <Button variant="ghost" className="text-destructive max-md:order-last" onClick={() => setFlow('disconnect-everybody')}>Disconnect everybody’s…</Button> : null}
    {own ? <Button variant="ghost" className="text-destructive max-md:order-last" onClick={() => setFlow('disconnect-mine')}>Disconnect all of mine…</Button> : null}
    {shows && whose === 'team' ? seeYours : null}
    {shows && lead !== undefined && leadOff > 0 ? <Button variant="tertiary" onClick={() => setFlow('turn-on')}>{`Turn on a team plugin… · ${leadOff} off`}</Button> : null}
    {shows ? connect : null}
  </div> : undefined;
  const inProject = project === null ? '' : ` in ${projectName(project)}`;
  const empty = data.problem !== null && data.plugins === null ? <EmptyState title="The plugins could not be read" description={data.problem} action={<Button variant="tertiary" size="compact" onClick={() => void reload()}>Try again</Button>} />
    : data.plugins === null ? <EmptyState title="Loading plugins…" />
    : asked && !found.length ? <EmptyState title={`No plugin matches “${filter.trim()}”`} description={manager ? undefined : 'If the team uses it, ask a Lead of your project to turn it on.'} action={<Button variant="tertiary" size="compact" onClick={() => setFilter('')}>Clear filter</Button>} />
    : whose === 'team' ? <EmptyState title={items.length ? `No team plugin is on${inProject}.` : 'No team plugins yet.'} description="Connect an app such as GitHub or Linear, then choose the projects that use it." action={items.length ? undefined : connect} />
    : manager || scope === 'yours' ? <EmptyState title={items.some(({ plugin }) => plugin.mine) ? `None of your own is on${inProject}.` : 'You haven’t connected an app.'} description="Connect one to let your agents use it as you." action={items.some(({ plugin }) => plugin.mine) ? undefined : connect} />
    : <EmptyState title={scope === 'team' ? `No team plugins are on${inProject || ' in your projects'}.` : 'No apps yet.'} description="Connect an app of your own, or ask a Lead of your project to turn on one of the team’s." action={connect} />;

  const strip = whose === 'team' && manager && data.composio !== null ? <section aria-label="Composio" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl px-4 py-3 text-body shadow-[inset_0_0_0_1px_var(--border)]">
    <strong className="font-medium text-foreground">Composio</strong>
    <span className="min-w-0 flex-1 basis-60 text-muted-foreground">{data.composio.configured ? 'Set up. It connects apps such as GitHub and Linear.' : 'Not set up. It is needed to connect apps such as GitHub and Linear.'}</span>
    <Button variant="tertiary" size="compact" aria-label={data.composio.source === 'account' ? 'Replace the Composio key…' : 'Set up Composio…'} onClick={() => setFlow('composio')}>{data.composio.source === 'account' ? 'Replace key…' : data.composio.configured ? 'Use your own key…' : 'Set up…'}</Button>
  </section> : null;
  const noKey = data.composio?.configured === false;
  const at = items.find(({ id }) => id === openId);
  const shut = () => setFlow(null);
  // Composio's key is the team's, so You › Plugins leads to it on Team › Plugins.
  const setUpComposio = !manager ? undefined : whose === 'team' ? () => setFlow('composio') : () => {
    const url = settingsForUrl('plugins', null);
    url.searchParams.set('setup', 'composio');
    navigateProductUrl(url);
  };
  const connecting: ConnectProps = {
    whose: whose === 'team' ? 'team' : 'personal', projects: whose === 'team' ? led : projects, picked: project, taken: new Set((data.plugins ?? []).map(({ connection }) => connection.id)), onClose: shut,
    async onConnected(key, name, on, notOn) {
      await reload();
      shut();
      if (notOn === null) said(`${name} is connected, and ${on.length > 2 ? `on in ${on.length} projects` : on.length ? `on in ${listed.format(on.map(projectName))}` : 'off until you turn it on'}.`);
      else failed(`${name} is connected, but it could not be turned on: ${notOn}`);
      if (openId !== key) open(key);
    },
  };
  const { ask } = data;
  return <SettingsCanvas kicker={heading.kicker} title={heading.title} description={<>{heading.description} {button}</>} picker={picker} line={line} actions={actions}
    panel={at ? <PluginPanel key={at.id} item={at} projects={projects} project={project} data={data} manages={manages(at.plugin)} machine={machineOf(at.plugin)} away={isAway(at.plugin)} mayTurnOn={(id) => at.plugin.mine || led.some((entry) => entry.id === id)}
      twin={at.plugin.mine && (data.plugins ?? []).some(({ mine, connection, grants }) => !mine && connection.label === at.name && connection.enabled && grants.size > 0)}
      said={said} failed={failed} line={line} onSetUp={setUpComposio}
      onRemove={() => setFlow({ remove: at.plugin })} onClose={close} /> : null}>
    {answer}
    {strip !== null && noKey ? <div className="mb-4">{strip}</div> : null}
    {scopes.length && scope === 'all' && project === null && !asked && shown.length > 0 && within('yours').length === 0 ? <div className="mb-3"><Hint>None are yours yet. Connect an app to let your agents use it as you.</Hint></div> : null}
    <ListBar>
      {scopes.length && items.length ? <ListTabs<Scope> label="Belongs to" tabs={scopes.map((id) => ({ id, label: SCOPE_LABEL[id], count: within(id).filter(here).length }))} current={scope} onPick={setPicked} /> : null}
      <ListFilter rows={items.length} value={filter} onChange={setFilter} label="Filter plugins" />
    </ListBar>
    {shown.length ? null : empty}
    {shown.length || off.length ? <div className={shown.length ? '' : 'mt-6'}><ItemList label="Plugins" columns={columns} groups={groups} openId={openId} onOpen={open} /></div> : null}
    {project !== null && !shown.length && !off.length && items.length ? <div className="mt-3"><Button variant="ghost" size="compact" onClick={() => pick(null)}>Show every project’s</Button></div> : null}
    <div className="mt-4 flex flex-col gap-2 empty:hidden">
      {whose === 'team' && shown.length ? <Note>Other people’s own plugins aren’t listed here.</Note> : null}
      {items.length && projects.length ? <Note>Is a tool missing? <button type="button" className="rounded-sm underline underline-offset-2" onClick={() => setFlow('tools')}>See which tools agents get</button></Note> : null}
    </div>
    {strip !== null && !noKey ? <div className="mt-6">{strip}</div> : null}

    {flow === 'app' ? <ConnectApp {...connecting} apps={data.apps} configured={!noKey} onSetUp={setUpComposio} /> : null}
    {flow === 'server' ? <ConnectServer {...connecting} machines={machines.filter(({ owner }) => owner === undefined || (whose === 'yours' && owner === viewerId))} /> : null}
    {flow === 'computer' ? <ConnectComputerServer {...connecting} machines={machines.filter(({ owner }) => whose === 'team' ? owner === undefined : owner === viewerId)} features={deployment?.machineFeatures ?? {}} /> : null}
    {flow === 'composio' ? <ComposioDialog setup={data.composio} onClose={shut} onSaved={async (done) => { await reload(); said(done); shut(); }} /> : null}
    {flow === 'tools' && projects[0] ? <ToolsDialog projects={projects} start={project ?? projects[0].id} onClose={shut} onFor={(projectId) => {
      const on = (data.plugins ?? []).filter(({ connection }) => connection.enabled).filter((plugin, _, all) => plugin.mine || !all.some(({ mine, connection, grants }) => mine && connection.id === plugin.connection.id && grants.get(projectId)?.enabled === true));
      return { agent: on.filter((plugin) => ['all', 'project'].includes(placeIn(plugin, projectId) ?? 'off')), workspacesOnly: on.filter((plugin) => placeIn(plugin, projectId) === 'workspaces') };
    }} /> : null}
    {flow === 'disconnect-mine' || flow === 'disconnect-everybody' ? <DisconnectAppsDialog everyone={flow === 'disconnect-everybody'} line={{ said, failed }} onChanged={() => void reload()} onClose={shut} /> : null}
    {flow === 'turn-on' && lead ? <TurnOnDialog noun="plugin" projects={led} start={lead.id} onClose={shut} off={(projectId) => teamOff(projectId).map((plugin) => ({ id: plugin.key, name: plugin.connection.label, detail: pluginCan(plugin.connection), busy: data.busy(plugin.key) }))}
      turnOn={(key, projectId) => data.setPlaces(data.now(key), [projectId], 'all')} /> : null}
    {flow !== null && typeof flow === 'object' ? <RemoveDialog plugin={flow.remove} on={projects.filter(({ id }) => onProjects(flow.remove).has(id)).map(({ name }) => name)} onClose={shut} act={async () => {
      const { key, connection } = flow.remove;
      const { scope: scopeNow, id: connectionId } = connection;
      const refusal = await data.run(key, 'Remove the plugin', async () => {
        const input = { scope: scopeNow, connectionId, expectedRevision: data.now(key).connection.revision };
        await (connection.transport.type === 'composio' ? valueOf(rpcClient.mcp.composio.disconnect(input)) : valueOf(rpcClient.mcp.connections.delete(input)));
      }, `${connection.label} is removed.`);
      if (refusal !== null) return refusal;
      shut();
      close();
      await reload();
      return null;
    }} /> : null}
    {ask ? <AnywayDialog ask={ask} machine={machineOf(ask.plugin)?.label ?? 'Its machine'} where={ask.projectIds.length > 1 ? 'every project' : listed.format(ask.projectIds.map(projectName))} onClose={data.forgetAsk}
      act={async () => { const refusal = await data.setPlaces(ask.plugin, ask.projectIds, ask.place, true); if (refusal === null) data.forgetAsk(); return refusal; }} /> : null}
  </SettingsCanvas>;
}

/** One plugin. `mayTurnOn`: whether the viewer turns it on and off in a project. `twin`: the team has a plugin of the same
 * name on. `onSetUp`: opens Composio's key, for those who may set it. */
function PluginPanel({ item, projects, project, data, manages, machine, away, mayTurnOn, twin, said, failed, line, onSetUp, onRemove, onClose }: {
  item: PluginItem; projects: readonly NamedProject[]; project: string | null; data: PluginData; manages: boolean; machine: SettingsMachineView | null; away: boolean; mayTurnOn(projectId: string): boolean; twin: boolean;
  said(text: string): void; failed(text: string): void; line: ReactNode; onSetUp?: () => void; onRemove(): void; onClose(): void;
}) {
  const { plugin, status, on } = item;
  const { key, connection, mine } = plugin;
  const { transport, label } = connection;
  const [signing, setSigning] = useState(false);
  const busy = data.busy(key) || signing;
  const names = projects.filter(({ id }) => on.has(id)).map(({ name }) => name);
  const where = names.length > 3 ? `${names.length} projects` : listed.format(names);
  const at = machine?.label ?? 'Its machine';
  const kept = connection.target.kind === 'machine' && transport.type === 'stdio' ? transport.environment.filter(({ secret }) => secret.source === 'machine').map(({ name }) => name) : [];
  const secrets = transport.type === 'stdio' ? transport.environment : transport.type === 'composio' ? [] : transport.headers;
  const gets = [...new Set(secrets.filter(({ secret }) => secret.source !== 'machine').map(({ secret }) => secret.name))];
  const signIn = async () => {
    setSigning(true);
    const input = { scope: connection.scope, connectionId: connection.id };
    try {
      await inWindow(transport.type === 'composio' ? 'gitspace-composio' : 'gitspace-mcp-sign-in', async () => transport.type === 'composio'
        ? (await valueOf(rpcClient.mcp.composio.reconnect(input))).redirectUrl : (await valueOf(rpcClient.mcp.connections.signIn(input))).authorizationUrl);
      await data.reload();
    } catch (error) { failed(refusalOf(error, `Sign in to ${label}`)); }
    finally { setSigning(false); }
  };
  const check = async () => {
    setSigning(true);
    try {
      const now = await valueOf(rpcClient.mcp.composio.refresh({ scope: connection.scope, connectionId: connection.id }));
      await data.reload();
      said(now.status === 'ready' ? `${label} is connected.` : `${label} isn’t connected yet.`);
    } catch (error) { failed(refusalOf(error, `Check ${label}`)); }
    finally { setSigning(false); }
  };
  const again = connection.status === 'expired' ? ' again' : '';
  const waits = names.length ? `Agents in ${where} can’t use it until ${manages ? 'you do' : 'an Owner or Admin signs in for the team'}.` : 'No project uses it yet.';
  const top = !connection.enabled ? null
    : away ? <Callout title={`${at} isn’t running.`}><span>Agents see the tools it last listed. Calls are refused until it is back.</span></Callout>
    : transport.type === 'composio' && data.composio?.configured === false ? <Callout warn={onSetUp !== undefined} title="Composio has no key." actions={onSetUp ? <Button variant="primary" size="compact" onClick={onSetUp}>Set up Composio…</Button> : undefined}>
      <span>Apps connected through it don’t work until it has one.</span></Callout>
    : connection.status === 'connecting' ? <Callout title={`Waiting for ${label}.`} actions={manages && transport.type === 'composio' ? <><Button variant="tertiary" size="compact" loading={signing} disabled={busy} onClick={() => void check()}>Check now</Button>
      <Button variant="tertiary" size="compact" disabled={busy} onClick={() => void signIn()}>Open its window again…</Button></> : undefined}><span>Finish signing in in its window. It connects here when you do.</span></Callout>
    : connection.status === 'sign-in-required' || connection.status === 'expired' ? <Callout warn={manages && names.length > 0} title={!manages ? 'Not signed in.' : again ? `The sign-in to ${label} ran out.` : `${label} needs you to sign in.`}
      actions={manages ? <Button variant="primary" size="compact" loading={signing} disabled={busy} onClick={() => void signIn()}>{`Sign in to ${label}${again}…`}</Button> : undefined}>
      <span>{waits}</span>{manages && !mine ? <span>Sign in with the account the whole team’s agents should use, not your own.</span> : null}</Callout>
    : connection.status === 'failed' ? <Callout warn={manages} title="It failed the last time it was used." actions={manages && transport.type === 'composio' ? <Button variant="primary" size="compact" loading={signing} disabled={busy} onClick={() => void signIn()}>{`Sign in to ${label} again…`}</Button> : undefined}>
      <span>{connection.statusMessage ?? 'It gave no reason.'}</span></Callout>
    : kept.length && manages && connection.status !== 'ready' ? <Callout title={`It doesn’t start until ${at} has ${listed.format(kept)}.`}><span>On that computer, run:</span>
      {kept.map((name) => <InputCopy key={name} size="compact" className="w-full" value={`gitspace machine mcp env set ${connection.id} ${name}`} />)}</Callout>
    : null;
  return <SidePanel id={key} title={label} badge={<ScopeBadge whose={mine ? 'yours' : 'team'} />} detail={<><StatusText status={status} />{transport.type === 'composio' ? <span>Signs in as {mine ? 'you' : 'the team’s account'}</span> : null}</>} line={line} onClose={onClose}
    footer={manages ? <>
      {connection.enabled ? <Button variant="tertiary" size="compact" disabled={busy} onClick={() => data.setEnabled(plugin, false)}>Turn off everywhere</Button> : null}
      <Button variant="ghost" size="compact" className="ml-auto text-destructive" disabled={busy} onClick={onRemove}>Remove…</Button>
    </> : null}>
    {top}
    <PanelSection title="On in">
      {connection.enabled ? <OnIn projects={projects} picked={project} own={mine} disabled={busy} may={mayTurnOn} setAt={(projectId) => placeIn(plugin, projectId)}
        onSet={(projectId, place) => void data.setPlaces(plugin, [projectId], place ?? 'off')}
        everywhere={{ label: (count) => count === projects.length ? `Turn on in all ${count} projects` : `Turn on in the ${count} you lead`, onPick: (ids) => void data.setPlaces(plugin, ids, 'all') }} />
        : <OffEverywhere projects={projects} back={on} disabled={busy} onTurnOn={manages ? () => data.setEnabled(plugin, true) : undefined} />}
      {connection.enabled && !projects.some(({ id }) => mayTurnOn(id)) ? <Hint>A Lead of a project can turn it on or off there.</Hint> : null}
      {twin ? <Hint>The team connects this app too. When you message an agent, yours is used.</Hint> : null}
    </PanelSection>
    {mine && connection.enabled && connection.target.kind !== 'machine' && transport.type !== 'stdio' ? <PanelSection title="Your personal agent">
      <Switch label="Let it use this plugin" checked={plugin.assistant} disabled={busy} onToggle={() => data.setAssistant(plugin, !plugin.assistant)} />
      <Hint>When you ask it something in ⌘K, in Slack or through an app, it can use {label} with your login. In a Slack channel only you see what comes from it.</Hint>
    </PanelSection> : null}
    {transport.type === 'composio' ? <PluginTools plugin={plugin} manages={manages} data={data} /> : null}
    <PanelSection title="Details">
      <Summary rows={[
        ['Connected through', transport.type === 'composio' ? 'Composio' : connection.target.kind === 'machine' ? `MCP server on ${machine?.label ?? 'a removed computer'}` : transport.type === 'stdio' ? 'MCP server each workspace runs' : 'MCP server at a web address'],
        ...(transport.type === 'composio' ? [] : [
          [transport.type === 'stdio' ? 'Command' : 'Address', <code key="at" className="font-mono text-caption [overflow-wrap:anywhere]">{serverAt(connection)}</code>] as const,
          ...(gets.length ? [['Secrets it gets', <code key="gets" className="font-mono text-caption [overflow-wrap:anywhere]">{gets.join(', ')}</code>] as const] : []),
          ...(kept.length ? [[`Kept on ${at}`, <code key="kept" className="font-mono text-caption [overflow-wrap:anywhere]">{kept.join(', ')}</code>] as const] : []),
          ['Connection ID', <code key="id" className="font-mono text-caption [overflow-wrap:anywhere]">{connection.id}</code>] as const,
          ['Timeout', `${connection.timeoutMs / 1000} seconds`] as const,
        ]),
      ]} />
    </PanelSection>
  </SidePanel>;
}

/** What agents may do with an app: a switch for each kind of its tools, and one for each tool behind "Show all". Each saves
 * at once. Whoever doesn't manage the plugin reads them. */
function PluginTools({ plugin, manages, data }: { plugin: Plugin; manages: boolean; data: PluginData }) {
  const { key, connection } = plugin;
  const { scope, id: connectionId, transport, status } = connection;
  const [read, setRead] = useState<{ tools: readonly ComposioPluginToolRpcView[] } | { refusal: string } | null>(null);
  const [all, setAll] = useState(false);
  const load = useCallback(async () => {
    setRead(null);
    const answer = await rpcClient.mcp.composio.tools({ scope, connectionId });
    setRead(answer.status === 'ok' ? { tools: answer.value } : { refusal: refusalOf(answer.error, 'Read its tools') });
  }, [scope, connectionId]);
  // An app that isn't signed in lists nothing.
  const ready = status === 'ready';
  useEffect(() => { if (ready) void load(); }, [ready, load]);
  if (transport.type !== 'composio') return null;
  const { groups, allow, deny } = transport.toolPolicy;
  const policy = { groups: { ...groups }, allow: [...allow], deny: [...deny] };
  const tools = read !== null && 'tools' in read ? read.tools : null;
  const disabled = !manages || tools === null || data.busy(key);
  const allowed = (tool: ComposioPluginToolRpcView) => allow.includes(tool.slug) || (groups[composioToolGroup(tool)] && !deny.includes(tool.slug));
  return <PanelSection title="What agents may do with it">
    {COMPOSIO_TOOL_GROUPS.map(({ group, label }) => {
      const members = tools?.filter((tool) => composioToolGroup(tool) === group) ?? [];
      const some = members.filter(allowed).length;
      const mixed = tools !== null && (groups[group] ? some < members.length : some > 0);
      return <div key={group} className="flex flex-col"><Switch label={label} checked={groups[group]} disabled={disabled} onToggle={() => {
        if (tools === null) return;
        data.setTools(plugin, setComposioToolGroup(pruneComposioToolPolicy(policy, tools), tools, group, !groups[group]), `Agents may ${groups[group] ? 'not ' : ''}use ${connection.label}’s ${label.toLowerCase()} tools${groups[group] ? ' any more' : ''}.`);
      }} /><span className="pl-2.5 text-caption text-muted-foreground">{GROUP_DOES[group][1]}{mixed ? `. ${some} of ${members.length} allowed` : ''}</span></div>;
    })}
    {all && tools ? COMPOSIO_TOOL_GROUPS.map(({ group, label }) => ({ label, members: tools.filter((tool) => composioToolGroup(tool) === group), group })).filter(({ members }) => members.length).map(({ group, label, members }) => <div key={group} role="group" aria-label={`${label} tools`} className="flex flex-col">
      <span className="pt-2 text-caption text-muted-foreground">{label}</span>
      {members.map((tool) => <Switch key={tool.slug} label={tool.name} checked={allowed(tool)} disabled={disabled} onToggle={() => data.setTools(plugin, setComposioTool(pruneComposioToolPolicy(policy, tools), tool, !allowed(tool)), `Agents may ${allowed(tool) ? 'not use' : 'use'} ${tool.name}${allowed(tool) ? ' any more' : ''}.`)} />)}
    </div>) : null}
    {read !== null && 'refusal' in read ? <><FlowError>{read.refusal}</FlowError><div><Button variant="tertiary" size="compact" onClick={() => void load()}>Try again</Button></div></>
      : !ready ? <Hint>Its tools can be chosen one by one once it is signed in.</Hint> : tools === null ? <Hint>Loading its tools…</Hint>
      : tools.length ? <div><Button variant="ghost" size="compact" aria-expanded={all} onClick={() => setAll((now) => !now)}>{all ? 'Hide the tools' : `Show all ${tools.length} tools`}</Button></div> : <Hint>It lists no tools.</Hint>}
    <Hint>Each switch also covers tools the app adds later.</Hint>
  </PanelSection>;
}
