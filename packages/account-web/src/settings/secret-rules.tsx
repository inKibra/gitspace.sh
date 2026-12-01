// The rule on each team and project secret, and on each value a project asks its holders for, ported from the teams
// mock's `RuleDialog`: the row's rule line, the Edit rule dialog (who may use it, whether only while holding the
// workspace, its delivery and, for Owners and Admins, forbidding the cleared shell; then a review of before and after,
// confirmed with a passkey), and the Forbid shell dialog an Owner or Admin who isn't a project's Lead uses on its
// secrets. The cloud checks a secret's rule each time it delivers the secret to a lifecycle script, an MCP connection
// or a browser fill (`ProjectSecretsDO.materialize`).
import { Button, InputField, InputGroup, Switch } from '@gitspace/ui';
import { Browser, FileCode01, Fingerprint01, ShieldTick, Terminal } from '@untitledui/icons';
import { useState } from 'react';
import type { SecretRuleView } from '@gitspace/protocol/rpc-contract';
import {
  SHELL_MAX_MINUTES, SecretRuleSchema, deliveryLine, offeredDeliveries, rolesLine, ruleLine, ruleRefusal, secretRuleSubject, withShellForbidden,
  type Delivery, type DeliveryKind, type SecretNames, type SecretRule, type SecretRuleTarget,
} from '@gitspace/protocol/secret-rules';
import { procedureStepUp } from '@gitspace/protocol/teams';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import { glyph } from '../glyph.js';
import { useConfirmedChange } from './team-flows.js';
import { ChipPicker, ChoiceCards, FlowDialog, FlowError, FlowSuccess, Hint, refusalOf, Summary } from './team-kit.js';

/** What a rule change sends: a whole rule, or the cleared shell forbidden or allowed. */
export type SecretRuleChange = { kind: 'rule'; rule: SecretRule } | { kind: 'shellForbidden'; forbidden: boolean };

/** A row's rule: its line, a forbidden shell, and whether it is still today's behaviour. */
export function RuleSummary({ target, view, names }: { target: SecretRuleTarget; view: SecretRuleView; names: SecretNames }) {
  const rule = SecretRuleSchema.parse(view.rule);
  return <span data-rule={`${target.scope}:${target.name}`} className="flex items-start gap-1.5 text-caption text-foreground">
    <ShieldTick width={13} height={13} strokeWidth={1.75} className="mt-0.5 shrink-0 text-muted-foreground" />
    <span className="min-w-0">{view.stored ? null : <span className="text-muted-foreground">As today: </span>}{ruleLine(secretRuleSubject(target), rule, names)}
      {rule.shellForbidden ? <span data-shell-forbidden="" className="ml-1.5 inline-block rounded-full px-1.5 text-[11px] text-muted-foreground shadow-[inset_0_0_0_1px_var(--border)]">shell forbidden by an Admin</span> : null}</span>
  </span>;
}

interface RuleDraft { roles: ReadonlySet<string>; whileHolding: boolean; delivery: DeliveryKind; minutes: string; origins: string; forbidden: boolean }
function draftOf(rule: SecretRule): RuleDraft {
  return {
    roles: new Set([...rule.accountRoles.filter((role) => role !== 'owner').map((role) => `account:${role}`), ...rule.projectRoles.flatMap((entry) => entry.roles.map((role) => `${entry.projectId}:${role}`))]),
    whileHolding: rule.whileHolding, delivery: rule.delivery.kind,
    minutes: rule.delivery.kind === 'shell' ? String(rule.delivery.minutes) : '15',
    origins: rule.delivery.kind === 'autofill' ? rule.delivery.origins.join(', ') : '',
    forbidden: rule.shellForbidden,
  };
}
/** The rule a draft makes; a project entry keeps where its legacy grant reached (`applies`). */
function ruleFromDraft(draft: RuleDraft, keep: SecretRule): SecretRule {
  const picked = (['admin', 'member'] as const).filter((role) => draft.roles.has(`account:${role}`));
  const accountRoles = picked.includes('admin') && keep.accountRoles.includes('owner') ? ['owner' as const, ...picked] : picked;
  const byProject = new Map<string, string[]>();
  for (const id of draft.roles) {
    const at = id.indexOf(':');
    const projectId = id.slice(0, at);
    if (projectId === 'account') continue;
    byProject.set(projectId, [...(byProject.get(projectId) ?? []), id.slice(at + 1)]);
  }
  const delivery: Delivery = draft.delivery === 'shell' ? { kind: 'shell', minutes: Number(draft.minutes) }
    : draft.delivery === 'autofill' ? { kind: 'autofill', origins: draft.origins.split(/[\s,]+/u).filter(Boolean).map((origin) => origin.replace(/^https:\/\//iu, '').toLowerCase()) }
    : { kind: draft.delivery };
  const projectRoles = [...byProject].map(([projectId, roles]) => {
    const applies = keep.projectRoles.find((entry) => entry.projectId === projectId)?.applies;
    return applies ? { projectId, roles, applies } : { projectId, roles };
  });
  return { accountRoles, projectRoles, whileHolding: draft.whileHolding, delivery, shellForbidden: draft.forbidden };
}

/** Why the typed sites can't be filled, or null. */
function originsError(name: string, text: string): string | null {
  const typed = text.split(/[\s,]+/u).filter(Boolean);
  if (!typed.length) return `Name at least one site the browser fills ${name} on, like staging.example.com`;
  const seen: string[] = [];
  for (const origin of typed) {
    if (/^http:\/\//iu.test(origin)) return `${origin}: https only. The browser never fills a login over plain http`;
    const host = origin.replace(/^https:\/\//iu, '').toLowerCase();
    if (host.includes('*')) return `${origin}: no wildcards. Name each site it fills on`;
    if (host.includes('/')) return `${origin}: a site only, without a path. Write ${host.split('/')[0] ?? host}`;
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?$/u.test(host)) return `${origin} isn’t a site: write a host like staging.example.com`;
    if (seen.includes(host)) return `${host} is listed twice`;
    seen.push(host);
  }
  return null;
}
function deliveryErrors(name: string, draft: RuleDraft): { minutes?: string; origins?: string; delivery?: string } {
  if (draft.delivery === 'autofill') {
    const origins = originsError(name, draft.origins);
    return origins ? { origins } : {};
  }
  if (draft.delivery !== 'shell') return {};
  if (draft.forbidden) return { delivery: `Shell delivery is forbidden for ${name}: pick approved scripts, or allow shells again.` };
  const minutes = Number(draft.minutes);
  if (!/^\d+$/u.test(draft.minutes.trim()) || minutes < 1 || minutes > SHELL_MAX_MINUTES) return { minutes: `Between 1 and ${SHELL_MAX_MINUTES} minutes.` };
  return {};
}

const DELIVERY_CHOICES: Readonly<Record<Exclude<DeliveryKind, 'sponsor'>, { title: string; detail: string; icon: typeof FileCode01 }>> = {
  scripts: { title: 'Only to approved scripts', icon: FileCode01, detail: 'The rule allows it only in approved scripts.' },
  autofill: { title: 'Browser autofill on named sites', icon: Browser, detail: 'The rule allows the workspace’s browser to fill it on the sites you list, and approved scripts to get it.' },
  shell: { title: 'In a cleared shell, with a passkey', icon: Terminal, detail: 'The rule allows a shell with it for a set number of minutes after the holder’s passkey, for their own turns.' },
};

function Change({ from, to }: { from: string; to: string }) {
  if (from === to) return <span className="text-muted-foreground">{to} (unchanged)</span>;
  return <span className="flex flex-col"><span className="text-muted-foreground line-through">{from}</span><span className="font-medium">{to}</span></span>;
}

const STEPS = ['Who', 'Handle and delivery', 'Review'] as const;

/** Edit rule: who may use the secret (account roles, and the roles of `projects`), the handle and delivery (and, for
 * Owners and Admins, forbidding shells), then a review of before and after against its current `rule`; saving takes
 * the viewer's passkey, for the action `stepUp` names. `where`: what the secret is, as "Crumb secret". */
export function EditRuleDialog({ target, where, rule, projects, roles, names, canForbid, stepUp, send, onSaved, onClose }: {
  target: SecretRuleTarget; where: string; rule: SecretRuleView['rule']; projects: readonly { id: string; name: string }[]; roles: readonly { roleId: string; name: string }[]; names: SecretNames;
  canForbid: boolean; stepUp(change: SecretRuleChange): StepUpAction | null; send(change: SecretRuleChange, proof: string | null): Promise<Pick<SecretRuleView, 'rule'>>; onSaved(): void; onClose(): void;
}) {
  const before = SecretRuleSchema.parse(rule);
  const subject = secretRuleSubject(target);
  const name = target.name;
  const [step, setStep] = useState(0);
  const [draft, setDraft] = useState<RuleDraft>(() => draftOf(before));
  const [tried, setTried] = useState(false);
  const [saved, setSaved] = useState<SecretRule | null>(null);
  const after = ruleFromDraft(draft, before);
  const edit: SecretRuleChange = { kind: 'rule', rule: after };
  const change = useConfirmedChange(step === 2 ? stepUp(edit) : null, async (proof) => {
    try {
      const next = await send(edit, proof);
      setSaved(SecretRuleSchema.parse(next.rule));
      onSaved();
      return null;
    } catch (error) { return refusalOf(error, 'Save rule'); }
  });
  const rolesError = tried && draft.roles.size === 0 ? `Pick at least one role: with none, nobody could use ${name}.` : null;
  const errors = tried ? deliveryErrors(name, draft) : {};
  const next = (): void => {
    change.setError(null);
    if (step === 0) { setTried(true); if (draft.roles.size === 0) return; setTried(false); setStep(1); return; }
    if (step === 1) { setTried(true); if (Object.keys(deliveryErrors(name, draft)).length) return; setTried(false); setStep(2); return; }
    if (JSON.stringify(before) === JSON.stringify(after)) { change.setError('Nothing changed: change the rule, or cancel.'); return; }
    const refused = ruleRefusal(subject, after);
    if (refused) { change.setError(`${refused}.`); return; }
    change.confirm();
  };
  const offered = offeredDeliveries(subject).flatMap((kind) => kind === 'sponsor' ? [] : [kind]);
  return <FlowDialog id="edit-rule" steps={STEPS} step={step} done={saved !== null} onClose={onClose} wide
    title={saved ? `${name}’s rule saved` : `Edit rule · ${name}`}
    description={saved ? undefined : `${where} · who may use it and how it reaches their work.`}
    footer={saved ? <Button variant="primary" onClick={onClose}>Done</Button> : <>
      {step > 0 ? <Button variant="ghost" disabled={change.busy} onClick={() => { change.setError(null); setTried(false); setStep(step - 1); }}>Back</Button> : <Button variant="secondary" onClick={onClose}>Cancel</Button>}
      <Button variant="primary" leadingIcon={step === 2 ? glyph(Fingerprint01) : undefined} loading={change.busy} disabled={change.busy || (step === 2 && !change.ready)} onClick={next}>{step === 2 ? 'Save rule with passkey' : 'Next'}</Button>
    </>}>
    {saved ? <FlowSuccess title={ruleLine(subject, saved, names)}>Saved and recorded in the audit log. GitSpace checks it from the next time it delivers {name} to a lifecycle script, an MCP connection or a browser fill.</FlowSuccess> : null}
    {!saved && step === 0 ? <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5"><span className="text-caption font-medium text-foreground">Account roles</span>
        <ChipPicker label="Account roles" options={[{ id: 'account:admin', label: 'Owners and Admins' }, { id: 'account:member', label: 'Members' }]} picked={draft.roles} onChange={(picked) => setDraft({ ...draft, roles: picked })} /></div>
      {projects.map((project) => <div key={project.id} className="flex flex-col gap-1.5"><span className="text-caption font-medium text-foreground">Project roles in {project.name}</span>
        <ChipPicker label={`Project roles in ${project.name}`} options={roles.map((role) => ({ id: `${project.id}:${role.roleId}`, label: role.name }))} picked={draft.roles} onChange={(picked) => setDraft({ ...draft, roles: picked })} /></div>)}
      {rolesError ? <FlowError>{rolesError}</FlowError> : <Hint>Someone may use {name} when any one of their roles is picked; Owners always count as Admins.</Hint>}
    </div> : null}
    {!saved && step === 1 ? <div className="flex flex-col gap-3">
      <Switch label="Only while holding the workspace" checked={draft.whileHolding} onToggle={() => setDraft({ ...draft, whileHolding: !draft.whileHolding })} />
      <ChoiceCards label="Delivery" value={draft.delivery} onChange={(id) => { const kind = offered.find((candidate) => candidate === id); if (kind) setDraft({ ...draft, delivery: kind }); }}
        choices={offered.map((kind) => ({ id: kind, ...DELIVERY_CHOICES[kind], disabled: kind === 'shell' && draft.forbidden ? `An Admin forbade shell delivery for ${name}` : null }))} />
      {draft.delivery === 'shell' ? <InputGroup className="w-full"><InputField index={0} label={`Minutes after each passkey (1–${SHELL_MAX_MINUTES})`} inputMode="numeric" value={draft.minutes} error={errors.minutes} onChange={(text) => setDraft({ ...draft, minutes: text })} /></InputGroup> : null}
      {draft.delivery === 'autofill' ? <div data-autofill-origins="" className="flex flex-col gap-1">
        <InputGroup className="w-full"><InputField index={0} label="Sites it fills on" placeholder="staging.example.com" value={draft.origins} error={errors.origins} onChange={(text) => setDraft({ ...draft, origins: text })} /></InputGroup>
        <Hint>Hosts, comma-separated; https only.</Hint>
      </div> : null}
      <div className="flex flex-col gap-1">
        <Switch label="Forbid shell delivery" checked={draft.forbidden} disabled={!canForbid} onToggle={() => setDraft({ ...draft, forbidden: !draft.forbidden })} />
        <Hint>{canForbid ? 'Owners and Admins only: nobody can pick a cleared shell for this secret until it’s allowed again.' : 'Only Owners and Admins forbid or allow shell delivery.'}</Hint>
      </div>
      {errors.delivery ? <FlowError>{errors.delivery}</FlowError> : null}
    </div> : null}
    {!saved && step === 2 ? <>
      <Summary rows={[
        ['Who', <Change key="who" from={rolesLine(subject, before, names)} to={rolesLine(subject, after, names)} />],
        ['Handle', <Change key="handle" from={before.whileHolding ? 'Only while holding' : 'Whoever holds'} to={after.whileHolding ? 'Only while holding' : 'Whoever holds'} />],
        ['Delivery', <Change key="delivery" from={deliveryLine(before.delivery)} to={deliveryLine(after.delivery)} />],
        ['Shell delivery', <Change key="shell" from={before.shellForbidden ? 'Forbidden by an Admin' : 'Allowed'} to={after.shellForbidden ? 'Forbidden by an Admin' : 'Allowed'} />],
      ]} />
      <Hint>GitSpace checks this rule each time it delivers {name} to a lifecycle script, an MCP connection or a browser fill. Saving needs your passkey.</Hint>
      {change.prompt}
    </> : null}
    {!saved && change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}

/** Forbid (or allow again) shell delivery for a project secret, as an Owner or Admin who isn't its Lead: forbidding a
 * secret delivered in a cleared shell moves it to approved scripts only; the rest of its rule stays its Leads'. */
export function ForbidShellDialog({ target, view, names, send, onSaved, onClose }: {
  target: SecretRuleTarget; view: SecretRuleView; names: SecretNames;
  send(change: SecretRuleChange, proof: string | null): Promise<SecretRuleView>; onSaved(view: SecretRuleView): void; onClose(): void;
}) {
  const before = SecretRuleSchema.parse(view.rule);
  const subject = secretRuleSubject(target);
  const forbid = !before.shellForbidden;
  const [done, setDone] = useState<SecretRule | null>(null);
  const edit: SecretRuleChange = { kind: 'shellForbidden', forbidden: forbid };
  const change = useConfirmedChange(done ? null : procedureStepUp('secrets.rule.set', { ...target, change: edit })?.action ?? null, async (proof) => {
    try {
      const next = await send(edit, proof);
      setDone(SecretRuleSchema.parse(next.rule));
      onSaved(next);
      return null;
    } catch (error) { return refusalOf(error, 'Change shell delivery'); }
  });
  const moves = forbid && before.delivery.kind === 'shell';
  const verb = forbid ? 'Forbid' : 'Allow';
  return <FlowDialog id="forbid-shell" done={done !== null} onClose={onClose}
    title={done ? `${target.name}: shell delivery ${forbid ? 'forbidden' : 'allowed'}` : `${verb} shell delivery for ${target.name}?`}
    description={done ? undefined : `As an Owner or Admin you may ${forbid ? 'forbid' : 'allow'} cleared shells for it; the rest of its rule is its Leads’ to edit.`}
    footer={done ? <Button variant="primary" onClick={onClose}>Done</Button> : <>
      <Button variant="secondary" disabled={change.busy} onClick={onClose}>Cancel</Button>
      <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={change.busy} disabled={change.busy || !change.ready} onClick={change.confirm}>{verb} shell delivery with passkey</Button>
    </>}>
    {done ? <FlowSuccess title={ruleLine(subject, done, names)}>Saved and recorded in the audit log.</FlowSuccess> : <>
      <Summary rows={[['Rule now', ruleLine(subject, before, names)], ['After', ruleLine(subject, withShellForbidden(before, forbid), names)]]} />
      {moves ? <Hint>{target.name}’s rule delivers it in a cleared shell: forbidding moves it to only approved scripts.</Hint> : null}
      {change.prompt}
      {change.error ? <FlowError>{change.error}</FlowError> : null}
    </>}
  </FlowDialog>;
}
