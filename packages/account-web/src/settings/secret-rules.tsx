// Who can use a secret, in words, and the dialogs that change it: who (team roles, and project roles, the same in every
// project or chosen for each), when and how (only while driving; scripts and plugins, autofill, or unlocked with a
// passkey), then a review of before and after that takes a passkey. An Owner or Admin who isn't a project's Lead only
// forbids or allows unlocking it. The cloud checks a rule each time it delivers the secret (`ProjectSecretsDO.materialize`).
import { Button, Switch } from '@gitspace/ui';
import { Browser, FileCode01, Fingerprint01, Terminal } from '@untitledui/icons';
import { useState, type ReactNode } from 'react';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import {
  SHELL_MAX_MINUTES, entryReaches, lengthText, namesNoRole, ruleRefusal, secretRuleSubject, shellDelivery, shellMinutes, withShellForbidden, type Delivery, type SecretRule, type SecretRuleTarget,
} from '@gitspace/protocol/secret-rules';
import { glyph } from '../glyph.js';
import { Term } from './frame.js';
import { useConfirmedChange } from './team-flows.js';
import { ChipPicker, ChoiceCards, Field, FlowDialog, FlowError, Hint, refusalOf, Summary } from './team-kit.js';

/** What a rule change sends: a whole rule, or the shell forbidden or allowed. */
export type SecretRuleChange = { kind: 'rule'; rule: SecretRule } | { kind: 'shellForbidden'; forbidden: boolean };
export interface NamedRole { roleId: string; name: string }
type RuleProject = SecretRule['projectRoles'][number];

export const andList = (words: readonly string[]): string => new Intl.ListFormat('en', { type: 'conjunction' }).format(words);
const sameRoles = (left: readonly string[], right: readonly string[]): boolean => left.length === right.length && left.every((role) => right.includes(role));
/** The projects whose roles a rule is read by: those the secret is on in, or, on in none, those it was on in. */
function inForce(rule: SecretRule): readonly RuleProject[] {
  const on = rule.projectRoles.filter(entryReaches);
  return on.length > 0 ? on : rule.projectRoles;
}
/** "Leads", "Engineers"; null when a rule names every role there is. */
function roleNames(ids: readonly string[], roles: readonly NamedRole[]): readonly string[] | null {
  if (roles.length > 0 && roles.every(({ roleId }) => ids.includes(roleId))) return null;
  return ids.map((id) => `${roles.find((role) => role.roleId === id)?.name ?? id}s`);
}
/** The team roles a rule names. Owners count as Admins. */
function teamNames(rule: SecretRule): readonly string[] {
  return rule.accountRoles.includes('admin') ? ['Owners', 'Admins'] : rule.accountRoles.includes('owner') ? ['Owners'] : [];
}
const everyoneIn = (team: boolean): string => team ? 'Everyone in its projects' : 'Everyone in the project';
/** Who can use a secret, in a few words. `team`: a team secret, which many projects can share; one nobody has limited is
 * for everyone in each project it is turned on in. */
export function whoCanUse(rule: SecretRule, roles: readonly NamedRole[], team: boolean): string {
  const everyone = everyoneIn(team);
  if (rule.accountRoles.includes('member') || (team && namesNoRole(rule))) return everyone;
  const [first, ...others] = inForce(rule);
  if (first !== undefined && others.some((entry) => !sameRoles(entry.roles, first.roles))) return 'Differs by project';
  const named = roleNames(first?.roles ?? [], roles);
  return named === null ? everyone : andList([...teamNames(rule), ...named]) || 'Nobody yet';
}
/** Whether everyone in a team secret's projects can use it: nobody limited it. */
export function isForEveryone(rule: SecretRule, roles: readonly NamedRole[]): boolean {
  return whoCanUse(rule, roles, true) === everyoneIn(true);
}
/** Who can use it in full: a line for each project when they differ. */
function WhoLines({ rule, roles, team, nameOf }: { rule: SecretRule; roles: readonly NamedRole[]; team: boolean; nameOf(projectId: string): string }) {
  const said = whoCanUse(rule, roles, team);
  if (said !== 'Differs by project') return said;
  const staff = teamNames(rule);
  return <span className="flex flex-col">{staff.length ? <span>{andList(staff)}</span> : null}
    {inForce(rule).map((entry) => {
      const named = roleNames(entry.roles, roles);
      return <span key={entry.projectId}>{nameOf(entry.projectId)}: {named === null ? 'everyone' : andList(named) || (staff.length ? 'nobody more' : 'nobody')}</span>;
    })}</span>;
}
/** What gets it, in a few words. */
export function givenText(delivery: Delivery): string {
  if (delivery.kind === 'shell') return `Scripts and plugins, and commands once unlocked with a passkey, for up to ${lengthText(shellMinutes(delivery))}`;
  if (delivery.kind === 'autofill') return `Scripts and plugins, and autofill on ${andList(delivery.origins)}`;
  return 'Scripts and plugins';
}
const GIVEN_HELP = 'Approved scripts, environment setup and plugins that name it. Agents aren’t given it.';
const whenText = (rule: SecretRule): string => rule.whileHolding ? 'Only while that person is driving' : 'Driving isn’t required';
const shellText = (rule: SecretRule): string => rule.shellForbidden ? 'Never allowed' : 'Allowed';

/** A rule in full, for a panel. */
export function RuleFacts({ rule, roles, team, nameOf }: { rule: SecretRule; roles: readonly NamedRole[]; team: boolean; nameOf(projectId: string): string }) {
  return <>
    <Summary rows={[
      ['Who', <WhoLines key="who" rule={rule} roles={roles} team={team} nameOf={nameOf} />],
      ['When', rule.whileHolding ? <span key="when">Only while that person is <Term of="driving">driving</Term></span> : 'Driving isn’t required'],
      ['Given to', <span key="given" className="flex flex-col">{givenText(rule.delivery)}<span className="text-caption text-muted-foreground">{GIVEN_HELP}</span></span>],
      ...(rule.shellForbidden ? [['Unlocking', 'Never. Only Owners and Admins change that'] as const] : []),
    ]} />
    <Hint>Runs on someone’s own computer get only what that person may use. Use a team machine for the rest.</Hint>
  </>;
}

/** Why the browser can't fill on the sites as typed, or null. */
export function sitesProblem(text: string): string | null {
  const typed = text.split(/[\s,]+/u).filter(Boolean);
  if (!typed.length) return 'Name at least one site, such as staging.example.com.';
  const seen: string[] = [];
  for (const site of typed) {
    if (/^http:\/\//iu.test(site)) return `${site}: https only. The browser never fills a sign-in over plain http.`;
    const host = hostOf(site);
    if (host.includes('*')) return `${site}: name each site it fills on, without a *.`;
    if (host.includes('/')) return `${site}: the site only. Write ${host.split('/')[0] ?? host}.`;
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?$/u.test(host)) return `${site} isn’t a site. Write one such as staging.example.com.`;
    if (seen.includes(host)) return `${host} is there twice.`;
    seen.push(host);
  }
  return null;
}
const hostOf = (site: string): string => site.replace(/^https:\/\//iu, '').toLowerCase();
export const sitesIn = (text: string): string[] => text.split(/[\s,]+/u).filter(Boolean).map(hostOf);
/** The minutes typed, or null when they aren't between 1 and `most`. */
export function minutesIn(text: string, most: number): number | null {
  const minutes = Number(text.trim());
  return /^\d+$/u.test(text.trim()) && minutes >= 1 && minutes <= most ? minutes : null;
}

const ADMINS = 'account:admin';
const MEMBERS = 'account:member';
interface RuleDraft { team: ReadonlySet<string>; same: ReadonlySet<string>; split: boolean; by: Readonly<Record<string, ReadonlySet<string>>>; holding: boolean; delivery: 'scripts' | 'shell' | 'autofill'; minutes: string; sites: string; forbidden: boolean }
/** `rule` as the dialog's choices. A team secret nobody has limited starts with every role picked. */
function draftOf(rule: SecretRule, roles: readonly NamedRole[], team: boolean): RuleDraft {
  const entries = inForce(rule), first = entries[0];
  return {
    team: new Set([...(rule.accountRoles.includes('admin') ? [ADMINS] : []), ...(rule.accountRoles.includes('member') ? [MEMBERS] : [])]),
    same: new Set(team && namesNoRole(rule) ? roles.map(({ roleId }) => roleId) : entries.flatMap((entry) => entry.roles)), split: first !== undefined && entries.some((entry) => !sameRoles(entry.roles, first.roles)),
    by: Object.fromEntries(rule.projectRoles.map((entry) => [entry.projectId, new Set(entry.roles)])),
    holding: rule.whileHolding, delivery: rule.delivery.kind === 'sponsor' ? 'scripts' : rule.delivery.kind,
    minutes: rule.delivery.kind === 'shell' ? String(shellMinutes(rule.delivery)) : '15', sites: rule.delivery.kind === 'autofill' ? rule.delivery.origins.join(', ') : '', forbidden: rule.shellForbidden,
  };
}
/** The rule a draft makes of `before`. The same roles go to every project it names; one that names none keeps them, off,
 * for each of `projects`, so they are there when it is turned on. Chosen for each project, only `projects` change. */
function ruleOf(draft: RuleDraft, before: SecretRule, projects: readonly string[]): SecretRule {
  const named = before.accountRoles.includes('admin') ? before.accountRoles.filter((role) => role !== 'member') : (['owner', 'admin'] as const);
  const accountRoles = [
    ...(draft.team.has(ADMINS) ? named : before.accountRoles.includes('admin') ? [] : before.accountRoles.filter((role) => role === 'owner')),
    ...(draft.team.has(MEMBERS) ? ['member' as const] : []),
  ];
  const rolesIn = (projectId: string, old: readonly string[]): string[] => {
    const picked = draft.split ? projects.includes(projectId) ? draft.by[projectId] ?? new Set<string>() : new Set(old) : draft.same;
    return [...old.filter((role) => picked.has(role)), ...[...picked].filter((role) => !old.includes(role))];
  };
  const missing = projects.filter((id) => !before.projectRoles.some((entry) => entry.projectId === id) && rolesIn(id, []).length > 0 && (draft.split || before.projectRoles.length === 0));
  const delivery: Delivery = draft.delivery === 'shell' ? shellDelivery(Number(draft.minutes)) : draft.delivery === 'autofill' ? { kind: 'autofill', origins: sitesIn(draft.sites) } : { kind: 'scripts' };
  return {
    accountRoles, whileHolding: draft.holding, delivery, shellForbidden: draft.forbidden,
    projectRoles: [...before.projectRoles.map((entry) => ({ ...entry, roles: rolesIn(entry.projectId, entry.roles) })),
      ...missing.map((projectId) => ({ projectId, roles: rolesIn(projectId, []), applies: { base: false, workspaces: false } }))],
  };
}

function Change({ from, to }: { from: ReactNode; to: ReactNode }) {
  return <span className="flex flex-col"><span className="text-muted-foreground">{from}</span><span>→ <span className="font-medium">{to}</span></span></span>;
}

const STEPS = ['Who', 'When and how', 'Review'] as const;

/** Changes who can use the secret `target`, or a value a project asks each person for, whose rule is `rule` now.
 * `projects`: those whose roles are chosen, one for a project's. `forbids`: the viewer may forbid the shell. `stepUp`
 * names what the passkey confirms. */
export function RuleDialog({ target, rule: before, projects, roles, forbids, stepUp, send, onSaved, onClose }: {
  target: SecretRuleTarget; rule: SecretRule; projects: readonly { id: string; name: string }[]; roles: readonly NamedRole[]; forbids: boolean;
  stepUp(rule: SecretRule): StepUpAction | null; send(rule: SecretRule, proof: string | null): Promise<unknown>; onSaved(who: string): void; onClose(): void;
}) {
  const { name } = target;
  const team = target.scope === 'team';
  const [step, setStep] = useState(0);
  const [first] = useState(() => draftOf(before, roles, team));
  const [draft, setDraft] = useState(first);
  const [refusal, setRefusal] = useState<string | null>(null);
  const ids = projects.map(({ id }) => id);
  const after = ruleOf(draft, before, ids);
  const change = useConfirmedChange(step === 2 ? stepUp(after) : null, async (proof) => {
    try {
      await send(after, proof);
      onSaved(whoCanUse(after, roles, team));
      onClose();
      return null;
    } catch (error) { return refusalOf(error, 'Save who can use it'); }
  });
  const set = (next: Partial<RuleDraft>) => { setRefusal(null); setDraft({ ...draft, ...next }); };
  const problem = (): string | null => {
    if (step === 0) return ruleRefusal(secretRuleSubject(target), after) === null || after.accountRoles.length > 0 || after.projectRoles.some((entry) => entry.roles.length > 0) ? null : 'Pick at least one role. With none, nobody could use it.';
    if (step === 1) return draft.delivery === 'shell' && minutesIn(draft.minutes, SHELL_MAX_MINUTES) === null ? `Between 1 and ${SHELL_MAX_MINUTES} minutes.` : draft.delivery === 'autofill' ? sitesProblem(draft.sites) : null;
    return JSON.stringify(after) === JSON.stringify(ruleOf(first, before, ids)) ? 'Nothing changed. Change something, or cancel.' : null;
  };
  const next = () => {
    const found = problem();
    setRefusal(found);
    if (found !== null) return;
    if (step < 2) setStep(step + 1);
    else change.confirm();
  };
  const nameOf = (id: string) => projects.find((project) => project.id === id)?.name ?? 'Another project';
  const options = roles.map((role) => ({ id: role.roleId, label: role.name }));
  const picker = (label: string, chips: readonly { id: string; label: string }[], picked: ReadonlySet<string>, onChange: (next: ReadonlySet<string>) => void) => <div key={label} className="flex flex-col gap-1.5">
    <span className="text-caption font-medium text-foreground">{label}</span><ChipPicker label={label} options={chips} picked={picked} onChange={onChange} />
  </div>;
  return <FlowDialog id="secret-rule" title={`Who can use ${name}`} steps={STEPS} step={step} wide onClose={onClose} footer={<>
    {step > 0 ? <Button variant="ghost" disabled={change.busy} onClick={() => { setRefusal(null); change.setError(null); setStep(step - 1); }}>Back</Button> : null}
    <Button variant="ghost" onClick={onClose}>Cancel</Button>
    <Button variant="primary" leadingIcon={step === 2 ? glyph(Fingerprint01) : undefined} loading={change.busy} disabled={change.busy || (step === 2 && !change.ready)} onClick={next}>{step === 2 ? 'Save with passkey' : 'Next'}</Button>
  </>}>
    {step === 0 ? <>
      {picker('Team roles', [{ id: ADMINS, label: 'Owners and Admins' }, { id: MEMBERS, label: 'Members' }], draft.team, (picked) => set({ team: picked }))}
      {draft.split ? projects.map((project) => picker(`Project roles in ${project.name}`, options, draft.by[project.id] ?? new Set(), (picked) => set({ by: { ...draft.by, [project.id]: picked } })))
        : picker(team ? 'Project roles, in each project it is on in' : `Project roles in ${projects[0]?.name ?? 'the project'}`, options, draft.same, (picked) => set({ same: picked }))}
      {team && projects.length > 1 ? <Switch label="Choose roles for each project separately" checked={draft.split} onToggle={() => set(draft.split ? { split: false } : { split: true, by: { ...Object.fromEntries(projects.map(({ id }) => [id, draft.same])), ...draft.by } })} /> : null}
      <Hint>One matching role is enough.</Hint>
    </> : null}
    {step === 1 ? <>
      <div className="flex flex-col gap-1"><Switch label="Only while that person is driving" checked={draft.holding} onToggle={() => set({ holding: !draft.holding })} /><Hint>The workspace’s agent takes messages from them.</Hint></div>
      <ChoiceCards label="Given to" value={draft.delivery} onChange={(id) => { if (id === 'scripts' || id === 'shell' || id === 'autofill') set({ delivery: id }); }} choices={[
        { id: 'scripts', title: 'Scripts and plugins', icon: FileCode01, detail: GIVEN_HELP },
        { id: 'autofill', title: 'Those, and browser autofill on sites you name', icon: Browser, detail: 'The browser fills it in. Agents never see it.' },
        ...(draft.forbidden ? [] : [{ id: 'shell', title: 'Those, and commands once unlocked with a passkey', icon: Terminal, detail: 'Each person unlocks it for their own turns, for as long as you allow.' }]),
      ]} />
      {draft.delivery === 'shell' ? <Field label={`Minutes after each passkey (1 to ${SHELL_MAX_MINUTES}, 12 hours)`} inputMode="numeric" value={draft.minutes} onChange={(minutes) => set({ minutes })} /> : null}
      {draft.delivery === 'autofill' ? <Field label="Sites it fills on" placeholder="staging.example.com" value={draft.sites} onChange={(sites) => set({ sites })} hint="Separate them with commas. https only." /> : null}
      <div className="flex flex-col gap-1"><Switch label="Never unlocked" checked={draft.forbidden} disabled={!forbids} onToggle={() => set({ forbidden: !draft.forbidden, ...(!draft.forbidden && draft.delivery === 'shell' ? { delivery: 'scripts' as const } : {}) })} />
        <Hint>{forbids ? 'Nobody can choose that people unlock it until this is off.' : 'Only Owners and Admins change this.'}</Hint></div>
    </> : null}
    {step === 2 ? <>
      <Summary rows={[
        ['Who', <Change key="who" from={<WhoLines rule={before} roles={roles} team={team} nameOf={nameOf} />} to={<WhoLines rule={after} roles={roles} team={team} nameOf={nameOf} />} />],
        ['When', <Change key="when" from={whenText(before)} to={whenText(after)} />],
        ['Given to', <Change key="given" from={givenText(before.delivery)} to={givenText(after.delivery)} />],
        ['Unlocking', <Change key="shell" from={shellText(before)} to={shellText(after)} />],
      ]} />
      {change.prompt}
    </> : null}
    {refusal ?? change.error ? <FlowError>{refusal ?? change.error}</FlowError> : null}
  </FlowDialog>;
}

/** Forbids or allows the shell of a project's secret, for an Owner or Admin who isn't its Lead: the rest of who can use
 * it is its Leads'. Forbidding one that is given in a shell leaves it to scripts and plugins. */
export function ShellDialog({ target, rule: before, stepUp, send, onSaved, onClose }: {
  target: SecretRuleTarget; rule: SecretRule; stepUp(change: SecretRuleChange): StepUpAction | null; send(change: SecretRuleChange, proof: string | null): Promise<unknown>; onSaved(forbidden: boolean): void; onClose(): void;
}) {
  const change: SecretRuleChange = { kind: 'shellForbidden', forbidden: !before.shellForbidden };
  const after = withShellForbidden(before, change.forbidden);
  const confirmed = useConfirmedChange(stepUp(change), async (proof) => {
    try {
      await send(change, proof);
      onSaved(change.forbidden);
      onClose();
      return null;
    } catch (error) { return refusalOf(error, 'Change whether it is unlocked'); }
  });
  return <FlowDialog id="secret-shell" title={change.forbidden ? `Never let people unlock ${target.name}?` : `Let people unlock ${target.name} again?`} onClose={onClose}
    description="As an Owner or Admin you decide this for every secret. Its Leads decide the rest." footer={<>
      <Button variant="ghost" onClick={onClose}>Cancel</Button>
      <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={confirmed.busy} disabled={confirmed.busy || !confirmed.ready} onClick={confirmed.confirm}>{change.forbidden ? 'Never unlock it' : 'Allow unlocking'}</Button>
    </>}>
    <Summary rows={[['Given to', <Change key="given" from={givenText(before.delivery)} to={givenText(after.delivery)} />], ['Unlocking', <Change key="shell" from={shellText(before)} to={shellText(after)} />]]} />
    {change.forbidden ? null : <Hint>Its Leads can then choose that people unlock it. Nobody can until they do.</Hint>}
    {confirmed.prompt}
    {confirmed.error ? <FlowError>{confirmed.error}</FlowError> : null}
  </FlowDialog>;
}
