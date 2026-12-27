// What people set for the commands on a machine, as its panel reads it, and the panel's section for the logins of its
// computer: which project uses which, letting another one in with a passkey, and taking it back; or why the viewer can't.
import { MACHINE_LOGIN_NAMES, LOGIN_CHANGES, LOGIN_INSTEAD, LOGIN_KEPT_OFFLINE, LOGIN_MEANS, LOGIN_PORTS, LOGIN_TAKEN_BACK, LOGIN_WHOSE, loginsAreMine, MACHINE_LOGINS, machineLoginSchema, NO_LOGINS_FEATURE, type LoginDecider, type MachineLogin, type MachineLoginUse } from '@gitspace/protocol/machine-logins';
import { commandSandboxLabel, reportedCommandSandbox, type CommandSandboxSetting } from '@gitspace/protocol/deployment';
import { Button, Select, SelectContent, SelectItem, SelectTrigger } from '@gitspace/ui';
import { useEffect, useState, type ReactNode } from 'react';
import { rpcClient, stepUpRpcClient } from '../rpc-client.js';
import { PanelSection } from './list.js';
import { PasskeyDialog } from './passkey-dialog.js';
import { Tick } from './people-parts.js';
import type { SettingsMachineView } from './props.js';
import { ActionDialog, FlowError, Hint, refusalOf } from './team-kit.js';

/** `decider`: whether the viewer may let logins in. Only then are `found`, the logins its computer has, `logins`, those in
 * use, and `projects`, the viewer's, there (`alone`: nobody else is in it). */
export interface CommandSettings { commandSandbox?: CommandSandboxSetting; decider: LoginDecider; found: readonly MachineLogin[]; logins: readonly MachineLoginUse[]; projects: readonly { projectId: string; name: string; alone: boolean }[] }
export interface CommandSettingsRead { value: CommandSettings | null; error: string | null; set(value: CommandSettings): void }

/** A machine's settings for its commands, read when its panel opens and after each change to it (`busy` ends). `value` is
 * null until they are read. */
export function useCommandSettings(machineId: string, busy: boolean): CommandSettingsRead {
  const [value, set] = useState<CommandSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (busy) return;
    let live = true;
    const refused = (cause: unknown) => { if (live) setError(refusalOf(cause, 'Read its command settings')); };
    rpcClient.machine.commandSettings({ machineId }).then((answer) => {
      if (answer.status === 'error') { refused(answer.error); return; }
      if (live) { set(answer.value); setError(null); }
    }, refused);
    return () => { live = false; };
  }, [machineId, busy]);
  return { value, error, set };
}

const BARE_LOGINS = 'Commands run without a sandbox there, so they can use every login on this computer.';

/** On the team's computer, why the viewer may let none of its logins in. */
const NOT_YOURS: Readonly<Record<Exclude<LoginDecider, 'you' | 'connection-unknown'>, string>> = {
  no: 'The team’s Owner, or the person this computer is given to (Give to… above), can let a project use one.',
  'several-owners': 'The team has several Owners, so nobody can let one in here. Once the computer is somebody’s own (Give to… above), that person can.',
  'connected-by-other': 'Somebody else connected this computer, so its logins may be theirs. Once it is given to them (Give to… above), they can let a project use one.',
};

/** The logins projects use on `machine`, a computer that is the team's or the viewer's own. */
export function MachineLogins({ machine, features, settings }: { machine: SettingsMachineView; features: readonly string[]; settings: CommandSettingsRead }) {
  const [open, setOpen] = useState<'allow' | MachineLoginUse | null>(null);
  if (settings.value === null) return settings.error ? <PanelSection title="Logins"><FlowError>{settings.error}</FlowError></PanelSection> : null;
  const { decider, found, logins, projects } = settings.value, sandbox = reportedCommandSandbox(features), shared = machine.owner === undefined;
  const alone = projects.filter((project) => project.alone), bare = sandbox === 'off' || sandbox === 'untried' || sandbox === 'none';
  const notYours = decider === 'you' || decider === 'connection-unknown' ? null : NOT_YOURS[decider];
  const nameOf = (projectId: string) => projects.find((project) => project.projectId === projectId)?.name ?? projectId;
  const close = () => setOpen(null);
  const saved = (value: CommandSettings) => { settings.set(value); close(); };
  const offer = (): ReactNode => {
    if (features.includes(NO_LOGINS_FEATURE)) return <Hint>GitSpace can’t let one in on a Mac yet.</Hint>;
    if (notYours !== null) return <Hint>{notYours}</Hint>;
    if (sandbox !== 'full') return <Hint>A project can use one only while the command sandbox is Full. It says “{commandSandboxLabel(sandbox, shared)}” now{logins.length ? ', so those above are held back until then' : ''}.{sandbox === 'restart' ? ' Restart the computer first.' : ''}</Hint>;
    if (found.length === 0) return <Hint>None found on it. GitSpace looks for {new Intl.ListFormat('en').format(MACHINE_LOGINS.map((login) => MACHINE_LOGIN_NAMES[login]))}.</Hint>;
    if (alone.length === 0) return <Hint>Only a project you’re alone in can use one.</Hint>;
    return <div><Button variant="tertiary" size="compact" onClick={() => setOpen('allow')}>Let a project use a login…</Button></div>;
  };
  return <PanelSection title="Logins">
    <Hint>{bare ? BARE_LOGINS : shared ? `Commands have none of this computer’s logins${notYours === null ? ` unless you let their project use one. ${LOGIN_WHOSE}` : '.'}` : 'Commands have no login of yours unless you let their project use it.'}</Hint>
    {logins.length ? <ul className="flex flex-col gap-1.5">{logins.map((use) => <li key={`${use.projectId}/${use.login}`} className="flex flex-wrap items-center justify-between gap-2">
      <span className="min-w-0 [overflow-wrap:anywhere]">{nameOf(use.projectId)} uses {MACHINE_LOGIN_NAMES[use.login]}</span>
      <Button variant="tertiary" size="compact" aria-label={`Take back ${MACHINE_LOGIN_NAMES[use.login]} from ${nameOf(use.projectId)}…`} onClick={() => setOpen(use)}>Take back…</Button>
    </li>)}</ul> : null}
    {bare ? null : offer()}
    {!bare && projects.length > alone.length ? <Hint>{LOGIN_INSTEAD}</Hint> : null}
    {open === null ? null : open === 'allow' ? <AllowDialog machine={machine} unclaimed={decider === 'connection-unknown'} found={found} projects={alone} logins={logins} onSaved={saved} onClose={close} />
      : <ActionDialog id="machine-login-end" title={`Take back ${MACHINE_LOGIN_NAMES[open.login]} from ${nameOf(open.projectId)}?`} label="Take back" onClose={close} act={async () => {
        const answer = await rpcClient.machine.setLogin({ machineId: machine.id, ...open, allowed: false });
        if (answer.status === 'error') return refusalOf(answer.error, 'Take back the login');
        saved(answer.value);
        return null;
      }}><p className="text-body text-foreground">{LOGIN_TAKEN_BACK}</p><Hint>{LOGIN_KEPT_OFFLINE}</Hint></ActionDialog>}
  </PanelSection>;
}

/** `unclaimed`: the account doesn't know who connected the computer, so the viewer says that its logins are theirs. */
function AllowDialog({ machine, unclaimed, found, projects, logins, onSaved, onClose }: { machine: SettingsMachineView; unclaimed: boolean; found: readonly MachineLogin[]; projects: CommandSettings['projects']; logins: readonly MachineLoginUse[]; onSaved(value: CommandSettings): void; onClose(): void }) {
  const [login, setLogin] = useState<MachineLogin | null>(found.length === 1 ? found[0] ?? null : null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const has = logins.some((use) => use.login === login && use.projectId === projectId);
  const [mine, setMine] = useState(false);
  const input = login === null || projectId === null || has || (unclaimed && !mine) ? null : { machineId: machine.id, projectId, login, allowed: true, ...unclaimed ? { mine } : {} }, shared = machine.owner === undefined;
  return <PasskeyDialog id="machine-login-allow" title={`Let a project use a login of ${machine.label}`} label="Let it in with passkey" procedure="machine.setLogin" input={input} onClose={onClose} act={async (proof) => {
    if (input === null) return unclaimed && !mine ? 'Choose a login and a project, and tick that the logins are yours.' : 'Choose a login and a project.';
    const answer = await (proof ? stepUpRpcClient(proof) : rpcClient).machine.setLogin(input);
    if (answer.status === 'error') return refusalOf(answer.error, 'Let the project use the login');
    onSaved(answer.value);
    return null;
  }}>
    <Select value={login ?? ''} onValueChange={(value) => setLogin(machineLoginSchema.safeParse(value).data ?? null)}>
      <SelectTrigger aria-label="Login" className="w-full" placeholder="Which login" />
      <SelectContent>{found.map((id, index) => <SelectItem key={id} value={id} index={index}>{MACHINE_LOGIN_NAMES[id]}</SelectItem>)}</SelectContent>
    </Select>
    <Select value={projectId ?? ''} onValueChange={(value) => setProjectId(value || null)}>
      <SelectTrigger aria-label="Project" className="w-full" placeholder="Which project" />
      <SelectContent>{projects.map((project, index) => <SelectItem key={project.projectId} value={project.projectId} index={index}>{project.name}</SelectItem>)}</SelectContent>
    </Select>
    {has ? <Hint>That project uses it already.</Hint> : null}
    <p className="text-body text-foreground">{LOGIN_MEANS}</p>
    <p className="text-body text-foreground">{LOGIN_CHANGES}</p>
    {shared ? <p className="text-body text-foreground">{LOGIN_PORTS}</p> : null}
    <Hint>It ends when somebody else joins the project{shared ? ', somebody else becomes an Owner' : ''} or the computer changes hands.</Hint>
    {unclaimed ? <Tick checked={mine} onChange={setMine}>{loginsAreMine(machine.label)}</Tick> : null}
  </PasskeyDialog>;
}
