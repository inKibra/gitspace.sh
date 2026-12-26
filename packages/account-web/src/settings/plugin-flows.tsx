// The dialogs of Settings › Plugins: connecting an app through Composio, an MCP server at an address or run by each
// workspace, or one that runs on a computer; turning on a plugin whose machine is offline; removing one; Composio's key;
// and which tools a project's agents get.
import { Button, Switch } from '@gitspace/ui';
import { DEFAULT_COMPOSIO_TOOL_GROUPS, mcpConnectionDraftSchema, type ComposioPluginToolkitRpcView, type ComposioSetupRpcView, type McpConnectionDraft, type McpConnectionScope } from '@gitspace/protocol/mcp-contract';
import { MCP_MACHINE_ENV_FEATURE } from '@gitspace/protocol/deployment';
import { useState } from 'react';
import { COMPOSIO_TOOL_GROUPS } from '../composio-tool-policy.js';
import { rpcClient } from '../rpc-client.js';
import type { SettingsMachineView } from '../SettingsPage.js';
import { valueOf } from './page-parts.js';
import { PickOne, SecretField, TextArea } from './fields.js';
import { inWindow, pluginKey, type OfflineAsk, type Plugin } from './plugin-data.js';
import { ActionDialog, Callout, ChipPicker, ChoiceCards, Field, FlowDialog, FlowError, Hint, refusalOf } from './team-kit.js';

interface NamedProject { id: string; name: string }
/** What connecting a plugin needs: whose it will be, the projects the viewer may turn it on in, and the one picked at the
 * top of the page. `taken`: the ids plugins have. `onConnected`: it is connected; `notOn`: why it could not be turned on
 * in a project, or null. */
export interface ConnectProps { whose: McpConnectionScope; projects: readonly NamedProject[]; picked: string | null; taken: ReadonlySet<string>; onConnected(key: string, name: string, on: readonly string[], notOn: string | null): Promise<void>; onClose(): void }

/** The projects a new plugin starts on in: the picked one, or the only one. */
function useOnIn({ projects, picked }: Pick<ConnectProps, 'projects' | 'picked'>) {
  return useState<ReadonlySet<string>>(() => new Set(projects.length === 1 ? projects.map(({ id }) => id) : projects.some(({ id }) => id === picked) && picked !== null ? [picked] : []));
}
function OnInField({ whose, projects, on, onChange }: { whose: McpConnectionScope; projects: readonly NamedProject[]; on: ReadonlySet<string>; onChange(on: ReadonlySet<string>): void }) {
  return <div className="flex flex-col gap-2">
    <span className="text-body font-medium text-foreground">On in</span>
    <ChipPicker label="On in" options={projects.map(({ id, name }) => ({ id, label: name }))} picked={on} onChange={onChange} />
    {whose === 'personal' ? <Hint>Used in work you start, and by anyone working in a workspace you’re driving.</Hint> : null}
    {on.size === 0 ? <Hint>With none chosen it is connected, and off until you turn it on.</Hint> : null}
  </div>;
}
/** Turns a plugin just connected on in `projectIds`; answers why one could not be. */
async function turnOn(scope: McpConnectionScope, connectionId: string, projectIds: ReadonlySet<string>): Promise<string | null> {
  for (const projectId of projectIds) {
    const answer = await rpcClient.mcp.grants.put({ projectId, connectionId, scope, enabled: true, projectSpaceEnabled: true, workspacesEnabled: true, expectedRevision: 0, confirmOffline: true });
    if (answer.status === 'error') return refusalOf(answer.error, 'Turn it on');
  }
  return null;
}

// ── An app, through Composio ──
const TOOL_DOES = { readOnly: 'Looks things up', write: 'Creates and changes things', destructive: 'Deletes things' } as const;
/** `apps`: Composio's catalog; null while it is read. `onSetUp`: opens Composio's key, for those who may set it. */
export function ConnectApp({ whose, projects, picked, apps, configured, onSetUp, onConnected, onClose }: ConnectProps & { apps: readonly ComposioPluginToolkitRpcView[] | null; configured: boolean; onSetUp?: () => void }) {
  const [filter, setFilter] = useState('');
  const [app, setApp] = useState<ComposioPluginToolkitRpcView | null>(null);
  const [on, setOn] = useOnIn({ projects, picked });
  const [groups, setGroups] = useState({ ...DEFAULT_COMPOSIO_TOOL_GROUPS });
  const [label, setLabel] = useState('');
  if (!configured) return <FlowDialog id="connect-app" title="Connect an app" onClose={onClose} footer={<>
    <Button variant="ghost" onClick={onClose}>Close</Button>{onSetUp ? <Button variant="primary" onClick={onSetUp}>Set up Composio…</Button> : null}
  </>}><p className="text-body text-foreground">Apps connect through Composio, which isn’t set up.{onSetUp ? '' : ' Owners and Admins can set it up.'}</p></FlowDialog>;
  if (app === null) {
    const asked = filter.trim().toLowerCase();
    const found = (apps ?? []).filter(({ name, slug, description }) => `${name} ${slug} ${description ?? ''}`.toLowerCase().includes(asked));
    return <FlowDialog id="connect-app" title={whose === 'team' ? 'Connect an app for the team' : 'Connect an app'} description={whose === 'team' ? 'The whole team’s agents use the account you sign in with.' : 'Your agents use it as you.'} onClose={onClose}
      footer={<Button variant="ghost" onClick={onClose}>Cancel</Button>}>
      <Field label="Find an app" value={filter} placeholder="Linear" onChange={setFilter} />
      {apps === null ? <Hint>Loading the apps…</Hint> : found.length ? <ul aria-label="Apps" className="flex max-h-[45dvh] flex-col divide-y divide-border overflow-y-auto">{found.map((entry) => <li key={entry.slug} className="flex items-center justify-between gap-3 py-2">
        <span className="flex min-w-0 flex-col text-body"><span className="font-medium text-foreground">{entry.name}</span>{entry.description ? <span className="line-clamp-2 text-caption text-muted-foreground">{entry.description}</span> : null}</span>
        <Button variant="tertiary" size="compact" aria-label={`Connect ${entry.name}`} onClick={() => setApp(entry)}>Connect</Button>
      </li>)}</ul> : <p className="text-body text-foreground">{apps.length ? `No app matches “${filter.trim()}”. If it has an MCP server, connect that instead.` : 'The list of apps could not be read. Try again in a moment.'}</p>}
    </FlowDialog>;
  }
  const name = label.trim() ? `${app.name} (${label.trim()})` : app.name;
  return <ActionDialog id="connect-app" title={`Connect ${app.name}`} description={`${app.name} opens in a new window to sign in, then brings you back here.`} label={`Sign in to ${app.name}`} onClose={onClose} act={async () => {
    try {
      await inWindow('gitspace-composio', async () => {
        const { connection, redirectUrl } = await valueOf(rpcClient.mcp.composio.authorize({ scope: whose, toolkit: app.slug, label: name, groups }));
        await onConnected(pluginKey(connection), name, [...on], await turnOn(whose, connection.id, on));
        return redirectUrl;
      });
      return null;
    } catch (error) { return refusalOf(error, `Connect ${app.name}`); }
  }}>
    <OnInField whose={whose} projects={projects} on={on} onChange={setOn} />
    <div className="flex flex-col gap-1"><span className="text-body font-medium text-foreground">What agents may do with it</span>
      {COMPOSIO_TOOL_GROUPS.map(({ group, label: kind }) => <div key={group} className="flex flex-col"><Switch label={kind} checked={groups[group]} onToggle={() => setGroups((now) => ({ ...now, [group]: !now[group] }))} /><span className="pl-2.5 text-caption text-muted-foreground">{TOOL_DOES[group]}</span></div>)}
    </div>
    <Field label="Account label" value={label} placeholder="Work account" hint="Optional. It tells two accounts apart." onChange={setLabel} />
    <div><Button variant="ghost" size="compact" onClick={() => setApp(null)}>Choose another app</Button></div>
  </ActionDialog>;
}

// ── MCP servers ──
const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/u;
const HEADER_NAME = /^[A-Za-z0-9-]+$/u;
type Transport = McpConnectionDraft['transport'];
type Bindings = Extract<Transport, { type: 'stdio' }>['environment'];
/** "NAME=SECRET_NAME" lines, one a line, as bindings to GitSpace secrets; `error` names the first wrong line. */
function secretLines(text: string, header: boolean): { bindings: Bindings; error: string | null } {
  const bindings: Bindings = [];
  for (const line of text.split('\n').map((entry) => entry.trim()).filter(Boolean)) {
    const [name = '', secret = ''] = line.split('=').map((part) => part.trim());
    if (!(header ? HEADER_NAME : SECRET_NAME).test(name) || !SECRET_NAME.test(secret)) return { bindings: [], error: `${line}: write ${header ? 'Header' : 'VARIABLE'}=SECRET_NAME.` };
    if (bindings.some((entry) => entry.name === name)) return { bindings: [], error: `${name} is set twice.` };
    bindings.push({ name, secret: { source: 'project', name: secret } });
  }
  return { bindings, error: null };
}
/** A command line as its words; quotes keep one together. */
export function commandWords(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/gu)].map(([, double, single, bare]) => double ?? single ?? bare ?? '');
}
/** A plugin's id from its name: small letters, digits and hyphens. */
const idOf = (name: string): string => name.trim().toLowerCase().replace(/[’']/gu, '').replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 64);
const COMMAND_RULE = 'Give a bunx or npx package with an exact version, or a full path.';
/** What is wrong with a server as filled in, and the field it is about. */
interface Wrong { field: 'name' | 'command' | 'url' | 'where' | 'more'; text: string }
/** Null when it can be saved. */
function wrongWith(draft: unknown): Wrong | null {
  const parsed = mcpConnectionDraftSchema.safeParse(draft);
  const [issue] = parsed.error?.issues ?? [];
  if (!issue) return null;
  const path = issue.path.join('.');
  if (path === 'label') return { field: 'name', text: 'Give it a name.' };
  if (/^transport\.(command|args)/u.test(path)) return { field: 'command', text: COMMAND_RULE };
  if (path === 'transport.url') return { field: 'url', text: 'Enter its address, starting with https://.' };
  if (path === 'target') return { field: 'where', text: 'This address is on one machine. Choose which.' };
  return { field: 'more', text: path === 'id' ? 'Give it an ID of small letters, digits and hyphens.' : path === 'timeoutMs' ? 'Give a timeout between 0 and 600000 milliseconds.' : issue.message };
}

type SignIn = 'auto' | 'metadata-document' | 'preregistered';
const SIGN_INS: readonly { id: SignIn; label: string }[] = [{ id: 'auto', label: 'Register automatically' }, { id: 'metadata-document', label: 'Client metadata document' }, { id: 'preregistered', label: 'Client registered in advance' }];
const HOW: readonly { id: Transport['type']; label: string }[] = [{ id: 'http', label: 'At a web address (Streamable HTTP)' }, { id: 'sse', label: 'At a web address (SSE, the older kind)' }, { id: 'stdio', label: 'A command each workspace runs (stdio)' }];
const isOnline = (machine: SettingsMachineView): boolean => machine.state === 'online' && machine.desiredState === 'online';
const EACH_WORKSPACE = 'workspace';

/** An MCP server at a web address, or a command each workspace runs. `machines`: those it could be pinned to. */
export function ConnectServer({ whose, projects, picked, taken, machines, onConnected, onClose }: ConnectProps & { machines: readonly SettingsMachineView[] }) {
  const [name, setName] = useState('');
  const [how, setHow] = useState<Transport['type']>('http');
  const [url, setUrl] = useState('https://');
  const [command, setCommand] = useState('');
  const [signIn, setSignIn] = useState<SignIn>('auto');
  const [client, setClient] = useState({ id: '', secret: '' });
  const [more, setMore] = useState(false);
  const [secrets, setSecrets] = useState('');
  const [where, setWhere] = useState(EACH_WORKSPACE);
  const [id, setId] = useState('');
  const [timeout, setTimeout] = useState('30000');
  const [on, setOn] = useOnIn({ projects, picked });
  const [wrong, setWrong] = useState<Wrong | null>(null);
  const fresh = <Value,>(set: (value: Value) => void) => (value: Value) => { set(value); setWrong(null); };
  const runs = how === 'stdio';
  const { origin } = window.location;
  const at = (field: Wrong['field']) => wrong?.field === field ? wrong.text : null;
  const connect = async (): Promise<string | null> => {
    const bound = secretLines(secrets, !runs);
    const [program = '', ...args] = commandWords(command);
    const secret = signIn === 'preregistered' && client.secret.trim() ? client.secret.trim() : undefined;
    const signs = signIn === 'auto' ? {} : { signIn: signIn === 'metadata-document' ? { method: signIn } : { method: signIn, clientId: client.id.trim(), hasSecret: secret !== undefined } };
    const draft: McpConnectionDraft = {
      id: id.trim() || idOf(name), label: name.trim(), enabled: true, target: where === EACH_WORKSPACE ? { kind: 'workspace' } : { kind: 'machine', machineId: where }, timeoutMs: Number(timeout),
      transport: runs ? { type: 'stdio', command: program, args, cwd: null, environment: bound.bindings } : { type: how, url: url.trim(), headers: bound.bindings, ...signs },
    };
    const found = !name.trim() ? { field: 'name' as const, text: 'Give it a name.' }
      : signIn === 'preregistered' && !runs && !client.id.trim() ? { field: 'url' as const, text: 'Give the client ID.' }
      : bound.error ? { field: 'more' as const, text: bound.error }
      : taken.has(draft.id) ? { field: id.trim() ? 'more' as const : 'name' as const, text: `There is already a plugin with the ID ${draft.id}. Choose another ${id.trim() ? 'ID' : 'name'}.` } : wrongWith(draft);
    if (found) { setWrong(found); if (found.field === 'more' || found.field === 'where') setMore(true); return 'Something here needs fixing.'; }
    try {
      const saved = await valueOf(rpcClient.mcp.connections.create({ scope: whose, connection: draft, ...(secret === undefined ? {} : { clientSecret: secret }) }));
      await onConnected(pluginKey(saved), saved.label, [...on], await turnOn(whose, saved.id, on));
      return null;
    } catch (error) { return refusalOf(error, 'Connect the server'); }
  };
  return <ActionDialog id="connect-server" title={whose === 'team' ? 'Connect an MCP server for the team' : 'Connect an MCP server'} label="Connect server" act={connect} onClose={onClose}>
    <Field label="Name" value={name} placeholder="Error tracker" onChange={fresh(setName)} error={at('name')} />
    <PickOne label="How agents reach it" value={how} options={HOW} onPick={fresh<Transport['type']>(setHow)} />
    {runs ? <Field label="Command" value={command} placeholder="bunx postgres-mcp@1.4.2 --read-only" hint="With its arguments. A bunx or npx package with an exact version, or a full path." onChange={fresh(setCommand)} error={at('command')} /> : <>
      <Field label="Address" value={url} placeholder="https://mcp.example.com" onChange={fresh(setUrl)} error={at('url')} />
      <PickOne label="Sign-in" value={signIn} options={SIGN_INS} onPick={fresh<SignIn>(setSignIn)} />
      <Hint>{signIn === 'auto' ? 'Used only if the server asks for a sign-in. GitSpace registers itself.'
        : signIn === 'metadata-document' ? <>The server reads who GitSpace is from <code className="font-mono [overflow-wrap:anywhere]">{origin}/oauth/mcp-client.json</code>. Only for servers that accept one.</>
        : <>Register <code className="font-mono [overflow-wrap:anywhere]">{origin}/v1/mcp/oauth/callback</code> as the client’s redirect address.</>}</Hint>
      {signIn === 'preregistered' ? <>
        <Field label="Client ID" value={client.id} onChange={fresh((value: string) => setClient((now) => ({ ...now, id: value })))} />
        <SecretField label="Client secret" value={client.secret} hint="Leave it empty for a public client. It can’t be viewed after saving." onChange={fresh((value: string) => setClient((now) => ({ ...now, secret: value })))} />
      </> : null}
    </>}
    <div><Button variant="ghost" size="compact" aria-expanded={more} onClick={() => setMore((now) => !now)}>{more ? 'Less' : 'More: secrets, where it runs, timeout'}</Button></div>
    {more ? <>
      <TextArea label={runs ? 'Secrets it gets, one VARIABLE=SECRET_NAME a line' : 'Secrets it sends, one Header=SECRET_NAME a line'} value={secrets} rows={2} placeholder={runs ? 'API_KEY=TRACKER_API_KEY' : 'Authorization=TRACKER_API_KEY'} onChange={fresh(setSecrets)} />
      <PickOne label={runs ? 'Runs in' : 'Reached from'} value={where} options={[{ id: EACH_WORKSPACE, label: runs ? 'Each workspace' : 'The cloud' }, ...machines.map((machine) => ({ id: machine.id, label: `${machine.label}${isOnline(machine) ? '' : ', offline'}` }))]} onPick={fresh(setWhere)} />
      {at('where') ? <FlowError>{at('where')}</FlowError> : null}
      <Field label="Connection ID" value={id} placeholder={idOf(name) || 'error-tracker'} hint="Small letters, digits and hyphens. It can’t change later." onChange={fresh(setId)} />
      <Field label="Timeout, in milliseconds" value={timeout} onChange={fresh(setTimeout)} />
      {at('more') ? <FlowError>{at('more')}</FlowError> : null}
    </> : null}
    <OnInField whose={whose} projects={projects} on={on} onChange={setOn} />
  </ActionDialog>;
}

const STEPS = ['Where it runs', 'How it starts', 'Test', 'Where it’s on'] as const;
const LOCAL_URL = /^http:\/\/(127\.0\.0\.1|localhost):[0-9]{2,5}(\/\S*)?$/u;
/** An MCP server that runs on one computer: which one, how it starts, a test that starts it there and lists its tools, and
 * the projects it is on in. `features`: what each machine's release can do (`MACHINE_FEATURES`). */
export function ConnectComputerServer({ whose, projects, picked, taken, machines, features, onConnected, onClose }: ConnectProps & { machines: readonly SettingsMachineView[]; features: Readonly<Record<string, readonly string[]>> }) {
  const online = machines.filter(isOnline);
  const off = machines.filter((machine) => !isOnline(machine)).map(({ label }) => label);
  const [step, setStep] = useState(0);
  const [machineId, setMachineId] = useState(online[0]?.id ?? '');
  const [name, setName] = useState('');
  const [starts, setStarts] = useState('command');
  const [command, setCommand] = useState('');
  const [url, setUrl] = useState('http://127.0.0.1:8931/mcp');
  const [secrets, setSecrets] = useState('');
  const [kept, setKept] = useState('');
  const [tools, setTools] = useState<readonly { name: string; description: string | null }[] | null>(null);
  const [on, setOn] = useOnIn({ projects, picked });
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const machine = online.find(({ id }) => id === machineId);
  if (!machine) return <FlowDialog id="connect-computer-server" title="MCP server on a computer" onClose={onClose} footer={<Button variant="ghost" onClick={onClose}>Close</Button>}>
    <p className="text-body text-foreground">{whose === 'team' ? 'No team machine is online.' : 'This needs a computer of your own, and you have none online.'}</p>
  </FlowDialog>;
  const runs = starts === 'command';
  const keepsValues = features[machine.id]?.includes(MCP_MACHINE_ENV_FEATURE) ?? false;
  const fresh = <Value,>(set: (value: Value) => void) => (value: Value) => { set(value); setTools(null); setRefusal(null); };
  /** The server as filled in, or what is wrong with it. */
  const draft = (): McpConnectionDraft | string => {
    const id = idOf(name);
    const bound = secretLines(secrets, false);
    const names = keepsValues ? kept.split('\n').map((line) => line.trim()).filter(Boolean) : [];
    const odd = names.find((entry) => !SECRET_NAME.test(entry));
    const [program = '', ...args] = commandWords(command);
    if (!id) return 'Give it a name.';
    if (taken.has(id)) return `There is already a plugin with the ID ${id}. Choose another name.`;
    if (!runs && !LOCAL_URL.test(url.trim())) return 'Give an address on that machine, such as http://127.0.0.1:8931/mcp.';
    if (runs && bound.error) return bound.error;
    if (runs && odd) return `${odd}: write one VARIABLE a line, in capitals, digits and underscores.`;
    const twice = names.find((entry) => bound.bindings.some((binding) => binding.name === entry));
    if (runs && twice) return `${twice} is set twice.`;
    const server: McpConnectionDraft = {
      id, label: name.trim(), enabled: true, target: { kind: 'machine', machineId: machine.id }, timeoutMs: 30_000,
      transport: runs ? { type: 'stdio', command: program, args, cwd: null, environment: [...bound.bindings, ...names.map((entry) => ({ name: entry, secret: { source: 'machine' as const, name: entry } }))] } : { type: 'http', url: url.trim(), headers: [] },
    };
    return wrongWith(server)?.text ?? server;
  };
  const next = async () => {
    setRefusal(null);
    if (step === 0) { setStep(1); return; }
    const server = draft();
    if (typeof server === 'string') { setRefusal(server); return; }
    if (step === 2) { setStep(3); return; }
    setBusy(true);
    try {
      if (step === 1) {
        setTools((await valueOf(rpcClient.mcp.connections.test({ scope: whose, connection: server }))).tools);
        setStep(2);
      } else {
        const saved = await valueOf(rpcClient.mcp.connections.create({ scope: whose, connection: server }));
        await onConnected(pluginKey(saved), saved.label, [...on], await turnOn(whose, saved.id, on));
      }
    } catch (error) { setRefusal(refusalOf(error, step === 1 ? 'Test the server' : 'Connect the server')); }
    finally { setBusy(false); }
  };
  return <FlowDialog id="connect-computer-server" title="MCP server on a computer" description="It runs on one machine. Workspaces on any machine can call it." steps={STEPS} step={step} onClose={onClose} footer={<>
    <Button variant="ghost" disabled={busy} onClick={step === 0 ? onClose : () => { setRefusal(null); setStep(step - 1); }}>{step === 0 ? 'Cancel' : 'Back'}</Button>
    <Button variant="primary" loading={busy} disabled={busy} onClick={() => void next()}>{['Next', 'Start and test', 'Next', 'Connect server'][step]}</Button>
  </>}>
    {step === 0 ? <>
      <ChoiceCards label="Machine" value={machineId} onChange={fresh(setMachineId)} choices={online.map(({ id, label, owner }) => ({ id, title: label, detail: owner === undefined ? 'The team’s' : 'Yours' }))} />
      {off.length ? <Hint>Not running, so not offered: {new Intl.ListFormat('en').format(off)}.</Hint> : null}
    </> : null}
    {step === 1 ? <>
      <Field label="Name" value={name} placeholder="Postgres staging" onChange={fresh(setName)} />
      <ChoiceCards label="How it starts" value={starts} onChange={fresh(setStarts)} choices={[{ id: 'command', title: 'Run a command', detail: 'GitSpace starts it for each call.' }, { id: 'url', title: 'It runs already, at a local address', detail: 'GitSpace connects from inside the machine.' }]} />
      {runs ? <>
        <Field label="Command" value={command} placeholder="bunx postgres-mcp@1.4.2 --stdio" hint={`With its arguments. ${COMMAND_RULE}`} onChange={fresh(setCommand)} />
        <TextArea label="GitSpace secrets it gets, one VARIABLE=SECRET_NAME a line" value={secrets} rows={2} placeholder="DATABASE_URL=DATABASE_URL" onChange={fresh(setSecrets)} />
        {keepsValues ? <TextArea label={`Values kept on ${machine.label}, one VARIABLE a line`} value={kept} rows={2} placeholder="LICENSE_KEY" hint="GitSpace never sees them. You set them on that computer." onChange={fresh(setKept)} />
          : <Hint>To keep values on {machine.label} itself, update it to the latest GitSpace release.</Hint>}
      </> : <Field label="Local address" value={url} onChange={fresh(setUrl)} />}
      <Hint>{whose === 'team' ? 'A team server gets no secret that is only for someone who is driving, because nobody drives it.' : 'It gets each secret under that secret’s own rule.'}</Hint>
      {busy ? <p role="status" className="text-caption text-muted-foreground">Starting it on {machine.label}.</p> : null}
    </> : null}
    {step === 2 && tools ? <>
      <Callout title={`It started on ${machine.label}, and lists ${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}.`}><span className="font-mono text-caption">{tools.map((tool) => tool.name).join(', ')}</span></Callout>
      <Hint>The test starts it without its secrets.</Hint>
    </> : null}
    {step === 3 ? <OnInField whose={whose} projects={projects} on={on} onChange={setOn} /> : null}
    {refusal ? <FlowError>{refusal}</FlowError> : null}
  </FlowDialog>;
}

// ── One plugin ──
/** Asks before a plugin whose machine is offline is turned on. */
export function AnywayDialog({ ask, machine, where, act, onClose }: { ask: OfflineAsk; machine: string; where: string; act(): Promise<string | null>; onClose(): void }) {
  return <ActionDialog id="turn-on-offline" title={`Turn on ${ask.plugin.connection.label} anyway?`} label="Turn on anyway" act={act} onClose={onClose}>
    <p className="text-body text-foreground">{machine} isn’t running. Agents in {where} would see the tools it last listed, and calls are refused until it is back.</p>
  </ActionDialog>;
}
export function RemoveDialog({ plugin, on, act, onClose }: { plugin: Plugin; on: readonly string[]; act(): Promise<string | null>; onClose(): void }) {
  const where = on.length > 3 ? `${on.length} projects` : new Intl.ListFormat('en').format(on);
  return <ActionDialog id="remove-plugin" title={`Remove ${plugin.connection.label}?`} label="Remove plugin" act={act} onClose={onClose}>
    <p className="text-body text-foreground">{on.length && plugin.connection.enabled ? `Agents in ${where} lose it at once.` : 'No agent is using it.'} Connecting it again means signing in again.</p>
  </ActionDialog>;
}

// ── Composio's key ──
export function ComposioDialog({ setup, onSaved, onClose }: { setup: ComposioSetupRpcView | null; onSaved(done: string): Promise<void>; onClose(): void }) {
  const [key, setKey] = useState('');
  const [removing, setRemoving] = useState(false);
  const own = setup?.source === 'account';
  if (removing) return <ActionDialog id="remove-composio" title="Remove the Composio key?" label="Remove key" onClose={onClose} act={async () => {
    try { await valueOf(rpcClient.mcp.composio.setup.delete({})); await onSaved('The Composio key is removed.'); return null; } catch (error) { return refusalOf(error, 'Remove the key'); }
  }}>
    <p className="text-body text-foreground">Apps connected through Composio stop working, everyone’s own included, until there is a key again.</p>
  </ActionDialog>;
  return <ActionDialog id="composio" title={own ? 'Replace the Composio key' : 'Set up Composio'} description="Composio holds the sign-ins to apps, so they are never copied into workspaces." label="Save key" ready={key.trim().length >= 16} onClose={onClose} act={async () => {
    try { await valueOf(rpcClient.mcp.composio.setup.put({ apiKey: key.trim() })); await onSaved('Composio is set up.'); return null; } catch (error) { return refusalOf(error, 'Save the key'); }
  }}>
    <SecretField label="Composio API key" value={key} hint="From your Composio dashboard. It can’t be viewed after saving." onChange={setKey} />
    {own ? <div><Button variant="ghost" size="compact" className="text-destructive" onClick={() => setRemoving(true)}>Remove key…</Button></div> : null}
  </ActionDialog>;
}

// ── Which tools agents get ──
type Looked = { plugin: Plugin; tools: readonly string[] } | { plugin: Plugin; refusal: string };
/** Asks each plugin that is on for a project's own agent what it offers now. `onFor`: those plugins, by project. */
export function ToolsDialog({ projects, start, onFor, onClose }: { projects: readonly NamedProject[]; start: string; onFor(projectId: string): { agent: readonly Plugin[]; workspacesOnly: readonly Plugin[] }; onClose(): void }) {
  const [projectId, setProjectId] = useState(start);
  const [seen, setSeen] = useState<{ projectId: string; plugins: readonly Looked[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const { agent, workspacesOnly } = onFor(projectId);
  const project = projects.find(({ id }) => id === projectId)?.name ?? projectId;
  const shown = seen?.projectId === projectId ? seen.plugins : null;
  const look = async () => {
    setBusy(true);
    const plugins = await Promise.all(agent.map(async (plugin): Promise<Looked> => {
      const answer = await rpcClient.mcp.discover({ projectId, requestId: crypto.randomUUID(), connectionId: plugin.connection.id });
      return answer.status === 'ok' ? { plugin, tools: answer.value.map(({ ompToolName }) => ompToolName) } : { plugin, refusal: refusalOf(answer.error, 'Ask it') };
    }));
    setSeen({ projectId, plugins });
    setBusy(false);
  };
  return <FlowDialog id="plugin-tools" wide title="Which tools do agents get?" description="Asks each plugin that is on in a project what it offers now. This can start a server on a machine." onClose={onClose} footer={<>
    <Button variant="ghost" onClick={onClose}>Done</Button><Button variant="primary" loading={busy} disabled={busy || agent.length === 0} onClick={() => void look()}>{shown ? 'Look again' : 'Look now'}</Button>
  </>}>
    {projects.length > 1 ? <PickOne label="Project" value={projectId} options={projects.map(({ id, name }) => ({ id, label: name }))} onPick={setProjectId} /> : null}
    {agent.length === 0 ? <p className="text-body text-foreground">None. No plugin is on for the project agent in {project}.</p> : shown === null ? <Hint>Not checked yet.</Hint>
      : <ul aria-label={`Tools in ${project}`} className="flex flex-col gap-3">{shown.map((entry) => <li key={entry.plugin.key} className="flex flex-col gap-1 text-body">
        <span className="font-medium text-foreground">{entry.plugin.connection.label}{'tools' in entry ? ` · ${entry.tools.length}` : ''}</span>
        {'tools' in entry ? <span className="font-mono text-caption text-muted-foreground [overflow-wrap:anywhere]">{entry.tools.join(', ') || 'It offers none.'}</span> : <FlowError>{entry.refusal}</FlowError>}
      </li>)}</ul>}
    {workspacesOnly.length ? <Hint>On for workspaces only, so not asked here: {new Intl.ListFormat('en').format(workspacesOnly.map(({ connection }) => connection.label))}.</Hint> : null}
  </FlowDialog>;
}
