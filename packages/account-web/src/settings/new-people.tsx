// Team › What new people do: the pages somebody gets after joining, what waits in their square, the tips, and who is
// still at it (`team.onboarding`). A change applies at once and can be undone. A Lead has the same page for the steps and
// tips of the projects they lead.
import { LATER_STEPS, type Newcomer, type Onboarding, type Plan, type PlanChange, type PlanDraft, type PlanEntry, type PlanFor, type StepLevel } from '@gitspace/protocol/onboarding';
import type { PersonView, ProjectRoleView } from '@gitspace/protocol/rpc-contract';
import { Button, Switch } from '@gitspace/ui';
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { EmptyState } from '../GitSpaceShell.js';
import { PAGE_NAMES } from '../joining/JoiningPage.js';
import { rpcClient } from '../rpc-client.js';
import { useAccountDirectorySnapshot, useViewer } from '../SynchronizationProvider.js';
import { TIPS } from '../square/deck.js';
import { SettingsCanvas, useChangeLine, type SettingsHeading } from './frame.js';
import { dateText, valueOf } from './page-parts.js';
import { PickField } from './people-parts.js';
import type { SettingsPageProps } from './props.js';
import { personName } from './team-flows.js';
import { ActionDialog, Field, FlowError, Hint, refusalOf, Row, Rows, Section } from './team-kit.js';

const LEVELS: readonly { id: StepLevel; label: string }[] = [{ id: 'must', label: 'Must' }, { id: 'suggested', label: 'Suggested' }, { id: 'off', label: 'Off' }];
/** GitSpace's own steps, as this page tells of them. */
const STEPS: Readonly<Record<string, { title: string; text: string }>> = {
  github: { title: 'Your git', text: 'Name and email on commits, or GitHub, which fills them in. Only for who works in the code' },
  inference: { title: 'Your providers', text: 'Claude, ChatGPT and the others you turned on. Only where the team’s login doesn’t cover them' },
  secrets: { title: 'Your keys', text: 'Only what their projects ask for' },
  mcp: { title: 'GitSpace from your tools', text: 'The MCP address for Claude Code, Claude and ChatGPT' },
  chrome: { title: 'Let agents use your Chrome', text: 'Done when their Chrome is paired' },
  skill: { title: 'Tell agents how you work', text: 'Done when they wrote a skill' },
  plugin: { title: 'Give agents your apps', text: 'Done when an app of theirs is connected' },
  slack: { title: 'Ask from Slack', text: 'Done when their Slack is linked. Only while the team has Slack' },
};

/** Whether the viewer, a Member, leads a project: they have this page of it. */
export function useLeads(): boolean {
  return useAccountDirectorySnapshot().value?.projects.some(({ viewerRole }) => viewerRole?.allowed.includes('members.manage')) ?? false;
}

function LevelPicker({ title, level, must, onPick }: { title: string; level: StepLevel; must: boolean; onPick(level: StepLevel): void }) {
  return <div role="radiogroup" aria-label={title} className="flex shrink-0 rounded-lg bg-muted p-0.5">{LEVELS.filter(({ id }) => must || id !== 'must').map(({ id, label }) => <button key={id} type="button" role="radio" aria-checked={id === level} onClick={() => { if (id !== level) onPick(id); }}
    className={`min-h-7 rounded-md px-2.5 text-caption font-medium pointer-coarse:min-h-9 ${id === level ? 'bg-card text-foreground shadow-surface-1' : 'text-muted-foreground hover:text-foreground'}`}>{label}</button>)}</div>;
}

interface Item { id: string; title: string; text: ReactNode; level: StepLevel; edits: boolean }
/** Steps in their order, moved by their grip: dragged, or with the arrow keys. */
function Steps({ label, items, must, first, last, onLevel, onMove }: { label: string; items: readonly Item[]; must: boolean; first?: ReactNode; last?: ReactNode; onLevel(item: Item, level: StepLevel): void; onMove(item: Item, before: string | null): void }) {
  const list = useRef<HTMLUListElement>(null);
  const [drag, setDrag] = useState<{ id: string; before: string | null } | null>(null);
  const after = (id: string) => items[items.findIndex((item) => item.id === id) + 1]?.id ?? null;
  const key = (event: KeyboardEvent, item: Item) => {
    const at = items.indexOf(item), to: string | null | undefined = event.key === 'ArrowUp' ? items[at - 1]?.id : event.key === 'ArrowDown' && at < items.length - 1 ? items[at + 2]?.id ?? null : undefined;
    if (to === undefined) return;
    event.preventDefault();
    onMove(item, to);
  };
  const press = (event: PointerEvent<HTMLButtonElement>, item: Item) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const { currentTarget: grip, pointerId } = event;
    grip.setPointerCapture(pointerId);
    let before: string | null = after(item.id);
    setDrag({ id: item.id, before });
    const move = ({ clientY }: globalThis.PointerEvent) => {
      const over = [...list.current?.querySelectorAll<HTMLElement>('[data-step]') ?? []].filter((row) => row.dataset.step !== item.id).find((row) => { const box = row.getBoundingClientRect(); return clientY < box.top + box.height / 2; });
      before = over?.dataset.step ?? null;
      setDrag({ id: item.id, before });
    };
    const end = ({ type }: Event) => {
      grip.removeEventListener('pointermove', move); grip.removeEventListener('pointerup', end); grip.removeEventListener('pointercancel', end);
      setDrag(null);
      if (type === 'pointerup' && before !== after(item.id)) onMove(item, before);
    };
    grip.addEventListener('pointermove', move); grip.addEventListener('pointerup', end); grip.addEventListener('pointercancel', end);
  };
  const line = <li aria-hidden className="h-0.5 bg-foreground" />;
  const moves = drag !== null && drag.before !== after(drag.id);
  return <ul ref={list} aria-label={label} className="overflow-hidden rounded-2xl border border-border bg-card">
    {first}
    {items.map((item, at) => [moves && drag.before === item.id ? <li key="line" aria-hidden className="h-0.5 bg-foreground" /> : null,
      <li key={item.id} data-step={item.id} className={`flex flex-wrap items-center gap-x-3 gap-y-2 border-border px-3 py-2.5 ${at > 0 || first ? 'border-t' : ''} ${drag?.id === item.id ? 'opacity-50' : ''}`}>
        {item.edits && items.length > 1 ? <button type="button" aria-label={`Move “${item.title}”, ${at + 1} of ${items.length}. Drag it, or use the arrow keys`} onKeyDown={(event) => key(event, item)} onPointerDown={(event) => press(event, item)}
          className="grid size-7 shrink-0 cursor-grab touch-none place-items-center rounded-md text-muted-foreground hover:bg-hover"><svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden>{[2, 7, 12].flatMap((y) => [2, 8].map((x) => <circle key={`${x}${y}`} cx={x} cy={y} r="1.3" />))}</svg></button> : <span className="w-7 shrink-0" />}
        <span className={`min-w-0 flex-[1_1_14rem] [overflow-wrap:anywhere] ${item.level === 'off' ? 'opacity-60' : ''}`}><span className="block text-body font-medium text-foreground">{item.title}</span><span className="block text-caption text-muted-foreground">{item.text}</span></span>
        {item.edits ? <LevelPicker title={item.title} level={item.level} must={must} onPick={(level) => onLevel(item, level)} /> : <span className="text-caption text-muted-foreground">{LEVELS.find(({ id }) => id === item.level)?.label}</span>}
      </li>])}
    {moves && drag.before === null ? line : null}
    {last}
  </ul>;
}
const Always = ({ title, text, top }: { title: string; text: string; top?: boolean }) => <li className={`flex items-center gap-3 border-border px-3 py-2.5 ${top ? '' : 'border-t'}`}><span className="w-7 shrink-0" /><span className="min-w-0 flex-1"><span className="block text-body font-medium text-foreground">{title}</span><span className="block text-caption text-muted-foreground">{text}</span></span><span className="text-caption text-muted-foreground">Always</span></li>;

const forId = (whom: PlanFor): string => whom.kind === 'everybody' ? 'everybody' : whom.kind === 'role' ? `role:${whom.roleId}` : `project:${whom.projectId}`;
function forOf(id: string): PlanFor {
  const [kind, which = ''] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)];
  return kind === 'role' ? { kind, roleId: which } : kind === 'project' ? { kind, projectId: which } : { kind: 'everybody' };
}

/** Adds or changes a step or a tip of the team's own. */
function EntryDialog({ kind, entry, whom, onSave, onRemove, onClose }: { kind: PlanDraft['kind']; entry: PlanEntry | null; whom: readonly { id: string; label: string }[]; onSave(entry: PlanDraft): Promise<string | null>; onRemove(entry: PlanEntry): void; onClose(): void }) {
  const [title, setTitle] = useState(entry?.title ?? ''), [text, setText] = useState(entry?.text ?? ''), [link, setLink] = useState(entry?.link ?? ''), [of, setOf] = useState(entry ? forId(entry.for) : whom[0]?.id ?? 'everybody');
  const step = kind === 'step', address = link.trim() === '' ? null : /^https?:\/\//iu.test(link.trim()) ? link.trim() : `https://${link.trim()}`, wrong = address !== null && !URL.canParse(address);
  return <ActionDialog id="plan-entry" title={entry ? `Change this ${kind}` : step ? 'Add a step' : 'Add a tip'} label={entry ? 'Save' : 'Add'} ready={title.trim() !== '' && !wrong} onClose={onClose}
    act={() => onSave({ id: entry?.id ?? `own-${crypto.randomUUID()}`, kind, title: title.trim(), text: text.trim(), link: step ? address : null, for: forOf(of) })}>
    <Field label={step ? 'What should they do?' : 'The tip'} placeholder={step ? 'Read our style guide' : 'Ask Ines about the photos'} value={title} onChange={(value) => setTitle(value.slice(0, 40))} />
    <Field label="One more sentence" placeholder={step ? 'How we name things, and how our pages look.' : 'She has all of them, also the old ones.'} value={text} onChange={(value) => setText(value.slice(0, 90))} />
    {step ? <Field label="A link, if there is one" placeholder="https://" value={link} error={wrong ? 'Type a web address.' : null} onChange={setLink} /> : null}
    <PickField label="For" value={of} options={whom} onChange={setOf} />
    {step ? <Hint>GitSpace can’t see whether it is done. They tick it themselves.</Hint> : null}
    {entry ? <div><Button variant="ghost" size="compact" onClick={() => onRemove(entry)}>Remove this {kind}</Button></div> : null}
  </ActionDialog>;
}

export function NewPeoplePage({ heading, projects }: Pick<SettingsPageProps, 'projects'> & { heading: SettingsHeading }) {
  const viewer = useViewer(), staff = viewer !== null && viewer.accountRole !== 'member';
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const [read, setRead] = useState<{ onboarding: Onboarding; roles: readonly ProjectRoleView[]; people: readonly PersonView[]; newcomers: readonly Newcomer[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<{ kind: PlanDraft['kind']; entry: PlanEntry | null } | null>(null);
  const [reminded, setReminded] = useState<ReadonlySet<string>>(new Set());
  const load = useCallback(async () => {
    try {
      const [onboarding, roles, people, newcomers] = await Promise.all([valueOf(rpcClient.team.onboarding.get({})), valueOf(rpcClient.projectRoles.list({})), valueOf(rpcClient.people.list({})), valueOf(rpcClient.team.onboarding.people({}))]);
      setRead({ onboarding, roles, people, newcomers }); setError(null);
    } catch (cause) { setError(refusalOf(cause, 'Read what new people do')); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  if (read === null) return <SettingsCanvas {...heading}>{error ? <div className="flex flex-wrap items-center gap-2"><FlowError>{error}</FlowError><Button variant="ghost" size="compact" onClick={() => void load()}>Try again</Button></div> : <EmptyState title="Loading what new people do…" />}</SettingsCanvas>;

  const { onboarding: { plan, editable }, roles, people, newcomers } = read;
  const led = projects.filter(({ id }) => editable === null || editable.includes(id));
  const put = async (change: PlanChange) => { const onboarding = await valueOf(rpcClient.team.onboarding.set(change)); setRead((now) => now && { ...now, onboarding }); };
  /** Makes a change, says so, and keeps the way back; answers why it was refused. */
  const change = async (next: PlanChange, text: string, back: readonly PlanChange[] | null): Promise<string | null> => {
    try { await put(next); said(text, back === null ? undefined : async () => { for (const step of back) await put(step); }); return null; }
    catch (cause) { const refusal = refusalOf(cause, 'Change what new people do'); failed(refusal); return refusal; }
  };
  const mine = (entry: PlanEntry) => editable === null || entry.for.kind === 'project' && editable.includes(entry.for.projectId);
  const whoFor = (whom: PlanFor): string => whom.kind === 'everybody' ? 'Everybody' : whom.kind === 'role' ? `As ${roles.find(({ roleId }) => roleId === whom.roleId)?.name ?? 'a role that is gone'}` : `Everybody in ${projects.find(({ id }) => id === whom.projectId)?.name ?? 'another project'}`;
  const entryOf = (id: string) => plan.own.find((entry) => entry.id === id);
  const nameOf = (id: string): string => entryOf(id)?.title ?? STEPS[id]?.title ?? PAGE_NAMES[id] ?? id;
  const ownText = (entry: PlanEntry): ReactNode => <>{whoFor(entry.for)}{entry.kind === 'step' ? '. They tick it themselves' : ''} · Added by {entry.by.name}{mine(entry) ? <> · <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => setOpen({ kind: entry.kind, entry })}>Change</button></> : null}</>;
  const itemsOf = (steps: Plan['join']): Item[] => steps.map(({ id, level }) => { const entry = entryOf(id); return { id, level, title: nameOf(id), text: entry ? ownText(entry) : STEPS[id]?.text, edits: entry ? mine(entry) : editable === null }; });
  const level = (item: Item, to: StepLevel) => void change({ kind: 'level', id: item.id, level: to }, `“${item.title}” is ${to === 'must' ? 'a Must' : to} now.`, [{ kind: 'level', id: item.id, level: item.level }]);
  const move = (steps: Plan['join']) => (item: Item, before: string | null) => {
    const was = steps[steps.findIndex(({ id }) => id === item.id) + 1]?.id ?? null;
    void change({ kind: 'move', id: item.id, before }, before === null ? `“${item.title}” comes last now.` : `“${item.title}” comes before “${nameOf(before)}” now.`, [{ kind: 'move', id: item.id, before: was }]);
  };
  const remove = (entry: PlanEntry) => {
    setOpen(null);
    const at = plan.join.findIndex(({ id }) => id === entry.id), was = plan.join[at], { by: _by, ...draft } = entry;
    void change({ kind: 'remove', id: entry.id }, `“${entry.title}” is removed.`, [{ kind: 'save', entry: draft }, ...(was ? [{ kind: 'level', id: entry.id, level: was.level } as const, { kind: 'move', id: entry.id, before: plan.join[at + 1]?.id ?? null } as const] : [])]);
  };
  const save = async (entry: PlanDraft): Promise<string | null> => {
    const before = entryOf(entry.id);
    const back: PlanChange = before ? { kind: 'save', entry: { id: before.id, kind: before.kind, title: before.title, text: before.text, link: before.link, for: before.for } } : { kind: 'remove', id: entry.id };
    const refusal = await change({ kind: 'save', entry }, `“${entry.title}” is ${before ? 'changed' : 'added'}.`, [back]);
    if (refusal === null) setOpen(null);
    return refusal;
  };
  const standard = plan.tipsOff.length === 0 && plan.later.every(({ id, level: at }, index) => at === 'suggested' && id === LATER_STEPS[index])
    && plan.join.filter(({ id }) => !entryOf(id)).every(({ id, level: at }, index) => at === (id === 'inference' ? 'must' : 'suggested') && id === ['github', 'inference', 'secrets', 'mcp'][index]);
  const remind = async (person: Newcomer, name: string) => {
    const answer = await rpcClient.team.onboarding.remind({ principalId: person.principalId });
    if (answer.status === 'error') { failed(refusalOf(answer.error, `Remind ${name}`)); return; }
    setReminded((now) => new Set(now).add(person.principalId));
    said(`${name} gets a notice from you.`);
  };
  const whom = [
    ...(editable === null ? [{ id: 'everybody', label: 'Everybody' }, ...roles.map(({ roleId, name }) => ({ id: `role:${roleId}`, label: `As ${name}` }))] : []),
    ...led.map(({ id, name }) => ({ id: `project:${id}`, label: `Everybody in ${name}` })),
  ];
  const tips = plan.own.filter(({ kind }) => kind === 'tip'), adds = whom.length > 0;
  return <SettingsCanvas {...heading} line={line} actions={<>
    {staff && !standard ? <Button variant="ghost" onClick={() => void change({ kind: 'standard' }, 'GitSpace’s own steps and tips are as they were to begin with.', null)}>Back to the standard</Button> : null}
    {adds ? <Button variant="primary" onClick={() => setOpen({ kind: 'step', entry: null })}>Add a step</Button> : null}</>}>
    <div className="flex flex-col gap-9">
      <Section title="When they join" description="A page each, before they see anything else. A page with nothing to do for somebody doesn’t come. Must can’t be skipped; Suggested can, and then waits in their square.">
        <Steps label="When they join" items={itemsOf(plan.join)} must first={<Always top title="You" text="Their name" />} last={<Always title="Ready" text="The workspace they were given, or a first one of their own" />} onLevel={level} onMove={move(plan.join)} />
      </Section>
      <Section title="Later, in their square" description="Good to have, one at a time. Nobody has to.">
        <Steps label="Later, in their square" items={itemsOf(plan.later)} must={false} onLevel={level} onMove={move(plan.later)} />
      </Section>
      <Section title="Tips" description="At the end of their square, to go through at any time." actions={adds ? <Button variant="tertiary" size="compact" onClick={() => setOpen({ kind: 'tip', entry: null })}>Add a tip</Button> : undefined}>
        <Rows label="Tips">
          {tips.map((entry) => <Row key={entry.id} title={entry.title} description={ownText(entry)} />)}
          {TIPS.map(({ id, title }) => { const on = !plan.tipsOff.includes(id); return <Row key={id} title={title}>{editable === null
            ? <Switch aria-label={title} label="" checked={on} onToggle={() => void change({ kind: 'tip', id, on: !on }, `“${title}” is ${on ? 'off' : 'on'} now.`, [{ kind: 'tip', id, on }])} /> : <span className="text-caption text-muted-foreground">{on ? 'On' : 'Off'}</span>}</Row>; })}
        </Rows>
      </Section>
      <Section title="Who is where" description={editable === null ? 'New people, until they have done everything they must.' : 'New people in your projects, until they have done everything they must.'}>
        {newcomers.length ? <Rows label="Who is where">{newcomers.map((person) => {
          const found = people.find(({ principalId }) => principalId === person.principalId), name = found ? personName(found) : 'Somebody', left = person.musts.filter(({ done }) => !done);
          return <Row key={person.principalId} title={name} description={<><span className="block">{[person.projects.map((project) => project.name).join(', '), `joined ${dateText(person.joinedAt)}`].filter(Boolean).join(' · ')}</span><span className="block text-foreground">{person.musts.length - left.length} of {person.musts.length} done. Missing: {left.map(({ id }) => nameOf(id)).join(', ')}</span></>}>
            {reminded.has(person.principalId) ? <span className="text-caption text-muted-foreground">Reminded just now</span> : <Button variant="tertiary" size="compact" aria-label={`Remind ${name}`} onClick={() => void remind(person, name)}>Remind</Button>}
          </Row>;
        })}</Rows> : <Hint>Nobody new has anything left that they must do.</Hint>}
      </Section>
    </div>
    {open ? <EntryDialog kind={open.kind} entry={open.entry} whom={open.entry && !whom.some(({ id }) => id === forId(open.entry?.for ?? { kind: 'everybody' })) ? [{ id: forId(open.entry.for), label: whoFor(open.entry.for) }, ...whom] : whom} onSave={save} onRemove={remove} onClose={() => setOpen(null)} /> : null}
  </SettingsCanvas>;
}
