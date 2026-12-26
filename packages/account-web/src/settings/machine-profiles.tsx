// Team › Machine profiles: the team's library of what a machine needs for a kind of work, for Owners and Admins. Each
// profile is a numbered series of versions of checks, a setup script and a teardown script; a project's Environment names
// the profiles its work needs. A profile's panel holds its current version, where it stands on every machine with the
// viewer's decisions there, and its history; its dialogs are in `profile-flows.tsx`. Below the list are the changes a
// project's Lead proposed from its Environment, and how profiles run.
import { Button } from '@gitspace/ui';
import { Plus } from '@untitledui/icons';
import { useEffect, useState } from 'react';
import { profileProposalStale, type MachineProfile, type MachineProfilesView, type ProfileProposalView } from '@gitspace/protocol-environment';
import { EmptyState, StatusDot } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { formatRelativeTime } from '../relative-time.js';
import { rpcClient } from '../rpc-client.js';
import { useViewer } from '../SynchronizationProvider.js';
import { useNeedAction } from './needs.js';
import { SettingsCanvas, useChangeLine, type SettingsHeading } from './frame.js';
import { ItemList, ListBar, ListFilter, PanelSection, SidePanel, useOpenItem, type ListColumn, type ListItem } from './list.js';
import { ProfileMachines, profileOnMachine, type DecisionMachine } from './machine-profile-decisions.js';
import { ProfileEditor, ProposalDialog, RemoveProfileDialog, TeamApproveDialog, VersionContent } from './profile-flows.js';
import { Callout, FlowError, Hint, Pill, Row, Rows, Section, refusalOf } from './team-kit.js';

type Flow = { kind: 'edit'; profile: MachineProfile | null } | { kind: 'remove' | 'team'; profile: MachineProfile } | { kind: 'proposal'; proposal: ProfileProposalView; current: MachineProfile | null };
interface ProfileItem extends ListItem { profile: MachineProfile; approved: boolean; ready: number }

/** The library, the machines it is about and the names of the people in it; `view` null until it is read. */
function useLibrary() {
  const [view, setView] = useState<MachineProfilesView | null>(null);
  const [machines, setMachines] = useState<readonly DecisionMachine[]>([]);
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void (async () => {
      const [profiles, fleet, people] = await Promise.all([rpcClient.machine.profiles.list({}), rpcClient.machines({}), rpcClient.people.list({})]);
      if (profiles.status === 'error') { setError(refusalOf(profiles.error, 'Read the machine profiles')); return; }
      setView(profiles.value);
      if (fleet.status === 'ok') setMachines(fleet.value.map((machine) => ({ id: machine.id, label: machine.label, owner: machine.owner ?? null })));
      if (people.status === 'ok') setNames(new Map(people.value.map((person) => [person.principalId, person.displayName ?? person.email ?? person.principalId])));
    })();
  }, []);
  return { view, setView, machines, names, error };
}

export function MachineProfilesPage({ heading }: { heading: SettingsHeading }) {
  const viewer = useViewer();
  const { view, setView, machines, names, error } = useLibrary();
  const { item: openId, open, close } = useOpenItem();
  const { line, said } = useChangeLine((cause) => refusalOf(cause, 'Undo the change'));
  const [flow, setFlow] = useState<Flow | null>(null);
  const [filter, setFilter] = useState('');
  const nameOf = (principalId: string): string => principalId === viewer?.principalId ? 'you' : names.get(principalId) ?? principalId;
  const items = view?.profiles.map((profile): ProfileItem => {
    const [version] = profile.versions;
    const ready = view.readiness.filter((entry) => entry.profileId === profile.id && entry.versionHash === version?.hash && entry.state === 'ready'
      && profileOnMachine(view, machines.find(({ id }) => id === entry.machineId) ?? { id: entry.machineId, owner: null }, profile).state === 'approved').length;
    return { id: profile.id, name: profile.name, detail: profile.summary || 'No summary', profile, ready, approved: view.teamApprovals.some((approval) => approval.profileId === profile.id && approval.hash === version?.hash) };
  }) ?? [];
  const found = items.filter((item) => `${item.name} ${item.profile.summary}`.toLowerCase().includes(filter.trim().toLowerCase()));
  const columns: ListColumn<ProfileItem>[] = [
    { id: 'version', label: 'Version', width: 100, cell: (item) => `Version ${item.profile.versions[0]?.n ?? 0}`, by: (item) => item.profile.versions[0]?.n ?? 0 },
    { id: 'team', label: 'Team machines', width: 150, stays: true, by: (item) => item.approved ? 1 : 0, cell: (item) => item.approved ? 'Approved' : <span className="inline-flex items-center gap-1.5"><StatusDot color="orange" />Not approved</span> },
    { id: 'ready', label: 'Ready on', width: 120, cell: (item) => item.ready === 1 ? '1 machine' : `${item.ready} machines`, by: (item) => -item.ready },
  ];
  const proposals = view ? [...view.proposals.filter(({ status }) => status === 'open'), ...view.proposals.filter(({ status }) => status !== 'open')] : [];
  useNeedAction((does, item) => {
    if (does !== 'proposal') return false;
    const proposal = proposals.find(({ id, status }) => id === item && status === 'open');
    if (proposal !== undefined) setFlow({ kind: 'proposal', proposal, current: view?.profiles.find(({ id }) => id === proposal.input.profileId) ?? null });
    return true;
  }, view !== null);
  const at = items.find(({ id }) => id === openId);
  const create = <Button variant="primary" leadingIcon={glyph(Plus)} onClick={() => setFlow({ kind: 'edit', profile: null })}>New profile…</Button>;
  return <SettingsCanvas {...heading} line={line} actions={items.length ? create : undefined}
    panel={view && at ? <ProfilePanel key={at.id} item={at} view={view} machines={machines} nameOf={nameOf} onFlow={setFlow} onDecided={(next, text) => { setView(next); said(text); }} line={line} onClose={close} /> : null}>
    {error ? <FlowError>{error}</FlowError> : view === null ? <Hint>Loading machine profiles…</Hint> : <div className="flex flex-col gap-8">
      <div>
        <ListBar><ListFilter rows={items.length} value={filter} onChange={setFilter} label="Filter machine profiles" /></ListBar>
        {found.length ? <ItemList label="Machine profiles" nameLabel="Profile" columns={columns} groups={[{ title: null, items: found }]} openId={openId} onOpen={open} />
          : items.length ? <EmptyState title={`No profile matches “${filter.trim()}”`} action={<Button variant="tertiary" size="compact" onClick={() => setFilter('')}>Clear filter</Button>} />
            : <EmptyState title="No machine profile yet." description="Add one when work needs a tool that not every machine has, such as Xcode." action={create} />}
      </div>
      <Section title={`Proposals · ${proposals.length}`} description="Changes a project’s Lead asked for from its Environment. If you approve one, it becomes the next version, by the Lead, for team machines.">
        {proposals.length ? <Rows label="Proposals">{proposals.map((proposal, index) => {
          const { name, note, base, profileId } = proposal.input;
          const current = view.profiles.find(({ id }) => id === profileId) ?? null;
          const newest = current?.versions[0]?.n;
          return <Row key={proposal.id} index={index} title={<span data-proposal={proposal.id} className="flex flex-wrap items-center gap-2">{name}<Pill>{base === null ? 'New profile' : `Against version ${base}`}</Pill></span>} description={[
            note ? `“${note}”` : null, `by ${nameOf(proposal.by)}, ${formatRelativeTime(new Date(proposal.at))}`,
            proposal.status === 'open' && newest !== undefined && profileProposalStale(proposal, newest) ? `version ${newest} is current, so you compare it with that one` : null,
            proposal.status === 'approved' ? `approved by ${nameOf(proposal.decidedBy)}` : proposal.status === 'declined' ? `declined by ${nameOf(proposal.decidedBy)}: “${proposal.reason}”` : null,
          ].filter((part) => part !== null).join(' · ')}>
            {proposal.status === 'open' ? <Button variant="primary" size="compact" aria-label={`Review ${name}…`} onClick={() => setFlow({ kind: 'proposal', proposal, current })}>Review…</Button> : null}
          </Row>;
        })}</Rows> : <Hint>None yet.</Hint>}
      </Section>
      <Section title="How profiles run"><ul className="flex max-w-3xl flex-col gap-1.5 pl-4 text-body text-foreground [&>li]:list-disc">
        <li>The checks run when a machine joins a workspace that needs the profile. Work goes first to machines that pass.</li>
        <li>A team machine runs only the version approved for team machines. A person’s own machine runs only what its owner approved there.</li>
        <li>A machine where a profile was declined never runs it, in later versions too, until someone allows it again.</li>
        <li>Neither script gets secrets.</li>
      </ul></Section>
    </div>}
    {flow?.kind === 'edit' ? <ProfileEditor profile={flow.profile} propose={false} onClose={() => setFlow(null)} onSaved={(next, name) => {
      setView(next);
      const { profile } = flow;
      const saved = next.profiles.find((entry) => profile ? entry.id === profile.id : !view?.profiles.some(({ id }) => id === entry.id));
      said(profile ? `${name} version ${saved?.versions[0]?.n ?? ''} is saved, and approved for team machines.` : `${name} is ready. A project uses it once its Environment names it.`);
      if (saved && saved.id !== openId) open(saved.id);
    }} /> : null}
    {flow?.kind === 'team' ? <TeamApproveDialog profile={flow.profile} onClose={() => setFlow(null)} onSaved={(next) => { setView(next); said(`${flow.profile.name} version ${flow.profile.versions[0]?.n ?? ''} is approved for team machines.`); }} /> : null}
    {flow?.kind === 'remove' ? <RemoveProfileDialog profile={flow.profile} onClose={() => setFlow(null)} onSaved={(next) => { setView(next); said(`${flow.profile.name} is removed.`); close(); }} /> : null}
    {flow?.kind === 'proposal' ? <ProposalDialog proposal={flow.proposal} current={flow.current} proposer={nameOf(flow.proposal.by)} onClose={() => setFlow(null)}
      onApproved={(next, n) => { setView(next); said(`${flow.proposal.input.name} is approved, as version ${n}.`); }} onDeclined={(next) => { setView(next); said(`${flow.proposal.input.name} is declined.`); }} /> : null}
  </SettingsCanvas>;
}

function ProfilePanel({ item, view, machines, nameOf, onFlow, onDecided, line, onClose }: {
  item: ProfileItem; view: MachineProfilesView; machines: readonly DecisionMachine[]; nameOf(principalId: string): string; onFlow(flow: Flow): void; onDecided(view: MachineProfilesView, text: string): void; line: React.ReactNode; onClose(): void;
}) {
  const { profile, approved } = item;
  const [version] = profile.versions;
  if (version === undefined) return null;
  return <SidePanel id={profile.id} title={profile.name} badge={<Pill>Version {version.n}</Pill>} detail={profile.summary || undefined} line={line} onClose={onClose} footer={<>
    <Button variant="tertiary" size="compact" onClick={() => onFlow({ kind: 'edit', profile })}>New version…</Button>
    <Button variant="ghost" size="compact" className="ml-auto text-destructive" onClick={() => onFlow({ kind: 'remove', profile })}>Remove…</Button>
  </>}>
    {approved ? null : <Callout warn title={`Version ${version.n} isn’t approved for team machines.`} actions={<Button variant="primary" size="compact" onClick={() => onFlow({ kind: 'team', profile })}>Approve for team machines…</Button>}>
      <span>Until it is, they run neither its checks nor its setup.</span>
    </Callout>}
    <VersionContent version={version} />
    <PanelSection title={`Machines · ${machines.length}`}>
      {machines.length ? <ProfileMachines view={view} profile={profile} machines={machines} nameOf={nameOf} onDecided={onDecided} /> : <Hint>The team has no machine yet.</Hint>}
    </PanelSection>
    {profile.image ? <PanelSection title="Cloud image"><p className="font-mono text-caption [overflow-wrap:anywhere]">{profile.image}</p><Hint>Has everything already. Shown for cloud machines.</Hint></PanelSection> : null}
    <PanelSection title="Versions"><ul className="flex flex-col gap-1.5">{profile.versions.map((entry) => <li key={entry.n} className="flex flex-wrap items-baseline justify-between gap-x-3">
      <span>Version {entry.n}{entry.note ? ` · ${entry.note}` : ''}</span><span className="text-caption text-muted-foreground">{nameOf(entry.by)}, {formatRelativeTime(new Date(entry.at))}</span>
    </li>)}</ul></PanelSection>
  </SidePanel>;
}
