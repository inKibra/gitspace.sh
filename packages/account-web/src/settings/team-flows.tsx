// People & roles' dialogs and wizards: changing someone's account role (a promotion, and any Owner's change, takes the
// viewer's passkey), removing a person, allowing and removing an email domain, and creating and deleting project roles.
// Each checks what the page can know before sending, then shows the server's refusal as it gave it.
import { Button, Select, SelectContent, SelectItem, SelectTrigger } from '@gitspace/ui';
import { Fingerprint01 } from '@untitledui/icons';
import { useState } from 'react';
import type { AllowedDomain, PersonView, ProjectRoleView } from '@gitspace/protocol/rpc-contract';
import { ACCOUNT_PERMISSIONS, ACCOUNT_ROLE_ACTIONS, ACCOUNT_ROLES, accountChangeNeedsStepUp, accountRoleName, allowedDomainRefusal, type AccountRole } from '@gitspace/protocol/teams';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import { glyph } from '../glyph.js';
import { rpcClient, stepUpRpcClient } from '../rpc-client.js';
import { StepUpPrompt, stepUpErrorMessage, useStepUp } from '../StepUpPrompt.js';
import { Facts, Field, FlowDialog, FlowError, FlowSuccess, Hint, refusalOf } from './team-kit.js';

/** A person's name as the page shows it: their display name, else their email, else their principal id. */
export function personName(person: PersonView): string {
  return person.displayName?.trim() || person.email || person.principalId;
}
function firstName(person: PersonView): string {
  return personName(person).split(/[\s@]/u)[0] ?? personName(person);
}

const done = (onClose: () => void) => <Button variant="primary" onClick={onClose}>Done</Button>;

/**
 * Sends one change, with a step-up first when `action` is non-null: `confirm()` runs the passkey from the click, and
 * the recovery key goes through `prompt`. A refusal is kept in `error` and spends the challenge, so it is renewed.
 */
function useConfirmedChange(action: StepUpAction | null, send: (proof: string | null) => Promise<string | null>) {
  const stepUp = useStepUp(action);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (proof: () => Promise<string | null>) => {
    setBusy(true);
    setError(null);
    try {
      const refusal = await send(await proof());
      if (refusal) { setError(refusal); if (action) stepUp.renew(); }
    } catch (cause) {
      setError(stepUpErrorMessage(cause, 'The confirmation failed. Try again.'));
      if (action) stepUp.renew();
    } finally { setBusy(false); }
  };
  const challenge = stepUp.value;
  return {
    busy, error: error ?? stepUp.error, setError,
    ready: action === null || challenge !== null,
    confirm: () => { if (action === null) void run(async () => null); else if (challenge) void run(() => challenge.withPasskey()); },
    prompt: action && challenge?.required ? <StepUpPrompt stepUp={challenge} recoveryOnly onProof={(proof) => run(async () => proof)} /> : null,
  };
}

/** Changing someone's account role. A promotion says what they gain, a demotion what they lose; a promotion and any
 * Owner's change take the viewer's passkey. */
export function RoleChangeDialog({ person, to, onClose, onChanged }: { person: PersonView; to: AccountRole; onClose(): void; onChanged(): void }) {
  const from = person.accountRole;
  const name = personName(person);
  const first = firstName(person);
  const stepUp = accountChangeNeedsStepUp({ current: from, next: to });
  const promotion = ACCOUNT_ROLES.indexOf(to) < ACCOUNT_ROLES.indexOf(from);
  const [changed, setChanged] = useState(false);
  const change = useConfirmedChange(stepUp ? { purpose: 'team.account-role.set', targets: [person.principalId, to] } : null, async (proof) => {
    const result = await (proof ? stepUpRpcClient(proof) : rpcClient).people.setAccountRole({ principalId: person.principalId, accountRole: to });
    if (result.status === 'error') return refusalOf(result.error, 'Change account role');
    setChanged(true);
    onChanged();
    return null;
  });
  const gained = ACCOUNT_PERMISSIONS.rows.filter((row) => ACCOUNT_ROLE_ACTIONS[to].has(row.action) && !ACCOUNT_ROLE_ACTIONS[from].has(row.action)).map((row) => row.label);
  const lost = ACCOUNT_PERMISSIONS.rows.filter((row) => ACCOUNT_ROLE_ACTIONS[from].has(row.action) && !ACCOUNT_ROLE_ACTIONS[to].has(row.action)).map((row) => row.label);
  const label = promotion ? `Make ${first} ${accountRoleName(to)}` : `Change ${first} to ${accountRoleName(to)}`;
  return <FlowDialog id={promotion ? 'promote' : 'demote'} done={changed} onClose={onClose}
    title={changed ? `${first} is now ${accountRoleName(to)}` : `Change ${first} to ${accountRoleName(to)}`}
    description={changed ? undefined : promotion ? `${name} is ${accountRoleName(from)} now. ${accountRoleName(to)} is an account role: it decides account pages; inside a project, their project role still decides.` : `${name} is ${accountRoleName(from)} now.`}
    footer={changed ? done(onClose) : <>
      <Button variant="secondary" onClick={onClose} disabled={change.busy}>Cancel</Button>
      <Button variant="primary" leadingIcon={stepUp ? glyph(Fingerprint01) : undefined} loading={change.busy} disabled={change.busy || !change.ready} onClick={change.confirm}>{stepUp ? `${label} with passkey` : label}</Button>
    </>}>
    {changed ? <FlowSuccess title="Saved and recorded">{name}’s account role is {accountRoleName(to)} (was {accountRoleName(from)}).</FlowSuccess> : <>
      {promotion
        ? <Facts title={`What ${first} gains`} items={[...gained, ...(to === 'owner' ? ['Lead in every project, including ones made later'] : []), ...(to === 'admin' ? ['Sees only projects they’re a member of; joins others with Join project, which is recorded'] : [])]} />
        : <Facts title={`What ${first} loses`} items={[...lost, ...(from === 'owner' ? ['Lead in every project: they keep only their own memberships'] : [])]} />}
      {stepUp ? <Hint>{label} needs your passkey.</Hint> : null}
      {change.prompt}
      {change.error ? <FlowError>{change.error}</FlowError> : null}
    </>}
  </FlowDialog>;
}

const REMOVE_STEPS = ['What happens', 'Confirm'] as const;

/** Removing a person: what ends, then their first name typed to confirm; removing an Owner takes the viewer's passkey. */
export function RemovePersonFlow({ person, onClose, onChanged }: { person: PersonView; onClose(): void; onChanged(): void }) {
  const name = personName(person);
  const first = firstName(person);
  const stepUp = accountChangeNeedsStepUp({ current: person.accountRole, next: 'removed' });
  const [step, setStep] = useState(0);
  const [typed, setTyped] = useState('');
  const [line, setLine] = useState<string | null>(null);
  const change = useConfirmedChange(stepUp ? { purpose: 'team.person.remove', targets: [person.principalId] } : null, async (proof) => {
    const result = await (proof ? stepUpRpcClient(proof) : rpcClient).people.remove({ principalId: person.principalId });
    if (result.status === 'error') return refusalOf(result.error, 'Remove person');
    setLine(`${result.value.revokedDevices} ${result.value.revokedDevices === 1 ? 'device' : 'devices'} and ${result.value.revokedPasskeys} ${result.value.revokedPasskeys === 1 ? 'passkey' : 'passkeys'} revoked. History keeps ${first}’s name.`);
    onChanged();
    return null;
  });
  const next = () => {
    if (step === 0) { setStep(1); return; }
    if (typed.trim().toLowerCase() !== first.toLowerCase()) { change.setError(`Type ${first} to confirm.`); return; }
    change.confirm();
  };
  return <FlowDialog id="remove-person" steps={REMOVE_STEPS} step={step} done={line !== null} onClose={onClose}
    title={line ? `${name} removed` : `Remove ${name}`}
    description={line ? undefined : 'Their user in this team ends. If they’re in other teams, those users are untouched.'}
    footer={line ? done(onClose) : <>
      {step > 0 ? <Button variant="ghost" onClick={() => { change.setError(null); setStep(0); }} disabled={change.busy}>Back</Button> : <Button variant="secondary" onClick={onClose}>Cancel</Button>}
      <Button variant="primary" onClick={next} loading={change.busy} disabled={change.busy || (step === 1 && !change.ready)}>{step === 0 ? 'Next' : stepUp ? `Remove ${first} with passkey` : `Remove ${first}`}</Button>
    </>}>
    {line ? <FlowSuccess title="Removed and recorded">{line}</FlowSuccess> : null}
    {!line && step === 0 ? <Facts title="What happens" items={[
      `Every device and passkey of ${first}’s is revoked: they’re signed out everywhere at once.`,
      `${first}’s pending invitations are cancelled.`,
      `${first}’s row stays, so prompts, comments, approvals, commits and the audit log keep their name.`,
    ]} /> : null}
    {!line && step === 1 ? <>
      <Field label={`Type ${first} to confirm`} value={typed} onChange={(value) => { setTyped(value); change.setError(null); }} placeholder={first} onEnter={next} />
      {stepUp ? <Hint>Removing an Owner needs your passkey.</Hint> : null}
      {change.prompt}
    </> : null}
    {!line && change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}

/** Allow an email domain: checked against the shared rules first, then sent. */
export function AllowDomainDialog({ domains, onClose, onChanged }: { domains: readonly AllowedDomain[]; onClose(): void; onChanged(): void }) {
  const [draft, setDraft] = useState('');
  const [added, setAdded] = useState<string | null>(null);
  const change = useConfirmedChange(null, async () => {
    const domain = draft.trim().toLowerCase().replace(/^@/u, '');
    if (!domain) return 'Enter a domain, like studio.example.com.';
    const refusal = allowedDomainRefusal(domain, domains.map((entry) => entry.domain));
    if (refusal) return refusal;
    const result = await rpcClient.team.domains.add({ domain });
    if (result.status === 'error') return refusalOf(result.error, 'Allow domain');
    setAdded(result.value.domain);
    onChanged();
    return null;
  });
  return <FlowDialog id="allow-domain" title={added ? `@${added} allowed` : 'Allow an email domain'} done={added !== null} onClose={onClose}
    description={added ? undefined : 'Invites accept only addresses at the allowed domains. People already in keep their users whatever the list says.'}
    footer={added ? done(onClose) : <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="primary" loading={change.busy} disabled={change.busy} onClick={change.confirm}>Allow domain</Button></>}>
    {added ? <FlowSuccess title={`Invites may now go to @${added}`}>Recorded in the audit log. Remove it here whenever invites there should stop.</FlowSuccess>
      : <Field label="Domain" placeholder="studio.example.com" value={draft} onChange={(value) => { setDraft(value); change.setError(null); }} error={change.error} onEnter={change.confirm} hint="Your company’s own domain. Public email providers can’t be allowed." />}
  </FlowDialog>;
}

/** Stop allowing an email domain; people already in keep their users. */
export function RemoveDomainDialog({ domain, onClose, onChanged }: { domain: string; onClose(): void; onChanged(): void }) {
  const [removed, setRemoved] = useState(false);
  const change = useConfirmedChange(null, async () => {
    const result = await rpcClient.team.domains.remove({ domain });
    if (result.status === 'error') return refusalOf(result.error, 'Remove domain');
    setRemoved(true);
    onChanged();
    return null;
  });
  return <FlowDialog id="remove-allowed-domain" title={removed ? `@${domain} removed` : `Stop allowing @${domain}?`} done={removed} onClose={onClose}
    footer={removed ? done(onClose) : <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="primary" loading={change.busy} disabled={change.busy} onClick={change.confirm}>Stop allowing @{domain}</Button></>}>
    {removed ? <FlowSuccess title={`Invites to @${domain} stopped`}>People already in keep their users.</FlowSuccess> : <>
      <Facts title="What happens" items={['New invites can’t go to its addresses.', 'People already in with an address there keep their users and passkeys.']} />
      {change.error ? <FlowError>{change.error}</FlowError> : null}
    </>}
  </FlowDialog>;
}

/** A new project role, started from an existing one's permissions. */
export function NewRoleFlow({ roles, onClose, onChanged }: { roles: readonly ProjectRoleView[]; onClose(): void; onChanged(): void }) {
  const [name, setName] = useState('');
  const [from, setFrom] = useState(roles.find((role) => role.roleId === 'contributor')?.roleId ?? roles[0]?.roleId ?? '');
  const [made, setMade] = useState<string | null>(null);
  const source = roles.find((role) => role.roleId === from);
  const change = useConfirmedChange(null, async () => {
    const trimmed = name.trim();
    const taken = [...roles.map((role) => role.name), ...ACCOUNT_ROLES.map(accountRoleName)].find((entry) => entry.toLowerCase() === trimmed.toLowerCase());
    if (!trimmed) return 'Name the role, like QA or Support.';
    if (trimmed.length > 24) return 'Keep it to 24 characters: it shows on every member row.';
    if (taken) return `${taken} is already ${ACCOUNT_ROLES.some((role) => accountRoleName(role) === taken) ? 'an account role: project roles and account roles never share names' : 'a project role'}. Pick another name.`;
    const result = await rpcClient.projectRoles.create({ name: trimmed, description: `Started from ${source?.name ?? 'no role'}.`, allowed: source?.allowed ?? [] });
    if (result.status === 'error') return refusalOf(result.error, 'Create project role');
    setMade(result.value.name);
    onChanged();
    return null;
  });
  return <FlowDialog id="new-role" title={made ? `${made} created` : 'New project role'} done={made !== null} onClose={onClose}
    description={made ? undefined : 'Start from an existing project role, then adjust its column. It can be given in any project.'}
    footer={made ? done(onClose) : <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="primary" loading={change.busy} disabled={change.busy} onClick={change.confirm}>Create role</Button></>}>
    {made ? <FlowSuccess title={`${made} has ${source?.name ?? 'its source'}’s permissions`}>Its column is in the matrix now: change any permission there.</FlowSuccess> : <>
      <Field label="Name" placeholder="QA, Support, Reviewer" value={name} onChange={(value) => { setName(value); change.setError(null); }} error={change.error} onEnter={change.confirm} />
      <div className="flex items-center justify-between gap-3"><span className="text-body">Start from</span>
        <Select value={from} onValueChange={setFrom}><SelectTrigger aria-label="Start from" /><SelectContent>{roles.map((role, position) => <SelectItem key={role.roleId} value={role.roleId} index={position}>{role.name}</SelectItem>)}</SelectContent></Select>
      </div>
      {source ? <Hint>{source.description}</Hint> : null}
    </>}
  </FlowDialog>;
}

/** Delete a custom project role; the server refuses while any membership holds it. */
export function DeleteRoleDialog({ role, onClose, onChanged }: { role: ProjectRoleView; onClose(): void; onChanged(): void }) {
  const [deleted, setDeleted] = useState(false);
  const change = useConfirmedChange(null, async () => {
    const result = await rpcClient.projectRoles.delete({ roleId: role.roleId });
    if (result.status === 'error') return refusalOf(result.error, 'Delete project role');
    setDeleted(true);
    onChanged();
    return null;
  });
  return <FlowDialog id="delete-role" title={deleted ? `${role.name} deleted` : `Delete ${role.name}?`} done={deleted} onClose={onClose}
    footer={deleted ? done(onClose) : <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="primary" loading={change.busy} disabled={change.busy} onClick={change.confirm}>Delete role</Button></>}>
    {deleted ? <FlowSuccess title={`${role.name} is gone`}>Its column left the matrix; the audit log keeps who made and deleted it.</FlowSuccess> : <>
      <Hint>{role.holders ? `${role.holders} ${role.holders === 1 ? 'membership holds' : 'memberships hold'} it: give them another project role first.` : 'No one holds it. Its column leaves the matrix.'}</Hint>
      {change.error ? <FlowError>{change.error}</FlowError> : null}
    </>}
  </FlowDialog>;
}
