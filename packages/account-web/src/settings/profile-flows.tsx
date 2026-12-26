// What a machine profile's version holds, and the dialogs of Team › Machine profiles: a new profile or version, approving
// a version for team machines, reviewing a Lead's proposal, and removing a profile. A project's Environment uses the
// editor to propose (`ProjectProfiles`).
import { Button } from '@gitspace/ui';
import { Fingerprint01, Plus, Trash01 } from '@untitledui/icons';
import { useState, type ReactNode } from 'react';
import { machineProfileHash, profileProposalStale, type MachineProfile, type MachineProfileContent, type MachineProfilesView, type ProfileCheck, type ProfileProposalView } from '@gitspace/protocol-environment';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { glyph } from '../glyph.js';
import { rpcClient, stepUpRpcClient } from '../rpc-client.js';
import { TextArea } from './fields.js';
import { PanelSection } from './list.js';
import { PasskeyDialog } from './passkey-dialog.js';
import { useConfirmedChange } from './team-flows.js';
import { ActionDialog, Callout, Field, FlowDialog, FlowError, FlowSuccess, Hint, Summary, refusalOf } from './team-kit.js';

function Code({ children }: { children: string }) {
  return <pre className="overflow-x-auto whitespace-pre-wrap rounded-lg bg-muted px-3 py-2 font-mono text-caption [overflow-wrap:anywhere]">{children}</pre>;
}

/** A version's checks, its setup script and its teardown script. */
export function VersionContent({ version }: { version: MachineProfileContent }) {
  return <>
    <PanelSection title="Checks"><ul className="flex flex-col gap-2">{version.checks.map((check, index) => <li key={index} className="[overflow-wrap:anywhere]">
      <span className="font-medium">{check.label}</span> <code className="font-mono text-caption">{check.command}</code>
      {check.install ? <span className="block text-caption text-muted-foreground">To install it: <code className="font-mono">{check.install}</code></span> : null}
    </li>)}</ul></PanelSection>
    <PanelSection title="Setup script">{version.setup.trim() ? <Code>{version.setup}</Code> : <Hint>None.</Hint>}</PanelSection>
    <PanelSection title="Teardown script">{version.teardown.trim() ? <><Code>{version.teardown}</Code><Hint>Nothing runs this yet.</Hint></> : <Hint>None.</Hint>}</PanelSection>
  </>;
}

function ScriptField({ label, value, onChange, placeholder, hint }: { label: string; value: string; onChange(value: string): void; placeholder: string; hint?: string }) {
  return <label className="flex flex-col gap-1.5">
    <span className="text-caption font-medium text-foreground">{label}</span>
    <textarea aria-label={label} value={value} rows={4} placeholder={placeholder} onChange={(event) => onChange(event.target.value)}
      className="w-full resize-y rounded-lg bg-background px-3 py-2 font-mono text-caption shadow-[inset_0_0_0_1px_var(--border)] focus:outline-none" />
    {hint ? <Hint>{hint}</Hint> : null}
  </label>;
}

/** A new profile (`profile` null) or a new version of one. An Owner's or Admin's save goes on to a passkey step, which
 * approves the version for team machines, and closes with `onSaved`; a Lead's (`propose`, a project's Environment) is
 * sent as a proposal, which the dialog says. */
export function ProfileEditor({ profile, propose, onSaved, onClose }: { profile: MachineProfile | null; propose: boolean; onSaved(view: MachineProfilesView, name: string): void; onClose(): void }) {
  const version = profile?.versions[0];
  const next = (version?.n ?? 0) + 1;
  const [name, setName] = useState(profile?.name ?? '');
  const [summary, setSummary] = useState(profile?.summary ?? '');
  const [image, setImage] = useState(profile?.image ?? '');
  const [checks, setChecks] = useState<readonly ProfileCheck[]>(version?.checks ?? [{ label: '', command: '', install: '' }]);
  const [setup, setSetup] = useState(version?.setup ?? '');
  const [teardown, setTeardown] = useState(version?.teardown ?? '');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [proposed, setProposed] = useState(false);
  // The save the passkey confirms, with its content hash; null while editing.
  const [confirming, setConfirming] = useState<Record<string, unknown> & { hash: string } | null>(null);
  const check = (index: number, field: keyof ProfileCheck) => (value: string): void => { setChecks(checks.map((entry, at) => at === index ? { ...entry, [field]: value } : entry)); setError(null); };
  const content = { name, summary, image: image.trim() || null, note, checks: [...checks], setup, teardown };
  const operation = propose ? 'Propose it' : profile ? `Save a version of ${profile.name}` : 'Create the profile';
  const confirmed = useConfirmedChange(confirming === null ? null : procedureStepUp('machine.profiles.save', confirming)?.action ?? null, async (proof) => {
    if (confirming === null) return null;
    const result = await (proof ? stepUpRpcClient(proof) : rpcClient).machine.profiles.save({ ...content, ...(profile ? { id: profile.id, expected: version?.n } : {}), hash: confirming.hash });
    if (result.status === 'error') return refusalOf(result.error, operation);
    onSaved(result.value, name.trim());
    onClose();
    return null;
  });
  const go = async (): Promise<void> => {
    if (!name.trim()) { setError('Give it a name.'); return; }
    if (checks.some((entry) => !entry.label.trim() || !entry.command.trim())) { setError('A check needs a name and a command.'); return; }
    if (!propose) { setConfirming({ ...content, ...(profile ? { id: profile.id } : {}), hash: await machineProfileHash({ checks: [...checks], setup, teardown }) }); return; }
    setBusy(true);
    const result = await rpcClient.machine.profiles.propose({ ...content, profileId: profile?.id ?? null, base: version?.n ?? null });
    setBusy(false);
    if (result.status === 'error') { setError(refusalOf(result.error, operation)); return; }
    onSaved(result.value, name.trim());
    setProposed(true);
  };
  const title = propose ? profile ? `Propose a version of ${profile.name}` : 'Propose a machine profile' : profile ? `New version of ${profile.name}` : 'New machine profile';
  return <FlowDialog id="machine-profile" wide title={title} done={proposed} onClose={onClose}
    description={proposed || confirming ? undefined : propose ? 'An Owner or Admin approves it, or declines it and says why.'
      : profile ? `Version ${next - 1} stays in the history. Every machine’s checks run again.` : 'Checks say whether a machine has what the work needs. The setup script installs it.'}
    footer={proposed ? <Button variant="primary" onClick={onClose}>Done</Button> : confirming !== null ? <>
      <Button variant="ghost" disabled={confirmed.busy} onClick={() => setConfirming(null)}>Back</Button>
      <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={confirmed.busy} disabled={confirmed.busy || !confirmed.ready} onClick={confirmed.confirm}>{profile ? `Save version ${next} with passkey` : 'Create with passkey'}</Button>
    </> : <>
      <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" loading={busy} disabled={busy} onClick={() => void go()}>{propose ? 'Propose' : 'Next'}</Button>
    </>}>
    {proposed ? <FlowSuccess title={`${name.trim()} is proposed`}>It waits for an Owner or Admin. You are told if they decline it.</FlowSuccess>
      : confirming !== null ? <>
        <Summary rows={[['Profile', name.trim()], ['Version', next], ['Checks', checks.map((entry) => entry.label.trim()).join(', ')]]} />
        <p className="text-body text-foreground">Saving also approves it for team machines: they run its checks and setup. Neither gets secrets.</p>
        {confirmed.prompt}
        {confirmed.error ? <FlowError>{confirmed.error}</FlowError> : null}
      </> : <>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" value={name} onChange={(value) => { setName(value); setError(null); }} placeholder="Web" />
          <Field label="Summary" value={summary} onChange={setSummary} placeholder="bun, node 24, gh" />
        </div>
        {checks.map((entry, index) => <div key={index} role="group" aria-label={`Check ${index + 1}`} className="flex flex-col gap-2 rounded-xl p-3 shadow-[inset_0_0_0_1px_var(--border)]">
          <h3 className="text-body font-medium text-foreground">Check {index + 1}</h3>
          <Field label="What it looks for" value={entry.label} onChange={check(index, 'label')} placeholder="bun" />
          <Field label="Command that works when it is there" value={entry.command} onChange={check(index, 'command')} placeholder="bun --version" />
          <Field label="How to install it" value={entry.install} onChange={check(index, 'install')} placeholder="curl -fsSL https://bun.sh/install | bash" />
          {checks.length > 1 ? <div><Button variant="ghost" size="compact" leadingIcon={glyph(Trash01)} aria-label={`Remove check ${index + 1}`} onClick={() => setChecks(checks.filter((_, at) => at !== index))}>Remove this check</Button></div> : null}
        </div>)}
        <div><Button variant="tertiary" size="compact" leadingIcon={glyph(Plus)} onClick={() => setChecks([...checks, { label: '', command: '', install: '' }])}>Add a check</Button></div>
        <TextArea label="Setup script" rows={4} value={setup} onChange={(value) => { setSetup(value); setError(null); }} placeholder="mise use -g node@24" />
        <TextArea label="Teardown script" rows={4} value={teardown} onChange={setTeardown} placeholder="rm -rf ~/.bun/install/cache" hint="Saved with the profile. Nothing runs it yet." />
        <Field label="Cloud image" value={image} onChange={setImage} placeholder="registry.example.com/web:2026.11" hint="Optional. For cloud machines that have everything already." />
        {profile || propose ? <Field label="What changed?" value={note} onChange={setNote} placeholder="bun 1.3" /> : null}
        {error ? <FlowError>{error}</FlowError> : null}
      </>}
  </FlowDialog>;
}

/** Approves a profile's current version, saved before saves approved it, for team machines. */
export function TeamApproveDialog({ profile, onSaved, onClose }: { profile: MachineProfile; onSaved(view: MachineProfilesView): void; onClose(): void }) {
  const [version] = profile.versions;
  if (version === undefined) return null;
  const input = { id: profile.id, hash: version.hash };
  return <PasskeyDialog id="machine-profile-team-approve" wide title={`Approve ${profile.name} version ${version.n} for team machines?`} description="They run its checks and setup from then on. A later version needs approval again."
    label="Approve with passkey" procedure="machine.profiles.approveForTeam" input={input} onClose={onClose} act={async (proof) => {
      const result = await (proof ? stepUpRpcClient(proof) : rpcClient).machine.profiles.approveForTeam(input);
      if (result.status === 'error') return refusalOf(result.error, `Approve ${profile.name} for team machines`);
      onSaved(result.value);
      onClose();
      return null;
    }}><VersionContent version={version} /></PasskeyDialog>;
}

/** An open proposal beside the version it would follow: approved with a passkey, or declined with a reason.
 * `proposer`: their name, or "you". */
export function ProposalDialog({ proposal, current, proposer, onApproved, onDeclined, onClose }: { proposal: ProfileProposalView; current: MachineProfile | null; proposer: string; onApproved(view: MachineProfilesView, n: number): void; onDeclined(view: MachineProfilesView): void; onClose(): void }) {
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  const now = current?.versions[0] ?? null;
  const next = (now?.n ?? 0) + 1;
  const { name, note, base, profileId } = proposal.input;
  if (declining) return <ActionDialog id="machine-profile-proposal" title={`Decline ${name}?`} label="Decline" ready={reason.trim() !== ''} onClose={onClose} act={async () => {
    const result = await rpcClient.machine.profiles.decline({ proposalId: proposal.id, reason: reason.trim() });
    if (result.status === 'error') return refusalOf(result.error, `Decline ${name}`);
    onDeclined(result.value);
    onClose();
    return null;
  }}><Field label="Why?" value={reason} onChange={setReason} placeholder="Every project still needs bun" hint={`${proposer === 'you' ? 'You are' : `${proposer} is`} told.`} /></ActionDialog>;
  const input = { proposalId: proposal.id, hash: proposal.hash, against: now?.n ?? null };
  const side = (title: string, children: ReactNode) => <div className="flex min-w-0 flex-col gap-4"><h3 className="text-body font-semibold text-foreground">{title}</h3>{children}</div>;
  return <PasskeyDialog id="machine-profile-proposal" wide title={profileId === null ? `New profile: ${name}` : `A change to ${name}`} description={`Proposed by ${proposer}${note ? `: “${note}”` : '.'}`}
    label="Approve with passkey" procedure="machine.profiles.approve" input={input} onClose={onClose} other={<Button variant="tertiary" onClick={() => setDeclining(true)}>Decline…</Button>} act={async (proof) => {
      const result = await (proof ? stepUpRpcClient(proof) : rpcClient).machine.profiles.approve(input);
      if (result.status === 'error') return refusalOf(result.error, `Approve ${name}`);
      onApproved(result.value, next);
      onClose();
      return null;
    }}>
    {now !== null && profileProposalStale(proposal, now.n) ? <Callout warn title={`Version ${now.n} was saved after this was proposed.`}><span>Approving replaces what version {now.n} holds. Compare them{base === null ? '' : `: it was written against version ${base}`}.</span></Callout> : null}
    <div className={now === null ? '' : 'grid gap-6 sm:grid-cols-2'}>
      {side('Proposed', <VersionContent version={proposal.input} />)}
      {now === null ? null : side(`Version ${now.n}, current`, <VersionContent version={now} />)}
    </div>
    <p className="text-body text-foreground">It is saved as version {next}, by {proposer}, and team machines run it.</p>
  </PasskeyDialog>;
}

export function RemoveProfileDialog({ profile, onSaved, onClose }: { profile: MachineProfile; onSaved(view: MachineProfilesView): void; onClose(): void }) {
  return <ActionDialog id="remove-machine-profile" title={`Remove ${profile.name}?`} label="Remove" onClose={onClose} act={async () => {
    const result = await rpcClient.machine.profiles.remove({ id: profile.id });
    if (result.status === 'error') return refusalOf(result.error, `Remove ${profile.name}`);
    onClose();
    onSaved(result.value);
    return null;
  }}><p className="text-body text-foreground">Its versions, approvals and open proposals go too. A project whose Environment names it keeps the name, and its workspaces run nothing for it.</p></ActionDialog>;
}
