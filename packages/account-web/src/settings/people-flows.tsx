// The dialogs of People & roles that add, change and remove people: inviting someone, the allowed email domains, a project
// role, a team role, removing someone, a sign-in link and a lost device, and bots. Each says what stops before it does,
// takes the viewer's passkey where the server asks for one, and shows its refusal. A link it makes is shown once.
import { Button, Switch } from '@gitspace/ui';
import { useEffect, useState } from 'react';
import type { AutomationView } from '@gitspace/protocol/automations-contract';
import { botHandleRefusal, botRoleRefusal, handleFor, sponsorRefusal } from '@gitspace/protocol/bots';
import { GitHubLoginSchema } from '@gitspace/protocol/github';
import type { CutOff } from '@gitspace/protocol/people-contract';
import type { PersonConnections, PersonView, ProjectRoleView, SignInLinkWait, TeamInvite } from '@gitspace/protocol/rpc-contract';
import { ACCOUNT_ROLES, PUBLIC_EMAIL_DOMAINS, accountChangeNeedsStepUp, accountRoleName, allowedDomainRefusal, allowedEntryLabel, isAccountRole, procedureStepUp, whyAccount, whyChangeMemberRole, type AccountRole } from '@gitspace/protocol/teams';
import { signSignInLink, signTeamInvitation, type SignedTeamInvitation } from '../browser-enrollment.js';
import { rpcClient } from '../rpc-client.js';
import { stepUpErrorMessage } from '../StepUpPrompt.js';
import { useAccountDirectorySnapshot } from '../SynchronizationProvider.js';
import { momentText, valueOf } from './page-parts.js';
import { activePeople, askTeam, isManager, leadsAlone, managesMembers, memberIn, ownersText, projectName, roleView, useSceneChange, whyInProject, type PeopleScene } from './people-scene.js';
import { AutomationReview, Choose, DialogRows, HeirRows, LinkShown, PickField, ProjectRoles, Tick, choiceOf, runsTheSame, useChromesOf, useHeirs } from './people-parts.js';
import { inviteSays, joined, plural, projectRole, roleDoes, teamGains, withArticle } from './people-words.js';
import { LastPasskey, PasskeyDialog, firstName, personName, type InviteProject } from './team-flows.js';
import { ActionDialog, Callout, Facts, Field, FlowDialog, FlowError, Hint, Row, Rows, TypedName } from './team-kit.js';

interface DialogProps { scene: PeopleScene; onClose(): void }

/** A link this browser signs once the dialog opens; null until then. */
function useSignedLink(scene: PeopleScene, sign: typeof signTeamInvitation): { signed: SignedTeamInvitation | null; error: string | null } {
  const [signed, setSigned] = useState<SignedTeamInvitation | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    sign(new URL(window.location.origin), scene.view).then((value) => { if (live) setSigned(value); }, (cause: unknown) => { if (live) setError(stepUpErrorMessage(cause, 'This browser could not sign the link.')); });
    return () => { live = false; };
  }, []);
  return { signed, error };
}

// ── Invites ──

const WHOLE_ADDRESS = /^[^\s@]+@([^\s@]+\.[^\s@]+)$/u;
/** Why an address can't be invited, with what allowing it would add to the list (`entry`). */
function addressRefusal(scene: PeopleScene, address: string, allowed: readonly string[]): { text: string; entry: string | null } | null {
  const domain = WHOLE_ADDRESS.exec(address)?.[1];
  if (domain === undefined) return { text: 'Type their whole email address.', entry: null };
  if (activePeople(scene).some(({ email }) => email?.toLowerCase() === address)) return { text: 'They are on the team already.', entry: null };
  if (scene.data.invites.some((invite) => invite.email === address && (invite.status === 'pending' || invite.status === 'expired'))) return { text: 'They have an invite already. Make a new link from their row.', entry: null };
  if (allowed.includes(address) || allowed.includes(domain)) return null;
  return PUBLIC_EMAIL_DOMAINS.includes(domain) ? { text: `Anyone can get an @${domain} address, so an Owner or Admin allows each one by itself.`, entry: address } : { text: `@${domain} isn’t allowed yet. An Owner or Admin can allow it.`, entry: domain };
}

export function InviteDialog({ scene, email: first, onClose }: DialogProps & { email: string }) {
  const [email, setEmail] = useState(first);
  const [accountRole, setAccountRole] = useState<AccountRole>('member');
  const [picked, setPicked] = useState<Readonly<Record<string, string>>>({});
  const [refusal, setRefusal] = useState<{ text: string; entry: string | null } | null>(null);
  // Allowed from here, before the page has read the list again.
  const [justAllowed, setJustAllowed] = useState<readonly string[]>([]);
  const [link, setLink] = useState<string | null>(null);
  const signing = useSignedLink(scene, signTeamInvitation);
  const allowed = [...new Set([...scene.data.domains.map(({ domain }) => domain), ...justAllowed])];
  const address = email.trim().toLowerCase();
  const { viewer, data: { roles } } = scene;
  const managed = scene.projects.filter(({ id, name }) => managesMembers(scene, id) && whyChangeMemberRole({ actor: viewer.accountRole, target: accountRole, targetName: name }) === null);
  const places = accountRole === 'owner' ? [] : managed.flatMap((project) => { const role = roles.find(({ roleId }) => roleId === picked[project.id]); return role ? [{ projectId: project.id, project: project.name, role }] : []; });
  // A workspace they hold once they join: in a project where their role can work in one.
  const directory = useAccountDirectorySnapshot().value, [workspaceId, setWorkspaceId] = useState('');
  const giveable = (directory?.workspaces ?? []).filter(({ projectId, lifecycle }) => lifecycle === 'active' && places.some((place) => place.projectId === projectId && place.role.allowed.includes('workspace.claim')))
    .toSorted((left, right) => left.name.localeCompare(right.name));
  const given = giveable.find(({ id }) => id === workspaceId);
  const change = useSceneChange(scene, {
    action: signing.signed ? { purpose: 'team.invite.create', targets: [signing.signed.inviteId] } : null, operation: `Invite ${address}`,
    call: (client) => client.invites.create({ email: address, accountRole, projects: places.map(({ projectId, role }) => ({ projectId, roleId: role.roleId })), ...(given ? { workspace: { projectId: given.projectId, workspaceId: given.id } } : {}), invite: signing.signed?.token }),
    done: (sent) => { setLink(sent.link); return { text: `${sent.invite.email} is invited.` }; },
  });
  const allow = async (entry: string) => {
    const no = await scene.run('allow', `Allow ${allowedEntryLabel(entry)}`, () => rpcClient.team.domains.add({ domain: entry }), () => ({ text: `${allowedEntryLabel(entry)} can be invited.` }));
    if (no === null) { setJustAllowed((now) => [...now, entry]); setRefusal(null); }
    else setRefusal({ text: no, entry });
  };
  if (link !== null) return <LinkShown id="invite-link" title={`${address} is invited`} link={link} hint="It works once, for 7 days, and isn’t shown again. If it gets lost, make a new one from their row." onClose={onClose} />;
  const was = scene.data.people.find((person) => person.status === 'removed' && person.email?.toLowerCase() === address);
  const entry = refusal?.entry ?? null;
  const owners = whyAccount(viewer.accountRole, 'account.owners');
  return <PasskeyDialog id="invite" title="Invite someone" label="Create invite" passkey change={change} ready={signing.signed !== null} onClose={onClose}
    check={() => { const no = addressRefusal(scene, address, allowed); setRefusal(no); return no === null; }}>
    <Field label="Email" placeholder="ines@crumbco.example" value={email} error={refusal?.text} onChange={(value) => { setEmail(value); setRefusal(null); }}
      hint={was ? `${personName(was)} was on the team before. What was stored for them comes back when they join.` : allowed.length ? `Allowed: ${joined(allowed.map(allowedEntryLabel))}.` : 'No email domain is allowed yet.'} />
    {entry ? <div><Button variant="tertiary" size="compact" disabled={scene.busy('allow')} loading={scene.busy('allow')} onClick={() => void allow(entry)}>Allow {allowedEntryLabel(entry)}</Button></div> : null}
    <PickField label="Team role" value={accountRole} onChange={(value) => { if (isAccountRole(value)) setAccountRole(value); }} options={ACCOUNT_ROLES.map((role) => ({ id: role, label: accountRoleName(role), disabled: role === 'owner' ? owners : null }))} />
    {accountRole === 'owner' ? null : <ProjectRoles projects={managed} roles={roles} picked={picked} onPick={setPicked} />}
    {giveable.length ? <PickField label="A workspace to begin with" value={given?.id ?? 'none'} onChange={(value) => setWorkspaceId(value === 'none' ? '' : value)}
      options={[{ id: 'none', label: 'None' }, ...giveable.map(({ id, name, projectId }) => ({ id, label: places.length > 1 ? `${name}, in ${projectName(scene, projectId)}` : name }))]} /> : null}
    <Callout title="What they will be able to do"><span>{inviteSays(accountRole, places)}</span></Callout>
    {signing.error ? <FlowError>{signing.error}</FlowError> : null}
  </PasskeyDialog>;
}

export function NewLinkDialog({ scene, invite, onClose }: DialogProps & { invite: TeamInvite }) {
  const signing = useSignedLink(scene, signTeamInvitation);
  const [link, setLink] = useState<string | null>(null);
  const change = useSceneChange(scene, {
    action: signing.signed ? { purpose: 'team.invite.create', targets: [signing.signed.inviteId] } : null, operation: `Make a new link for ${invite.email}`,
    call: (client) => client.invites.resend({ inviteId: invite.inviteId, invite: signing.signed?.token }),
    done: (sent) => { setLink(sent.link); return { text: `${invite.email} has a new link.` }; },
  });
  if (link !== null) return <LinkShown id="invite-link" title={`A new link for ${invite.email}`} link={link} hint="It works once, for 7 days, and isn’t shown again." onClose={onClose} />;
  return <PasskeyDialog id="new-link" title={`Make a new link for ${invite.email}?`} label="Make link" passkey change={change} ready={signing.signed !== null} onClose={onClose}>
    <p className="text-body text-foreground">The old link stops working. The new one works for 7 days.</p>
    {signing.error ? <FlowError>{signing.error}</FlowError> : null}
  </PasskeyDialog>;
}

export function CancelInviteDialog({ scene, invite, onClose }: DialogProps & { invite: TeamInvite }) {
  return <ActionDialog id="cancel-invite" title={`Cancel the invite for ${invite.email}?`} label="Cancel invite" close="Keep it" onClose={onClose}
    act={() => scene.run(invite.inviteId, 'Cancel the invite', () => rpcClient.invites.revoke({ inviteId: invite.inviteId }), () => { onClose(); return { text: `The invite for ${invite.email} is cancelled.` }; })}>
    <p className="text-body text-foreground">Their link stops working. You can invite them again.</p>
  </ActionDialog>;
}

export function DomainsDialog({ scene, onClose }: DialogProps) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const domains = scene.data.domains.map(({ domain }) => domain);
  const busy = scene.busy('domains');
  const add = async () => {
    const entry = draft.trim().toLowerCase().replace(/^@/u, '');
    const refusal = entry ? allowedDomainRefusal(entry, domains) : 'Type a domain such as crumbco.example, or a whole address.';
    setError(refusal ?? await scene.run('domains', 'Allow it', () => rpcClient.team.domains.add({ domain: entry }), () => { setDraft(''); return { text: `${allowedEntryLabel(entry)} can be invited.` }; }));
  };
  const remove = async (domain: string) => setError(await scene.run('domains', `Stop allowing ${allowedEntryLabel(domain)}`, () => rpcClient.team.domains.remove({ domain }), ({ revokedInvites }) => ({ text: `${allowedEntryLabel(domain)} can’t be invited any more${revokedInvites ? `, and ${plural(revokedInvites, 'invite')} stopped working` : ''}.` })));
  return <FlowDialog id="domains" title="Who can be invited" description="An invite only goes to an address you allow here." onClose={onClose} footer={<>
    <Button variant="ghost" onClick={onClose}>Done</Button>
    <Button variant="primary" loading={busy} disabled={busy} onClick={() => void add()}>Allow</Button>
  </>}>
    {domains.length ? <Rows label="Allowed">{domains.map((domain, index) => <Row key={domain} index={index} title={allowedEntryLabel(domain)} description={domain.includes('@') ? 'This one address' : 'Everyone with this email domain'}>
      <Button variant="tertiary" size="compact" aria-label={`Remove ${allowedEntryLabel(domain)}`} disabled={busy} onClick={() => void remove(domain)}>Remove</Button>
    </Row>)}</Rows> : <Hint>Nobody can be invited yet.</Hint>}
    <Field label="Allow a domain or one address" placeholder="crumbco.example" value={draft} error={error} onChange={(value) => { setDraft(value); setError(null); }} onEnter={() => void add()}
      hint="People already on the team stay when you remove one. Invites waiting for it stop working." />
  </FlowDialog>;
}

// ── In a project ──

export function AddMemberDialog({ scene, projectId: first, onClose }: DialogProps & { projectId: string | null }) {
  const led = scene.projects.filter(({ id }) => managesMembers(scene, id));
  const [projectId, setProjectId] = useState(first ?? (led.length === 1 ? led[0]?.id ?? '' : ''));
  const [who, setWho] = useState('');
  const [roleId, setRoleId] = useState('contributor');
  const project = projectName(scene, projectId);
  const free = projectId ? activePeople(scene).filter((person) => person.accountRole !== 'owner' && memberIn(scene, person.principalId, projectId) === undefined && whyChangeMemberRole({ actor: scene.viewer.accountRole, target: person.accountRole, targetName: personName(person) }) === null) : [];
  const person = free.find(({ principalId }) => principalId === who);
  const role = roleView(scene, roleId);
  return <ActionDialog id="add-member" title={led.length > 1 || !projectId ? 'Add someone to a project' : `Add someone to ${project}`} label="Add" ready={person !== undefined && role !== undefined} onClose={onClose}
    act={async () => person === undefined || role === undefined ? null : scene.run(`${projectId}|${person.principalId}`, `Add ${personName(person)} to ${project}`, () => rpcClient.projects.members.add({ projectId, principalId: person.principalId, roleId }), () => {
      onClose();
      return { text: `${firstName(person)} is ${withArticle(role.name)} in ${project}.`, undo: async () => { await valueOf(rpcClient.projects.members.remove({ projectId, principalId: person.principalId })); scene.reload(); } };
    })}>
    {led.length > 1 ? <PickField label="Project" value={projectId} onChange={(id) => { setProjectId(id); setWho(''); }} options={led.map(({ id, name }) => ({ id, label: name }))} /> : null}
    {free.length ? <>
      <PickField label="Who" value={who} onChange={setWho} options={free.map((entry) => choiceOf(scene, entry))} />
      <PickField label="Role" value={roleId} onChange={setRoleId} options={scene.data.roles.map((entry) => ({ id: entry.roleId, label: entry.name }))} />
      {role ? <Callout title={role.name}><span>In {project} they can {roleDoes(role, person !== undefined && isManager(person.accountRole))}.</span></Callout> : null}
    </> : projectId ? <p className="text-body text-foreground">Everyone on the team is in it already.</p> : null}
    {isManager(scene.viewer.accountRole) ? null : <Hint>Not on the team yet? Ask {askTeam(scene)} to invite them.</Hint>}
  </ActionDialog>;
}

type Settling = 'pause' | 'mine' | 'off';
const SETTLING: readonly { id: Settling; label: string }[] = [{ id: 'pause', label: 'Pause it for now' }, { id: 'mine', label: 'Review and keep…' }, { id: 'off', label: 'Turn it off' }];
/** Takes someone out of a project (`roleId` null), or gives a project's only Lead another role. Taken out, the automations
 * they turned on there pause; the viewer may keep one in their own name once they read what it runs, or turn it off. */
export function OffProjectDialog({ scene, person, projectId, roleId, onClose }: DialogProps & { person: PersonView; projectId: string; roleId: string | null }) {
  const name = firstName(person);
  const project = projectName(scene, projectId);
  const role = roleId === null ? undefined : roleView(scene, roleId);
  const out = role === undefined;
  const decides = whyInProject(scene, projectId, 'automations.enable') === null;
  const [automations, setAutomations] = useState<readonly AutomationView[] | null>(out ? null : []);
  const [choices, setChoices] = useState<Readonly<Record<string, Settling>>>({});
  const [read, setRead] = useState<ReadonlySet<string>>(() => new Set());
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => {
    if (!out) return;
    let live = true;
    void rpcClient.automations.list({ projectId }).then((answer) => { if (live) setAutomations(answer.status === 'ok' ? answer.value.automations.filter((automation) => automation.enabled && automation.enabledBy?.principalId === person.principalId) : []); });
    return () => { live = false; };
  }, []);
  const theirs = automations ?? [];
  const choice = (automation: AutomationView): Settling => choices[automation.id] ?? 'pause';
  /** Decides those not left paused, each only while it still runs what was shown; answers the names of the others. */
  const settle = async (): Promise<string[]> => {
    const asked = theirs.filter((automation) => choice(automation) !== 'pause');
    if (!asked.length) return [];
    const now = await rpcClient.automations.list({ projectId });
    const undecided: string[] = [];
    for (const automation of asked) {
      const paused = now.status === 'ok' ? now.value.automations.find(({ id }) => id === automation.id) : undefined;
      const settled = paused?.pausedFor?.principalId === person.principalId && runsTheSame(paused, automation)
        ? await rpcClient.automations.settlePaused({ projectId, automationId: automation.id, revision: paused.revision, keep: choice(automation) === 'mine' }) : null;
      if (settled?.status !== 'ok') undecided.push(automation.name);
    }
    return undecided;
  };
  const change = useSceneChange<readonly string[]>(scene, {
    action: null, operation: out ? `Take ${name} out of ${project}` : `Change ${name}’s role`,
    call: async () => {
      const answer = role ? await rpcClient.projects.members.setRole({ projectId, principalId: person.principalId, roleId: role.roleId }) : await rpcClient.projects.members.remove({ projectId, principalId: person.principalId });
      return answer.status === 'error' ? answer : { status: 'ok', value: role ? [] : await settle() };
    },
    done: (undecided) => {
      onClose();
      if (role) return { text: `${name} is ${withArticle(role.name)} in ${project}.` };
      return { text: `${name} is out of ${project}.${undecided.length ? ` ${joined(undecided)} still ${undecided.length === 1 ? 'waits' : 'wait'} for someone to decide ${undecided.length === 1 ? 'it' : 'them'}, on this page.` : ''}` };
    },
  });
  const spaces = out ? scene.driven(person.principalId).filter((workspace) => workspace.projectId === projectId) : [];
  const alone = leadsAlone(scene, person.principalId, projectId);
  const label = role ? `Make ${name} ${withArticle(role.name)}` : `Take ${name} out`;
  return <PasskeyDialog id="off-project" wide={theirs.length > 0} title={role ? `${label} in ${project}?` : `${label} of ${project}?`} label={label} change={change} ready={automations !== null} onClose={onClose}
    check={() => {
      const unread = theirs.find((automation) => choice(automation) === 'mine' && !read.has(automation.id));
      setRefusal(unread ? `Read what ${unread.name} runs and tick it, or leave it paused.` : null);
      return unread === undefined;
    }}>
    {alone ? <Callout warn title={`${project} will have no Lead.`}><span>Until you choose one, only {ownersText(scene)} can run it.</span></Callout> : null}
    {spaces.length ? <Facts title="Nobody will be driving these. Anyone in the project can take them" items={spaces.map((workspace) => workspace.name)} /> : null}
    {automations === null ? <Hint>Looking for automations {name} turned on…</Hint> : null}
    {theirs.length && !decides ? <Facts title={`These pause when ${name} is out`} items={theirs.map((automation) => automation.name)} /> : null}
    {theirs.length && decides ? <>
      <DialogRows title={`Automations ${name} turned on here`}>{theirs.map((automation, index) => <Row key={automation.id} index={index} title={automation.name} description={choice(automation) === 'pause' ? `Paused when ${name} is out, until someone decides it.` : null}>
        <Choose label={`What happens to ${automation.name}`} value={choice(automation)} options={SETTLING} onChange={(value) => { const picked = SETTLING.find(({ id }) => id === value); if (picked) setChoices({ ...choices, [automation.id]: picked.id }); setRefusal(null); }} />
      </Row>)}</DialogRows>
      {theirs.filter((automation) => choice(automation) === 'mine').map((automation) => <div key={automation.id} className="flex flex-col gap-2">
        <AutomationReview automation={automation} project={project} />
        <Tick checked={read.has(automation.id)} onChange={(on) => { const next = new Set(read); if (on) next.add(automation.id); else next.delete(automation.id); setRead(next); setRefusal(null); }}>I read what {automation.name} runs. Run it in my name</Tick>
      </div>)}
    </> : null}
    {refusal ? <FlowError>{refusal}</FlowError> : null}
    {out ? <Hint>What they did stays, under their name. They keep their other projects.</Hint> : null}
  </PasskeyDialog>;
}

// ── On the team ──

export function TeamRoleDialog({ scene, person, to, onClose }: DialogProps & { person: PersonView; to: AccountRole }) {
  const from = person.accountRole;
  const name = firstName(person);
  const heirs = useHeirs(scene, person);
  const loses = to === 'member' && heirs.bots.length > 0;
  const input = { principalId: person.principalId, accountRole: to, ...(loses ? { handBotsTo: heirs.plan } : {}) };
  const change = useSceneChange(scene, {
    action: accountChangeNeedsStepUp({ current: from, next: to }) ? procedureStepUp('people.setAccountRole', input)?.action ?? null : null, operation: `Change ${name}’s team role`,
    call: (client) => client.people.setAccountRole(input),
    done: () => { onClose(); return { text: `${name} is ${withArticle(accountRoleName(to))}.` }; },
  });
  const label = `Make ${name} ${withArticle(accountRoleName(to))}`;
  const gains = teamGains(from, to);
  const losses = teamGains(to, from);
  return <PasskeyDialog id="team-role" title={`${label}?`} label={label} change={change} onClose={onClose}>
    <p className="text-body text-foreground"><strong className="font-medium">{accountRoleName(from)}</strong> → <strong className="font-medium">{accountRoleName(to)}</strong></p>
    {gains.length ? <Facts title="Can now" items={gains} /> : null}
    {losses.length ? <Facts title="Can’t any more" items={losses} /> : null}
    {from === 'owner' ? <Hint>Their role in each project counts again.</Hint> : to === 'owner' ? <Hint>An Owner is also Lead in every project.</Hint> : null}
    {loses ? <HeirRows scene={scene} heirs={heirs} /> : null}
  </PasskeyDialog>;
}

/** Removes someone: the door shuts at once, and what they leave is sorted out after (`people-left.tsx`). */
export function RemovePersonDialog({ scene, person, onClose }: DialogProps & { person: PersonView }) {
  const name = firstName(person);
  const heirs = useHeirs(scene, person);
  const [stopAgents, setStopAgents] = useState(true);
  const [login, setLogin] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const spaces = scene.driven(person.principalId);
  // Only an account they signed in with says for sure who they are on GitHub.
  const proven = person.github?.login ?? person.provenGithub;
  const asksLogin = proven === undefined && (scene.data.join?.organizations.some(({ on }) => on) ?? false);
  const githubLogin = login.trim().replace(/^@/u, '');
  const input = { principalId: person.principalId, stopAgents, ...(heirs.bots.length ? { handBotsTo: heirs.plan } : {}), ...(asksLogin && githubLogin ? { githubLogin } : {}) };
  const change = useSceneChange(scene, {
    action: accountChangeNeedsStepUp({ current: person.accountRole, next: 'removed' }) ? procedureStepUp('people.remove', input)?.action ?? null : null, operation: `Remove ${name}`,
    call: (client) => client.people.remove(input),
    done: () => { onClose(); scene.openItem(`left-${person.principalId}`); return { text: `${name} is off the team.` }; },
  });
  const alone = scene.projects.filter(({ id }) => leadsAlone(scene, person.principalId, id)).map((project) => project.name);
  return <PasskeyDialog id="remove-person" title={`Remove ${name} now?`} label={`Remove ${name}`} change={change} ready={typed.trim() === name} onClose={onClose}
    check={() => { const wrong = asksLogin && githubLogin !== '' && !GitHubLoginSchema.safeParse(githubLogin).success; setLoginError(wrong ? 'A GitHub login has letters, digits and hyphens, at most 39.' : null); return !wrong; }}>
    <p className="text-body text-foreground"><strong className="font-medium">{personName(person)}</strong><span className="block text-caption text-muted-foreground">{[person.email, accountRoleName(person.accountRole)].filter(Boolean).join(' · ')}</span></p>
    {alone.length ? <Callout warn title={`${joined(alone)} will have no Lead.`}><span>{name} is the only Lead now. You can choose another next.</span></Callout> : null}
    <Facts title="Stops at once" items={[
      `${name} is signed out of every browser, passkey and app`,
      ...(proven === undefined ? [] : [`${name} can’t join with GitHub again as ${proven}. An invite still works`]),
      `Automations ${name} turned on are paused`, `${name}’s plugins are signed out, and ${name}’s Chromes unpaired`, `Links ${name} shared stop working`,
      `${name}’s own AI accounts stop paying`, `${name}’s GitHub sign-in is deleted`,
      ...(spaces.length ? [`${plural(spaces.length, 'workspace')} ${spaces.length === 1 ? 'is' : 'are'} free for others to take`] : []),
    ]} />
    <HeirRows scene={scene} heirs={heirs} />
    {spaces.length ? <div className="flex flex-col gap-1"><Switch label={`Stop what ${name}’s agents are doing`} checked={stopAgents} onToggle={() => setStopAgents((now) => !now)} /><Hint>In {joined(spaces.map((workspace) => workspace.name))}. Their work so far is kept.</Hint></div> : null}
    {asksLogin ? <Field label="Their GitHub login, so they can’t join with it" placeholder="their-login" value={login} error={loginError} onChange={(value) => { setLogin(value); setLoginError(null); }} hint={`GitSpace doesn’t know for sure who ${name} is on GitHub. Without the login, ${name} may be able to join again. Leave it empty if they have none.`} /> : null}
    <Hint>Next, you sort out what {name} left, in any order. What {name} wrote stays, and nothing of {name}’s is deleted.</Hint>
    <TypedName name={name} value={typed} onChange={setTyped} />
  </PasskeyDialog>;
}

/** Makes a link that signs someone without a passkey in. While it has to wait for the viewer (`signInLinkWait`), it says
 * until when and offers the two ways that don't: another Owner, and the recovery key. */
export function SignInLinkDialog({ scene, person, onClose }: DialogProps & { person: PersonView }) {
  const name = firstName(person);
  const signing = useSignedLink(scene, signSignInLink);
  const [link, setLink] = useState<string | null>(null);
  // Undefined until it is read. The server decides again: when it can't be read, its refusal says the same.
  const [wait, setWait] = useState<SignInLinkWait | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void rpcClient.people.connections({ principalId: person.principalId, signInLink: true }).then((answer) => { if (live) setWait(answer.status === 'ok' ? answer.value.signInLinkWait ?? null : null); });
    return () => { live = false; };
  }, [person.principalId]);
  const input = { principalId: person.principalId, invite: signing.signed?.token ?? '' };
  const change = useSceneChange(scene, {
    action: signing.signed ? procedureStepUp('people.signInLink', input)?.action ?? null : null, operation: `Make a sign-in link for ${name}`,
    call: (client) => client.people.signInLink(input),
    done: (made) => { setLink(made.link); return { text: `${name} has a sign-in link.` }; },
  });
  if (link !== null) return <LinkShown id="sign-in-link-made" title={`A sign-in link for ${name}`} link={link} hint={`It works once, for one day, and isn’t shown again. ${name} adds a new passkey with it.`} onClose={onClose} />;
  const about = <>
    <p className="text-body text-foreground">Whoever has the link signs in as {name}, so make sure it reaches them.</p>
    <Hint>Every Owner is told when you make it and when it is used, and so is {name} once they are in. The audit log records the sign-in as made by you.</Hint>
    {signing.error ? <FlowError>{signing.error}</FlowError> : null}
  </>;
  const ended = wait ? `${wait.endedBy === null ? 'Somebody' : wait.endedBy.principalId === scene.viewer.principalId ? 'You' : wait.endedBy.name} ended ${name}’s last passkey` : '';
  if (wait && !wait.owners.some(({ principalId }) => principalId === scene.viewer.principalId)) return <FlowDialog id="sign-in-link" title={`A sign-in link for ${name}`} onClose={onClose} footer={<Button variant="ghost" onClick={onClose}>Close</Button>}>
    <Callout warn title={`You can make it from ${momentText(wait.until)}.`}><span>{ended}. For three days after that, it takes two people to sign them in again.</span></Callout>
    <Facts title="Until then" items={[
      wait.owners.length ? `Ask ${joined(wait.owners.map((owner) => owner.name), 'or')}: another Owner can make it now` : 'No other Owner can make it now: it takes one who has been an Owner for three days',
      'Or make it yourself with the team’s recovery key, below',
    ]} />
    {about}
    {change.prompt}
    {change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
  return <PasskeyDialog id="sign-in-link" title={`Make a sign-in link for ${name}?`} label="Make link" passkey change={change} ready={signing.signed !== null && wait !== undefined} onClose={onClose}>
    {wait ? <Callout title={`${ended}.`}><span>You are another Owner, so you can make the link now. Ask {name} first whether they need it.</span></Callout> : null}
    {about}
  </PasskeyDialog>;
}

const ANOTHER = 'another';
/** Cuts off, at once, what a lost device held. GitSpace doesn't know which passkey, app or computer was on which device, so
 * picking a browser ticks that browser, and the rest is ticked by hand. `onLink`: the person wants a sign-in link next. */
export function LostDeviceDialog({ scene, person, connections, onLink, onClose }: { scene: Pick<PeopleScene, 'viewer' | 'machines' | 'run'>; person: PersonView; connections: PersonConnections; onLink(): void; onClose(): void }) {
  const own = person.principalId === scene.viewer.principalId;
  const name = firstName(person);
  const chromes = useChromesOf(person.principalId);
  const browsers = connections.devices.filter((device) => device.kind === 'browser' && !device.current);
  const [device, setDevice] = useState('');
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set());
  const [link, setLink] = useState(false);
  const things: { kind: keyof CutOff; id: string; label: string; what: string }[] = [
    ...connections.devices.filter(({ current }) => !current).map((entry) => ({ kind: 'devices' as const, id: entry.deviceId, label: entry.label, what: entry.kind === 'browser' ? 'Browser' : 'App' })),
    ...connections.passkeys.map((entry) => ({ kind: 'passkeys' as const, id: entry.credentialId, label: entry.label, what: 'Passkey' })),
    ...connections.mcpClients.map((entry) => ({ kind: 'mcpClients' as const, id: entry.connectionId, label: entry.label, what: `App that acts as ${own ? 'you' : 'them'}` })),
    ...scene.machines.filter(({ owner, kind }) => owner === person.principalId && kind !== 'sandbox').map((entry) => ({ kind: 'machines' as const, id: entry.id, label: entry.label, what: 'Computer. It is removed from GitSpace' })),
    ...chromes.list.map((entry) => ({ kind: 'chromes' as const, id: entry.id, label: entry.name, what: 'Chrome. It is unpaired' })),
  ];
  const key = ({ kind, id }: { kind: string; id: string }): string => `${kind}:${id}`;
  const picked = things.filter((thing) => ticked.has(key(thing)));
  const idsOf = (kind: keyof CutOff): string[] => picked.filter((thing) => thing.kind === kind).map(({ id }) => id);
  const input = { principalId: person.principalId, devices: idsOf('devices'), passkeys: idsOf('passkeys'), mcpClients: idsOf('mcpClients'), machines: idsOf('machines'), chromes: idsOf('chromes') };
  const last = connections.passkeys.length > 0 && input.passkeys.length === connections.passkeys.length;
  const makesLinks = whyAccount(scene.viewer.accountRole, 'account.owners') === null;
  const change = useSceneChange(scene, {
    action: picked.length ? procedureStepUp('people.cutOff', input)?.action ?? null : null, operation: `Cut off ${own ? 'your' : `${name}’s`} device`,
    call: (client) => client.people.cutOff(input),
    done: ({ passkeysLeft, failed }) => {
      onClose();
      if (passkeysLeft === 0 && !own && makesLinks && link && last) onLink();
      const kept = things.filter(({ id }) => failed.includes(id)).map(({ label }) => label);
      return { text: `${own ? 'Your' : `${name}’s`} device is cut off.${kept.length ? ` ${joined(kept)} could not be: try ${kept.length === 1 ? 'it' : 'them'} again.` : ''}` };
    },
  });
  const current = connections.devices.find((entry) => entry.current);
  return <PasskeyDialog id="lost-device" wide title={`${own ? 'You' : name} lost a device`} label="Cut it off" passkey change={change} ready={picked.length > 0} onClose={onClose}>
    <PickField label="Which device?" value={device} onChange={(id) => { setDevice(id); setTicked(new Set(id === ANOTHER ? [] : [key({ kind: 'devices', id })])); }}
      options={[...browsers.map((entry) => ({ id: entry.deviceId, label: entry.label })), { id: ANOTHER, label: 'Another device' }]} />
    {device ? <>
      <fieldset className="flex flex-col gap-2"><legend className="pb-2 text-body font-medium text-foreground">Cut off</legend>
        {current ? <Hint>{current.label}: you’re using it now.</Hint> : null}
        {things.map((thing) => <Tick key={key(thing)} checked={ticked.has(key(thing))} onChange={(on) => { const next = new Set(ticked); if (on) next.add(key(thing)); else next.delete(key(thing)); setTicked(next); }}>
          {thing.label}<span className="block text-caption text-muted-foreground">{thing.what}</span>
        </Tick>)}
      </fieldset>
      <Hint>GitSpace doesn’t know what else was on the device. Tick everything that was.</Hint>
      {chromes.error ? <FlowError>{chromes.error}</FlowError> : null}
      {last ? <LastPasskey name={name} own={own} link={makesLinks ? link : undefined} onLink={setLink} /> : null}
    </> : null}
  </PasskeyDialog>;
}

// ── Bots ──

const TYPING_RESTS_MS = 400;
export function CreateBotDialog({ scene, name: first, onClose }: DialogProps & { name: string }) {
  const { viewer, data: { people, roles } } = scene;
  const [name, setName] = useState(first);
  const [typedHandle, setTypedHandle] = useState<string | null>(null);
  const [description, setDescription] = useState('');
  const [sponsorId, setSponsorId] = useState(viewer.principalId);
  const [picked, setPicked] = useState<Readonly<Record<string, string>>>({});
  const [errors, setErrors] = useState<{ name?: string; handle?: string; description?: string }>({});
  const handle = typedHandle ?? handleFor(name);
  const host = window.location.host;
  const sponsors = activePeople(scene).map((person) => ({ ...choiceOf(scene, person), disabled: sponsorRefusal({ name: personName(person), kind: person.kind, accountRole: person.accountRole, status: 'active' }) })).filter(({ disabled }) => disabled === null);
  const own = (projectId: string) => { const mine = roleView(scene, memberIn(scene, viewer.principalId, projectId)?.roleId ?? ''); return mine ? projectRole(mine) : null; };
  const refused = (project: InviteProject, role: ProjectRoleView) => botRoleRefusal({ accountRole: viewer.accountRole, projectRole: own(project.id) }, project.name, projectRole(role));
  const input = { name: name.trim(), handle, description: description.trim(), sponsorId, projects: Object.entries(picked).map(([projectId, roleId]) => ({ projectId, roleId })) };
  const wrong = {
    name: !input.name ? 'Give it a name.' : people.some((person) => person.status !== 'removed' && personName(person) === input.name) ? 'Someone on the team has that name already.' : undefined,
    handle: input.name ? botHandleRefusal(handle, people.flatMap((person) => person.bot ? [person.bot.handle] : [])) ?? undefined : undefined,
    description: input.description ? undefined : 'Say what it is for.',
  };
  const right = !wrong.name && !wrong.handle && !wrong.description;
  // The passkey's challenge names the handle and the sponsor: it is asked for once the typing rests, not at every letter.
  const [asked, setAsked] = useState({ handle: '', sponsorId: '' });
  useEffect(() => {
    const timer = window.setTimeout(() => setAsked({ handle, sponsorId }), TYPING_RESTS_MS);
    return () => window.clearTimeout(timer);
  }, [handle, sponsorId]);
  const settled = asked.handle === handle && asked.sponsorId === sponsorId;
  const change = useSceneChange(scene, {
    action: right && settled ? procedureStepUp('bots.create', input)?.action ?? null : null, operation: 'Create the bot',
    call: (client) => client.bots.create(input),
    done: (bot) => { onClose(); scene.openItem(bot.principalId); return { text: `${personName(bot)} is on the team. You can sign it in from its own settings.` }; },
  });
  return <PasskeyDialog id="create-bot" title="Create a bot" description="A team member for a script or an app. It has no passkey, so it can’t approve anything." label="Create bot" passkey change={change} ready={!right || settled} onClose={onClose}
    check={() => { setErrors(wrong); return right; }}>
    <Field label="Name" placeholder="Release bot" value={name} error={errors.name} onChange={(value) => { setName(value); setErrors({ ...errors, name: undefined, handle: undefined }); }} />
    <Field label="Handle" placeholder="release-bot" value={handle} error={errors.handle} onChange={(value) => { setTypedHandle(value); setErrors({ ...errors, handle: undefined }); }}
      hint={`People mention it as @${handle || 'release-bot'}. It commits as ${handle || 'release-bot'}@bots.${host}.`} />
    <Field label="What is it for?" placeholder="Writes the release notes" value={description} error={errors.description} onChange={(value) => { setDescription(value); setErrors({ ...errors, description: undefined }); }} />
    {sponsors.length > 1 ? <PickField label="Sponsor, who answers for it" value={sponsorId} options={sponsors} onChange={setSponsorId} /> : <Hint>You are its sponsor: you answer for what it does.</Hint>}
    <ProjectRoles projects={scene.projects.filter(({ id }) => managesMembers(scene, id))} roles={roles} picked={picked} onPick={setPicked} refused={refused} />
  </PasskeyDialog>;
}
