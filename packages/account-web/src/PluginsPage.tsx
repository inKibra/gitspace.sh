import { rpcErrorMessage } from './rpc-error-message.js';
import {
  DEFAULT_COMPOSIO_TOOL_POLICY,
  composioToolAllowed,
  composioToolGroup,
  type ComposioPluginCatalogRpcView,
  type ComposioPluginToolRpcView,
  type ComposioToolPolicy,
  type DiscoveredMcpToolRpcView,
  type McpConnectionDraftInput,
  type McpConnectionRpcView,
  type McpConnectionScope,
  type ProjectMcpGrantRpcView,
} from '@gitspace/protocol/mcp-contract';
import { COMPOSIO_TOOL_GROUPS, composioToolPolicySummary, pruneComposioToolPolicy, setComposioTool, setComposioToolGroup } from './composio-tool-policy.js';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardGroup,
  CardHeader,
  CardMedia,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  InputField,
  InputGroup,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  Switch,
  TabsSubtle,
  TabsSubtleItem,
  TabsSubtlePanel,
  useShape,
} from '@gitspace/ui';
import { AlertCircle, Cloud01, Link03, Plus, PuzzlePiece01, RefreshCcw01, SearchMd, Server01, Trash01 } from '@untitledui/icons';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { glyph } from './glyph.js';
import { EmptyState, PageCanvas, PageHeader } from './GitSpaceShell.js';
import { ProjectAssignmentMatrix } from './ProjectAssignmentMatrix.js';
import { BrowserPlugins, PairChromeDialog, type BrowserPluginsState, type PairChromeRequest } from './BrowserPlugins.js';
import { useToasts } from './toasts.js';
import { AddMachineServer, type ServerMachine, type TestedTool } from './plugins/AddMachineServer.js';

/** Every change names the `scope` of the connection it acts on: the team's or the viewer's own. */
export interface PluginsPageProps {
  /** The plugin providers' account setup (Composio's API key), shown under the header. */
  providers?: ReactNode;
  /** The viewer's own connections and the team's. */
  connections: readonly McpConnectionRpcView[];
  /** Why the viewer can't change the team's plugins (they may still turn them on where they edit project connections),
   * or null when they can. */
  teamRefusal: string | null;
  grants: readonly ProjectMcpGrantRpcView[];
  projects: readonly { id: string; name: string }[];
  onDiscover(projectId: string): Promise<readonly DiscoveredMcpToolRpcView[]>;
  /** `owner`: the person whose machine it is; null for the team's. */
  machines: readonly ServerMachine[];
  /** The principal this browser acts as, whose own machines take their own servers. */
  viewerId: string | null;
  /** Starts a server not yet saved on its machine and lists its tools (`mcp.connections.test`). */
  onTest(scope: McpConnectionScope, connection: McpConnectionDraftInput): Promise<readonly TestedTool[]>;
  composioCatalog: ComposioPluginCatalogRpcView;
  loading?: boolean;
  catalogLoading?: boolean;
  catalogError?: string;
  assignmentsLoading?: boolean;
  error?: string;
  /** `clientSecret` is a pre-registered OAuth client's secret, sent once and never shown again. */
  onCreate(scope: McpConnectionScope, connection: McpConnectionDraftInput, clientSecret: string | undefined): Promise<void>;
  onUpdate(scope: McpConnectionScope, connectionId: string, expectedRevision: number, connection: McpConnectionDraftInput): Promise<void>;
  onDelete(scope: McpConnectionScope, connectionId: string, expectedRevision: number): Promise<void>;
  /** Starts OAuth sign-in for a Streamable HTTP or SSE plugin: the page to open, or null when none is needed. */
  onSignIn(scope: McpConnectionScope, connectionId: string): Promise<string | null>;
  onAuthorizeComposio(scope: McpConnectionScope, toolkit: string, label: string): Promise<string>;
  /** Starts a fresh Composio authorization for an expired or failed plugin: the page to open. */
  onReconnectComposio(scope: McpConnectionScope, connectionId: string): Promise<string>;
  onRefreshComposio(scope: McpConnectionScope, connectionId: string): Promise<void>;
  onLoadComposioTools(scope: McpConnectionScope, connectionId: string): Promise<readonly ComposioPluginToolRpcView[]>;
  onUpdateComposioTools(scope: McpConnectionScope, connectionId: string, expectedRevision: number, toolPolicy: ComposioToolPolicy): Promise<void>;
  onDisconnectComposio(scope: McpConnectionScope, connectionId: string, expectedRevision: number): Promise<void>;
  /** `confirmOffline`: turn it on although the machine its server is pinned to is offline (the account refuses otherwise). */
  onSetGrant(projectId: string, connectionId: string, projectSpaceEnabled: boolean, workspacesEnabled: boolean, expectedRevision: number, confirmOffline: boolean): Promise<void>;
  onRevokeGrant(projectId: string, connectionId: string, expectedRevision: number): Promise<void>;
  onRefresh(): Promise<void>;
  /** Plugins → Browsers: your paired Chromes and their project approvals. */
  browsers: BrowserPluginsState;
}

type Transport = 'stdio' | 'http' | 'sse';
type SignInMethod = 'auto' | 'metadata-document' | 'preregistered';
type Target = 'workspace' | 'machine';

const SearchGlyph = glyph(SearchMd);
const ServerGlyph = glyph(Server01);
const LinkGlyph = glyph(Link03);
const CloudGlyph = glyph(Cloud01);
const PlusGlyph = glyph(Plus);
const RefreshGlyph = glyph(RefreshCcw01);

function selectOptions(options: readonly { value: string; label: ReactNode }[]): ReactNode {
  return <SelectContent>{options.map((option, index) => <SelectItem value={option.value} index={index} key={option.value}>{option.label}</SelectItem>)}</SelectContent>;
}

function customConnectionDraft(connection: McpConnectionRpcView, enabled = connection.enabled): McpConnectionDraftInput {
  if (connection.target.kind === 'cloud' || connection.transport.type === 'composio') throw new Error('Composio plugins cannot be edited as custom plugins');
  return { id: connection.id, label: connection.label, enabled, target: connection.target, transport: connection.transport, timeoutMs: connection.timeoutMs };
}

function bindings(source: string) {
  return source.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const separator = line.indexOf('=');
    if (separator <= 0 || separator === line.length - 1) throw new Error('Secret bindings must use DESTINATION=PROJECT_SECRET, one per line.');
    return { name: line.slice(0, separator).trim(), secret: { source: 'project' as const, name: line.slice(separator + 1).trim() } };
  });
}

function statusColor(status: McpConnectionRpcView['status']): 'gray' | 'green' | 'blue' | 'amber' | 'red' {
  if (status === 'ready') return 'green';
  if (status === 'connecting') return 'blue';
  if (status === 'offline' || status === 'sign-in-required' || status === 'expired') return 'amber';
  if (status === 'failed') return 'red';
  return 'gray';
}

function Labeled({ label, description, children }: { label: string; description?: string; children: ReactNode }) {
  return <div className="flex flex-col gap-1">
    <span className="pl-2.5 text-body text-muted-foreground">{label}</span>
    {children}
    {description ? <span className="pl-2.5 text-caption text-muted-foreground">{description}</span> : null}
  </div>;
}

function MultilineField({ value, onChange, placeholder, label }: { value: string; onChange(value: string): void; placeholder?: string; label: string }) {
  const shape = useShape();
  return <textarea aria-label={label} value={value} placeholder={placeholder} rows={3} spellCheck={false} onChange={(event) => onChange(event.currentTarget.value)} className={`${shape.input} w-full resize-y border border-border bg-surface-2 p-2 font-mono text-body text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]`} />;
}

export function PluginsPage(props: PluginsPageProps) {
  const [creatingCustom, setCreatingCustom] = useState(false);
  const [addingServer, setAddingServer] = useState(false);
  const [connectingToolkit, setConnectingToolkit] = useState<string | null>(null);
  const [accountLabel, setAccountLabel] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [id, setId] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [target, setTarget] = useState<Target>('workspace');
  // `?tab=browsers` opens Browsers; `&pair=<project>` also opens the pairing dialog with that project chosen,
  // `&resume=<pairingId>` (an extension that paired itself from its folder) that pairing's dialog where Resume opens it,
  // and `&manage=<pairingId>` (Approve… in a Chrome's popup) that Chrome's Manage Chrome.
  const [linked] = useState(() => typeof window === 'undefined' ? new URLSearchParams() : new URLSearchParams(window.location.search));
  const [tab, setTab] = useState(() => linked.get('tab') === 'browsers' ? 2 : props.connections.some((connection) => connection.transport.type !== 'composio') ? 1 : 0);
  // Team | Yours: the team's plugins, or the viewer's own.
  const [scope, setScope] = useState<McpConnectionScope>('team');
  const [pairing, setPairing] = useState<PairChromeRequest | null>(() => linked.get('resume') ? { projectId: null, pairingId: linked.get('resume')! } : linked.has('pair') ? { projectId: linked.get('pair') || null } : null);
  useEffect(() => {
    if (!linked.has('pair') && !linked.has('manage') && !linked.has('resume')) return;
    const url = new URL(window.location.href);
    url.searchParams.delete('pair');
    url.searchParams.delete('manage');
    url.searchParams.delete('resume');
    window.history.replaceState(window.history.state, '', url);
  }, [linked]);
  const [machineId, setMachineId] = useState('');
  const [transport, setTransport] = useState<Transport>('http');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('[]');
  const [url, setUrl] = useState('');
  const [signInMethod, setSignInMethod] = useState<SignInMethod>('auto');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [secretBindings, setSecretBindings] = useState('');
  const [timeoutMs, setTimeoutMs] = useState('30000');
  const [composioTools, setComposioTools] = useState<readonly ComposioPluginToolRpcView[]>([]);
  const [toolPolicy, setToolPolicy] = useState<ComposioToolPolicy>(DEFAULT_COMPOSIO_TOOL_POLICY);
  const [toolsLoading, setToolsLoading] = useState(false);
  const [diagnosticProjectId, setDiagnosticProjectId] = useState('');
  const [discoveredTools, setDiscoveredTools] = useState<readonly DiscoveredMcpToolRpcView[] | null>(null);
  // A grant turned on for a server whose machine is offline, waiting for the person to confirm it.
  const [offlineGrant, setOfflineGrant] = useState<{ projectId: string; connectionId: string; reason: string; projectSpaceEnabled: boolean; workspacesEnabled: boolean; revision: number } | null>(null);
  /** Why a server pinned to a machine can't run now: "Unavailable: <machine> is offline", as the account says it; null when it can. */
  const unavailable = (connection: McpConnectionRpcView): string | null => {
    if (connection.target.kind !== 'machine') return null;
    const machineId = connection.target.machineId;
    const machine = props.machines.find((candidate) => candidate.id === machineId);
    return machine?.state === 'online' ? null : `Unavailable: ${machine?.label ?? machineId} is offline`;
  };

  const normalizedQuery = query.trim().toLowerCase();
  const scoped = props.connections.filter((connection) => connection.scope === scope);
  // A team plugin is changed only by those who manage the team's plugins; anyone sees it and its project grants.
  const editable = scope === 'personal' || props.teamRefusal === null;
  const customConnections = scoped.filter((connection) => connection.transport.type !== 'composio');
  const composioConnections = scoped.filter((connection) => connection.transport.type === 'composio');
  const visibleCustom = customConnections.filter((connection) => `${connection.label} ${connection.id} ${connection.transport.type}`.toLowerCase().includes(normalizedQuery));
  const visibleComposio = composioConnections.filter((connection) => `${connection.label} ${connection.id} ${connection.transport.type === 'composio' ? connection.transport.toolkit : ''}`.toLowerCase().includes(normalizedQuery));
  const visibleToolkits = props.composioCatalog.toolkits.filter((toolkit) => `${toolkit.name} ${toolkit.slug} ${toolkit.description ?? ''}`.toLowerCase().includes(normalizedQuery));
  const expandedConnection = expanded === null ? null : scoped.find((connection) => connection.id === expanded) ?? null;
  const connectedToolkit = connectingToolkit ? props.composioCatalog.toolkits.find((toolkit) => toolkit.slug === connectingToolkit) ?? null : null;

  useEffect(() => {
    if (!expandedConnection || expandedConnection.transport.type !== 'composio' || expandedConnection.status !== 'ready') {
      setComposioTools([]);
      setToolPolicy(DEFAULT_COMPOSIO_TOOL_POLICY);
      return;
    }
    let cancelled = false;
    setToolsLoading(true);
    const { groups, allow, deny } = expandedConnection.transport.toolPolicy;
    setToolPolicy({ groups: { ...groups }, allow: [...allow], deny: [...deny] });
    void props.onLoadComposioTools(expandedConnection.scope, expandedConnection.id).then((tools) => {
      if (!cancelled) setComposioTools(tools);
    }).catch((failure: unknown) => {
      if (!cancelled) setActionError(rpcErrorMessage(failure, 'Load integration tools'));
    }).finally(() => {
      if (!cancelled) setToolsLoading(false);
    });
    return () => { cancelled = true; };
  }, [expandedConnection?.scope, expandedConnection?.id, expandedConnection?.revision]);

  const settle = async (key: string, action: () => Promise<void>) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(key);
    setActionError(null);
    try { await action(); }
    catch (failure) { setActionError(rpcErrorMessage(failure, 'Integration operation')); }
    finally { pendingRef.current = false; setPending(null); }
  };

  const createCustom = async () => settle('create-custom', async () => {
    const selectedTarget = target === 'workspace' ? { kind: 'workspace' as const } : { kind: 'machine' as const, machineId };
    if (selectedTarget.kind === 'machine' && !selectedTarget.machineId) throw new Error('Choose the machine that can reach this MCP server.');
    const secret = transport !== 'stdio' && signInMethod === 'preregistered' && clientSecret.trim() ? clientSecret.trim() : undefined;
    const signIn = signInMethod === 'auto' ? {} : { signIn: signInMethod === 'metadata-document' ? { method: 'metadata-document' as const } : { method: 'preregistered' as const, clientId: clientId.trim(), hasSecret: secret !== undefined } };
    const nextTransport: McpConnectionDraftInput['transport'] = transport === 'stdio'
      ? { type: 'stdio', command: command.trim(), args: JSON.parse(args) as string[], cwd: null, environment: bindings(secretBindings) }
      : { type: transport, url: url.trim(), headers: bindings(secretBindings), ...signIn };
    await props.onCreate(scope, { id: id.trim(), label: label.trim(), enabled: true, target: selectedTarget, transport: nextTransport, timeoutMs: Number(timeoutMs) }, secret);
    setCreatingCustom(false);
  });

  const authorizeComposio = async () => {
    if (!connectedToolkit || pendingRef.current) return;
    pendingRef.current = true;
    const popup = window.open('', 'gitspace-composio', 'popup,width=720,height=760');
    setPending(`authorize:${connectedToolkit.slug}`);
    setActionError(null);
    try {
      const redirectUrl = await props.onAuthorizeComposio(scope, connectedToolkit.slug, accountLabel.trim() || `${connectedToolkit.name} account`);
      if (popup) popup.location.href = redirectUrl;
      else window.location.assign(redirectUrl);
      setConnectingToolkit(null);
      setAccountLabel('');
    } catch (failure) {
      popup?.close();
      setActionError(rpcErrorMessage(failure, 'Authorize integration'));
    } finally {
      pendingRef.current = false;
      setPending(null);
    }
  };

  /** Opens the popup before the request so browsers treat it as user-initiated; `start` returns the page it loads. */
  const authorizeInPopup = async (key: string, windowName: string, operation: string, start: () => Promise<string | null>) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    const popup = window.open('', windowName, 'popup,width=720,height=760');
    setPending(key);
    setActionError(null);
    try {
      const authorizationUrl = await start();
      if (authorizationUrl === null) { popup?.close(); await props.onRefresh(); }
      else if (popup) popup.location.href = authorizationUrl;
      else window.location.assign(authorizationUrl);
    } catch (failure) {
      popup?.close();
      setActionError(rpcErrorMessage(failure, operation));
    } finally {
      pendingRef.current = false;
      setPending(null);
    }
  };
  const signIn = (connection: McpConnectionRpcView) => authorizeInPopup(`sign-in:${connection.id}`, 'gitspace-mcp-sign-in', 'Sign in', () => props.onSignIn(connection.scope, connection.id));
  const reconnectComposio = (connection: McpConnectionRpcView) => authorizeInPopup(`reconnect:${connection.id}`, 'gitspace-composio', 'Reconnect plugin', () => props.onReconnectComposio(connection.scope, connection.id));

  // The sign-in and Composio callback pages tell their opener when they finish, so the list shows the new state.
  useEffect(() => {
    const signedIn = (event: MessageEvent<unknown>) => {
      if (event.origin === window.location.origin && typeof event.data === 'object' && event.data !== null && 'type' in event.data && (event.data.type === 'gitspace:mcp-sign-in' || event.data.type === 'gitspace:composio-connected')) void props.onRefresh();
    };
    window.addEventListener('message', signedIn);
    return () => window.removeEventListener('message', signedIn);
  }, [props.onRefresh]);

  const error = props.error ?? actionError;
  // The open dialog shows the same error inline.
  useToasts([error && expandedConnection === null && connectedToolkit === null && !creatingCustom ? { key: `plugins:${error}`, tone: 'error', message: error, onDismiss: () => setActionError(null) } : null]);
  return <PageCanvas>
    <PageHeader kicker="Account configuration" title="Plugins" description="The team’s plugins and your own. A plugin reaches agents only in the projects that turn it on. Runtime diagnostics are separate and never required for management." />
    {props.providers ? <div className="flex flex-col gap-3 pb-6">{props.providers}</div> : null}

    {tab !== 2 ? <div className="flex flex-col gap-2 pb-4">
      <TabsSubtle selectedIndex={scope === 'team' ? 0 : 1} onSelect={(index) => { setScope(index === 0 ? 'team' : 'personal'); setExpanded(null); }} idPrefix="plugins-owner" aria-label="Whose plugins">
        <TabsSubtleItem index={0} label={`Team · ${props.connections.filter((connection) => connection.scope === 'team').length}`} />
        <TabsSubtleItem index={1} label={`Yours · ${props.connections.filter((connection) => connection.scope === 'personal').length}`} />
      </TabsSubtle>
      <p data-plugins-owner={scope} className="text-body text-muted-foreground">{scope === 'personal'
        ? 'Your own plugins: used in turns you start and in workspaces you hold, where a project turns them on. Where a team plugin reaches the same service, yours is used.'
        : props.teamRefusal === null
          ? 'The team’s plugins: used where a project turns them on, unless the turn’s starter or a holder has their own for the same service turned on there.'
          : `${props.teamRefusal}: Owners and Admins add and change the team’s plugins. Where you edit a project’s connections, turn one on under Manage plugin.`}</p>
    </div> : null}

    <div className="flex flex-wrap items-center gap-3 pb-4">
      <TabsSubtle selectedIndex={tab} onSelect={setTab} idPrefix="plugins-source" aria-label="Plugin source">
        <TabsSubtleItem index={0} label={`Composio plugins · ${composioConnections.length}`} />
        <TabsSubtleItem index={1} label={`Custom plugins · ${customConnections.length}`} />
        <TabsSubtleItem index={2} label={`Browsers · ${props.browsers.relay?.pairings.filter((browser) => browser.state === 'confirmed').length ?? 0}`} />
      </TabsSubtle>
      <InputGroup className="w-full sm:ml-auto sm:max-w-xs"><InputField index={0} label="Filter plugins" labelHidden icon={SearchGlyph} placeholder="Search plugins" value={query} onChange={setQuery} /></InputGroup>
      <Button variant="ghost" leadingIcon={RefreshGlyph} aria-label="Refresh plugins" onClick={() => void settle('refresh', tab === 2 ? props.browsers.refresh : props.onRefresh)} disabled={pending !== null}>Refresh</Button>
      {tab === 1 ? <Button variant="secondary" leadingIcon={ServerGlyph} onClick={() => setAddingServer(true)}>Add server on a machine</Button> : null}
      {tab === 1 && editable ? <Button variant="primary" leadingIcon={PlusGlyph} onClick={() => setCreatingCustom(true)}>Add custom plugin</Button> : null}
      {tab === 2 ? <Button variant="primary" leadingIcon={PlusGlyph} onClick={() => setPairing({ projectId: null })}>Pair a Chrome</Button> : null}
    </div>

    <TabsSubtlePanel index={0} selectedIndex={tab} idPrefix="plugins-source" className="flex flex-col gap-8">
      <section className="flex flex-col gap-3" aria-labelledby="connected-composio-plugins">
        <div><h2 id="connected-composio-plugins" className="text-subtitle font-medium text-foreground">Connected plugins</h2><p className="text-body text-muted-foreground">Authentication creates a plugin connection. Project access and allowed tools remain separate.</p></div>
        {props.loading ? <EmptyState title="Loading connections…" /> : visibleComposio.length ? <CardGroup orientation="inline" border="outlined" separated>{visibleComposio.map((connection) => {
          if (connection.transport.type !== 'composio') return null;
          const grantCount = props.grants.filter((grant) => grant.connectionId === connection.id && grant.enabled).length;
          return <Card size="compact" key={connection.id}>
            <CardMedia icon={CloudGlyph} />
            <CardHeader><CardTitle>{connection.label}</CardTitle><CardDescription>{connection.transport.toolkit} · Composio managed</CardDescription><span className="text-caption tabular-nums text-muted-foreground">{composioToolPolicySummary(connection.transport.toolPolicy)} · {grantCount} project grants</span>{connection.statusMessage ? <span className="flex items-center gap-1 text-caption text-destructive"><AlertCircle width={12} height={12} strokeWidth={1.5} />{connection.statusMessage}</span> : null}</CardHeader>
            <CardFooter className="gap-2"><Badge color={statusColor(connection.status)}>{connection.status}</Badge>{editable && connection.status === 'connecting' ? <Button variant="ghost" loading={pending === `refresh:${connection.id}`} onClick={() => void settle(`refresh:${connection.id}`, () => props.onRefreshComposio(connection.scope, connection.id))}>Check connection</Button> : null}{editable && (connection.status === 'expired' || connection.status === 'failed') ? <Button variant="primary" disabled={pending !== null} loading={pending === `reconnect:${connection.id}`} onClick={() => void reconnectComposio(connection)}>Reconnect</Button> : null}<Button variant="ghost" onClick={() => setExpanded(connection.id)}>Manage plugin</Button>{editable ? <Button variant="tertiary" size="icon-compact" aria-label={`Disconnect ${connection.label}`} onClick={() => void settle(`disconnect:${connection.id}`, () => props.onDisconnectComposio(connection.scope, connection.id, connection.revision))}><Trash01 width={16} height={16} strokeWidth={1.5} /></Button> : null}</CardFooter>
          </Card>;
        })}</CardGroup> : <EmptyState title="No Composio plugins connected" description={editable ? 'Choose a plugin below and connect an account. Connecting alone does not grant an agent access.' : 'Owners and Admins connect the team’s Composio plugins.'} />}
      </section>

      <section className="flex flex-col gap-3" aria-labelledby="available-composio-plugins">
        <div><h2 id="available-composio-plugins" className="text-subtitle font-medium text-foreground">Available plugins</h2><p className="text-body text-muted-foreground">Composio manages authentication and credential refresh. GitSpace controls every project and tool grant.</p></div>
        {props.catalogLoading ? <EmptyState title="Loading plugin catalog…" /> : props.catalogError ? <EmptyState title="Plugin catalog unavailable" description={props.catalogError} /> : !props.composioCatalog.configured
          ? <EmptyState icon={<Cloud01 width={22} height={22} strokeWidth={1.5} />} title="Set up Composio to connect plugins" description="Add your Composio API key once under Plugin providers. GitSpace validates and encrypts it for this account." action={<Button variant="primary" asChild><a href="/settings?page=plugins&amp;setup=composio">Set up Composio</a></Button>} />
          : visibleToolkits.length ? <CardGroup orientation="inline" border="outlined" separated>{visibleToolkits.map((toolkit) => <Card size="compact" key={toolkit.slug}>
            <CardMedia icon={CloudGlyph} />
            <CardHeader><CardTitle>{toolkit.name}</CardTitle><CardDescription>{toolkit.description ?? `Connect ${toolkit.name} through Composio.`}</CardDescription><span className="text-caption tabular-nums text-muted-foreground">{toolkit.toolsCount} available tools</span></CardHeader>
            {editable ? <CardFooter><Button variant="secondary" leadingIcon={LinkGlyph} onClick={() => { setConnectingToolkit(toolkit.slug); setAccountLabel(`${toolkit.name} account`); }}>Connect plugin</Button></CardFooter> : null}
          </Card>)}</CardGroup> : <EmptyState title="No matching Composio plugins" description="Change the filter to search the plugin catalog." />}
      </section>
    </TabsSubtlePanel>

    <TabsSubtlePanel index={1} selectedIndex={tab} idPrefix="plugins-source">
      {props.loading ? <EmptyState title="Loading custom plugins…" /> : visibleCustom.length ? <CardGroup orientation="inline" border="outlined" separated>{visibleCustom.map((connection) => {
        const grantCount = props.grants.filter((grant) => grant.connectionId === connection.id && grant.enabled).length;
        const targetMachineId = connection.target.kind === 'machine' ? connection.target.machineId : null;
        const targetLabel = targetMachineId ? props.machines.find((machine) => machine.id === targetMachineId)?.label ?? targetMachineId : 'Workspace sandbox';
        const transportLabel = connection.transport.type === 'http' ? 'Streamable HTTP' : connection.transport.type;
        return <Card size="compact" key={connection.id}>
          <CardMedia icon={connection.transport.type === 'stdio' ? ServerGlyph : LinkGlyph} />
          <CardHeader><CardTitle>{connection.label}</CardTitle><CardDescription>{transportLabel} · {targetLabel}</CardDescription><span className="text-caption tabular-nums text-muted-foreground"><span className="font-mono">{connection.id}</span> · {grantCount} project grants</span>{unavailable(connection) ?? connection.statusMessage ? <span className="flex items-center gap-1 text-caption text-destructive"><AlertCircle width={12} height={12} strokeWidth={1.5} />{unavailable(connection) ?? connection.statusMessage}</span> : null}</CardHeader>
          <CardFooter className="gap-2"><Badge color={statusColor(connection.status)}>{connection.status}</Badge>{editable && connection.status === 'sign-in-required' && connection.transport.type !== 'stdio' ? <Button variant="primary" disabled={pending !== null} onClick={() => void signIn(connection)}>Sign in</Button> : null}<Button variant="ghost" onClick={() => setExpanded(connection.id)}>Manage plugin</Button><Switch checked={connection.enabled} label={connection.enabled ? 'Enabled' : 'Disabled'} disabled={pending !== null || !editable} onToggle={() => void settle(`connection:${connection.id}`, () => props.onUpdate(connection.scope, connection.id, connection.revision, customConnectionDraft(connection, !connection.enabled)))} />{editable ? <Button variant="tertiary" size="icon-compact" aria-label={`Delete ${connection.label}`} onClick={() => void settle(`delete:${connection.id}`, () => props.onDelete(connection.scope, connection.id, connection.revision))}><Trash01 width={16} height={16} strokeWidth={1.5} /></Button> : null}</CardFooter>
        </Card>;
      })}</CardGroup> : <EmptyState icon={<PuzzlePiece01 width={22} height={22} strokeWidth={1.5} />} title={customConnections.length ? 'No matching custom plugins' : 'No custom plugins connected'} description={customConnections.length ? 'Change the filter to see these custom plugins.' : 'Connect a local stdio, Streamable HTTP, or SSE MCP server.'} action={customConnections.length || !editable ? undefined : <Button variant="primary" leadingIcon={PlusGlyph} onClick={() => setCreatingCustom(true)}>Add custom plugin</Button>} />}
    </TabsSubtlePanel>
    <TabsSubtlePanel index={2} selectedIndex={tab} idPrefix="plugins-source">
      <BrowserPlugins projects={props.projects} browsers={props.browsers} query={query} onPair={setPairing} manage={linked.get('manage')} />
    </TabsSubtlePanel>
    {pairing ? <PairChromeDialog request={pairing} projects={props.projects} browsers={props.browsers} onClose={() => setPairing(null)} /> : null}
    {addingServer ? <AddMachineServer teamRefusal={props.teamRefusal} viewerId={props.viewerId} machines={props.machines} projects={props.projects} onTest={props.onTest} onCreate={props.onCreate} onSetGrant={props.onSetGrant} onClose={() => setAddingServer(false)} /> : null}
    {tab !== 2 ? <section aria-label="Runtime diagnostics" className="mt-8 flex flex-col gap-3 border-t border-border pt-6">
      <h2 className="text-subtitle font-semibold">Runtime diagnostics</h2>
      <p className="text-body text-muted-foreground">Discover granted tools for a project from the cloud. HTTP connections do not need a machine. Stdio servers use the project’s authorized machine placement; discovery may start those servers.</p>
      <div className="flex flex-wrap gap-3"><Select value={diagnosticProjectId} disabled={pending !== null} onValueChange={(id) => { setDiagnosticProjectId(id); setDiscoveredTools(null); }}><SelectTrigger aria-label="Diagnostic project" placeholder="Choose project" />{selectOptions(props.projects.map((project) => ({ value: project.id, label: project.name })))}</Select><Button variant="secondary" disabled={pending !== null || !diagnosticProjectId} loading={pending === 'discover'} onClick={() => void settle('discover', async () => { setDiscoveredTools(null); setDiscoveredTools(await props.onDiscover(diagnosticProjectId)); })}>Discover runtime tools</Button></div>
      {discoveredTools ? <><p role="status" className="text-caption tabular-nums text-muted-foreground">{discoveredTools.length} discovered tools · project space {props.projects.find((project) => project.id === diagnosticProjectId)?.name}</p>{discoveredTools.map((tool) => <p key={tool.ompToolName} className="text-caption"><code>{tool.ompToolName}</code> · {tool.description ?? tool.name}</p>)}</> : <p className="text-caption text-muted-foreground">Not checked. Connections and assignments remain editable without a machine.</p>}
    </section> : null}

    <Dialog open={expandedConnection !== null} onOpenChange={(open) => { if (!open) setExpanded(null); }}>
      {expandedConnection ? <DialogContent size="lg"><DialogHeader><DialogTitle>{expandedConnection.label}</DialogTitle><DialogDescription>Choose where agents can discover this plugin and, for Composio plugins, which tools they may call.</DialogDescription></DialogHeader>
        {expandedConnection.transport.type === 'composio' ? <div className="flex flex-col gap-3">
          <div><h3 className="text-body font-medium text-foreground">Allowed tools</h3><p className="text-caption text-muted-foreground">Each group&apos;s setting also applies to tools Composio adds later. Switching a single tool records an exception to its group.</p></div>
          {toolsLoading ? <EmptyState title="Loading plugin tools…" /> : composioTools.length ? <div className="flex max-h-[50dvh] flex-col gap-4 overflow-y-auto pr-1">{COMPOSIO_TOOL_GROUPS.map(({ group, label }) => {
            const members = composioTools.filter((tool) => composioToolGroup(tool) === group);
            const allowedCount = members.filter((tool) => composioToolAllowed(toolPolicy, tool)).length;
            return <section key={group} className="flex flex-col gap-2" aria-label={`${label} tools`}>
              <div className="flex items-center justify-between gap-3"><div><h4 className="text-body font-medium text-foreground">{label}</h4><p className="text-caption tabular-nums text-muted-foreground">{allowedCount} of {members.length} allowed</p></div><Switch aria-label={`${label} tools`} checked={toolPolicy.groups[group]} label={toolPolicy.groups[group] ? 'On' : 'Off'} onToggle={() => setToolPolicy((current) => setComposioToolGroup(current, composioTools, group, !current.groups[group]))} /></div>
              {members.length ? <CardGroup border="outlined" separated>{members.map((tool) => {
                const allowed = composioToolAllowed(toolPolicy, tool);
                return <Card size="compact" key={tool.slug}><CardHeader><CardTitle>{tool.name}</CardTitle><CardDescription>{tool.description ?? tool.slug}</CardDescription><span className="text-caption text-muted-foreground"><span className="font-mono">{tool.slug}</span>{allowed !== toolPolicy.groups[group] ? ' · Exception' : ''}</span></CardHeader><CardFooter><Switch checked={allowed} label={allowed ? 'Allowed' : 'Denied'} onToggle={() => setToolPolicy((current) => setComposioTool(current, tool, !composioToolAllowed(current, tool)))} /></CardFooter></Card>;
              })}</CardGroup> : <p className="text-caption text-muted-foreground">No {label.toLowerCase()} tools yet.</p>}
            </section>;
          })}</div> : <EmptyState title="No tools available" description={expandedConnection.status === 'ready' ? 'Composio did not return tools for this plugin.' : 'Finish connecting this plugin before choosing tools.'} />}
          <Button variant="secondary" disabled={pending !== null || !editable || expandedConnection.status !== 'ready' || toolsLoading} loading={pending === `tools:${expandedConnection.id}`} onClick={() => void settle(`tools:${expandedConnection.id}`, () => props.onUpdateComposioTools(expandedConnection.scope, expandedConnection.id, expandedConnection.revision, pruneComposioToolPolicy(toolPolicy, composioTools)))}>Save tool settings</Button>
        </div> : null}
        <ProjectAssignmentMatrix projects={props.projects} assignments={props.grants.filter((candidate) => candidate.connectionId === expandedConnection.id).map((candidate) => ({ projectId: candidate.projectId, projectSpaceEnabled: candidate.enabled && candidate.projectSpaceEnabled, workspacesEnabled: candidate.enabled && candidate.workspacesEnabled }))} defaultProjectSpaceEnabled={false} defaultWorkspacesEnabled={false} unassignedLabel="Not granted" resetLabel="Revoke" disabled={pending !== null || props.assignmentsLoading || offlineGrant !== null} onReset={(projectId) => { const grant = props.grants.find((candidate) => candidate.connectionId === expandedConnection.id && candidate.projectId === projectId); if (grant) void settle(`revoke:${projectId}:${expandedConnection.id}`, () => props.onRevokeGrant(projectId, expandedConnection.id, grant.revision)); }} onChange={(assignment) => {
          const current = props.grants.find((candidate) => candidate.connectionId === expandedConnection.id && candidate.projectId === assignment.projectId);
          const reason = assignment.projectSpaceEnabled || assignment.workspacesEnabled ? unavailable(expandedConnection) : null;
          if (reason !== null) setOfflineGrant({ projectId: assignment.projectId, connectionId: expandedConnection.id, reason, projectSpaceEnabled: assignment.projectSpaceEnabled, workspacesEnabled: assignment.workspacesEnabled, revision: current?.revision ?? 0 });
          else void settle(`grant:${assignment.projectId}:${expandedConnection.id}`, () => props.onSetGrant(assignment.projectId, expandedConnection.id, assignment.projectSpaceEnabled, assignment.workspacesEnabled, current?.revision ?? 0, false));
        }} />
        {offlineGrant !== null && offlineGrant.connectionId === expandedConnection.id ? <div role="alert" className="flex flex-col gap-2 border border-border bg-surface-2 p-3">
          <p className="text-body text-foreground">{offlineGrant.reason}. Turn {expandedConnection.label} on in {props.projects.find((project) => project.id === offlineGrant.projectId)?.name ?? 'this project'} anyway? Agents there see the tools it last listed, and its calls are refused until the machine is back online.</p>
          <div className="flex gap-2"><Button variant="secondary" onClick={() => setOfflineGrant(null)}>Cancel</Button><Button variant="primary" onClick={() => { const confirmed = offlineGrant; setOfflineGrant(null); void settle(`grant:${confirmed.projectId}:${confirmed.connectionId}`, () => props.onSetGrant(confirmed.projectId, confirmed.connectionId, confirmed.projectSpaceEnabled, confirmed.workspacesEnabled, confirmed.revision, true)); }}>Turn on anyway</Button></div>
        </div> : null}
        {props.assignmentsLoading ? <p role="status" className="text-caption text-muted-foreground">Loading project grants…</p> : null}
        {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
        <DialogFooter><Button variant="secondary" onClick={() => setExpanded(null)}>Done</Button></DialogFooter>
      </DialogContent> : null}
    </Dialog>

    <Dialog open={connectedToolkit !== null} onOpenChange={(open) => { if (!open && pending === null) setConnectingToolkit(null); }}><DialogContent><DialogHeader><DialogTitle>Connect {connectedToolkit?.name ?? 'plugin'}</DialogTitle><DialogDescription>Composio manages the account credential. Every tool starts allowed, and no agent receives access until you grant this plugin to a project.</DialogDescription></DialogHeader><InputGroup><InputField index={0} label="Account label" value={accountLabel} onChange={setAccountLabel} placeholder="Work account" /></InputGroup>{error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}<DialogFooter><Button variant="secondary" disabled={pending !== null} onClick={() => setConnectingToolkit(null)}>Cancel</Button><Button variant="primary" disabled={pending !== null} loading={pending?.startsWith('authorize:') === true} onClick={() => void authorizeComposio()}>Continue to authentication</Button></DialogFooter></DialogContent></Dialog>

    <Dialog open={creatingCustom} onOpenChange={(open) => { if (pending === null) setCreatingCustom(open); }}><DialogContent size="lg"><DialogHeader><DialogTitle>{scope === 'team' ? 'Connect team plugin' : 'Connect your own plugin'}</DialogTitle><DialogDescription>Run a local MCP server on a machine or connect a Streamable HTTP or SSE server. Project access is assigned separately.</DialogDescription></DialogHeader><div className="flex flex-col gap-4">
      <InputGroup className="w-full"><InputField index={0} label="Connection ID" placeholder="Stable lowercase identifier used by project grants" value={id} onChange={setId} /><InputField index={1} label="Display label" value={label} onChange={setLabel} /></InputGroup>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2"><Labeled label="Execution target"><Select value={target} onValueChange={(value) => setTarget(value as Target)}><SelectTrigger aria-label="Execution target" />{selectOptions([{ value: 'machine', label: 'Pinned machine' }, { value: 'workspace', label: 'Workspace sandbox' }])}</Select></Labeled>{target === 'machine' ? <Labeled label="Machine"><Select value={machineId} onValueChange={setMachineId}><SelectTrigger aria-label="Machine" />{selectOptions(props.machines.map((machine) => ({ value: machine.id, label: `${machine.label} · ${machine.state}` })))}</Select></Labeled> : null}<Labeled label="Transport"><Select value={transport} onValueChange={(value) => setTransport(value as Transport)}><SelectTrigger aria-label="Transport" />{selectOptions([{ value: 'http', label: 'Streamable HTTP' }, { value: 'stdio', label: 'stdio command' }, { value: 'sse', label: 'SSE' }])}</Select></Labeled></div>
      <InputGroup className="w-full">{transport === 'stdio' ? <InputField index={0} label="Command" placeholder="Pinned bunx/npx package or an absolute executable path" value={command} onChange={setCommand} /> : <InputField index={0} label="MCP URL" placeholder="http://127.0.0.1:29979/mcp" value={url} onChange={setUrl} type="url" />}<InputField index={1} label="Timeout (ms)" type="number" min="0" max="600000" value={timeoutMs} onChange={setTimeoutMs} /></InputGroup>
      {transport !== 'stdio' ? <Labeled label="OAuth sign-in" description={signInMethod === 'auto' ? 'Used only if the server asks for sign-in. GitSpace registers itself with the server’s authorization server.' : signInMethod === 'metadata-document' ? `The server’s authorization server reads GitSpace’s client from ${new URL('/oauth/mcp-client.json', window.location.origin).href}. Only for servers that accept a client metadata document.` : `Register ${new URL('/v1/mcp/oauth/callback', window.location.origin).href} as the client’s redirect URL. The secret is stored encrypted and never shown again.`}><Select value={signInMethod} onValueChange={(value) => setSignInMethod(value as SignInMethod)}><SelectTrigger aria-label="OAuth sign-in" />{selectOptions([{ value: 'auto', label: 'Register automatically' }, { value: 'metadata-document', label: 'Client metadata document' }, { value: 'preregistered', label: 'Client registered in advance' }])}</Select></Labeled> : null}
      {transport !== 'stdio' && signInMethod === 'preregistered' ? <InputGroup className="w-full"><InputField index={0} label="Client ID" value={clientId} onChange={setClientId} /><InputField index={1} label="Client secret" type="password" autoComplete="off" placeholder="Leave empty for a public client" value={clientSecret} onChange={setClientSecret} /></InputGroup> : null}
      {transport === 'stdio' ? <Labeled label="Arguments" description="JSON array. Package versions or commits must be exact."><MultilineField label="Arguments" value={args} onChange={setArgs} /></Labeled> : null}
      <Labeled label={transport === 'stdio' ? 'Environment secret references' : 'Header secret references'} description="One DESTINATION=PROJECT_SECRET binding per line. Values remain write-only."><MultilineField label={transport === 'stdio' ? 'Environment secret references' : 'Header secret references'} value={secretBindings} onChange={setSecretBindings} placeholder={transport === 'stdio' ? 'API_KEY=PLUGIN_API_KEY' : 'Authorization=PLUGIN_AUTHORIZATION'} /></Labeled>
      {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
    </div><DialogFooter><Button variant="secondary" disabled={pending !== null} onClick={() => setCreatingCustom(false)}>Cancel</Button><Button variant="primary" disabled={pending !== null} loading={pending === 'create-custom'} onClick={() => void createCustom()}>{pending === 'create-custom' ? 'Connecting…' : 'Connect custom plugin'}</Button></DialogFooter></DialogContent></Dialog>
  </PageCanvas>;
}
