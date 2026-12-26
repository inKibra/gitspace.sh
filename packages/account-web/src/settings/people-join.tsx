// Who can join: the email domains invites may go to, and the GitHub organizations whose members may join without one. An
// organization's dialog reads from GitHub who would get which project before the viewer lets them in with their passkey.
// Below them, who waits for an open browser (`JoinAdmissions`), and who was removed and can't join.
import { Button, InputCopy, Switch } from '@gitspace/ui';
import { useEffect, useState, type ReactNode } from 'react';
import type { JoinOrganization, JoinPreview, JoinState, KeptOut } from '@gitspace/protocol/people-contract';
import { GitHubLoginSchema } from '@gitspace/protocol/github';
import { allowedEntryLabel, procedureStepUp, whyAccount } from '@gitspace/protocol/teams';
import { signJoinAdmission, signJoinRule } from '../passkeys.js';
import { formatRelativeTime } from '../relative-time.js';
import { navigateProductUrl, settingsForUrl } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import { dateText, type Answer } from './page-parts.js';
import type { PeopleFlow } from './people-dialogs.js';
import { JoiningPeople } from './people-repository-changes.js';
import { useSceneChange, type PeopleScene } from './people-scene.js';
import { countPeople, joined, withArticle } from './people-words.js';
import { PasskeyDialog, firstName } from './team-flows.js';
import { ActionDialog, Act, Callout, Field, FlowDialog, FlowError, Hint, Pill, Row, Rows, Section, refusalOf } from './team-kit.js';

/** Installs the App on GitHub again, which only Owners do. */
export function InstallAgain({ scene, login }: { scene: PeopleScene; login: string }) {
  const [leaving, setLeaving] = useState(false);
  const install = async () => {
    setLeaving(true);
    const started = await rpcClient.github.install.start({});
    if (started.status === 'ok') { window.location.assign(started.value.url); return; }
    setLeaving(false);
    scene.failed(refusalOf(started.error, 'Install the App'));
  };
  return <Act reason={whyAccount(scene.viewer.accountRole, 'account.source')} variant="tertiary" size="compact" aria-label={`Install it again on ${login}…`} loading={leaving} disabled={leaving} onClick={() => void install()}>Install it again…</Act>;
}

/** Somebody's name with their login on GitHub, which nobody else can have. */
function OnGitHub({ name, login }: { name: string; login: string }) {
  return <span>{name} <span className="font-mono text-caption text-muted-foreground">{login}</span></span>;
}

function OrganizationRow({ scene, organization, index, onFlow }: { scene: PeopleScene; organization: JoinOrganization; index?: number; onFlow(flow: PeopleFlow): void }) {
  const { login, state, on, writers, joined: count } = organization;
  const row = (badge: ReactNode, description: string, action: ReactNode) => <Row index={index} title={<span className="flex flex-wrap items-center gap-2" data-organization={login}>@{login}{badge}</span>} description={description}>{action}</Row>;
  if (state === 'uninstalled') return row(<Pill>App uninstalled</Pill>, `${countPeople(count)} joined from it. GitSpace can’t see who leaves it.`, <InstallAgain scene={scene} login={login} />);
  if (state === 'approval') return row(<Pill tone="amber">Needs approval on GitHub</Pill>, 'GitSpace can’t see who is in it yet.', <Button variant="tertiary" size="compact" aria-label={`How to fix ${login}…`} onClick={() => onFlow({ kind: 'join-fix', organization })}>How to fix it…</Button>);
  if (state === 'no-projects' && !on) return row(null, 'No project uses its repositories.', null);
  if (state === 'single-sign-on') return row(<Pill tone="amber">Has its own sign-in</Pill>, `GitSpace can’t check its SAML sign-in, so nobody joins from it.${on ? ' It was on.' : ''} Invite people instead.`, on ? <Button variant="tertiary" size="compact" aria-label={`Turn off joining for ${login}…`} onClick={() => onFlow({ kind: 'join-off', organization })}>Turn off…</Button> : null);
  if (!on) return row(<Pill>Off</Pill>, `People in it need an invite.${count ? ` ${countPeople(count)} joined while it was on.` : ''}`, <Button variant="tertiary" size="compact" aria-label={`Turn on joining for ${login}…`} onClick={() => onFlow({ kind: 'join', organization })}>Turn on…</Button>);
  if (!organization.confirmed) return row(<Pill tone="amber">Needs confirming</Pill>, 'Nobody gets in until an Owner or Admin confirms it with their passkey.', <Button variant="tertiary" size="compact" aria-label={`Confirm joining for ${login}…`} onClick={() => onFlow({ kind: 'join', organization })}>Confirm…</Button>);
  return row(<Pill tone="blue">On</Pill>, `${writers ? 'Only people who can write. ' : ''}${count ? `${countPeople(count)} joined.` : 'Nobody has joined yet.'}`, <Button variant="tertiary" size="compact" aria-label={`Change joining for ${login}…`} onClick={() => onFlow({ kind: 'join', organization })}>Change…</Button>);
}

/** How many organizations the list shows before the rest fold, once there are more than six. */
const ORGANIZATIONS_SHOWN = 5;
export function JoinTab({ scene, onFlow }: { scene: PeopleScene; onFlow(flow: PeopleFlow): void }) {
  const [all, setAll] = useState(false);
  const { join, domains } = scene.data;
  const organizations = (join?.organizations ?? []).toSorted((left, right) => Number(right.on) - Number(left.on) || left.login.localeCompare(right.login));
  const shown = organizations.length > ORGANIZATIONS_SHOWN + 1 && !all ? organizations.slice(0, ORGANIZATIONS_SHOWN) : organizations;
  const openGitHub = () => navigateProductUrl(settingsForUrl('github', null));
  return <div className="flex flex-col gap-8">
    <Section title="People you invite"><Rows label="People you invite"><Row title="Allowed email domains" description={domains.length ? joined(domains.map(({ domain }) => allowedEntryLabel(domain))) : 'None yet. Allow one to invite people.'}>
      <Button variant="tertiary" size="compact" aria-label="Change the allowed email domains…" onClick={() => onFlow({ kind: 'domains' })}>Change…</Button>
    </Row></Rows></Section>
    {join === null ? null : <Section title="People in your GitHub organizations" description="They join without an invite. Each gets the projects whose repositories they can use on GitHub, and loses them when GitHub does.">
      {shown.length ? <Rows label="GitHub organizations">{shown.map((organization, index) => <OrganizationRow key={organization.organizationId} index={index} scene={scene} organization={organization} onFlow={onFlow} />)}</Rows> : null}
      {shown.length < organizations.length ? <div><Button variant="ghost" size="compact" onClick={() => setAll(true)}>Show all {organizations.length}</Button></div> : null}
      <Rows label="More organizations">{join.app ? <Row title={organizations.length ? 'Another organization' : 'No organization yet'} description="It needs the team’s GitHub App."><Button variant="tertiary" size="compact" onClick={openGitHub}>Install on GitHub…</Button></Row>
        : <Row title="No GitHub App yet" description="Create the team’s App first."><Button variant="tertiary" size="compact" onClick={openGitHub}>Open GitHub</Button></Row>}</Rows>
    </Section>}
    {organizations.some(({ on }) => on) ? <Section title="Where they join" description="Send them the team’s address. They continue with GitHub there, create a passkey, and are in as soon as an Owner or Admin has GitSpace open."><InputCopy value={window.location.origin} /></Section> : null}
    {join?.waiting.length ? <Section title={`Waiting · ${join.waiting.length}`} description="Your browser lets them in by itself while GitSpace is open, once GitHub answers."><Rows label="Waiting to join">{join.waiting.map((asked, index) =>
      <Row key={asked.requestId} index={index} title={<OnGitHub name={asked.name} login={asked.login} />} description={`From @${asked.organization}. Asked ${formatRelativeTime(new Date(asked.since))}.`}>
        <Button variant="tertiary" size="compact" aria-label={`Let ${asked.name} in…`} onClick={() => onFlow({ kind: 'let-in', asked })}>Let them in…</Button>
      </Row>)}</Rows></Section> : null}
    {join?.keptOut.length ? <Section title={`Can’t join with GitHub · ${join.keptOut.length}`} description="People somebody removed. An invite still works."><Rows label="Can’t join with GitHub">{join.keptOut.map((kept, index) =>
      <Row key={`${kept.principalId}|${kept.login}`} index={index} title={<OnGitHub name={kept.name} login={kept.login} />} description={`Removed by ${kept.by} on ${dateText(kept.at)}.${kept.githubId !== null ? '' : `${kept.notFound ? ' GitHub knows nobody by that login.' : ' GitHub hasn’t said yet whose login that is.'} Until it is settled, nobody new joins.`}`}>
        {kept.githubId === null ? <Button variant="tertiary" size="compact" aria-label={`Settle who ${kept.name} is on GitHub…`} onClick={() => onFlow({ kind: 'settle-kept-out', kept })}>Settle it…</Button>
          : <Act reason={whyAccount(scene.viewer.accountRole, 'account.owners')} variant="tertiary" size="compact" aria-label={`Let ${kept.name} join again as ${kept.login}…`} onClick={() => onFlow({ kind: 'let-back', kept })}>Let them join again…</Act>}
      </Row>)}</Rows></Section> : null}
  </div>;
}

/** Somebody who still waits: this browser signs for them now, and the dialog says what keeps them out. */
export function LetInDialog({ scene, asked: { requestId, name, login, organization, since }, onClose }: { scene: PeopleScene; asked: JoinState['waiting'][number]; onClose(): void }) {
  const letIn = async (): Promise<Answer<{ status: 'in' | 'refused' }>> => {
    const waiting = await rpcClient.team.join.waiting({});
    if (waiting.status === 'error') return waiting;
    const request = waiting.value.requests.find((entry) => entry.requestId === requestId);
    if (!request) return { status: 'ok', value: { status: 'in' } };
    const admission = waiting.value.held ? null : await signJoinAdmission(request, waiting.value.proof, scene.data.people);
    return admission === null ? { status: 'error', error: new Error('Needs you, above, asks you to settle something first. Then they get in by themselves.') } : rpcClient.team.join.admit({ requestId, admission });
  };
  return <ActionDialog id="let-in" title={`Let ${name} in?`} label="Let them in" onClose={onClose}
    act={() => scene.run(`let-in:${requestId}`, `Let ${name} in`, letIn, ({ status }) => { onClose(); return { text: status === 'in' ? `${name} is in.` : `GitHub says ${name} can’t join now. Their page says why.` }; })}>
    <p className="text-body text-foreground"><OnGitHub name={name} login={login} /> asked {formatRelativeTime(new Date(since))}, from @{organization}. They join as a Member, with the projects GitHub gives them.</p>
    <Hint>Your browser does this by itself while GitSpace is open. When it can’t, you see here why.</Hint>
  </ActionDialog>;
}

export function LetBackDialog({ scene, kept: { principalId, name, login }, onClose }: { scene: PeopleScene; kept: KeptOut; onClose(): void }) {
  return <ActionDialog id="let-back" title={`Let ${name} join again?`} label="Let them join again" onClose={onClose}
    act={() => scene.run(`let-back:${principalId}`, `Let ${name} join again`, () => rpcClient.team.join.letBack({ principalId, login }), () => { onClose(); return { text: `${name} can join with GitHub again.` }; })}>
    <p className="text-body text-foreground">Whoever signs in on GitHub as <span className="font-mono text-caption">{login}</span> can join again, while joining is on for an organization they are in. They come back as somebody new, without what they had.</p>
  </ActionDialog>;
}

/** Somebody who was removed, and whom GitSpace has no number on GitHub to keep out by: who they are there, or that nobody can
 * say. */
export function SettleKeptOutDialog({ scene, kept: { principalId, name, login, notFound, by }, onClose }: { scene: PeopleScene; kept: KeptOut; onClose(): void }) {
  const [typed, setTyped] = useState('');
  const correct = typed.trim().replace(/^@/u, '');
  const settle = (known: string | null) => scene.run(`settle:${principalId}`, `Say who ${name} is on GitHub`, () => rpcClient.team.join.settle({ principalId, login, correct: known }),
    () => { onClose(); return { text: known === null ? `Nobody is kept out as ${login}.` : `${name} can’t join as ${known}.` }; });
  const [refusal, setRefusal] = useState<string | null>(null);
  const busy = scene.busy(`settle:${principalId}`);
  return <FlowDialog id="settle-kept-out" title={`Who is ${name} on GitHub?`} description={`${by} removed them as ${login}. ${notFound ? 'GitHub knows nobody by that name.' : 'GitHub hasn’t said yet whose login that is.'}`} onClose={onClose} footer={<>
    <Button variant="ghost" className="mr-auto" disabled={busy} onClick={() => void settle(null).then(setRefusal)}>Nobody can say</Button>
    <Button variant="ghost" onClick={onClose}>Cancel</Button>
    <Button variant="primary" loading={busy} disabled={busy || !GitHubLoginSchema.safeParse(correct).success} onClick={() => void settle(correct).then(setRefusal)}>Keep them out</Button>
  </>}>
    <p className="text-body text-foreground">Nobody new can join with GitHub until you settle this, since it could be {name} under another login.</p>
    <Field label="Their GitHub login" placeholder="their-login" value={typed} onChange={(value) => { setTyped(value); setRefusal(null); }} hint="Their account stays out under any name it has later." />
    <Hint>If nobody can say, the others can join again, and so could {name}.</Hint>
    {refusal ? <FlowError>{refusal}</FlowError> : null}
  </FlowDialog>;
}

// ── Letting an organization in ──

type PreviewProject = JoinPreview['projects'][number];
/** Who has some of a project's repositories and not all, so doesn't get it. */
function shortOf({ short }: PreviewProject, writers: boolean): string | null {
  if (!short.length) return null;
  const names = short.length > 3 ? countPeople(short.length) : joined(short.map(({ name, login }) => name?.split(' ')[0] ?? login));
  const lacks = [...new Set(short.flatMap((person) => person.lacks))];
  return `${names} can’t ${writers ? 'write to' : 'use'} ${lacks.length === 1 ? lacks[0] ?? '' : 'every repository here'}, so ${short.length === 1 ? 'doesn’t' : 'don’t'} get it.`;
}
function ProjectPreview({ project, writers }: { project: PreviewProject; writers: boolean }) {
  const { people } = project;
  const short = shortOf(project, writers);
  return <section aria-label={project.project} className="flex flex-col gap-1.5">
    <h3 className="text-body font-medium text-foreground">{project.project} · {people.length}<span className="ml-2 text-caption font-normal text-muted-foreground">{joined(project.repositories)}</span></h3>
    {people.length ? <JoiningPeople people={people} /> : <Hint>Nobody new.</Hint>}
    {short ? <Hint>{short}</Hint> : null}
    {project.outside.length ? <Hint>GitSpace can’t read who can use {joined(project.outside)}, so nobody gets this project.</Hint> : null}
  </section>;
}

export function JoinDialog({ scene, organization, onFlow, onClose }: { scene: PeopleScene; organization: JoinOrganization; onFlow(flow: PeopleFlow): void; onClose(): void }) {
  const { organizationId, login, on } = organization;
  const confirms = on && !organization.confirmed;
  const [writers, setWriters] = useState(organization.writers);
  const [read, setRead] = useState<{ writers: boolean; preview: JoinPreview | null; error: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    void rpcClient.team.join.preview({ organizationId, writers }).then((answer) => { if (live) setRead({ writers, preview: answer.status === 'ok' ? answer.value : null, error: answer.status === 'ok' ? null : refusalOf(answer.error, `Read who is in @${login}`) }); });
    return () => { live = false; };
  }, [organizationId, writers]);
  const current = read?.writers === writers ? read : null;
  const preview = current?.preview ?? null;
  const input = { organizationId, on: true, writers };
  const count = preview?.people ?? 0;
  const change = useSceneChange(scene, {
    action: procedureStepUp('team.join.set', input)?.action ?? null, operation: `Let people in @${login} join`,
    // Signed once their passkey confirmed it, for the repositories shown.
    call: async (client) => client.team.join.set({ ...input, signed: await signJoinRule({ organizationId, writers, principalId: scene.viewer.principalId }), shown: [...preview?.shown ?? []] }),
    done: () => { onClose(); return { text: confirms ? `People in @${login} can join.` : on ? `Joining from @${login} is changed.` : `${countPeople(count)} from @${login} can join.` }; },
  });
  // On GitHub, an organization often lets everyone read everything.
  const open = preview !== null && !writers && preview.projects.length + preview.elsewhere.length > 1 && preview.people > 2 && preview.everywhere / preview.people > 2 / 3;
  return <PasskeyDialog id="join" wide title={confirms ? `Confirm that people in @${login} can join?` : on ? `Joining from @${login}` : `Let people in @${login} join?`} description="They join without an invite, and get these projects. When their access changes on GitHub, their projects change too."
    label={confirms ? 'Confirm' : on ? 'Save' : preview === null ? 'Let them join' : count ? `Let ${countPeople(count)} join` : 'Nobody could join'} change={change} ready={preview !== null && (confirms || (on ? writers !== organization.writers : count > 0))} onClose={onClose}
    extra={on ? <Button variant="ghost" className="mr-auto" onClick={() => onFlow({ kind: 'join-off', organization })}>Turn off…</Button> : null}>
    <div className="flex flex-col gap-1"><Switch label="Only people who can write" checked={writers} onToggle={() => setWriters((now) => !now)} /><Hint>People who can only read a project’s repositories don’t get it.</Hint></div>
    <Hint>{writers ? `Everyone gets ${withArticle('Contributor')}’s role.` : 'Who can write is a Contributor. Who can only read is a Viewer, and a Viewer reads agents’ conversations too.'}</Hint>
    {current === null ? <p role="status" className="text-caption text-muted-foreground">Reading from GitHub who is in @{login}…</p> : null}
    {current?.error ? <FlowError>{current.error}</FlowError> : null}
    {preview && open ? <Callout warn title={`${preview.everywhere} of these ${preview.people} people get every project here.`}><span>On GitHub, an organization often lets everyone read everything.</span></Callout> : null}
    {preview?.projects.map((project) => <ProjectPreview key={project.projectId} project={project} writers={writers} />)}
    {preview?.elsewhere.length ? <Hint>Also projects you aren’t in: {joined(preview.elsewhere.map(({ project, people }) => `${project} (${countPeople(people)})`))}. An Owner sees who.</Hint> : null}
    {preview?.onTeam.length ? <Hint>Already on the team, so nothing changes: {joined(preview.onTeam.map(({ name, login: theirs }) => name ?? theirs))}.</Hint> : null}
    {preview ? <Hint>Whoever gets these repositories on GitHub later can join too.</Hint> : null}
    {confirms ? <Hint>Your browser signs that they can join. The browsers of the other Owners and Admins let nobody in without it.</Hint> : null}
    {on ? <Hint>Who joined already stays.</Hint> : null}
  </PasskeyDialog>;
}

export function JoinOffDialog({ scene, organization: { organizationId, login, writers }, onClose }: { scene: PeopleScene; organization: JoinOrganization; onClose(): void }) {
  const came = scene.data.people.filter((person) => person.status === 'active' && person.github?.organization === login);
  const [only] = came;
  return <ActionDialog id="join-off" title={`Stop people in @${login} joining?`} label="Turn off" onClose={onClose}
    act={() => scene.run(`join:${organizationId}`, `Stop people in @${login} joining`, () => rpcClient.team.join.set({ organizationId, on: false, writers }), () => { onClose(); return { text: `Nobody new can join from @${login}.` }; })}>
    <p className="text-body text-foreground">Nobody new can join this way.{only === undefined ? '' : ` ${came.length === 1 ? `${firstName(only)} stays` : `The ${came.length} people who joined stay`}, and GitHub still decides their projects.`}</p>
  </ActionDialog>;
}

/** An organization whose Members permission is missing: the App asks for it first, then an owner of the organization
 * approves it. */
export function JoinFixDialog({ scene, organization: { login, installationId, appAsks }, onClose }: { scene: PeopleScene; organization: JoinOrganization; onClose(): void }) {
  const app = scene.data.join?.app ?? null;
  const approve = `https://github.com/organizations/${encodeURIComponent(login)}/settings/installations${installationId === null ? '' : `/${installationId}`}`;
  const close = () => { onClose(); scene.reload(); };
  const approval = <div className="flex flex-col gap-1.5"><p className="text-body text-foreground">{appAsks ? '' : '2. '}An owner of @{login} opens this page, and accepts the new permission for {app?.name ?? 'the team’s App'}:</p><InputCopy value={approve} /></div>;
  return <FlowDialog id="join-fix" title={`Approve GitSpace on @${login}`} description="The App needs one more permission, “Members”. It only reads who is in the organization." onClose={close} footer={<Button variant="primary" onClick={close}>Close</Button>}>
    {appAsks || app === null ? null : <div className="flex flex-col gap-1.5"><p className="text-body text-foreground">1. The owner of {app.name} opens its permissions, sets “Members” under Organization permissions to read-only, and saves:</p><InputCopy value={app.settingsUrl} /></div>}
    {approval}
    <Hint>GitSpace notices by itself. Then you can turn joining on.</Hint>
  </FlowDialog>;
}
