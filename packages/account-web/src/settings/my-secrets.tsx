// Settings › Secrets & values, Yours: the values a person's projects ask each holder for (`secrets.personal.*`), set or not, as the
// teams mock's PersonalSecretsPage shows them. Only the person lists and sets theirs, Owners included. GitSpace uses a
// value instead of the project's or the team's secret of the same name in workspaces its owner holds, for their own
// runs, under the project's rule for it, which they may narrow and never widen (`narrowRule`, checked by the cloud).
import { Button, InputField, InputGroup, Switch } from '@gitspace/ui';
import { FileCode01, Terminal } from '@untitledui/icons';
import { useEffect, useState } from 'react';
import type { PersonalSecret } from '@gitspace/protocol/rpc-contract';
import { ruleLine, secretRuleSubject, SecretRuleSchema, type Delivery, type SecretNames, type SecretRule } from '@gitspace/protocol/secret-rules';
import { rpcClient } from '../rpc-client.js';
import type { SettingsPageProps } from '../SettingsPage.js';
import { ChoiceCards, FlowDialog, FlowError, Hint, Note, refusalOf, Row, Rows, Section } from './team-kit.js';

export interface PersonalSecretsApi {
  list(): Promise<readonly PersonalSecret[]>;
  set(projectId: string, name: string, value: string): Promise<PersonalSecret>;
  remove(projectId: string, name: string): Promise<void>;
  /** Narrows the project's rule for the value, or returns it to the project's rule (null). */
  setRule(projectId: string, name: string, rule: SecretRule | null): Promise<PersonalSecret>;
  projectRoles(): Promise<readonly { roleId: string; name: string }[]>;
}

async function settled<T>(request: Promise<{ status: 'ok'; value: T } | { status: 'error'; error: Error }>): Promise<T> {
  const result = await request;
  if (result.status === 'error') throw result.error;
  return result.value;
}

const personalSecretsApi: PersonalSecretsApi = {
  list: () => settled(rpcClient.secrets.personal.list({})),
  set: (projectId, name, value) => settled(rpcClient.secrets.personal.set({ projectId, name, value })),
  remove: async (projectId, name) => { await settled(rpcClient.secrets.personal.delete({ projectId, name })); },
  setRule: (projectId, name, rule) => settled(rpcClient.secrets.personal.rule.set({ projectId, name, rule })),
  projectRoles: () => settled(rpcClient.projectRoles.list({})),
};

/** Secrets & values' Yours side over the cloud's `secrets.personal.*`. */
export function MySecretsSettings({ projects }: Pick<SettingsPageProps, 'projects'>) {
  return <PersonalSecretsPage api={personalSecretsApi} projects={projects} />;
}

/** Where a rule lets the value reach in its project, when it names fewer than both places. */
function placeLine(rule: SecretRule, projectId: string): string | null {
  const applies = rule.projectRoles.find((entry) => entry.projectId === projectId)?.applies;
  if (!applies || (applies.base && applies.workspaces)) return null;
  return applies.base ? 'project space only' : applies.workspaces ? 'workspaces only' : 'nowhere';
}

type Open = { kind: 'set'; entry: PersonalSecret } | { kind: 'rule'; entry: PersonalSecret };

export function PersonalSecretsPage({ api, projects }: { api: PersonalSecretsApi; projects: ReadonlyArray<{ id: string; name: string }> }) {
  const [entries, setEntries] = useState<readonly PersonalSecret[] | null>(null);
  const [roles, setRoles] = useState<readonly { roleId: string; name: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Open | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = async (): Promise<void> => {
    try { setEntries(await api.list()); setError(null); }
    catch (cause) { setError(refusalOf(cause, 'Read your secrets')); }
  };
  useEffect(() => {
    void refresh();
    void api.projectRoles().then(setRoles, () => undefined);
  }, [api]);
  const projectName = (id: string): string => projects.find((project) => project.id === id)?.name ?? id;
  const names: SecretNames = { person: (id) => id, project: projectName, projectRole: (id) => roles.find((role) => role.roleId === id)?.name ?? id };
  const line = (entry: PersonalSecret): string => {
    const rule = SecretRuleSchema.parse(entry.narrowed ?? entry.bound);
    const place = placeLine(rule, entry.projectId);
    return `${entry.narrowed ? 'Narrowed by you' : `${projectName(entry.projectId)}’s rule`}: ${ruleLine(secretRuleSubject({ scope: 'project', projectId: entry.projectId, name: entry.name }), rule, names)}${place ? ` · ${place}` : ''}`;
  };
  const remove = async (entry: PersonalSecret): Promise<void> => {
    if (!window.confirm(`Delete your ${entry.name} for ${projectName(entry.projectId)}? The project’s or the team’s ${entry.name} applies again.`)) return;
    setBusy(true);
    try { await api.remove(entry.projectId, entry.name); await refresh(); }
    catch (cause) { setError(refusalOf(cause, 'Delete your value')); }
    finally { setBusy(false); }
  };
  const row = (entry: PersonalSecret, index: number) => <Row key={`${entry.projectId}:${entry.name}`} index={index}
    title={<span className="flex flex-wrap items-center gap-2"><code className="font-mono">{entry.name}</code><span className="text-muted-foreground">· {projectName(entry.projectId)}</span></span>}
    description={entry.description}
    extra={<span className="mt-1 flex flex-col gap-0.5 text-caption">
      <span data-personal-rule={`${entry.projectId}:${entry.name}`} className="text-foreground">{line(entry)}</span>
      {entry.value ? <span className="text-muted-foreground">Set · revision {entry.value.revision} · {new Date(entry.value.updatedAt).toLocaleString()}</span> : null}
    </span>}>
    {entry.value ? <>
      <Button variant="ghost" disabled={busy} onClick={() => setOpen({ kind: 'rule', entry })}>Narrow rule</Button>
      <Button variant="ghost" disabled={busy} onClick={() => setOpen({ kind: 'set', entry })}>Replace</Button>
      <Button variant="ghost" disabled={busy} aria-label={`Delete your ${entry.name} for ${projectName(entry.projectId)}`} onClick={() => void remove(entry)}>Delete</Button>
    </> : <Button variant="secondary" disabled={busy} onClick={() => setOpen({ kind: 'set', entry })}>Set value</Button>}
  </Row>;
  const waiting = (entries ?? []).filter((entry) => entry.value === null);
  const set = (entries ?? []).filter((entry) => entry.value !== null);
  const saved = (next: PersonalSecret): void => {
    setEntries((current) => (current ?? []).map((entry) => entry.projectId === next.projectId && entry.name === next.name ? next : entry));
  };
  return <>
    {error ? <FlowError>{error}</FlowError> : null}
    <Section title="Waiting on you" description="Values your projects ask each holder for that you haven’t set. Until you do, work there uses the project’s or the team’s secret of the same name, if one exists.">
      {entries === null ? <Hint>Loading…</Hint> : waiting.length ? <Rows label="Waiting on you">{waiting.map(row)}</Rows> : <Note>Nothing is waiting: your projects ask you for nothing you haven’t set.</Note>}
    </Section>
    <Section title="Your values" description="Used instead of the project’s or the team’s secret of the same name, only in workspaces you hold and only for your own runs, under the project’s rule. Nobody else sees or uses them, Owners included.">
      {entries === null ? <Hint>Loading…</Hint> : set.length ? <Rows label="Your values">{set.map(row)}</Rows> : <Note>You haven’t set a value yet.</Note>}
    </Section>
    {open?.kind === 'set' ? <SetValueDialog entry={open.entry} project={projectName(open.entry.projectId)} onClose={() => setOpen(null)}
      send={async (value) => { saved(await api.set(open.entry.projectId, open.entry.name, value)); }} /> : null}
    {open?.kind === 'rule' ? <NarrowRuleDialog entry={open.entry} project={projectName(open.entry.projectId)} onClose={() => setOpen(null)}
      send={async (rule) => { saved(await api.setRule(open.entry.projectId, open.entry.name, rule)); }} /> : null}
  </>;
}

function SetValueDialog({ entry, project, send, onClose }: { entry: PersonalSecret; project: string; send(value: string): Promise<void>; onClose(): void }) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (): Promise<void> => {
    if (!value) { setError(`Type your ${entry.name}.`); return; }
    setBusy(true);
    try { await send(value); onClose(); }
    catch (cause) { setError(refusalOf(cause, 'Save your value')); setBusy(false); }
  };
  return <FlowDialog id="personal-value" title={`${entry.value ? 'Replace' : 'Set'} your ${entry.name}`} description={`${project} asks each holder: ${entry.description}`} onClose={onClose}
    footer={<><Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={busy} onClick={() => void save()}>Save</Button></>}>
    <InputGroup className="w-full"><InputField index={0} label={`Your ${entry.name}`} type="password" autoComplete="new-password" value={value} onChange={setValue} autoFocus /></InputGroup>
    <Hint>It can’t be viewed after saving, by you or anyone else.</Hint>
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}

/** Narrow the project's rule for your own value: where it reaches, and its delivery (only approved scripts, or a
 * shorter shell, or fewer sites than the project's). The cloud refuses anything wider, naming why. */
function NarrowRuleDialog({ entry, project, send, onClose }: { entry: PersonalSecret; project: string; send(rule: SecretRule | null): Promise<void>; onClose(): void }) {
  const bound = SecretRuleSchema.parse(entry.bound);
  const current = SecretRuleSchema.parse(entry.narrowed ?? entry.bound);
  const most = bound.projectRoles.find((candidate) => candidate.projectId === entry.projectId)?.applies ?? { base: true, workspaces: true };
  const reach = current.projectRoles.find((candidate) => candidate.projectId === entry.projectId)?.applies ?? most;
  const [base, setBase] = useState(reach.base);
  const [workspaces, setWorkspaces] = useState(reach.workspaces);
  const [kind, setKind] = useState<'scripts' | 'bound'>(current.delivery.kind === 'scripts' && bound.delivery.kind !== 'scripts' ? 'scripts' : 'bound');
  const [minutes, setMinutes] = useState(current.delivery.kind === 'shell' ? String(current.delivery.minutes) : bound.delivery.kind === 'shell' ? String(bound.delivery.minutes) : '');
  const [origins, setOrigins] = useState(current.delivery.kind === 'autofill' ? current.delivery.origins.join(', ') : bound.delivery.kind === 'autofill' ? bound.delivery.origins.join(', ') : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const delivery = (): Delivery => {
    if (kind === 'scripts') return { kind: 'scripts' };
    if (bound.delivery.kind === 'shell') return { kind: 'shell', minutes: Number(minutes) };
    if (bound.delivery.kind === 'autofill') return { kind: 'autofill', origins: origins.split(/[\s,]+/u).filter(Boolean) };
    return bound.delivery;
  };
  const submit = async (rule: SecretRule | null): Promise<void> => {
    setBusy(true);
    setError(null);
    try { await send(rule); onClose(); }
    catch (cause) { setError(refusalOf(cause, 'Save your rule')); setBusy(false); }
  };
  const save = (): void => {
    if (!base && !workspaces) { setError('Pick at least one place: with neither, your value is never used.'); return; }
    const applies = base === most.base && workspaces === most.workspaces && !bound.projectRoles.some((candidate) => candidate.applies) ? undefined : { base, workspaces };
    const projectRoles = current.projectRoles.map((candidate) => {
      if (candidate.projectId !== entry.projectId) return candidate;
      return applies ? { projectId: candidate.projectId, roles: candidate.roles, applies } : { projectId: candidate.projectId, roles: candidate.roles };
    });
    void submit({ ...current, projectRoles, delivery: delivery() });
  };
  const offered = bound.delivery.kind === 'scripts' || bound.delivery.kind === 'sponsor' ? [] : [bound.delivery.kind];
  return <FlowDialog id="narrow-rule" title={`Your rule · ${entry.name}`} description={`${project}’s rule bounds your value: you can narrow it, not widen it.`} onClose={onClose}
    footer={<>
      {entry.narrowed ? <Button variant="ghost" disabled={busy} onClick={() => void submit(null)}>Use {project}’s rule</Button> : null}
      <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" loading={busy} disabled={busy} onClick={save}>Save</Button>
    </>}>
    <div className="flex flex-col gap-2">
      <span className="text-caption font-medium text-foreground">Where</span>
      <Switch label={`In ${project}’s project space`} checked={base} disabled={!most.base} onToggle={() => setBase(!base)} />
      <Switch label={`In ${project}’s workspaces`} checked={workspaces} disabled={!most.workspaces} onToggle={() => setWorkspaces(!workspaces)} />
    </div>
    {offered.length ? <ChoiceCards label="Delivery" value={kind} onChange={(id) => setKind(id === 'scripts' ? 'scripts' : 'bound')} choices={[
      { id: 'scripts', title: 'Only to approved scripts', icon: FileCode01, detail: 'Narrower than the project’s rule.' },
      { id: 'bound', title: `As ${project}’s rule allows`, icon: Terminal, detail: bound.delivery.kind === 'shell' ? `In a cleared shell for at most ${bound.delivery.minutes} min.` : `Browser autofill on ${bound.delivery.kind === 'autofill' ? bound.delivery.origins.join(', ') : ''} at most.` },
    ]} /> : null}
    {kind === 'bound' && bound.delivery.kind === 'shell' ? <InputGroup className="w-full"><InputField index={0} label={`Minutes (1–${bound.delivery.minutes})`} inputMode="numeric" value={minutes} onChange={setMinutes} /></InputGroup> : null}
    {kind === 'bound' && bound.delivery.kind === 'autofill' ? <InputGroup className="w-full"><InputField index={0} label="Sites it fills on" value={origins} onChange={setOrigins} /></InputGroup> : null}
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}
