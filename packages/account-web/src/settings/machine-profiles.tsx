// Settings › Machine profiles: the team's library of what a machine needs for a kind of work. Each profile is a
// numbered series of versions of checks (a command that exits 0, and how to install what it looks for), a setup
// script and a teardown script. Everyone reads the library and each machine's readiness; Owners and Admins create
// profiles, save new versions and remove them. A project's Environment revision names the profiles its work needs.
import { Button } from '@gitspace/ui';
import { Plus, Trash01 } from '@untitledui/icons';
import { useEffect, useState } from 'react';
import type { MachineProfile, MachineProfilesView, ProfileCheck } from '@gitspace/protocol-environment';
import { whyAccount } from '@gitspace/protocol/teams';
import { readinessText } from '../environment/ProjectProfiles.js';
import { glyph } from '../glyph.js';
import { rpcClient } from '../rpc-client.js';
import { useViewer } from '../SynchronizationProvider.js';
import { Act, Field, FlowDialog, FlowError, FlowSuccess, Hint, Note, Pill, Row, Rows, Section, refusalOf } from './team-kit.js';

type Dialog = { kind: 'edit'; profile: MachineProfile | null } | { kind: 'remove'; profile: MachineProfile };

export function MachineProfilesPage() {
  const viewer = useViewer();
  if (!viewer) return <Note>Loading who you are…</Note>;
  return <MachineProfiles refusal={whyAccount(viewer.accountRole, 'account.resources')} />;
}

/** `refusal`: why the viewer can't change the library (null: they can). */
export function MachineProfiles({ refusal }: { refusal: string | null }) {
  const [view, setView] = useState<MachineProfilesView | null>(null);
  const [labels, setLabels] = useState<ReadonlyMap<string, string>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const load = async (): Promise<void> => {
    const [profiles, machines] = await Promise.all([rpcClient.machine.profiles.list({}), rpcClient.machines({})]);
    if (profiles.status === 'error') { setError(refusalOf(profiles.error, 'Read the machine profiles')); return; }
    setView(profiles.value);
    if (machines.status === 'ok') setLabels(new Map(machines.value.map((machine) => [machine.id, machine.label])));
    setError(null);
  };
  useEffect(() => { void load(); }, []);
  return <div className="flex flex-col gap-8">
    <Section title="Library" scope="Team"
      description="A project's Environment names the profiles its work needs. Their checks run when a machine attaches to one of its workspaces, and placement prefers machines whose checks of the current version passed. Setup runs on a machine only once its content is approved, as today; nothing runs teardown yet. A new version clears every machine's readiness for the profile until its checks run again."
      readOnly={refusal} actions={<Act reason={refusal} variant="primary" size="compact" leadingIcon={glyph(Plus)} onClick={() => setDialog({ kind: 'edit', profile: null })}>New profile</Act>}>
      {error ? <FlowError>{error}</FlowError> : null}
      {view === null ? error ? null : <Hint>Loading machine profiles…</Hint>
        : view.profiles.length === 0 ? <Hint>No machine profile yet.</Hint>
          : <Rows label="Machine profiles">{view.profiles.map((profile, index) => {
            const version = profile.versions[0]!;
            const readiness = view.readiness.filter((entry) => entry.profileId === profile.id && entry.versionHash === version.hash);
            const ready = readiness.filter((entry) => entry.state === 'ready').length;
            return <Row key={profile.id} index={index}
              title={<span data-profile={profile.id} className="flex flex-wrap items-center gap-2">{profile.name}<Pill>Version {version.n}</Pill>{profile.image ? <Pill tone="violet">{profile.image}</Pill> : null}</span>}
              description={`${profile.summary ? `${profile.summary} · ` : ''}${ready === 1 ? 'Ready on 1 machine' : `Ready on ${ready} machines`}`}
              extra={open === profile.id ? <ProfileDetail profile={profile} readiness={readiness.map((entry) => ({ label: labels.get(entry.machineId) ?? entry.machineId, text: readinessText(entry), ready: entry.state === 'ready' }))} /> : undefined}>
              <Button variant="ghost" size="compact" onClick={() => setOpen(open === profile.id ? null : profile.id)}>{open === profile.id ? 'Hide' : 'Show'}</Button>
              <Act reason={refusal} variant="ghost" size="compact" onClick={() => setDialog({ kind: 'edit', profile })}>New version</Act>
              <Act reason={refusal} variant="ghost" size="compact" leadingIcon={glyph(Trash01)} aria-label={`Remove ${profile.name}`} onClick={() => setDialog({ kind: 'remove', profile })} />
            </Row>;
          })}</Rows>}
    </Section>
    {dialog?.kind === 'edit' ? <ProfileEditor profile={dialog.profile} onSaved={setView} onClose={() => { setDialog(null); void load(); }} /> : null}
    {dialog?.kind === 'remove' ? <RemoveProfileDialog profile={dialog.profile} onSaved={setView} onClose={() => setDialog(null)} /> : null}
  </div>;
}

function Code({ title, body }: { title: string; body: string }) {
  return <div className="flex flex-col gap-1">
    <span className="text-caption font-medium text-foreground">{title}</span>
    {body.trim() ? <pre className="overflow-x-auto rounded-lg bg-muted px-3 py-2 font-mono text-caption">{body}</pre> : <Hint>None.</Hint>}
  </div>;
}

function ProfileDetail({ profile, readiness }: { profile: MachineProfile; readiness: ReadonlyArray<{ label: string; text: string; ready: boolean }> }) {
  const version = profile.versions[0]!;
  return <div className="flex flex-col gap-3" data-profile-detail={profile.id}>
    <div className="flex flex-col gap-1">
      <span className="text-caption font-medium text-foreground">Checks</span>
      <ul className="flex flex-col gap-1">{version.checks.map((check) => <li key={check.label} className="text-caption">
        <span className="font-medium">{check.label}</span>: <code className="font-mono">{check.command}</code>{check.install ? <span className="text-muted-foreground"> · install: <code className="font-mono">{check.install}</code></span> : null}
      </li>)}</ul>
    </div>
    <Code title={`Setup (version ${version.n})`} body={version.setup} />
    <Code title="Teardown" body={version.teardown} />
    <div className="flex flex-col gap-1">
      <span className="text-caption font-medium text-foreground">Machines</span>
      {readiness.length ? <ul className="flex flex-wrap gap-1.5">{readiness.map((entry) => <li key={entry.label}><Pill tone={entry.ready ? 'blue' : 'amber'}>{entry.label}: {entry.text}</Pill></li>)}</ul>
        : <Hint>No machine has run this version's checks yet.</Hint>}
    </div>
    <div className="flex flex-col gap-1">
      <span className="text-caption font-medium text-foreground">Versions</span>
      <ul className="flex flex-col gap-0.5 text-caption text-muted-foreground">{profile.versions.map((entry) => <li key={entry.n}>Version {entry.n} · {entry.note} · {new Date(entry.at).toLocaleDateString()}</li>)}</ul>
    </div>
  </div>;
}

function TextBlock({ label, value, onChange, placeholder }: { label: string; value: string; onChange(value: string): void; placeholder: string }) {
  return <label className="flex flex-col gap-1.5">
    <span className="text-caption font-medium text-foreground">{label}</span>
    <textarea aria-label={label} value={value} rows={4} placeholder={placeholder} onChange={(event) => onChange(event.target.value)}
      className="w-full resize-y rounded-lg bg-background px-3 py-2 font-mono text-caption shadow-[inset_0_0_0_1px_var(--border)] focus:outline-none" />
  </label>;
}

/** A new profile (`profile` null) or a new version of one. */
function ProfileEditor({ profile, onSaved, onClose }: { profile: MachineProfile | null; onSaved(view: MachineProfilesView): void; onClose(): void }) {
  const version = profile?.versions[0];
  const [name, setName] = useState(profile?.name ?? '');
  const [summary, setSummary] = useState(profile?.summary ?? '');
  const [image, setImage] = useState(profile?.image ?? '');
  const [checks, setChecks] = useState<readonly ProfileCheck[]>(version?.checks ?? [{ label: '', command: '', install: '' }]);
  const [setup, setSetup] = useState(version?.setup ?? '');
  const [teardown, setTeardown] = useState(version?.teardown ?? '');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const check = (index: number, field: keyof ProfileCheck) => (value: string): void => { setChecks(checks.map((entry, at) => at === index ? { ...entry, [field]: value } : entry)); setError(null); };
  const save = async (): Promise<void> => {
    if (!name.trim()) { setError('Name the profile.'); return; }
    if (checks.some((entry) => !entry.label.trim() || !entry.command.trim())) { setError('Every check needs a label and a command.'); return; }
    setBusy(true);
    const result = await rpcClient.machine.profiles.save({
      ...(profile ? { id: profile.id, expected: version?.n } : {}), name, summary, image: image.trim() || null, note, checks: [...checks], setup, teardown,
    });
    setBusy(false);
    if (result.status === 'error') { setError(refusalOf(result.error, profile ? `Save a version of ${profile.name}` : 'Create the profile')); return; }
    onSaved(result.value);
    setSaved(true);
  };
  return <FlowDialog id="machine-profile" wide title={profile ? `New version of ${profile.name}` : 'New machine profile'} done={saved} onClose={onClose}
    description={saved ? undefined : profile ? `Version ${version?.n} stays in the history. New checks or scripts make version ${(version?.n ?? 0) + 1} and clear every machine's readiness for ${profile.name} until its checks run again.` : 'Checks say whether a machine has what this kind of work needs; setup installs it. Neither gets secrets.'}
    footer={saved ? <Button variant="primary" onClick={onClose}>Done</Button> : <>
      <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" loading={busy} disabled={busy} onClick={() => void save()}>{profile ? 'Save version' : 'Create profile'}</Button>
    </>}>
    {saved ? <FlowSuccess title={profile ? `${name} saved` : `${name} created`}>A project uses it once its Environment names it.</FlowSuccess> : <>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" value={name} onChange={(value) => { setName(value); setError(null); }} placeholder="Web" />
        <Field label="Summary" value={summary} onChange={setSummary} placeholder="bun, node 22, gh" />
      </div>
      <Field label="Cloud image (optional)" value={image} onChange={setImage} placeholder="registry.example.com/web:2026.11" hint="Shown with the profile for cloud machines that already have everything." />
      <div className="flex flex-col gap-2">
        <span className="text-caption font-medium text-foreground">Checks</span>
        {checks.map((entry, index) => <div key={index} data-check={index} className="grid gap-2 sm:grid-cols-[1fr_2fr_2fr_auto]">
          <Field label="Label" value={entry.label} onChange={check(index, 'label')} placeholder="bun" />
          <Field label="Command (exits 0 when present)" value={entry.command} onChange={check(index, 'command')} placeholder="bun --version" />
          <Field label="How to install" value={entry.install} onChange={check(index, 'install')} placeholder="curl -fsSL https://bun.sh/install | bash" />
          <Button variant="ghost" size="compact" aria-label={`Remove check ${index + 1}`} disabled={checks.length === 1} leadingIcon={glyph(Trash01)} onClick={() => setChecks(checks.filter((_, at) => at !== index))} />
        </div>)}
        <div><Button variant="ghost" size="compact" leadingIcon={glyph(Plus)} onClick={() => setChecks([...checks, { label: '', command: '', install: '' }])}>Add a check</Button></div>
      </div>
      <TextBlock label="Setup script" value={setup} onChange={(value) => { setSetup(value); setError(null); }} placeholder={'mise use -g node@22\ncurl -fsSL https://bun.sh/install | bash'} />
      <TextBlock label="Teardown script" value={teardown} onChange={setTeardown} placeholder="rm -rf ~/.bun/install/cache" />
      {profile ? <Field label="What changed" value={note} onChange={setNote} placeholder="bun 1.3" /> : null}
      {error ? <FlowError>{error}</FlowError> : null}
    </>}
  </FlowDialog>;
}

function RemoveProfileDialog({ profile, onSaved, onClose }: { profile: MachineProfile; onSaved(view: MachineProfilesView): void; onClose(): void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const remove = async (): Promise<void> => {
    setBusy(true);
    const result = await rpcClient.machine.profiles.remove({ id: profile.id });
    setBusy(false);
    if (result.status === 'error') { setError(refusalOf(result.error, `Remove ${profile.name}`)); return; }
    onSaved(result.value);
    onClose();
  };
  return <FlowDialog id="remove-machine-profile" title={`Remove ${profile.name}?`} onClose={onClose}
    description={`Its versions and every machine's readiness go with it. A project whose Environment names ${profile.name} keeps the name, and its workspaces run nothing for it.`}
    footer={<><Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={busy} onClick={() => void remove()}>Remove</Button></>}>
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}
