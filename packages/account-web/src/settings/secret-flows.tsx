// What Secrets & values changes, each in its own dialog: adding, replacing and deleting a secret or a value, who can use
// one, where a team secret is on, what a project asks each person for, and the viewer's own. A refusal shows in the dialog
// and on the page's change line. A secret's value is typed once and never shown again.
import { Button, InputField, InputGroup, Select, SelectContent, SelectItem, SelectTrigger, Switch } from '@gitspace/ui';
import type { PersonalSecret, SecretAskTold, SecretUses, SecretUseView } from '@gitspace/protocol/rpc-contract';
import { narrowRule, SecretRuleSchema, type Delivery, type SecretRule, type SecretRuleTarget } from '@gitspace/protocol/secret-rules';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { rpcClient, stepUpRpcClient } from '../rpc-client.js';
import { placeSaid, switchesOf, type Place } from './on-in.js';
import { andList, givenText, minutesIn, RuleDialog, ShellDialog, sitesIn, sitesProblem, whoCanUse, type NamedRole } from './secret-rules.js';
import { answered, usesOf, type AskItem, type Item, type NamedProject, type SecretAccess, type SecretItem, type ValueItem } from './secrets-data.js';
import { ActionDialog, ChoiceCards, Facts, Field, FlowError, Hint, refusalOf, TypedName } from './team-kit.js';

const NAME = /^[A-Z][A-Z0-9_]{0,127}$/u;
const nameProblem = (name: string, example: string): string | null => NAME.test(name) ? null : `Use capitals, digits and underscores, such as ${example}.`;

/** The dialogs, by what they are about. */
export type SecretFlow =
  | { kind: 'add'; what: 'secret' | 'value'; team: boolean }
  | { kind: 'replace' | 'who' | 'shell' | 'give'; item: SecretItem }
  | { kind: 'edit'; item: ValueItem }
  | { kind: 'delete'; item: SecretItem | ValueItem }
  | { kind: 'ask'; item: AskItem | null }
  | { kind: 'ask-who' | 'stop'; item: AskItem }
  | { kind: 'mine' | 'forget' | 'limit'; entry: PersonalSecret }
  | { kind: 'none'; entry: PersonalSecret; to: string }
  | { kind: 'answer'; told: SecretAskTold };

const personalName = (scope: SecretUseView, viewerId: string): string => scope.owner?.principalId === viewerId ? 'Yours' : `${scope.owner?.name ?? ''}’s`;
/** What something that uses a secret is called, and whose it is. */
export function wordsOf(use: SecretUseView, viewerId: string, nameOf: (projectId: string) => string): { name: string; where: string } {
  if (use.kind === 'environment') return { name: `${use.name}’s repository setup`, where: 'Environment' };
  if (use.kind === 'automation') return { name: use.name, where: `Automation, ${use.projectId === null ? 'Team' : nameOf(use.projectId)}` };
  if (use.kind === 'plugin') return { name: use.name, where: use.owner === null ? 'Plugin' : 'Your plugin' };
  return { name: use.name, where: use.owner !== null ? personalName(use, viewerId) : use.projectId === null ? 'Team' : nameOf(use.projectId) };
}

/** A dialog's one secret field. */
function SecretField({ label, value, onChange }: { label: string; value: string; onChange(value: string): void }) {
  return <InputGroup className="w-full"><InputField index={0} label={label} type="password" autoComplete="new-password" value={value} onChange={onChange} autoFocus /></InputGroup>;
}
function ProjectSelect({ projects, value, onChange }: { projects: readonly NamedProject[]; value: string; onChange(projectId: string): void }) {
  if (projects.length === 1) return <p className="text-body text-foreground">For {projects[0]?.name}.</p>;
  return <Select value={value} onValueChange={(id) => { if (id) onChange(id); }}><SelectTrigger aria-label="Project" className="w-full" />
    <SelectContent>{projects.map((project, index) => <SelectItem key={project.id} value={project.id} index={index}>{project.name}</SelectItem>)}</SelectContent></Select>;
}

/** `choices`: the projects one can be added to; `first` starts chosen. `taken`: why a name can't be used there. */
function AddDialog({ what, team, choices, first, taken, act, onClose }: {
  what: 'secret' | 'value'; team: boolean; choices: readonly NamedProject[]; first: string; taken(name: string, projectId: string | null): string | null; act(name: string, value: string, projectId: string | null): Promise<string | null>; onClose(): void;
}) {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [project, setProject] = useState(first);
  const secret = what === 'secret';
  const place = team ? null : project;
  return <ActionDialog id={`add-${what}`} title={`Add a ${team ? 'team' : 'project'} ${what}`} label={`Save ${what}`} onClose={onClose}
    description={secret ? 'Nobody can view it after it is saved.' : 'Plain text that anyone in its projects can read. Use a secret for passwords and tokens.'}
    act={async () => nameProblem(name.trim(), secret ? 'PAYMENTS_API_KEY' : 'SUPPORT_EMAIL') ?? taken(name.trim(), place) ?? (value ? act(name.trim(), value, place) : secret ? 'Paste the secret.' : 'Enter the value.')}>
    {team ? null : <ProjectSelect projects={choices} value={project} onChange={setProject} />}
    <Field label="Name" value={name} onChange={setName} placeholder={secret ? 'PAYMENTS_API_KEY' : 'SUPPORT_EMAIL'} hint="Capitals, digits and underscores." />
    <InputGroup className="w-full"><InputField index={0} label={secret ? 'Secret' : 'Value'} type={secret ? 'password' : 'text'} autoComplete={secret ? 'new-password' : 'off'} value={value} onChange={setValue} /></InputGroup>
    {secret ? <Hint>{team ? 'It starts for Owners and Admins, and on in no project until you choose one.' : 'It starts for Leads and Engineers of the project.'}</Hint> : null}
  </ActionDialog>;
}

function UseList({ title, uses, viewerId, nameOf }: { title: string; uses: readonly SecretUseView[]; viewerId: string; nameOf(projectId: string): string }) {
  return <Facts title={title} items={uses.map((use) => { const { name, where } = wordsOf(use, viewerId, nameOf); return `${name}, ${where}`; })} />;
}

function ReplaceDialog({ item, whose, viewerId, nameOf, act, onClose }: { item: SecretItem; whose: string; viewerId: string; nameOf(projectId: string): string; act(value: string): Promise<string | null>; onClose(): void }) {
  const [value, setValue] = useState('');
  return <ActionDialog id="replace-secret" title={`Replace ${item.name}`} description={`${whose}. Who can use it stays the same.`} label="Replace secret" act={async () => value ? act(value) : 'Paste the new secret.'} onClose={onClose}>
    <SecretField label="New secret" value={value} onChange={setValue} />
    {item.uses?.length ? <UseList title="Used by" uses={item.uses} viewerId={viewerId} nameOf={nameOf} /> : null}
    <Hint>The next run uses the new one. The old one can’t be brought back.</Hint>
  </ActionDialog>;
}

/** What uses the secret as the dialog opens: `undefined` while that is read, null when it can't be. */
function useUsesNow(item: SecretItem | ValueItem): readonly SecretUseView[] | null | undefined {
  const [uses, setUses] = useState<readonly SecretUses[] | null | undefined>(undefined);
  useEffect(() => {
    if (item.kind === 'value') return;
    let live = true;
    void rpcClient.secrets.uses({}).then((read) => { if (live) setUses(read.status === 'ok' ? read.value : null); }, () => { if (live) setUses(null); });
    return () => { live = false; };
  }, [item.id]);
  return uses === undefined ? undefined : usesOf(uses, 'secret', item.projectId, item.name);
}
/** `instead`: the secret of the same name that is used in its place from then on, or null when nothing takes it. */
function DeleteDialog({ item, on, instead, viewerId, nameOf, act, onClose }: {
  item: SecretItem | ValueItem; on: readonly string[]; instead: string | null; viewerId: string; nameOf(projectId: string): string; act(): Promise<string | null>; onClose(): void;
}) {
  const [typed, setTyped] = useState('');
  const uses = useUsesNow(item);
  const plain = item.kind === 'value';
  const place = on.length === 0 ? 'It is on in no project.' : `It is on in ${andList(on)}.`;
  return <ActionDialog id="delete-secret" title={`Delete ${item.name}?`} label={`Delete ${item.kind}`} ready={plain || typed === item.name} act={act} onClose={onClose}>
    <p className="text-body text-foreground">{place} {instead ?? (plain ? '' : 'It can’t be brought back.')}</p>
    {plain ? null : <>
      {uses === undefined ? <Hint>Looking for what uses it…</Hint> : uses === null ? <FlowError>GitSpace couldn’t find out what uses it. Something may stop working.</FlowError>
        : uses.length === 0 ? <Hint>Nothing you can see uses it. Other people’s own scripts might.</Hint>
        : <><UseList title={instead === null ? 'These stop working' : 'These use the other one'} uses={uses} viewerId={viewerId} nameOf={nameOf} /><Hint>Other people’s own scripts might use it too.</Hint></>}
      <TypedName name={item.name} value={typed} onChange={setTyped} />
    </>}
  </ActionDialog>;
}

function ValueDialog({ item, whose, act, onClose }: { item: ValueItem; whose: string; act(value: string): Promise<string | null>; onClose(): void }) {
  const [value, setValue] = useState(item.value);
  return <ActionDialog id="edit-value" title={`Edit ${item.name}`} description={`${whose}.`} label="Save" act={async () => value ? act(value) : 'Enter the value.'} onClose={onClose}>
    <Field label="Value" value={value} onChange={setValue} />
  </ActionDialog>;
}

function AskDialog({ item, choices, first, taken, act, onClose }: { item: AskItem | null; choices: readonly NamedProject[]; first: string; taken(name: string, projectId: string): string | null; act(projectId: string, name: string, description: string): Promise<string | null>; onClose(): void }) {
  const [project, setProject] = useState(item?.projectId ?? first);
  const [typed, setTyped] = useState('');
  const [description, setDescription] = useState(item?.description ?? '');
  const name = item?.name ?? typed.trim();
  return <ActionDialog id="secret-ask" title={item === null ? 'Ask each person for their own secret' : `Edit ${item.name}`} description="Each person adds their own. Nobody else sees it." label={item === null ? 'Ask' : 'Save'} onClose={onClose}
    act={async () => (item === null ? nameProblem(name, 'FIGMA_TOKEN') ?? taken(name, project) : null) ?? (description.trim() ? act(project, name, description.trim()) : 'Say what each person should add.')}>
    {item === null ? <><ProjectSelect projects={choices} value={project} onChange={setProject} /><Field label="Name" value={typed} onChange={setTyped} placeholder="FIGMA_TOKEN" hint="Capitals, digits and underscores." /></> : null}
    <Field label="What it is, and where to get it" value={description} onChange={setDescription} placeholder="Your Figma personal access token, from Figma’s settings." />
    {item === null ? <Hint>It asks Leads and Engineers. You can change that afterwards.</Hint> : null}
  </ActionDialog>;
}

function MineDialog({ entry, act, onClose }: { entry: PersonalSecret; act(value: string): Promise<string | null>; onClose(): void }) {
  const [value, setValue] = useState('');
  return <ActionDialog id="my-secret" title={`${entry.value === null ? 'Add' : 'Replace'} your ${entry.name}`} description={entry.description} label="Save" act={async () => value ? act(value) : 'Paste it here first.'} onClose={onClose}>
    <SecretField label={`Your ${entry.name}`} value={value} onChange={setValue} />
    <Hint>Nobody can view it after you save it, including you.</Hint>
  </ActionDialog>;
}

function NoneDialog({ entry, to, act, onClose }: { entry: PersonalSecret; to: string; act(note: string): Promise<string | null>; onClose(): void }) {
  const [note, setNote] = useState('');
  return <ActionDialog id="have-none" title={`Tell ${to} you have no ${entry.name}`} description={`${to} can say where to get one, or that you don’t need it.`} label={`Tell ${to}`} act={() => act(note.trim())} onClose={onClose}>
    <Field label="Anything they should know?" value={note} onChange={setNote} placeholder="I have no npm account." hint="Optional. Never put a password here." />
  </ActionDialog>;
}

function AnswerDialog({ told, project, act, onClose }: { told: SecretAskTold; project: string; act(where: string | null): Promise<string | null>; onClose(): void }) {
  const [kind, setKind] = useState<'where' | 'excused'>('where');
  const [text, setText] = useState('');
  const { person, name } = told;
  return <ActionDialog id="answer-ask" title={`${person.name} has no ${name}`} description={`For ${project}.${told.note ? ` “${told.note}”` : ''}`} label={`Answer ${person.name}`} onClose={onClose}
    act={async () => kind === 'excused' ? act(null) : text.trim() ? act(text.trim()) : 'Say where to get one.'}>
    <ChoiceCards label="Your answer" value={kind} onChange={(id) => setKind(id === 'excused' ? 'excused' : 'where')} choices={[
      { id: 'where', title: 'Say where to get one', detail: `${project} keeps asking ${person.name} for it.` },
      { id: 'excused', title: `${person.name} doesn’t need one`, detail: `${project} stops asking ${person.name} for it.` },
    ]} />
    {kind === 'where' ? <Field label="Where?" value={text} onChange={setText} placeholder={told.description} hint="Never send the secret itself." /> : null}
  </ActionDialog>;
}

/** Where the viewer's own secret is used, and how, within the project's rule: never wider (`narrowRule`, checked again by
 * the cloud). */
function LimitDialog({ entry, project, act, onClose }: { entry: PersonalSecret; project: string; act(rule: SecretRule): Promise<string | null>; onClose(): void }) {
  const bound = SecretRuleSchema.parse(entry.bound), current = SecretRuleSchema.parse(entry.narrowed ?? entry.bound);
  const most = bound.projectRoles.find((candidate) => candidate.projectId === entry.projectId)?.applies ?? { base: true, workspaces: true };
  const now = current.projectRoles.find((candidate) => candidate.projectId === entry.projectId)?.applies ?? most;
  const [base, setBase] = useState(now.base);
  const [workspaces, setWorkspaces] = useState(now.workspaces);
  const [scripts, setScripts] = useState(current.delivery.kind === 'scripts');
  const [minutes, setMinutes] = useState(String(current.delivery.kind === 'shell' ? current.delivery.minutes : bound.delivery.kind === 'shell' ? bound.delivery.minutes : ''));
  const [sites, setSites] = useState((current.delivery.kind === 'autofill' ? current.delivery.origins : bound.delivery.kind === 'autofill' ? bound.delivery.origins : []).join(', '));
  const problem = (): string | null => {
    if (!base && !workspaces) return 'Leave one on. With neither, yours is never used.';
    if (scripts) return null;
    if (bound.delivery.kind === 'shell') return minutesIn(minutes, bound.delivery.minutes) === null ? `${project} allows ${bound.delivery.minutes} minutes at most.` : null;
    return bound.delivery.kind === 'autofill' ? sitesProblem(sites) : null;
  };
  const save = async (): Promise<string | null> => {
    const wrong = problem();
    if (wrong !== null) return wrong;
    const delivery: Delivery = scripts ? { kind: 'scripts' } : bound.delivery.kind === 'shell' ? { kind: 'shell', minutes: Number(minutes) } : bound.delivery.kind === 'autofill' ? { kind: 'autofill', origins: sitesIn(sites) } : bound.delivery;
    const everywhere = base === most.base && workspaces === most.workspaces && bound.projectRoles.every((candidate) => candidate.applies === undefined);
    const next: SecretRule = {
      ...current, delivery,
      projectRoles: bound.projectRoles.map(({ projectId, roles, applies }) => projectId !== entry.projectId ? { projectId, roles, ...(applies ? { applies } : {}) } : { projectId, roles, ...(everywhere ? {} : { applies: { base, workspaces } }) }),
    };
    return narrowRule(bound, next, entry.projectId, { person: (id) => id, project: () => project, projectRole: (id) => id }) ?? act(next);
  };
  return <ActionDialog id="limit-mine" title={`Limit where your ${entry.name} is used`} description={`You can allow less than ${project} does, not more.`} label="Save" act={save} onClose={onClose}>
    <div className="flex flex-col gap-2">
      <Switch label={`${project}’s project agent`} checked={base} disabled={!most.base} onToggle={() => setBase(!base)} />
      <Switch label={`${project}’s workspaces you’re driving`} checked={workspaces} disabled={!most.workspaces} onToggle={() => setWorkspaces(!workspaces)} />
    </div>
    {bound.delivery.kind === 'scripts' || bound.delivery.kind === 'sponsor' ? null : <ChoiceCards label="Given to" value={scripts ? 'scripts' : 'bound'} onChange={(id) => setScripts(id === 'scripts')} choices={[
      { id: 'bound', title: `What ${project} allows`, detail: givenText(bound.delivery) }, { id: 'scripts', title: 'Scripts and plugins only', detail: 'Less than the project allows.' },
    ]} />}
    {!scripts && bound.delivery.kind === 'shell' ? <Field label={`Minutes after each passkey (1 to ${bound.delivery.minutes})`} value={minutes} onChange={setMinutes} /> : null}
    {!scripts && bound.delivery.kind === 'autofill' ? <Field label="Sites it fills on" value={sites} onChange={setSites} /> : null}
  </ActionDialog>;
}

export interface SecretFlows {
  open(flow: SecretFlow): void;
  /** Saves the viewer's own value from the page itself; answers its refusal. */
  addMine(entry: PersonalSecret, value: string): Promise<string | null>;
  /** Puts the viewer's own secret back under the project's rule. */
  unlimit(entry: PersonalSecret): void;
  setPlace(item: SecretItem, projectId: string, place: Place): void;
  turnOff(item: SecretItem): void;
  askAgain(item: AskItem, person: { principalId: string; name: string }): void;
  /** A change to the item runs. */
  busy(id: string): boolean;
  dialogs: ReactNode;
}
/** `picked`: the project chosen at the top. `said` and `failed`: the page's change line. `opened` opens an item's panel,
 * `left` closes it. */
export function useSecretFlows({ items, roles, access, projects, picked, said, failed, refresh, opened, left }: {
  items: readonly Item[]; roles: readonly NamedRole[]; access: SecretAccess; projects: readonly NamedProject[]; picked: string | null; said(text: string, undo?: () => Promise<void>): void; failed(text: string): void;
  refresh(): Promise<void>; opened(kind: Item['kind'], projectId: string | null, name: string): void; left(): void;
}): SecretFlows {
  const [flow, setFlow] = useState<SecretFlow | null>(null);
  const running = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const nameOf = (id: string): string => projects.find((project) => project.id === id)?.name ?? 'Another project';
  const close = () => setFlow(null);
  /** Makes one change to `key` and says what it did, on the page and to whoever asked. `undo` puts it back. */
  const run = async (key: string, operation: string, work: () => Promise<unknown>, done: string, undo?: () => Promise<unknown>): Promise<string | null> => {
    if (running.current.has(key)) return 'Something else is still being saved for it. Try again in a moment.';
    const shown = flow;
    running.current.add(key);
    setPending(new Set(running.current));
    try {
      await work();
      setFlow((now) => now === shown ? null : now);
      said(done, undo && (async () => { try { await undo(); } finally { await refresh(); } }));
      await refresh();
      return null;
    } catch (error) {
      const refusal = refusalOf(error, operation);
      failed(refusal);
      return refusal;
    } finally {
      running.current.delete(key);
      setPending(new Set(running.current));
    }
  };
  const put = (projectId: string | null, name: string, value: string) => projectId === null ? answered(rpcClient.secrets.account.put({ name, value })) : answered(rpcClient.secrets.put({ projectId, name, value }));
  const drop = async (projectId: string | null, name: string) => { await (projectId === null ? answered(rpcClient.secrets.account.delete({ name })) : answered(rpcClient.secrets.delete({ projectId, name }))); };
  const revisionOf = async (projectId: string | null, name: string) => (projectId === null ? await answered(rpcClient.secrets.account.list({})) : await answered(rpcClient.secrets.list({ projectId }))).find((secret) => secret.name === name)?.revision ?? null;
  const target = (projectId: string | null) => projectId === null ? { scope: 'global' as const } : { scope: 'project' as const, projectId };
  const putValue = (projectId: string | null, name: string, value: string) => answered(rpcClient.configuration.values.put({ ...target(projectId), name, value }));
  const dropValue = (projectId: string | null, name: string) => answered(rpcClient.configuration.values.delete({ ...target(projectId), name }));
  const grant = (name: string, projectId: string, place: Place) => place === 'off' ? answered(rpcClient.secrets.account.revoke({ name, projectId })) : answered(rpcClient.secrets.account.grant({ name, projectId, ...switchesOf(place) }));
  /** Sets a team secret's place in each project in turn: each change is one write of its rule. */
  const grantAll = async (name: string, places: Iterable<readonly [string, Place]>) => { for (const [projectId, place] of places) await grant(name, projectId, place); };
  const whose = (projectId: string | null): string => projectId === null ? 'The team’s' : `${nameOf(projectId)}’s`;
  const taken = (kind: 'secret' | 'value') => (name: string, projectId: string | null): string | null =>
    items.some((item) => item.kind === kind && item.projectId === projectId && item.name === name) ? `${name} is already set ${projectId === null ? 'for the team' : `in ${nameOf(projectId)}`}. Open it to replace it.` : null;
  const firstOf = (choices: readonly NamedProject[]): string => choices.find(({ id }) => id === picked)?.id ?? choices[0]?.id ?? '';
  const targetOf = (item: { projectId: string | null; name: string }): SecretRuleTarget => item.projectId === null ? { scope: 'team', name: item.name } : { scope: 'project', projectId: item.projectId, name: item.name };
  /** What takes a deleted one's place: the team's of the same name where that reaches the project. */
  const insteadOf = (item: SecretItem | ValueItem): string | null => {
    const { projectId } = item;
    if (projectId === null) return null;
    const shared = items.find((other) => other.kind === item.kind && other.projectId === null && other.name === item.name);
    return shared && (shared.kind === 'value' || (shared.kind === 'secret' && shared.on.has(projectId))) ? `The team’s ${item.name} is used there from then on.` : null;
  };
  /** The projects whose roles a team secret's rule is chosen for: those it is on in, or all of them. */
  const ruleProjects = (item: SecretItem): readonly NamedProject[] => {
    if (item.projectId !== null) return projects.filter(({ id }) => id === item.projectId);
    const on = projects.filter(({ id }) => item.on.has(id));
    return on.length ? on : projects;
  };

  const dialog = (): ReactNode => {
    if (flow === null) return null;
    switch (flow.kind) {
      case 'add': {
        const secret = flow.what === 'secret';
        const choices = projects.filter(({ id }) => access.may(id, secret ? 'secrets.edit' : 'project.settings'));
        return <AddDialog what={flow.what} team={flow.team} choices={choices} first={firstOf(choices)} taken={taken(flow.what)} onClose={close} act={async (name, value, projectId) => {
          const refusal = secret
            ? await run('add', `Save ${name}`, () => put(projectId, name, value), projectId === null ? `${name} is saved. Choose the projects to give it to.` : `${name} is saved for ${nameOf(projectId)}, for Leads and Engineers.`, async () => {
              // Someone may have replaced it since: that one isn't this change's to take back.
              if (await revisionOf(projectId, name) !== 1) throw new Error(`${name} was replaced since. Delete it from its panel.`);
              await drop(projectId, name);
            })
            : await run('add', `Save ${name}`, () => putValue(projectId, name, value), `${name} is saved${projectId === null ? '' : ` for ${nameOf(projectId)}`}.`, () => dropValue(projectId, name));
          if (refusal === null) opened(flow.what, projectId, name);
          return refusal;
        }} />;
      }
      case 'replace': return <ReplaceDialog item={flow.item} whose={whose(flow.item.projectId)} viewerId={access.viewerId} nameOf={nameOf} onClose={close}
        act={(value) => run(flow.item.id, `Replace ${flow.item.name}`, () => put(flow.item.projectId, flow.item.name, value), `${flow.item.name} is replaced. The next run uses the new one.`)} />;
      case 'edit': return <ValueDialog item={flow.item} whose={whose(flow.item.projectId)} onClose={close}
        act={(value) => run(flow.item.id, `Save ${flow.item.name}`, () => putValue(flow.item.projectId, flow.item.name, value), `${flow.item.name} is saved.`, () => putValue(flow.item.projectId, flow.item.name, flow.item.value))} />;
      case 'delete': {
        const { item } = flow;
        const on = item.projectId !== null ? [nameOf(item.projectId)] : item.kind === 'value' ? projects.map(({ name }) => name) : projects.filter(({ id }) => item.on.has(id)).map(({ name }) => name);
        return <DeleteDialog item={item} on={on} instead={insteadOf(item)} viewerId={access.viewerId} nameOf={nameOf} onClose={close} act={async () => {
          const refusal = item.kind === 'value' ? await run(item.id, `Delete ${item.name}`, () => dropValue(item.projectId, item.name), `${item.name} is deleted.`, () => putValue(item.projectId, item.name, item.value))
            : await run(item.id, `Delete ${item.name}`, () => drop(item.projectId, item.name), `${item.name} is deleted.`);
          if (refusal === null) left();
          return refusal;
        }} />;
      }
      case 'who': {
        const { item } = flow;
        return <RuleDialog target={targetOf(item)} rule={item.rule} projects={ruleProjects(item)} roles={roles} forbids={access.team} onClose={close}
          stepUp={(rule) => procedureStepUp('secrets.rule.set', { ...targetOf(item), change: { kind: 'rule', rule } })?.action ?? null}
          send={(rule, proof) => answered((proof ? stepUpRpcClient(proof) : rpcClient).secrets.rule.set({ ...targetOf(item), change: { kind: 'rule', rule } }))}
          onSaved={(who) => { said(`${item.name}: ${who}.`); void refresh(); }} />;
      }
      case 'shell': {
        const { item } = flow;
        return <ShellDialog target={targetOf(item)} rule={item.rule} onClose={close}
          stepUp={(change) => procedureStepUp('secrets.rule.set', { ...targetOf(item), change })?.action ?? null}
          send={(change, proof) => answered((proof ? stepUpRpcClient(proof) : rpcClient).secrets.rule.set({ ...targetOf(item), change }))}
          onSaved={(forbidden) => { said(forbidden ? `${item.name} never opens in a shell.` : `${item.name} may open in a shell again, once its Leads choose that.`); void refresh(); }} />;
      }
      case 'give': {
        const { item } = flow;
        const more = projects.filter(({ id }) => item.on.get(id) !== 'all');
        return <ActionDialog id="give-secret" title={`Give ${item.name} to ${more.length} more ${more.length === 1 ? 'project' : 'projects'}?`} label="Give it to them" onClose={close}
          act={() => run(item.id, `Give ${item.name} to them`, () => grantAll(item.name, more.map(({ id }) => [id, 'all'])), `${item.name} is on in all ${projects.length} projects.`, () => grantAll(item.name, more.map(({ id }) => [id, item.on.get(id) ?? 'off'])))}>
          <p className="text-body text-foreground">{andList(more.map(({ name }) => name))}.</p><Hint>Who can use it stays the same: {whoCanUse(item.rule, roles, true)}.</Hint>
        </ActionDialog>;
      }
      case 'ask': {
        const choices = projects.filter(({ id }) => access.may(id, 'secrets.rules'));
        const before = flow.item;
        return <AskDialog item={before} choices={choices} first={firstOf(choices)} onClose={close}
          taken={(name, projectId) => items.some((item) => item.kind === 'ask' && item.projectId === projectId && item.name === name) ? `${nameOf(projectId)} already asks for ${name}.` : null}
          act={async (projectId, name, description) => {
            const set = (text: string) => answered(rpcClient.secrets.asks.set({ projectId, name, description: text }));
            const refusal = await run(before?.id ?? 'ask', `Ask for ${name}`, () => set(description), before === null ? `${nameOf(projectId)} asks each person for ${name}.` : `${name} is saved.`, before === null ? undefined : () => set(before.description));
            if (refusal === null && before === null) opened('ask', projectId, name);
            return refusal;
          }} />;
      }
      case 'ask-who': {
        const { item } = flow;
        const { projectId, name } = item;
        return <RuleDialog target={targetOf(item)} rule={item.rule} projects={projects.filter(({ id }) => id === projectId)} roles={roles} forbids={access.team} onClose={close}
          stepUp={(rule) => procedureStepUp('secrets.asks.rule.set', { projectId, name, rule })?.action ?? null}
          send={async (rule, proof) => {
            const { cleared } = await answered((proof ? stepUpRpcClient(proof) : rpcClient).secrets.asks.rule.set({ projectId, name, rule }));
            said(`${name} is for ${whoCanUse(rule, roles, false)}.${cleared ? ` ${cleared === 1 ? 'One person’s own limit' : `${cleared} people’s own limits`} no longer fit, so theirs follows this now.` : ''}`);
          }} onSaved={() => void refresh()} />;
      }
      case 'stop': {
        const { item } = flow;
        return <ActionDialog id="stop-asking" title={`Stop asking for ${item.name}?`} label="Stop asking" onClose={close} act={async () => {
          const refusal = await run(item.id, 'Stop asking', () => answered(rpcClient.secrets.asks.delete({ projectId: item.projectId, name: item.name })), `${nameOf(item.projectId)} no longer asks for ${item.name}.`);
          if (refusal === null) left();
          return refusal;
        }}><p className="text-body text-foreground">{item.filled === 0 ? 'Nobody has added one.' : `The ${item.filled === 1 ? 'one' : item.filled} people saved for ${nameOf(item.projectId)} ${item.filled === 1 ? 'is' : 'are'} deleted, and can’t be brought back.`} A shared {item.name} is used instead, if there is one.</p></ActionDialog>;
      }
      case 'mine': return <MineDialog entry={flow.entry} onClose={close} act={(value) => saveMine(flow.entry, value)} />;
      case 'forget': {
        const { entry } = flow;
        return <ActionDialog id="delete-mine" title={`Delete your ${entry.name}?`} label="Delete" onClose={close}
          act={() => run(keyOf(entry), `Delete your ${entry.name}`, () => answered(rpcClient.secrets.personal.delete({ projectId: entry.projectId, name: entry.name })), `Your ${entry.name} is deleted.`)}>
          <p className="text-body text-foreground">{nameOf(entry.projectId)} asks you for it again. Until you add one, your work there uses a shared {entry.name}, if there is one. The deleted one can’t be brought back.</p>
        </ActionDialog>;
      }
      case 'limit': {
        const { entry } = flow;
        return <LimitDialog entry={entry} project={nameOf(entry.projectId)} onClose={close}
          act={(rule) => run(keyOf(entry), `Limit your ${entry.name}`, () => limit(entry, rule), `Your ${entry.name} is limited as you chose.`, () => limit(entry, entry.narrowed))} />;
      }
      case 'none': {
        const { entry, to } = flow;
        return <NoneDialog entry={entry} to={to} onClose={close} act={(note) => run(keyOf(entry), `Tell ${to}`, () => answered(rpcClient.secrets.personal.decline({ projectId: entry.projectId, name: entry.name, note })), `You told ${to} you have no ${entry.name}.`)} />;
      }
      case 'answer': {
        const { projectId, name, person } = flow.told;
        return <AnswerDialog told={flow.told} project={nameOf(projectId)} onClose={close} act={(text) => run(`${projectId}:${name}:${person.principalId}`, `Answer ${person.name}`,
          () => answered(rpcClient.secrets.asks.answer({ projectId, name, principalId: person.principalId, answer: text === null ? { kind: 'excused' } : { kind: 'where', text } })),
          text === null ? `${nameOf(projectId)} no longer asks ${person.name} for ${name}.` : `${person.name} is told where to get one.`)} />;
      }
    }
  };
  const keyOf = (entry: PersonalSecret): string => `mine:${entry.projectId}:${entry.name}`;
  const limit = (entry: PersonalSecret, rule: PersonalSecret['narrowed']) => answered(rpcClient.secrets.personal.rule.set({ projectId: entry.projectId, name: entry.name, rule: rule === null ? null : SecretRuleSchema.parse(rule) }));
  const saveMine = (entry: PersonalSecret, value: string) => run(keyOf(entry), `Save your ${entry.name}`, () => answered(rpcClient.secrets.personal.set({ projectId: entry.projectId, name: entry.name, value })), `Your ${entry.name} is ${entry.value === null ? 'saved' : 'replaced'}.`);
  return {
    open: setFlow, addMine: saveMine, busy: (id) => pending.has(id), dialogs: dialog(),
    unlimit: (entry) => void run(keyOf(entry), `Use ${nameOf(entry.projectId)}’s rule`, () => limit(entry, null), `Your ${entry.name} follows ${nameOf(entry.projectId)}’s rule.`, () => limit(entry, entry.narrowed)),
    setPlace: (item, projectId, place) => void run(item.id, `Set where ${item.name} is on`, () => grant(item.name, projectId, place), placeSaid(item.name, nameOf(projectId), place), () => grant(item.name, projectId, item.on.get(projectId) ?? 'off')),
    turnOff: (item) => {
      // An Admin reaches only the projects they are in; the others stay as they are.
      const mine = [...item.on].filter(([id]) => projects.some((project) => project.id === id));
      void run(item.id, `Turn off ${item.name}`, () => grantAll(item.name, mine.map(([id]) => [id, 'off'])), `${item.name} is off ${mine.length === item.on.size ? 'everywhere' : 'in all your projects'}.`, () => grantAll(item.name, mine));
    },
    askAgain: (item, person) => void run(item.id, `Ask ${person.name} again`, () => answered(rpcClient.secrets.asks.answer({ projectId: item.projectId, name: item.name, principalId: person.principalId, answer: { kind: 'again' } })), `${nameOf(item.projectId)} asks ${person.name} for ${item.name} again.`),
  };
}
