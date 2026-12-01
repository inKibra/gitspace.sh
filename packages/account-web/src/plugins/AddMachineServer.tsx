import type { McpConnectionDraftInput, McpConnectionScope } from '@gitspace/protocol/mcp-contract';
import { MCP_MACHINE_ENV_FEATURE } from '@gitspace/protocol/deployment';
import { Badge, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, InputField, InputGroup, Switch } from '@gitspace/ui';
import { useState, type ReactElement } from 'react';
import { rpcErrorMessage } from '../rpc-error-message.js';

/** A machine a server can run on: the team's (`owner` null) or a person's own. `state` is `online` when it can start one.
 * `features`: what its release last reported (`MACHINE_FEATURES`). */
export interface ServerMachine { id: string; label: string; state: string; owner: string | null; features: readonly string[] }
export interface TestedTool { name: string; description: string | null }

export interface AddMachineServerProps {
  /** Why the viewer can't add the team's servers, or null when they can. */
  teamRefusal: string | null;
  viewerId: string | null;
  machines: readonly ServerMachine[];
  projects: readonly { id: string; name: string }[];
  /** Starts the draft on its machine and lists its tools (`mcp.connections.test`). */
  onTest(scope: McpConnectionScope, connection: McpConnectionDraftInput): Promise<readonly TestedTool[]>;
  onCreate(scope: McpConnectionScope, connection: McpConnectionDraftInput, clientSecret: undefined): Promise<void>;
  onSetGrant(projectId: string, connectionId: string, projectSpaceEnabled: boolean, workspacesEnabled: boolean, expectedRevision: number, confirmOffline: boolean): Promise<void>;
  onClose(): void;
}

const STEPS = ['Where it runs', 'How it starts', 'Test', 'Who can use it'] as const;
const LOCAL_URL = /^http:\/\/(127\.0\.0\.1|localhost):[0-9]{2,5}(\/\S*)?$/u;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/u;

type Binding = { name: string; secret: { source: 'project' | 'machine'; name: string } };

/** "NAME=SECRET" lines as environment bindings to GitSpace secrets; a malformed line is reported, not dropped. */
function projectEnvironment(source: string): { bindings: Binding[]; error: string | null } {
  const bindings: Binding[] = [];
  for (const line of source.split('\n').map((entry) => entry.trim()).filter(Boolean)) {
    const [name = '', secret = ''] = line.split('=').map((part) => part.trim());
    if (!ENV_NAME.test(name) || !ENV_NAME.test(secret)) return { bindings: [], error: `${line}: write VARIABLE=SECRET_NAME, each in capitals, digits and underscores` };
    bindings.push({ name, secret: { source: 'project', name: secret } });
  }
  return { bindings, error: null };
}

/** "NAME" lines as environment bindings to values kept on the machine under the same name. */
function machineEnvironment(source: string): { bindings: Binding[]; error: string | null } {
  const bindings: Binding[] = [];
  for (const name of source.split('\n').map((entry) => entry.trim()).filter(Boolean)) {
    if (!ENV_NAME.test(name)) return { bindings: [], error: `${name}: write one VARIABLE per line, in capitals, digits and underscores` };
    bindings.push({ name, secret: { source: 'machine', name } });
  }
  return { bindings, error: null };
}

/** Add an MCP server that runs on a machine (TEAMS-DESIGN §13): where it runs (a team machine, or one of the viewer's
 * own), how it starts and the secrets its environment takes, a test that starts it there and lists its tools, then
 * who can use it: for a team server, the projects it is turned on in. */
export function AddMachineServer(props: AddMachineServerProps): ReactElement {
  const choices = props.machines.filter((machine) => machine.owner === null || machine.owner === props.viewerId);
  const pickable = (machine: ServerMachine) => machine.owner !== null || props.teamRefusal === null;
  const [step, setStep] = useState(0);
  const [machineId, setMachineId] = useState(() => choices.find((machine) => pickable(machine) && machine.state === 'online')?.id ?? '');
  const [label, setLabel] = useState('');
  const [kind, setKind] = useState<'command' | 'url'>('command');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [url, setUrl] = useState('http://127.0.0.1:8931/mcp');
  const [env, setEnv] = useState('');
  const [machineEnv, setMachineEnv] = useState('');
  const [tried, setTried] = useState(false);
  const [testing, setTesting] = useState(false);
  const [tools, setTools] = useState<readonly TestedTool[] | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [projects, setProjects] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const machine = choices.find((entry) => entry.id === machineId);
  const scope: McpConnectionScope = machine?.owner === null ? 'team' : 'personal';
  const where = machine?.label ?? 'the machine';
  const fromProject = projectEnvironment(env);
  const fromMachine = machineEnvironment(machineEnv);
  // Values kept on the machine only where its release reads them.
  const keepsValues = machine?.features.includes(MCP_MACHINE_ENV_FEATURE) ?? false;
  const bindings = kind === 'command' ? [...fromProject.bindings, ...(keepsValues ? fromMachine.bindings : [])] : [];
  const duplicate = bindings.find((binding, index) => bindings.findIndex((other) => other.name === binding.name) !== index);
  const errors = {
    label: label.trim() ? null : 'Name it: people pick it by this name in project settings and the tool list',
    command: kind === 'command' && !command.trim() ? 'Enter the program to run: an absolute path, or a pinned npx or bunx package' : null,
    url: kind === 'url' && !LOCAL_URL.test(url.trim()) ? `A local URL on ${where}, like http://127.0.0.1:8931/mcp: GitSpace connects from inside the machine` : null,
    env: kind !== 'command' ? null : fromProject.error ?? (keepsValues ? fromMachine.error : null) ?? (duplicate ? `${duplicate.name} is set twice: give each variable one source` : null),
  };
  const formOk = Object.values(errors).every((error) => error === null);
  // Its id: the name's lowercase words joined by dashes.
  const connectionId = label.trim().toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 64);
  const machineNames = bindings.flatMap((binding) => binding.secret.source === 'machine' ? [binding.secret.name] : []);
  const draft = (): McpConnectionDraftInput => ({
    // The id names its file in the machine's store, `~/.gitspace/mcp/<id>.env`.
    id: connectionId, label: label.trim(), enabled: true, target: { kind: 'machine', machineId }, timeoutMs: 30_000,
    transport: kind === 'command'
      ? { type: 'stdio', command: command.trim(), args: args.trim() ? args.trim().split(/\s+/u) : [], cwd: null, environment: bindings }
      : { type: 'http', url: url.trim(), headers: [] },
  });
  const changed = (apply: () => void) => { apply(); setTools(null); setTestError(null); };
  const test = async () => {
    setTesting(true); setTools(null); setTestError(null);
    try { setTools(await props.onTest(scope, draft())); }
    catch (failure) { setTestError(rpcErrorMessage(failure, 'Test the server')); }
    finally { setTesting(false); }
  };
  const save = async () => {
    setSaving(true); setSaveError(null);
    try {
      const connection = draft();
      await props.onCreate(scope, connection, undefined);
      if (scope === 'team') for (const projectId of projects) await props.onSetGrant(projectId, connection.id, false, true, 0, false);
      setDone(true);
    } catch (failure) { setSaveError(rpcErrorMessage(failure, 'Add the server')); }
    finally { setSaving(false); }
  };
  const next = () => {
    if (step === 1) { setTried(true); if (!formOk) return; }
    if (step < 3) setStep(step + 1);
    else void save();
  };
  const names = (ids: ReadonlySet<string>) => props.projects.filter((project) => ids.has(project.id)).map((project) => project.name).join(', ');

  return <Dialog open onOpenChange={(open) => { if (!open && !saving) props.onClose(); }}>
    <DialogContent size="lg" data-add-machine-server="">
      <DialogHeader>
        <DialogTitle>{done ? `${label.trim()} runs on ${where}` : 'Add an MCP server on a machine'}</DialogTitle>
        <DialogDescription>{done ? undefined : 'The server runs on one of the machines; workspaces on any machine call it through the relay.'}</DialogDescription>
      </DialogHeader>
      {done ? <div role="status" className="flex flex-col gap-2 text-body text-foreground"><p>{scope === 'team'
        ? projects.size ? `On in ${names(projects)}: workspaces there get its ${tools?.length ?? 0} tools at their next turn, each person within their role.` : 'On in no project yet: Leads turn it on in their project’s settings › Plugins.'
        : 'Only your workspaces and your agents’ turns there use it.'}</p>
        {machineNames.length ? <><p className="text-caption text-muted-foreground">It doesn’t start until {where} has {machineNames.join(', ')}. On {where}, run:</p>
          <pre className="rounded-xl bg-surface-2 p-2 font-mono text-caption text-foreground">{machineNames.map((name) => `gitspace machine mcp env set ${connectionId} ${name}`).join('\n')}</pre></> : null}
      </div> : <>
        <ol aria-label="Steps" className="flex flex-wrap gap-2 text-caption">{STEPS.map((name, index) => <li key={name} aria-current={index === step ? 'step' : undefined} className={index === step ? 'font-medium text-foreground' : 'text-muted-foreground'}>{index + 1}. {name}</li>)}</ol>
        {step === 0 ? <div className="flex flex-col gap-2" role="radiogroup" aria-label="Machine">
          {choices.length === 0 ? <p className="text-body text-muted-foreground">No machine can host a server for you: add one of your own in Settings › Machines.</p> : null}
          {choices.map((entry) => <button key={entry.id} type="button" role="radio" aria-checked={entry.id === machineId} disabled={!pickable(entry)} data-machine-choice={entry.id}
            className={`flex flex-col items-start gap-1 rounded-xl px-3 py-2 text-left shadow-[inset_0_0_0_1px_var(--border)] disabled:opacity-50 ${entry.id === machineId ? 'bg-surface-2' : ''}`}
            onClick={() => changed(() => setMachineId(entry.id))}>
            <span className="flex items-center gap-2 text-body font-medium text-foreground">{entry.label}<Badge size="compact" color={entry.owner === null ? 'gray' : 'blue'}>{entry.owner === null ? 'Team' : 'Yours'}</Badge>{entry.state === 'online' ? null : <Badge size="compact" color="amber">Offline</Badge>}</span>
            {pickable(entry) ? null : <span className="text-caption text-muted-foreground">{props.teamRefusal}</span>}
          </button>)}
          <p className="text-caption text-muted-foreground">On one of your machines it’s yours alone; on a team machine projects turn it on, and each person uses it within their role.</p>
        </div> : null}
        {step === 1 ? <div className="flex flex-col gap-3">
          <InputGroup><InputField index={0} label="Name" value={label} onChange={(value) => changed(() => setLabel(value))} error={tried ? errors.label ?? undefined : undefined} /></InputGroup>
          <div className="flex gap-2" role="radiogroup" aria-label="How it starts">
            <Button variant={kind === 'command' ? 'primary' : 'secondary'} role="radio" aria-checked={kind === 'command'} onClick={() => changed(() => setKind('command'))}>Run a command</Button>
            <Button variant={kind === 'url' ? 'primary' : 'secondary'} role="radio" aria-checked={kind === 'url'} onClick={() => changed(() => setKind('url'))}>A local URL</Button>
          </div>
          {kind === 'command' ? <InputGroup>
            <InputField index={1} label="Command" value={command} placeholder="/usr/local/bin/ledger-mcp" onChange={(value) => changed(() => setCommand(value))} error={tried ? errors.command ?? undefined : undefined} />
            <InputField index={2} label="Arguments" value={args} placeholder="--stdio" onChange={(value) => changed(() => setArgs(value))} />
          </InputGroup> : <InputGroup><InputField index={1} label="Local URL" value={url} onChange={(value) => changed(() => setUrl(value))} error={tried ? errors.url ?? undefined : undefined} /></InputGroup>}
          {kind === 'command' ? <div className="flex flex-col gap-2" role="group" aria-label="Environment values">
            <label className="flex flex-col gap-1 text-caption text-muted-foreground">From GitSpace secrets, one VARIABLE=SECRET_NAME per line
              <textarea aria-label="Environment" rows={3} spellCheck={false} value={env} onChange={(event) => { const value = event.currentTarget.value; changed(() => setEnv(value)); }} className="rounded-xl border border-border bg-surface-2 p-2 font-mono text-body text-foreground" />
            </label>
            {keepsValues ? <label className="flex flex-col gap-1 text-caption text-muted-foreground">On this machine, one VARIABLE per line: the value stays on {where} and is never sent to GitSpace
              <textarea aria-label="On this machine" rows={2} spellCheck={false} value={machineEnv} onChange={(event) => { const value = event.currentTarget.value; changed(() => setMachineEnv(value)); }} className="rounded-xl border border-border bg-surface-2 p-2 font-mono text-body text-foreground" />
            </label> : <p className="text-caption text-muted-foreground">To keep values on {where} itself, update it to the latest GitSpace release.</p>}
          </div> : null}
          {tried && errors.env ? <p role="alert" className="text-caption text-destructive">{errors.env}</p> : null}
          <p className="text-caption text-muted-foreground">{scope === 'team' ? 'A team server takes no secret given only while holding: it has no holder.' : 'GitSpace hands each secret to the process under its rule, in workspaces you hold.'}</p>
        </div> : null}
        {step === 2 ? <div className="flex flex-col gap-2">
          <p className="text-caption text-muted-foreground">The test starts it on {where} without its GitSpace secrets or the values kept there, which reach it only in a project’s workspaces, and lists its tools.</p>
          <div><Button variant="secondary" loading={testing} disabled={testing} onClick={() => void test()}>{tools || testError ? 'Test again' : 'Start it and list its tools'}</Button></div>
          {testError ? <p role="alert" className="text-caption text-destructive">{testError}</p> : null}
          {tools ? <div className="flex flex-col gap-1"><p role="status" className="text-caption text-foreground">Started on {where} · {tools.length} {tools.length === 1 ? 'tool' : 'tools'}</p>
            <ul className="flex flex-col gap-0.5 text-caption">{tools.map((tool) => <li key={tool.name}><code>{tool.name}</code>{tool.description ? ` · ${tool.description}` : ''}</li>)}</ul></div> : null}
        </div> : null}
        {step === 3 ? <div className="flex flex-col gap-2">
          {scope === 'team' ? <>
            <span className="text-caption font-medium text-foreground">On in projects</span>
            {props.projects.map((project) => <Switch key={project.id} checked={projects.has(project.id)} label={project.name}
              onToggle={() => setProjects((current) => { const updated = new Set(current); if (updated.has(project.id)) updated.delete(project.id); else updated.add(project.id); return updated; })} />)}
            <p className="text-caption text-muted-foreground">{projects.size ? `Turned on in ${names(projects)}’s workspaces; their Leads can change it in project settings › Plugins.` : 'None yet: a project’s Leads turn it on in its settings › Plugins.'}</p>
          </> : <p className="text-caption text-muted-foreground">Only you: the workspaces you hold and your agents’ turns there, in projects that turn it on.</p>}
          {saveError ? <p role="alert" className="text-caption text-destructive">{saveError}</p> : null}
        </div> : null}
      </>}
      <DialogFooter>{done ? <Button variant="primary" onClick={props.onClose}>Done</Button> : <>
        {step > 0 ? <Button variant="secondary" disabled={saving} onClick={() => setStep(step - 1)}>Back</Button> : <Button variant="secondary" onClick={props.onClose}>Cancel</Button>}
        <Button variant="primary" loading={saving} disabled={step === 0 ? !machine || !pickable(machine) : step === 2 ? tools === null : saving} onClick={next}>{step === 3 ? 'Add server' : 'Continue'}</Button>
      </>}</DialogFooter>
    </DialogContent>
  </Dialog>;
}
