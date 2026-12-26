// What someone who left the team left behind (`people.left.list`): what ended, what is still to sort out, in any order, and
// what stays stored. Their computers are removed or given away, their paused automations kept in the viewer's name or
// turned off, their workspaces given to someone or left free, and a project they alone led gets a Lead.
import { Button, InputCopy } from '@gitspace/ui';
import { useEffect, useState, type ReactNode } from 'react';
import type { AutomationView } from '@gitspace/protocol/automations-contract';
import { isLeftStep, type LeftBehind, type LeftStep } from '@gitspace/protocol/people-contract';
import { whyProject } from '@gitspace/protocol/teams';
import { rpcClient } from '../rpc-client.js';
import { PanelSection, SidePanel } from './list.js';
import type { PeopleFlow } from './people-dialogs.js';
import { AutomationReview, Choose, DialogRows, NONE, PickField, Tick, choiceOf } from './people-parts.js';
import { activePeople, leadsOf, managesMembers, memberIn, ownersText, personOf, roleView, whyInProject, type PeopleScene } from './people-scene.js';
import { LEAD, joined, plural, projectRole } from './people-words.js';
import { firstName } from './team-flows.js';
import { ActionDialog, Act, Callout, Facts, FlowDialog, FlowError, Hint, Pill, Row, Rows, TypedName, refusalOf } from './team-kit.js';

type LeftMachine = LeftBehind['machines'][number];
type LeftProject = LeftBehind['withoutLead'][number];
/** An automation that waits for a decision, as a list shows it. */
export interface PausedAutomation { projectId: string; project: string; automationId: string; revision: number; name: string; by: string }

const calledOf = (left: LeftBehind): string => left.name.split(/[\s@]/u)[0] ?? left.name;
/** How many rows wait to be sorted out: their workspaces are one. */
export function leftCount(left: LeftBehind): number {
  return left.machines.length + left.automations.length + (left.workspaces.length ? 1 : 0);
}
export function leftWords(left: LeftBehind): string {
  return joined([left.machines.length ? plural(left.machines.length, 'computer') : '', left.automations.length ? plural(left.automations.length, 'paused automation') : '', left.workspaces.length ? `${plural(left.workspaces.length, 'workspace')} nobody is driving` : ''].filter(Boolean));
}

const DONE: Readonly<Record<LeftStep, (names: string) => string>> = {
  'signed-out': () => 'Signed out of every browser, passkey and app', automations: (names) => `Paused: ${names || 'their automations'}`, agents: (names) => names ? `Agents stopped in ${names}` : 'Agents stopped',
  handles: (names) => names ? `No longer driving ${names}` : 'No longer driving any workspace', shares: (names) => names ? `Links stopped: ${names}` : 'Links they shared stopped', plugins: (names) => names ? `Signed out of ${names}` : 'Plugins signed out',
  chromes: (names) => names ? `Unpaired: ${names}` : 'Chromes unpaired', bots: (names) => names ? `No longer answers for ${names}` : 'No longer answers for a bot', github: () => 'GitHub sign-in deleted',
};
const UNFINISHED: Readonly<Record<LeftStep, string>> = {
  'signed-out': 'Signing them out', automations: 'Pausing their automations', agents: 'Stopping their agents', handles: 'Freeing their workspaces', shares: 'Stopping links they shared', plugins: 'Signing their plugins out',
  chromes: 'Unpairing their Chromes', bots: 'Handing on their bots', github: 'Deleting their GitHub sign-in',
};

export function LeftPanel({ scene, left, line, onFlow, onClose }: { scene: PeopleScene; left: LeftBehind; line: ReactNode; onFlow(flow: PeopleFlow): void; onClose(): void }) {
  const name = calledOf(left);
  const count = leftCount(left);
  const unfinished = left.unfinished.filter(isLeftStep);
  const stored = [...left.stored.scripts, ...left.stored.skills, ...left.stored.secrets];
  const spaces = left.workspaces;
  const key = `left:${left.principalId}`;
  const why = left.organization ? `Left @${left.organization} on GitHub` : left.by ? `Removed by ${left.by.principalId === scene.viewer.principalId ? 'you' : left.by.name}` : 'Removed';
  return <SidePanel id={`left-${left.principalId}`} title={`What ${name} left`} badge={<Pill>Removed</Pill>} detail={<><span>{[left.name, left.email].filter(Boolean).join(' · ')}</span><span>{why}</span></>} line={line} onClose={onClose}
    footer={left.email ? <Button variant="tertiary" size="compact" onClick={() => onFlow({ kind: 'invite', email: left.email ?? '' })}>Invite {name} again…</Button> : null}>
    {unfinished.length ? <Callout title="Still finishing."><span>{unfinished.map((step) => UNFINISHED[step]).join('. ')}. GitSpace keeps trying by itself.</span></Callout> : null}
    <PanelSection title={count ? `Left to sort out · ${count}` : 'Left to sort out'}>
      {count === 0 ? <p>Nothing. It is all sorted.</p> : <Rows label="Left to sort out">
        {left.machines.map((machine) => <Row key={machine.machineId} title={machine.label} description={`${name}’s computer${machine.online ? '' : ', offline. Work saved only there stays on it'}.`}>
          <Button variant="ghost" size="compact" aria-label={`Give ${machine.label} away…`} onClick={() => onFlow({ kind: 'left-machine-give', machine, name })}>Give it away…</Button>
          <Button variant="tertiary" size="compact" aria-label={`Remove ${machine.label}…`} onClick={() => onFlow({ kind: 'left-machine-remove', machine })}>Remove it…</Button>
        </Row>)}
        {left.automations.map((automation) => { const paused = { ...automation, by: name }; return <Row key={automation.automationId} title={automation.name} description={`${automation.project}. ${automation.when}. ${automation.does}. Paused when ${name} left.`}><PausedActions scene={scene} paused={paused} onFlow={onFlow} /></Row>; })}
        {spaces.length ? <Row title={`${plural(spaces.length, 'workspace')} nobody is driving`} description={`${joined(spaces.map((workspace) => workspace.name))}. Anyone in the project can take ${spaces.length === 1 ? 'it' : 'them'}.`}>
          <Button variant="ghost" size="compact" onClick={() => onFlow({ kind: 'left-workspaces', left })}>Choose who takes them…</Button>
          <Button variant="tertiary" size="compact" disabled={scene.busy(key)} onClick={() => void scene.run(key, 'Leave the workspaces', () => rpcClient.people.left.leaveWorkspaces({ principalId: left.principalId }), () => ({ text: `${plural(spaces.length, 'workspace')} ${spaces.length === 1 ? 'is' : 'are'} free to take.` }))}>Leave as it is</Button>
        </Row> : null}
      </Rows>}
    </PanelSection>
    {left.withoutLead.length ? <PanelSection title="Needs a Lead"><Rows label="Needs a Lead">{left.withoutLead.map((project) => <Row key={project.projectId} title={project.project} description={`Only ${ownersText(scene)} can run it now.`}>
      <Button variant="tertiary" size="compact" aria-label={`Choose a Lead for ${project.project}…`} onClick={() => onFlow({ kind: 'pick-lead', principalId: left.principalId, project })}>Choose a Lead…</Button>
    </Row>)}</Rows></PanelSection> : null}
    <PanelSection title="Done"><ul className="flex list-disc flex-col gap-1 pl-4">{left.done.flatMap(({ what, names }) => isLeftStep(what) ? [<li key={what} className="[overflow-wrap:anywhere]">{DONE[what](joined(names))}</li>] : [])}</ul></PanelSection>
    <PanelSection title="Stays stored">
      <p>{name}’s own scripts, skills and secrets. Nobody can use them. Invite {name} again and they come back.</p>
      {stored.length ? <><p className="text-caption [overflow-wrap:anywhere]">{joined(stored)}</p><div><Button variant="tertiary" size="compact" onClick={() => onFlow({ kind: 'delete-stored', left })}>Delete now…</Button></div></> : <Hint>There are none.</Hint>}
      <Hint>What {name} wrote and did stays, under their name.</Hint>
    </PanelSection>
  </SidePanel>;
}

// ── Paused automations ──

/** Review and keep, or turn off, for whoever turns automations on in its project. */
export function PausedActions({ scene, paused, onFlow }: { scene: PeopleScene; paused: PausedAutomation; onFlow(flow: PeopleFlow): void }) {
  const { projectId, automationId, revision, name } = paused;
  const reason = whyInProject(scene, projectId, 'automations.enable');
  const busy = scene.busy(automationId);
  return <>
    <Act reason={reason} variant="ghost" size="compact" aria-label={`Turn off ${name}`} loading={busy} disabled={busy}
      onClick={() => void scene.run(automationId, `Turn off ${name}`, () => rpcClient.automations.settlePaused({ projectId, automationId, revision, keep: false }), () => ({ text: `${name} is off.` }))}>Turn it off</Act>
    <Act reason={reason} variant="tertiary" size="compact" aria-label={`Review and keep ${name}…`} onClick={() => onFlow({ kind: 'keep-automation', paused })}>Review and keep…</Act>
  </>;
}
/** Keeps a paused automation in the viewer's name, at the revision the dialog read and shows. */
export function KeepAutomationDialog({ scene, paused, onClose }: { scene: PeopleScene; paused: PausedAutomation; onClose(): void }) {
  const [shown, setShown] = useState<AutomationView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { projectId, automationId, name, by, project } = paused;
  const read = async () => {
    const answer = await rpcClient.automations.list({ projectId });
    if (answer.status === 'error') { setError(refusalOf(answer.error, `Read ${name}`)); return; }
    const found = answer.value.automations.find(({ id }) => id === automationId);
    if (found?.pausedFor === undefined) setError('Someone decided it since. Close this to see what it does now.');
    else setShown(found);
  };
  useEffect(() => { void read(); }, []);
  const keep = async (revision: number) => {
    setBusy(true);
    const refusal = await scene.run(automationId, `Keep ${name}`, () => rpcClient.automations.settlePaused({ projectId, automationId, revision, keep: true }), () => { onClose(); return { text: `${name} runs again, in your name.` }; });
    setBusy(false);
    if (refusal === null) return;
    // It may have changed since: the next press keeps what the dialog shows then.
    setShown(null);
    await read();
    setError(refusal);
  };
  return <FlowDialog id="keep-automation" wide title={`Keep ${name}?`} description={`${by} turned it on, and it is paused. If you keep it, it starts again and runs in your name.`} onClose={onClose} footer={<>
    <Button variant="ghost" onClick={onClose}>{busy ? 'Close' : 'Cancel'}</Button>
    <Button variant="primary" loading={busy} disabled={busy || shown === null} onClick={() => { if (shown) void keep(shown.revision); }}>Keep it, run by me</Button>
  </>}>
    {shown ? <AutomationReview automation={shown} project={project} /> : error ? null : <Hint>Reading what it runs…</Hint>}
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}

// ── Their computers ──

export function LeftMachineRemoveDialog({ scene, machine, onClose }: { scene: PeopleScene; machine: LeftMachine; onClose(): void }) {
  return <ActionDialog id="left-machine-remove" title={`Remove ${machine.label}?`} label="Remove it" onClose={onClose}
    act={() => scene.run(machine.machineId, `Remove ${machine.label}`, () => rpcClient.machine.remove({ machineId: machine.machineId }), () => { onClose(); return { text: `${machine.label} is removed.` }; })}>
    <p className="text-body text-foreground">GitSpace stops using it. {machine.online ? 'Its workspaces come off it, and can start on another machine.' : 'It is offline, so work saved only there stays on it. Its workspaces can start on another machine as GitSpace last saved them.'} Files on the computer stay where they are.</p>
    <div className="flex flex-col gap-1.5"><Hint>If you still have this computer, run this on it too. It stops GitSpace there.</Hint><InputCopy value="gitspace machine remove" /></div>
  </ActionDialog>;
}
const TEAM = 'team';
export function LeftMachineGiveDialog({ scene, machine, name, onClose }: { scene: PeopleScene; machine: LeftMachine; name: string; onClose(): void }) {
  const [have, setHave] = useState(false);
  const [to, setTo] = useState(TEAM);
  const own = to === scene.viewer.principalId;
  const heir = personOf(scene, to);
  const whom = own ? 'you' : heir ? firstName(heir) : 'the team';
  return <ActionDialog id="left-machine-give" title={`Give ${machine.label} away?`} label="Give it away" ready={have} onClose={onClose}
    act={() => scene.run(machine.machineId, `Give ${machine.label} away`, () => rpcClient.machine.setOwner({ machineId: machine.machineId, owner: to === TEAM ? null : to }), () => { onClose(); return { text: `${machine.label} belongs to ${whom}.` }; })}>
    <Tick checked={have} onChange={setHave}>We have this computer<span className="block text-caption text-muted-foreground">If {name} still has it, remove it instead.</span></Tick>
    {have ? <>
      <PickField label="Who gets it" value={to} onChange={setTo} options={[{ id: TEAM, label: 'The team' }, ...activePeople(scene).map((person) => choiceOf(scene, person))]} />
      <Callout warn={to === TEAM} title={to === TEAM ? 'It becomes a team machine.' : `It becomes ${own ? 'yours' : `${whom}’s`}.`}><span>{to === TEAM ? 'It will hold the team’s Git key, and run anyone’s workspaces.' : `It runs only workspaces ${own ? 'you’re' : `${whom} is`} driving, and gets only what ${whom} may use.`}</span></Callout>
    </> : null}
  </ActionDialog>;
}

// ── Their workspaces, their stored things, and a project without a Lead ──

export function LeftWorkspacesDialog({ scene, left, onClose }: { scene: PeopleScene; left: LeftBehind; onClose(): void }) {
  const [picked, setPicked] = useState<Readonly<Record<string, string>>>({});
  const chosen = left.workspaces.flatMap((workspace) => { const to = picked[workspace.workspaceId]; return to === undefined ? [] : [{ workspace, to }]; });
  /** Gives each to its person, then leaves the rest free. One refused stays on the list with the rest. */
  const give = async () => {
    for (const { workspace, to } of chosen) {
      const given = await rpcClient.workspace.handle.assign({ workspaceId: workspace.workspaceId, principalId: to });
      // Those given before it stay given: the page reads the list again.
      if (given.status === 'error') { scene.reload(); return given; }
    }
    return rpcClient.people.left.leaveWorkspaces({ principalId: left.principalId });
  };
  return <ActionDialog id="left-workspaces" title={`Who takes ${calledOf(left)}’s workspaces?`} description="Work and conversations stay as they are." label="Save" onClose={onClose}
    act={() => scene.run(`left:${left.principalId}`, 'Give the workspaces', give, () => { onClose(); return { text: chosen.length ? `${plural(chosen.length, 'workspace')} ${chosen.length === 1 ? 'has' : 'have'} someone driving again.` : 'The workspaces are free to take.' }; })}>
    <DialogRows title="Workspaces">{left.workspaces.map(({ workspaceId, projectId, project, name }, index) => {
      const refusal = whyInProject(scene, projectId, 'workspace.assign');
      const takers = activePeople(scene).filter((person) => { const role = roleView(scene, memberIn(scene, person.principalId, projectId)?.roleId ?? ''); return role !== undefined && whyProject(projectRole(role), project, 'workspace.claim') === null; });
      return <Row key={workspaceId} index={index} title={name} description={refusal ? `${project}. ${refusal}` : project}>
        <Choose label={`Who takes ${name}`} value={picked[workspaceId] ?? NONE} disabled={refusal !== null} options={[{ id: NONE, label: 'Nobody: free to take' }, ...takers.map((person) => choiceOf(scene, person))]}
          onChange={(to) => { const { [workspaceId]: _was, ...rest } = picked; setPicked(to === NONE ? rest : { ...rest, [workspaceId]: to }); }} />
      </Row>;
    })}</DialogRows>
  </ActionDialog>;
}

export function DeleteStoredDialog({ scene, left, onClose }: { scene: PeopleScene; left: LeftBehind; onClose(): void }) {
  const [typed, setTyped] = useState('');
  const name = calledOf(left);
  return <ActionDialog id="delete-stored" title={`Delete what ${name} had stored?`} label="Delete now" ready={typed.trim() === name} onClose={onClose}
    act={() => scene.run(`left:${left.principalId}`, 'Delete what is stored', () => rpcClient.people.left.deleteStored({ principalId: left.principalId }), () => { onClose(); return { text: `${name}’s stored things are deleted.` }; })}>
    <Facts title="Deleted for good" items={[...left.stored.scripts, ...left.stored.skills, ...left.stored.secrets]} />
    <p className="text-body text-foreground">If you invite {name} again, these don’t come back.</p>
    <TypedName name={name} value={typed} onChange={setTyped} />
  </ActionDialog>;
}

export function PickLeadDialog({ scene, principalId, project: { projectId, project }, onClose }: { scene: PeopleScene; principalId: string; project: LeftProject; onClose(): void }) {
  const [who, setWho] = useState('');
  const manages = managesMembers(scene, projectId);
  const person = personOf(scene, who);
  const led = new Set(leadsOf(scene, projectId).map((member) => member.principalId));
  const choose = async () => {
    if (person === undefined) return rpcClient.people.left.leaveProject({ principalId, projectId });
    const target = { projectId, principalId: person.principalId, roleId: LEAD };
    return memberIn(scene, person.principalId, projectId) ? rpcClient.projects.members.setRole(target) : rpcClient.projects.members.add(target);
  };
  return <ActionDialog id="pick-lead" title={`Who leads ${project}?`} label="Save" ready={who !== ''} onClose={onClose}
    act={() => scene.run<unknown>(`lead:${projectId}`, `Choose who leads ${project}`, choose, () => { onClose(); return { text: person ? `${firstName(person)} leads ${project}.` : `The Owners run ${project}.` }; })}>
    <PickField label="Lead" value={who} onChange={setWho} options={[...(manages ? activePeople(scene).filter((entry) => entry.accountRole !== 'owner' && !led.has(entry.principalId)).map((entry) => choiceOf(scene, entry)) : []), { id: NONE, label: 'Nobody: leave it to the Owners' }]} />
    <Hint>A Lead can do everything in the project, including adding people.</Hint>
  </ActionDialog>;
}
