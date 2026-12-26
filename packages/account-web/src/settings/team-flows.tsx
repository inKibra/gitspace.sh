// People & roles' dialogs and wizards: inviting a person (and resending or revoking an invitation), changing someone's
// account role (a promotion, and any Owner's change, takes the viewer's passkey), removing a person, allowing and
// removing an email domain, and creating and deleting project roles; and, on a person's page, revoking one thing they
// connected. Each checks what the page can know before sending, then shows the server's refusal as it gave it.
import { Button, InputCopy, Select, SelectContent, SelectItem, SelectTrigger } from '@gitspace/ui';
import { Fingerprint01 } from '@untitledui/icons';
import { useEffect, useState } from 'react';
import type { DeviceView } from '@gitspace/protocol';
import type { AllowedDomain, PersonView, ProjectRoleView, TeamInvite } from '@gitspace/protocol/rpc-contract';
import {
  ACCOUNT_PERMISSIONS, ACCOUNT_ROLE_ACTIONS, ACCOUNT_ROLES, PROJECT_PERMISSIONS, accountChangeNeedsStepUp, accountRoleName, allowedDomainRefusal, allowedEntryLabel, credentialRevokeNeedsStepUp, inviteEmailRefusal, whyAccount, whyMembers,
  type AccountRole, type PersonCredentialKind,
} from '@gitspace/protocol/teams';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import { signTeamInvitation, type SignedTeamInvitation } from '../browser-enrollment.js';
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
export function useConfirmedChange(action: StepUpAction | null, send: (proof: string | null) => Promise<string | null>) {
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
    // Someone with no passkey confirms with their recovery key, in the prompt.
    ready: action === null || (challenge !== null && (challenge.passkeyAvailable || !challenge.required)),
    confirm: () => { if (action === null) void run(async () => null); else if (challenge) void run(() => challenge.withPasskey()); },
    prompt: action && challenge?.required ? <StepUpPrompt stepUp={challenge} recoveryOnly onProof={(proof) => run(async () => proof)} /> : null,
  };
}

/** The active bots someone sponsors, the Owners and Admins who may take them (the viewer first), and where each goes
 * (`plan`): an heir's principal id, or `block`. */
interface BotHandOverState {
  heirs: readonly PersonView[];
  sponsored: readonly PersonView[];
  plan: Readonly<Record<string, string>>;
  setPlan(plan: Readonly<Record<string, string>>): void;
  viewerId: string;
}
function useBotHandOver(person: PersonView, people: readonly PersonView[], viewerId: string): BotHandOverState {
  const heirs = people.filter((entry) => entry.kind === 'person' && entry.status === 'active' && entry.accountRole !== 'member' && entry.principalId !== person.principalId)
    .toSorted((left, right) => Number(right.principalId === viewerId) - Number(left.principalId === viewerId));
  const [sponsored] = useState(() => people.filter((entry) => entry.kind === 'bot' && entry.status === 'active' && entry.bot?.sponsor?.principalId === person.principalId));
  const [plan, setPlan] = useState<Readonly<Record<string, string>>>(() => Object.fromEntries(sponsored.map((bot) => [bot.principalId, heirs[0]?.principalId ?? 'block'])));
  return { heirs, sponsored, plan, setPlan, viewerId };
}

/** Where each bot `first` sponsors goes: to an Owner or Admin, so it keeps working, or blocked. */
function BotHandOver({ first, handOver }: { first: string; handOver: BotHandOverState }) {
  const { heirs, sponsored, plan, setPlan, viewerId } = handOver;
  const one = sponsored.length === 1;
  return <div className="flex flex-col gap-2" data-bot-hand-over="">
    <Hint>{first} sponsors {sponsored.map(personName).join(', ')}. A bot’s sponsor must be an Admin or Owner: hand {one ? 'it' : 'each'} to one and it keeps working, or block it. A blocked bot’s sign-ins are kept and refused until an Admin or Owner takes it over; they expire 30 days after.</Hint>
    {sponsored.map((bot) => <div key={bot.principalId} className="flex flex-wrap items-center justify-between gap-3"><span className="text-body">{personName(bot)}</span>
      <Select value={plan[bot.principalId] ?? 'block'} onValueChange={(value) => { if (value) setPlan({ ...plan, [bot.principalId]: value }); }}><SelectTrigger aria-label={`New sponsor for ${personName(bot)}`} /><SelectContent>
        {heirs.map((heir, index) => <SelectItem key={heir.principalId} value={heir.principalId} index={index}>{`${personName(heir)}${heir.principalId === viewerId ? ' (you)' : ''} · ${accountRoleName(heir.accountRole)}`}</SelectItem>)}
        <SelectItem value="block" index={heirs.length}>Block it</SelectItem>
      </SelectContent></Select>
    </div>)}
  </div>;
}

/** What became of each bot in `handOver`, for the success line; empty when there were none. */
function handOverLine({ heirs, sponsored, plan }: BotHandOverState): string {
  return sponsored.map((bot) => {
    const heir = heirs.find((entry) => entry.principalId === plan[bot.principalId]);
    return heir ? ` ${personName(bot)} is now sponsored by ${personName(heir)}.` : ` ${personName(bot)} is blocked until an Admin or Owner takes it over.`;
  }).join('');
}

/** Changing someone's account role. A promotion says what they gain, a demotion what they lose; a promotion and any
 * Owner's change take the viewer's passkey. Someone made Member hands each bot they sponsor to an Owner or Admin, or
 * has it blocked. */
export function RoleChangeDialog({ person, to, people, viewerId, onClose, onChanged }: { person: PersonView; to: AccountRole; people: readonly PersonView[]; viewerId: string; onClose(): void; onChanged(): void }) {
  const from = person.accountRole;
  const name = personName(person);
  const first = firstName(person);
  const stepUp = accountChangeNeedsStepUp({ current: from, next: to });
  const promotion = ACCOUNT_ROLES.indexOf(to) < ACCOUNT_ROLES.indexOf(from);
  const handOver = useBotHandOver(person, people, viewerId);
  const losing = to === 'member' && handOver.sponsored.length > 0;
  const [changed, setChanged] = useState(false);
  const change = useConfirmedChange(stepUp ? { purpose: 'team.account-role.set', targets: [person.principalId, to] } : null, async (proof) => {
    const result = await (proof ? stepUpRpcClient(proof) : rpcClient).people.setAccountRole({ principalId: person.principalId, accountRole: to, ...(losing ? { handBotsTo: handOver.plan } : {}) });
    if (result.status === 'error') return refusalOf(result.error, 'Change team role');
    setChanged(true);
    onChanged();
    return null;
  });
  const gained = ACCOUNT_PERMISSIONS.rows.filter((row) => ACCOUNT_ROLE_ACTIONS[to].has(row.action) && !ACCOUNT_ROLE_ACTIONS[from].has(row.action)).map((row) => row.label);
  const lost = ACCOUNT_PERMISSIONS.rows.filter((row) => ACCOUNT_ROLE_ACTIONS[from].has(row.action) && !ACCOUNT_ROLE_ACTIONS[to].has(row.action)).map((row) => row.label);
  const label = promotion ? `Make ${first} ${accountRoleName(to)}` : `Change ${first} to ${accountRoleName(to)}`;
  return <FlowDialog id={promotion ? 'promote' : 'demote'} done={changed} onClose={onClose}
    title={changed ? `${first} is now ${accountRoleName(to)}` : `Change ${first} to ${accountRoleName(to)}`}
    description={changed ? undefined : promotion ? `${name} is ${accountRoleName(from)} now. ${accountRoleName(to)} is a team role: it decides team pages; inside a project, their project role still decides.` : `${name} is ${accountRoleName(from)} now.`}
    footer={changed ? done(onClose) : <>
      <Button variant="secondary" onClick={onClose} disabled={change.busy}>Cancel</Button>
      <Button variant="primary" leadingIcon={stepUp ? glyph(Fingerprint01) : undefined} loading={change.busy} disabled={change.busy || !change.ready} onClick={change.confirm}>{stepUp ? `${label} with passkey` : label}</Button>
    </>}>
    {changed ? <FlowSuccess title="Saved and recorded">{name}’s team role is {accountRoleName(to)} (was {accountRoleName(from)}).{losing ? handOverLine(handOver) : ''}</FlowSuccess> : <>
      {promotion
        ? <Facts title={`What ${first} gains`} items={[...gained, ...(to === 'owner' ? ['Lead in every project, including ones made later'] : []), ...(to === 'admin' ? ['Sees only projects they’re a member of; joins others with Join project, which is recorded'] : [])]} />
        : <Facts title={`What ${first} loses`} items={[...lost, ...(from === 'owner' ? ['Lead in every project: they keep only their own memberships'] : [])]} />}
      {losing ? <BotHandOver first={first} handOver={handOver} /> : null}
      {stepUp ? <Hint>{label} needs your passkey.</Hint> : null}
      {change.prompt}
      {change.error ? <FlowError>{change.error}</FlowError> : null}
    </>}
  </FlowDialog>;
}

/** Removing a person: what ends, where each bot they sponsor goes (when they sponsor any), then their first name typed
 * to confirm; removing an Owner takes the viewer's passkey. */
export function RemovePersonFlow({ person, people, viewerId, onClose, onChanged }: { person: PersonView; people: readonly PersonView[]; viewerId: string; onClose(): void; onChanged(): void }) {
  const name = personName(person);
  const first = firstName(person);
  const stepUp = accountChangeNeedsStepUp({ current: person.accountRole, next: 'removed' });
  const handOver = useBotHandOver(person, people, viewerId);
  const steps = handOver.sponsored.length ? ['What happens', 'Bots', 'Confirm'] : ['What happens', 'Confirm'];
  const confirming = steps.length - 1;
  const [step, setStep] = useState(0);
  const [typed, setTyped] = useState('');
  const [line, setLine] = useState<string | null>(null);
  const change = useConfirmedChange(stepUp ? { purpose: 'team.person.remove', targets: [person.principalId] } : null, async (proof) => {
    const result = await (proof ? stepUpRpcClient(proof) : rpcClient).people.remove({ principalId: person.principalId, ...(handOver.sponsored.length ? { handBotsTo: handOver.plan } : {}) });
    if (result.status === 'error') return refusalOf(result.error, 'Remove person');
    setLine(`${result.value.revokedDevices} ${result.value.revokedDevices === 1 ? 'device' : 'devices'} and ${result.value.revokedPasskeys} ${result.value.revokedPasskeys === 1 ? 'passkey' : 'passkeys'} revoked. History keeps ${first}’s name.${handOverLine(handOver)}`);
    onChanged();
    return null;
  });
  const next = () => {
    if (step < confirming) { setStep(step + 1); return; }
    if (typed.trim().toLowerCase() !== first.toLowerCase()) { change.setError(`Type ${first} to confirm.`); return; }
    change.confirm();
  };
  return <FlowDialog id="remove-person" steps={steps} step={step} done={line !== null} onClose={onClose}
    title={line ? `${name} removed` : `Remove ${name}`}
    description={line ? undefined : 'Their user in this team ends. If they’re in other teams, those users are untouched.'}
    footer={line ? done(onClose) : <>
      {step > 0 ? <Button variant="ghost" onClick={() => { change.setError(null); setStep(step - 1); }} disabled={change.busy}>Back</Button> : <Button variant="secondary" onClick={onClose}>Cancel</Button>}
      <Button variant="primary" onClick={next} loading={change.busy} disabled={change.busy || (step === confirming && !change.ready)}>{step < confirming ? 'Next' : stepUp ? `Remove ${first} with passkey` : `Remove ${first}`}</Button>
    </>}>
    {line ? <FlowSuccess title="Removed and recorded">{line}</FlowSuccess> : null}
    {!line && step === 0 ? <Facts title="What happens" items={[
      `Every device and passkey of ${first}’s is revoked: they’re signed out everywhere at once.`,
      `${first}’s pending invitations are cancelled.`,
      `${first}’s row stays, so prompts, comments, approvals, commits and the audit log keep their name.`,
    ]} /> : null}
    {!line && step > 0 && step < confirming ? <BotHandOver first={first} handOver={handOver} /> : null}
    {!line && step === confirming ? <>
      <Field label={`Type ${first} to confirm`} value={typed} onChange={(value) => { setTyped(value); change.setError(null); }} placeholder={first} onEnter={next} />
      {stepUp ? <Hint>Removing an Owner needs your passkey.</Hint> : null}
      {change.prompt}
    </> : null}
    {!line && change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}

/** Allow an email domain, or one address: checked against the shared rules first, then sent. */
export function AllowDomainDialog({ domains, onClose, onChanged }: { domains: readonly AllowedDomain[]; onClose(): void; onChanged(): void }) {
  const [draft, setDraft] = useState('');
  const [added, setAdded] = useState<string | null>(null);
  const change = useConfirmedChange(null, async () => {
    const domain = draft.trim().toLowerCase().replace(/^@/u, '');
    if (!domain) return 'Enter a domain, like studio.example.com, or one person’s address.';
    const refusal = allowedDomainRefusal(domain, domains.map((entry) => entry.domain));
    if (refusal) return refusal;
    const result = await rpcClient.team.domains.add({ domain });
    if (result.status === 'error') return refusalOf(result.error, 'Allow');
    setAdded(result.value.domain);
    onChanged();
    return null;
  });
  return <FlowDialog id="allow-domain" title={added ? `${allowedEntryLabel(added)} allowed` : 'Allow an email domain or address'} done={added !== null} onClose={onClose}
    description={added ? undefined : 'Invites accept only addresses at the allowed domains, and the single addresses allowed here. People already in keep their users whatever the list says.'}
    footer={added ? done(onClose) : <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="primary" loading={change.busy} disabled={change.busy} onClick={change.confirm}>Allow</Button></>}>
    {added ? <FlowSuccess title={`Invites may now go to ${allowedEntryLabel(added)}`}>Recorded in the audit log. Remove it here whenever invites there should stop.</FlowSuccess>
      : <Field label="Domain or address" placeholder="studio.example.com or name@gmail.com" value={draft} onChange={(value) => { setDraft(value); change.setError(null); }} error={change.error} onEnter={change.confirm} hint="Your company’s own domain, or one person’s address. A public email provider’s domain can’t be allowed; one address there can." />}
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
  return <FlowDialog id="remove-allowed-domain" title={removed ? `${allowedEntryLabel(domain)} removed` : `Stop allowing ${allowedEntryLabel(domain)}?`} done={removed} onClose={onClose}
    footer={removed ? done(onClose) : <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="primary" loading={change.busy} disabled={change.busy} onClick={change.confirm}>Stop allowing {allowedEntryLabel(domain)}</Button></>}>
    {removed ? <FlowSuccess title={`Invites to ${allowedEntryLabel(domain)} stopped`}>People already in keep their users.</FlowSuccess> : <>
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
    if (taken) return `${taken} is already ${ACCOUNT_ROLES.some((role) => accountRoleName(role) === taken) ? 'a team role: project roles and team roles never share names' : 'a project role'}. Pick another name.`;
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

/** A project an inviter sees, as Settings lists it. */
export interface InviteProject { id: string; name: string }
const INVITE_STEPS = ['Who', 'Team role', 'Projects', 'Review'] as const;
const PROJECT_ROWS = PROJECT_PERMISSIONS.flatMap((group) => group.rows);

/** What an account role may do on account pages, from the fixed role table. */
function accountRoleDetail(role: AccountRole): string {
  const labels = ACCOUNT_PERMISSIONS.rows.filter((row) => ACCOUNT_ROLE_ACTIONS[role].has(row.action)).map((row) => row.label);
  const pages = labels.length ? labels.join(' · ') : 'Reads team pages; changes none';
  return role === 'owner' ? `${pages} · Lead in every project` : pages;
}

/** Signs a team invitation link with this browser (`view`, its device) once `start` is set; `action` is the
 * `team.invite.create` step-up naming it. */
function useSignedInvitation(view: DeviceView | undefined, start: boolean) {
  const [signed, setSigned] = useState<SignedTeamInvitation | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!start || signed) return;
    let live = true;
    signTeamInvitation(new URL(window.location.origin), view).then((value) => { if (live) setSigned(value); }, (cause: unknown) => {
      if (live) setError(stepUpErrorMessage(cause, 'This browser could not sign the invitation link.'));
    });
    return () => { live = false; };
  }, [start]);
  const action: StepUpAction | null = signed ? { purpose: 'team.invite.create', targets: [signed.inviteId] } : null;
  return { signed, error, action };
}

/**
 * Invite people: an address checked against the allowed domains → an account role (only Owners invite Owners) → a
 * project role in each project the inviter manages → review, and the inviter's passkey. The link it answers lasts
 * 7 days and works once; the inviter sends it themself, as GitSpace sends no email.
 */
export function InviteFlow({ viewer, view, projects, onClose, onSent }: {
  viewer: { principalId: string; accountRole: AccountRole }; view: DeviceView | undefined; projects: readonly InviteProject[]; onClose(): void; onSent(): void;
}) {
  const [context, setContext] = useState<{ domains: readonly string[]; roles: readonly ProjectRoleView[]; manageable: readonly InviteProject[] } | null>(null);
  const [step, setStep] = useState(0);
  const [email, setEmail] = useState('');
  const [accountRole, setAccountRole] = useState<AccountRole>('member');
  const [picked, setPicked] = useState<Readonly<Record<string, string>>>({});
  const [sent, setSent] = useState<{ email: string; link: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void Promise.all([rpcClient.team.domains.list({}), rpcClient.projectRoles.list({}), rpcClient.people.get({ principalId: viewer.principalId })]).then(([domains, roles, self]) => {
      if (!live) return;
      if (domains.status === 'error') { setProblem(refusalOf(domains.error, 'Read allowed domains')); return; }
      if (roles.status === 'error') { setProblem(refusalOf(roles.error, 'Read project roles')); return; }
      if (self.status === 'error') { setProblem(refusalOf(self.error, 'Read your projects')); return; }
      const manageable = viewer.accountRole === 'owner' ? projects : projects.filter((project) => {
        const mine = roles.value.find((role) => role.roleId === self.value.projects.find((entry) => entry.projectId === project.id)?.roleId);
        const projectRole = mine ? { id: mine.roleId, name: mine.name, description: mine.description, fixed: mine.fixed, custom: mine.custom, allowed: new Set(PROJECT_ROWS.filter((row) => mine.allowed.includes(row.action)).map((row) => row.action)) } : null;
        return whyMembers({ accountRole: viewer.accountRole, projectRole }, project.name) === null;
      });
      setContext({ domains: domains.value.map((entry) => entry.domain), roles: roles.value, manageable });
    });
    return () => { live = false; };
  }, [viewer.principalId, viewer.accountRole, projects]);
  const signing = useSignedInvitation(view, step === 3);
  const address = email.trim().toLowerCase();
  const invited = accountRole === 'owner' ? [] : Object.entries(picked).map(([projectId, roleId]) => ({ projectId, roleId }));
  const change = useConfirmedChange(signing.action, async (proof) => {
    if (!signing.signed) return 'The invitation link isn’t signed yet.';
    const result = await (proof ? stepUpRpcClient(proof) : rpcClient).invites.create({ email: address, accountRole, projects: invited, invite: signing.signed.token });
    if (result.status === 'error') return refusalOf(result.error, 'Invite person');
    setSent({ email: result.value.invite.email, link: result.value.link });
    onSent();
    return null;
  });
  const ownerReason = whyAccount(viewer.accountRole, 'account.owners');
  const next = () => {
    change.setError(null);
    if (step === 0) {
      const refusal = !address ? 'Enter their email address.' : inviteEmailRefusal(address, context?.domains ?? []);
      if (refusal) { change.setError(refusal); return; }
    }
    if (step === 3) { change.confirm(); return; }
    setStep(step + 1);
  };
  const hidden = projects.filter((project) => !context?.manageable.includes(project));
  const projectLine = accountRole === 'owner' ? 'Lead in every project, including ones made later'
    : invited.length ? invited.map((entry) => `${context?.roles.find((role) => role.roleId === entry.roleId)?.name ?? entry.roleId} in ${projects.find((project) => project.id === entry.projectId)?.name ?? entry.projectId}`).join(' · ')
    : 'None: they see no project until someone adds them to one';
  const error = change.error ?? signing.error ?? problem;
  return <FlowDialog id="invite" steps={INVITE_STEPS} step={step} done={sent !== null} onClose={onClose}
    title={sent ? `${sent.email} is invited` : 'Invite people'}
    description={sent ? undefined : 'They join as their own user, with their own passkey. Invitations go only to addresses at the allowed email domains.'}
    footer={sent ? done(onClose) : <>
      {step > 0 ? <Button variant="ghost" onClick={() => { change.setError(null); setStep(step - 1); }} disabled={change.busy}>Back</Button> : <Button variant="secondary" onClick={onClose}>Cancel</Button>}
      <Button variant="primary" leadingIcon={step === 3 ? glyph(Fingerprint01) : undefined} loading={change.busy} disabled={change.busy || context === null || (step === 3 && (!signing.signed || !change.ready))} onClick={next}>{step === 3 ? 'Create invite link with passkey' : 'Next'}</Button>
    </>}>
    {sent ? <>
      <FlowSuccess title="The invite link is ready">GitSpace doesn’t email it: send it to {sent.email} yourself. It works once, for 7 days. Resend or revoke it under Invites.</FlowSuccess>
      <InputCopy label="Invite link" value={sent.link} />
    </> : null}
    {!sent && step === 0 ? <Field label="Email address" placeholder={`name@${context?.domains.find((entry) => !entry.includes('@')) ?? 'studio.example.com'}`} value={email} onChange={(value) => { setEmail(value); change.setError(null); }} onEnter={next}
      hint={context === null ? 'Loading the allowed email domains…' : context.domains.length ? `Allowed: ${context.domains.map(allowedEntryLabel).join(', ')}.` : 'No email domain or address is allowed yet: an Owner or Admin adds one under Invites first.'} /> : null}
    {!sent && step === 1 ? <div role="radiogroup" aria-label="Team role" className="flex flex-col gap-2">{ACCOUNT_ROLES.map((entry) => {
      const refused = entry === 'owner' && ownerReason ? `${ownerReason}: only Owners invite Owners` : null;
      return <button key={entry} type="button" role="radio" aria-checked={entry === accountRole} data-choice={entry} disabled={refused !== null} title={refused ?? undefined} onClick={() => setAccountRole(entry)}
        className={`flex min-w-0 flex-col items-start gap-0.5 rounded-xl px-3 py-2.5 text-left disabled:cursor-not-allowed disabled:opacity-55 ${entry === accountRole ? 'bg-[color-mix(in_oklab,#6B97FF_10%,transparent)] shadow-[inset_0_0_0_1.5px_#6B97FF]' : 'shadow-[inset_0_0_0_1px_var(--border)] hover:bg-hover'}`}>
        <span className="text-body font-medium text-foreground">{accountRoleName(entry)}</span>
        <span className="text-caption text-muted-foreground">{refused ?? accountRoleDetail(entry)}</span>
      </button>;
    })}</div> : null}
    {!sent && step === 2 ? (accountRole === 'owner' ? <Hint>Owners are Lead in every project, including ones made later.</Hint> : <div className="flex flex-col gap-2">
      <Hint>They see only the projects you give them a role in. Listed: the projects whose members you manage.</Hint>
      {context?.manageable.map((project) => <div key={project.id} data-project-pick={project.id} className="flex items-center justify-between gap-3 rounded-xl px-3 py-2 shadow-[inset_0_0_0_1px_var(--border)]">
        <span className="text-body font-medium text-foreground">{project.name}</span>
        <Select value={picked[project.id] ?? 'none'} onValueChange={(value) => { const map = { ...picked }; if (value === 'none') delete map[project.id]; else map[project.id] = value; setPicked(map); }}>
          <SelectTrigger aria-label={`Project role in ${project.name}`} />
          <SelectContent><SelectItem value="none" index={0}>Not a member</SelectItem>{context.roles.map((role, position) => <SelectItem key={role.roleId} value={role.roleId} index={position + 1}>{role.name}</SelectItem>)}</SelectContent>
        </Select>
      </div>)}
      {hidden.length ? <Hint>You don’t manage the members of {hidden.map((project) => project.name).join(', ')}: their Leads add people there.</Hint> : null}
    </div>) : null}
    {!sent && step === 3 ? <>
      <Facts title="The invitation" items={[`To ${address}`, `Team role: ${accountRoleName(accountRole)}`, `Projects: ${projectLine}`, 'The link works once and expires in 7 days', 'You send the link yourself: GitSpace doesn’t email it']} />
      <Hint>{signing.signed ? 'Creating the link needs your passkey.' : 'Signing the link with this browser…'}</Hint>
      {change.prompt}
    </> : null}
    {!sent && error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}

/** Resend a pending or expired invitation as a new link (the old one stops working), or revoke it. */
export function InviteActionDialog({ invite, action, view, onClose, onChanged }: { invite: TeamInvite; action: 'resend' | 'revoke'; view: DeviceView | undefined; onClose(): void; onChanged(): void }) {
  const signing = useSignedInvitation(view, action === 'resend');
  const [finished, setFinished] = useState<{ link: string | null } | null>(null);
  const change = useConfirmedChange(action === 'resend' ? signing.action : null, async (proof) => {
    if (action === 'revoke') {
      const result = await rpcClient.invites.revoke({ inviteId: invite.inviteId });
      if (result.status === 'error') return refusalOf(result.error, 'Revoke invitation');
      setFinished({ link: null });
    } else {
      if (!signing.signed) return 'The new link isn’t signed yet.';
      const result = await (proof ? stepUpRpcClient(proof) : rpcClient).invites.resend({ inviteId: invite.inviteId, invite: signing.signed.token });
      if (result.status === 'error') return refusalOf(result.error, 'Resend invitation');
      setFinished({ link: result.value.link });
    }
    onChanged();
    return null;
  });
  const error = change.error ?? signing.error;
  return <FlowDialog id={`invite-${action}`} done={finished !== null} onClose={onClose}
    title={finished ? (action === 'resend' ? 'New invite link ready' : 'Invitation revoked') : action === 'resend' ? `New link for ${invite.email}?` : `Revoke the invitation for ${invite.email}?`}
    footer={finished ? done(onClose) : <><Button variant="secondary" onClick={onClose}>Cancel</Button>
      <Button variant="primary" leadingIcon={action === 'resend' ? glyph(Fingerprint01) : undefined} loading={change.busy} disabled={change.busy || (action === 'resend' && (!signing.signed || !change.ready))} onClick={change.confirm}>{action === 'resend' ? 'Create new link with passkey' : 'Revoke invitation'}</Button></>}>
    {finished ? <>
      <FlowSuccess title={action === 'resend' ? `Send ${invite.email} the new link` : `${invite.email} can’t join with it`}>{action === 'resend' ? 'It works once, for 7 days; the old link no longer works. GitSpace doesn’t email it.' : 'Its link stopped working. Invite them again whenever you like.'}</FlowSuccess>
      {finished.link ? <InputCopy label="Invite link" value={finished.link} /> : null}
    </> : <>
      <Hint>{action === 'resend' ? 'A new link replaces the old one, which stops working, and the 7 days start again. It needs your passkey.' : 'The link stops working at once. Nothing else changes.'}</Hint>
      {change.prompt}
      {error ? <FlowError>{error}</FlowError> : null}
    </>}
  </FlowDialog>;
}

/** One thing a person connected, as their page lists it. */
export interface RevokeTarget { kind: PersonCredentialKind; id: string; label: string }
const REVOKE_NOUN: Readonly<Record<PersonCredentialKind, string>> = { device: 'device', passkey: 'passkey', 'mcp-client': 'MCP client', plugin: 'plugin sign-in' };

/** Revoking one thing `person` connected (`own`: the viewer's own): what ends, then the change; a device or passkey takes
 * the viewer's passkey. */
export function RevokeCredentialDialog({ person, target, own, onClose, onChanged }: { person: PersonView; target: RevokeTarget; own: boolean; onClose(): void; onChanged(): void }) {
  const first = firstName(person);
  const noun = REVOKE_NOUN[target.kind];
  const stepUp = credentialRevokeNeedsStepUp(target.kind);
  const [revoked, setRevoked] = useState(false);
  const change = useConfirmedChange(stepUp ? { purpose: 'team.credential.revoke', targets: [person.principalId, target.kind, target.id] } : null, async (proof) => {
    const result = await (proof ? stepUpRpcClient(proof) : rpcClient).people.revoke({ principalId: person.principalId, kind: target.kind, id: target.id });
    if (result.status === 'error') return refusalOf(result.error, `Revoke ${noun}`);
    setRevoked(true);
    onChanged();
    return null;
  });
  const ends: Readonly<Record<PersonCredentialKind, string>> = {
    device: `${target.label} is signed out at once: its next request is refused.`,
    passkey: `${target.label} can no longer sign in or confirm anything.`,
    'mcp-client': `${target.label} loses access at once: its token or sign-in stops working.`,
    plugin: `${target.label} is signed out: agents can’t use it until it is connected again.`,
  };
  const label = `Revoke ${noun}`;
  const recorded = own ? 'It’s recorded in the team audit and your notices.' : `${first} gets a notice naming you, and the team audit records it.`;
  return <FlowDialog id="revoke-credential" done={revoked} onClose={onClose}
    title={revoked ? `${target.label} revoked` : `Revoke ${own ? 'your' : `${first}’s`} ${noun}`}
    footer={revoked ? done(onClose) : <>
      <Button variant="secondary" onClick={onClose} disabled={change.busy}>Cancel</Button>
      <Button variant="primary" leadingIcon={stepUp ? glyph(Fingerprint01) : undefined} loading={change.busy} disabled={change.busy || !change.ready} onClick={change.confirm}>{stepUp ? `${label} with passkey` : label}</Button>
    </>}>
    {revoked ? <FlowSuccess title="Revoked and recorded">{recorded}</FlowSuccess> : <>
      <Facts title="What happens" items={[ends[target.kind], recorded]} />
      {stepUp ? <Hint>Revoking a {noun} needs your passkey.</Hint> : null}
      {change.prompt}
      {change.error ? <FlowError>{change.error}</FlowError> : null}
    </>}
  </FlowDialog>;
}
