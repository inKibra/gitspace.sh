// Team › GitHub: the team's GitHub App, each organization it is installed on, asked for or gone from, the team machines'
// SSH key, and what GitHub told GitSpace lately. An organization's panel says what the App reaches there and changes it.
// Only Owners change any of it (`account.source`); an Admin sees it with the reason. GitHub comes back to this page with
// `?github=`, whose outcome the change line says once.
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import type { GitHubAppView, GitHubInstallationView, GitHubInstallRequestView, GitHubState, GitHubUnconfirmedInstallationView, GitHubUninstalledInstallationView } from '@gitspace/protocol/github';
import { whyAccount } from '@gitspace/protocol/teams';
import { Button, InputCopy } from '@gitspace/ui';
import { LinkExternal01 } from '@untitledui/icons';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CopyStepsButton, githubInstallationUrl, githubInstallationsUrl, githubTime, OwnerSteps, ownerStepsText, takeGitHubInstall } from '../GitHubAccess.js';
import { EmptyState, StatusDot } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { useLiveChanges } from '../live-notices.js';
import { navigateProductUrl, settingsForUrl } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import { useEventRefresh, useViewer } from '../SynchronizationProvider.js';
import { SettingsCanvas, useChangeLine, type SettingsHeading } from './frame.js';
import { CreateApp, GitHubDialog, RemoveAppDialog, type GitHubFlow } from './github-flows.js';
import { ItemList, PanelSection, SidePanel, useOpenItem, type ListColumn, type ListItem } from './list.js';
import { Fold, makeChange, valueOf } from './page-parts.js';
import type { SettingsPageProps } from './props.js';
import { Act, Callout, FlowError, Hint, Note, Pill, refusalOf, Row, Rows, Section, Summary } from './team-kit.js';

const REQUESTED = 'GitHub asked the organization’s owners. One of them has to approve it there.';
const OUTCOMES: Readonly<Record<string, string>> = {
  created: 'The GitHub App is created.', installed: 'The App is installed.', requested: REQUESTED, updated: 'What the App reaches is updated.',
  received: 'GitHub reported an install. GitSpace keeps it if it answers one of your requests; otherwise it asks you below.',
};

/** One account the App is on, was asked for, waits to be confirmed on, or is gone from. `state` orders the list: what
 * waits for the viewer first. */
type Organization = { state: 'confirm'; entry: GitHubUnconfirmedInstallationView } | { state: 'gone'; entry: GitHubUninstalledInstallationView } | { state: 'asked'; entry: GitHubInstallRequestView } | { state: 'installed'; entry: GitHubInstallationView };
const STATE: Readonly<Record<Organization['state'], { text: string; tone: 'orange' | 'red' | 'dim' | null }>> = {
  confirm: { text: 'Is this yours?', tone: 'orange' }, gone: { text: 'Uninstalled on GitHub', tone: 'red' }, asked: { text: 'Waiting for its owner', tone: 'dim' }, installed: { text: 'Installed', tone: null },
};
interface OrganizationItem extends ListItem { organization: Organization; projects: string }

const repositoryCount = (entry: Pick<GitHubInstallationView, 'repositorySelection' | 'repositories'>): string =>
  entry.repositorySelection === 'all' ? 'All repositories' : `${entry.repositories.length} ${entry.repositories.length === 1 ? 'repository' : 'repositories'}`;

function itemsOf(state: GitHubState): OrganizationItem[] {
  return [
    ...state.unconfirmed.map((entry): OrganizationItem => ({ id: `confirm-${entry.id}`, name: entry.account.login, organization: { state: 'confirm', entry }, projects: '', detail: repositoryCount(entry) })),
    ...state.uninstalled.map((entry): OrganizationItem => ({ id: `gone-${entry.id}`, name: entry.account.login, organization: { state: 'gone', entry }, projects: entry.projects.map(({ name }) => name).join(', '), detail: 'Not installed' })),
    ...state.requests.map((entry): OrganizationItem => ({ id: `asked-${entry.id}`, name: entry.organization ?? 'Unknown organization', organization: { state: 'asked', entry }, projects: entry.project?.name ?? '', detail: entry.repository ? <>For <span className="font-mono">{entry.repository}</span></> : 'GitHub doesn’t say which one it is' })),
    ...state.installations.map((entry): OrganizationItem => ({ id: `installed-${entry.id}`, name: entry.account.login, organization: { state: 'installed', entry }, projects: entry.projects.map(({ name }) => name).join(', '), detail: repositoryCount(entry) })),
  ];
}
function StateText({ state }: { state: Organization['state'] }) {
  const { text, tone } = STATE[state];
  return <span className="inline-flex items-center gap-1.5">{tone === null ? null : <StatusDot color={tone} />}{text}</span>;
}
/** How many of GitHub's deliveries show before the rest fold. */
const DELIVERIES_SHOWN = 12;

export function GitHubPage({ heading, teamGitIdentity }: Pick<SettingsPageProps, 'teamGitIdentity'> & { heading: SettingsHeading }) {
  const viewer = useViewer();
  const refusal = viewer === null ? null : whyAccount(viewer.accountRole, 'account.source');
  const [state, setState] = useState<GitHubState | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [flow, setFlow] = useState<GitHubFlow | null>(null);
  const [removing, setRemoving] = useState<GitHubAppView | null>(null);
  const [answering, setAnswering] = useState(false);
  const { item: openId, open, close } = useOpenItem();
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const read = async (): Promise<void> => {
    try { setState(await valueOf(rpcClient.github.state({}))); setProblem(null); }
    catch (error) { setProblem(refusalOf(error, 'Read GitHub')); }
  };
  useEffect(() => { void read(); }, []);
  // The worker announces every App, installation and delivery change on this key.
  useEventRefresh(useLiveChanges(accountLiveKey('github')), read);
  const returned = useRef(false);
  useEffect(() => {
    const url = new URL(window.location.href);
    const outcome = url.searchParams.get('github');
    if (outcome === null || returned.current) return;
    returned.current = true;
    const message = url.searchParams.get('message');
    // The outcome shows once: a reload or a later visit must not repeat it.
    url.searchParams.delete('github');
    url.searchParams.delete('message');
    navigateProductUrl(url, 'replace');
    if (outcome === 'error') failed(message ?? 'GitHub did not finish the request.');
    // GitHub returned from a request without GitSpace's state: this browser records the install it started.
    else if (outcome === 'request-unrecorded') void makeChange({ said, failed }, 'Record your install request', async () => {
      const projectId = takeGitHubInstall()?.projectId ?? null;
      await valueOf(rpcClient.github.request.record(projectId === null ? {} : { projectId }));
      await read();
    }, REQUESTED);
    else if (OUTCOMES[outcome]) said(OUTCOMES[outcome]);
  }, []);
  const app = state?.app ?? null;
  const items = state ? itemsOf(state) : [];
  const at = items.find(({ id }) => id === openId);
  // An organization that left the list takes its panel along.
  useEffect(() => { if (state && openId !== null && !at) close(); }, [state, at === undefined]);
  const install = <Act reason={refusal} variant="primary" onClick={() => setFlow({ kind: 'install' })}>Install on GitHub…</Act>;
  /** Answers an install or dismisses one, from its panel. */
  const answer = async (operation: string, call: () => Promise<unknown>, done: string): Promise<void> => {
    setAnswering(true);
    await makeChange({ said, failed }, operation, async () => { await call(); await read(); }, done);
    setAnswering(false);
  };
  const columns: ListColumn<OrganizationItem>[] = [
    { id: 'state', label: 'Status', width: 190, stays: true, cell: ({ organization }) => <StateText state={organization.state} />, by: ({ organization }) => STATE[organization.state].text },
    { id: 'projects', label: 'Projects', width: 190, cell: (item) => item.projects || 'None yet', by: (item) => item.projects },
  ];
  return <SettingsCanvas {...heading} line={line} actions={app ? install : undefined}
    panel={at && app ? <OrganizationPanel key={at.id} item={at} app={app} refusal={refusal} busy={answering} line={line} answer={answer} onFlow={setFlow} onClose={close} /> : null}>
    <div className="flex flex-col gap-8">
      {refusal && state ? <p data-github-refusal="" className="text-caption text-muted-foreground">{refusal}. Owners create and install the team’s App, replace its key and answer its installs.</p> : null}
      {problem ? <FlowError>{problem}</FlowError> : null}
      {state === null ? problem ? null : <EmptyState title="Loading GitHub…" /> : app === null ? <CreateApp refusal={refusal} /> : <>
        <Section title="The team’s App"><Rows label="The team’s App">
          <Row title={app.name} description={<>Owned by <span className="font-mono">{app.owner.login}</span> · created {githubTime(app.createdAt)} · key from {githubTime(app.keyUpdatedAt)}</>}>
            <Button variant="tertiary" size="compact" trailingIcon={glyph(LinkExternal01)} onClick={() => window.open(app.htmlUrl, '_blank', 'noopener,noreferrer')}>Open on GitHub</Button>
            <Act reason={refusal} variant="tertiary" size="compact" onClick={() => setFlow({ kind: 'key' })}>Replace private key…</Act>
            <Act reason={refusal} variant="ghost" size="compact" className="text-destructive" onClick={() => setRemoving(app)}>Remove the App…</Act>
          </Row>
        </Rows></Section>
        <Section title={`Organizations · ${items.length}`} description="On an account you own, installing is immediate. Elsewhere, GitHub sends the owners a request.">
          {items.length ? <ItemList label="Organizations" nameLabel="Organization" columns={columns} groups={[{ title: null, items }]} openId={openId} onOpen={open} />
            : <EmptyState title="Not installed yet." description="Install the App and choose its repositories. Projects whose repository is one of them link by themselves." action={install} />}
          {state.removed[0] ? <Rows label="Installs GitSpace removed"><Row title={`GitSpace removed ${state.removed.length} ${state.removed.length === 1 ? 'install' : 'installs'} nobody here asked for.`} description={`Latest: ${githubTime(state.removed[0].removedAt)}`}>
            <Button variant="tertiary" size="compact" onClick={() => setFlow({ kind: 'removed' })}>Review…</Button>
          </Row></Rows> : null}
        </Section>
      </>}
      <TeamSshKey identity={teamGitIdentity} />
      {state && app ? <Fold label={`Recent deliveries from GitHub · ${state.deliveries.length}`}><Deliveries deliveries={state.deliveries} /></Fold> : null}
    </div>
    {flow && state && app ? <GitHubDialog key={flow.kind} flow={flow} app={app} state={state} refusal={refusal} line={{ said, failed }} onChanged={read} onClose={() => setFlow(null)} /> : null}
    {removing ? <RemoveAppDialog app={removing} line={{ said, failed }} onRemoved={setState} onClose={() => setRemoving(null)} /> : null}
  </SettingsCanvas>;
}

/** The SSH key team machines use: read-only, it only fetches, and a push goes as whoever drives the workspace. */
function TeamSshKey({ identity }: { identity: SettingsPageProps['teamGitIdentity'] }) {
  return <Section title="Team machines’ SSH key" description="Team machines read with this key and never push with it. A push goes as the person driving the workspace, with their own GitHub. Work that no person started can’t push where the App isn’t installed.">
    {identity === null ? <Rows label="Team machines’ SSH key"><Row title="No team SSH key yet" description="The first team machine makes it."><Button variant="tertiary" size="compact" onClick={() => navigateProductUrl(settingsForUrl('machines', null))}>Add a machine</Button></Row></Rows>
      : <div data-team-ssh-key={identity.fingerprint} className="flex flex-col gap-3">
        <Rows label="Team machines’ SSH key"><Row title="GitSpace Ed25519" description={<><span className="font-mono">{identity.fingerprint}</span> · generation {identity.generation}</>}><Pill>Team</Pill><Pill>Read-only</Pill></Row></Rows>
        {identity.publicKey === null ? <Note>Owners and Admins see its public key.</Note> : <>
          <InputCopy value={identity.publicKey} />
          <Note>Add it to each repository as a <a href="https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys#deploy-keys" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">deploy key</a> with write access left off, or to a GitHub user that can only read. Never add it to a person’s own GitHub account.</Note>
        </>}
      </div>}
  </Section>;
}

function Deliveries({ deliveries }: { deliveries: GitHubState['deliveries'] }) {
  const [all, setAll] = useState(false);
  if (!deliveries.length) return <Hint>GitHub’s events appear here once the App is installed.</Hint>;
  return <>
    <Note>What GitHub told GitSpace (webhooks), and what came of it.</Note>
    <ul className="flex flex-col gap-2 text-caption">{(all ? deliveries : deliveries.slice(0, DELIVERIES_SHOWN)).map((delivery) => <li key={delivery.id} className="flex flex-wrap gap-x-3">
      <span className="w-32 shrink-0 tabular-nums text-muted-foreground">{githubTime(delivery.receivedAt)}</span>
      <span className="font-mono text-foreground">{delivery.event}{delivery.action ? `.${delivery.action}` : ''}</span>
      <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{delivery.repository ?? 'no repository'} · {delivery.outcome}</span>
    </li>)}</ul>
    {deliveries.length > DELIVERIES_SHOWN ? <div><Button variant="ghost" size="compact" aria-expanded={all} onClick={() => setAll((now) => !now)}>{all ? 'Show fewer' : `Show all ${deliveries.length}`}</Button></div> : null}
  </>;
}

function OrganizationPanel({ item, app, refusal, busy, line, answer, onFlow, onClose }: { item: OrganizationItem; app: GitHubAppView; refusal: string | null; busy: boolean; line: ReactNode; answer(operation: string, call: () => Promise<unknown>, done: string): Promise<void>; onFlow(flow: GitHubFlow): void; onClose(): void }) {
  const { organization } = item;
  const kind = organization.state === 'asked' || organization.entry.account.kind === 'organization' ? 'Organization' : 'Account';
  const shared = { id: item.id, title: item.name, badge: <Pill>{kind}</Pill>, detail: <StateText state={organization.state} />, line, onClose };
  const repositories = (entry: Pick<GitHubInstallationView, 'repositorySelection' | 'repositories'>) => entry.repositorySelection === 'all' ? 'All repositories' : entry.repositories.length ? <span key="repositories" className="font-mono text-caption [overflow-wrap:anywhere]">{entry.repositories.join(', ')}</span> : 'None chosen';
  switch (organization.state) {
    case 'installed': {
      const { entry } = organization;
      return <SidePanel {...shared} footer={<>
        <Button variant="tertiary" size="compact" trailingIcon={glyph(LinkExternal01)} onClick={() => window.open(githubInstallationUrl(entry), '_blank', 'noopener,noreferrer')}>Choose repositories on GitHub</Button>
        <Act reason={refusal} variant="ghost" size="compact" className="ml-auto text-destructive" onClick={() => onFlow({ kind: 'uninstall', installation: entry })}>Uninstall…</Act>
      </>}>
        <PanelSection title="What it reaches"><Summary rows={[['Repositories', repositories(entry)], ['Projects', item.projects || 'No GitSpace project uses these repositories yet'], ['Installed', githubTime(entry.installedAt)]]} /></PanelSection>
      </SidePanel>;
    }
    case 'confirm': {
      const { entry } = organization;
      return <SidePanel {...shared}>
        <Callout warn title="Is this install yours?" actions={<>
          <Act reason={refusal} variant="primary" size="compact" disabled={busy} onClick={() => void answer('Keep the install', () => valueOf(rpcClient.github.installation.confirm({ installationId: entry.id })), `The install on ${item.name} is kept.`)}>Yes, it’s ours</Act>
          <Act reason={refusal} variant="tertiary" size="compact" disabled={busy} onClick={() => void answer('Uninstall the App', () => valueOf(rpcClient.github.installation.uninstall({ installationId: entry.id })), `The App is uninstalled from ${item.name}.`)}>Not ours: uninstall</Act>
        </>}><span>You asked an organization GitSpace doesn’t know the name of. If this is its answer, keep it.</span></Callout>
        <PanelSection title="Details"><Summary rows={[['Installed', <span key="by">{githubTime(entry.installedAt)}, by <span className="font-mono text-caption">{entry.installedBy}</span></span>], ['Repositories', repositories(entry)], ['Until you answer', `GitSpace doesn’t use it. It is uninstalled on ${githubTime(entry.removeAt)}`]]} /></PanelSection>
      </SidePanel>;
    }
    case 'gone': {
      const { entry } = organization;
      return <SidePanel {...shared} footer={<>
        <Act reason={refusal} variant="primary" size="compact" onClick={() => onFlow({ kind: 'install' })}>Install again…</Act>
        <Act reason={refusal} variant="tertiary" size="compact" disabled={busy} onClick={() => void answer('Dismiss it', () => valueOf(rpcClient.github.uninstalled.dismiss({ installationId: entry.id })), `${item.name} is off the list.`)}>Dismiss</Act>
      </>}>
        <Callout warn title="Someone uninstalled it on GitHub."><span>{entry.projects.length ? `${item.projects} can’t sync ${entry.projects.map(({ repository }) => repository.slice(repository.indexOf('/') + 1)).join(', ')} any more. Workspaces keep their copies.` : 'No project used it.'}</span></Callout>
        <PanelSection title="Details"><Summary rows={[['Uninstalled', <span key="by">{githubTime(entry.uninstalledAt)}, by <span className="font-mono text-caption">{entry.uninstalledBy}</span></span>]]} /></PanelSection>
      </SidePanel>;
    }
    case 'asked': {
      const { entry } = organization;
      const login = entry.organization;
      return <SidePanel {...shared} footer={<>
        <CopyStepsButton variant="primary" text={ownerStepsText(app.name, login, entry.repository)} />
        {login ? <Button variant="tertiary" size="compact" trailingIcon={glyph(LinkExternal01)} onClick={() => window.open(githubInstallationsUrl(login), '_blank', 'noopener,noreferrer')}>I’m an owner</Button> : null}
        <Act reason={refusal} variant="ghost" size="compact" className="ml-auto text-destructive" onClick={() => onFlow({ kind: 'cancel', request: entry })}>Cancel request…</Act>
      </>}>
        <PanelSection title="The request"><Summary rows={[
          ['Asked', `${githubTime(entry.firstRequestedAt)}${entry.times > 1 ? `, and again ${githubTime(entry.lastRequestedAt)}` : ''}`],
          ...(entry.repository ? [['For', <span key="for">{entry.project ? `${entry.project.name} · ` : ''}<span className="font-mono text-caption">{entry.repository}</span></span>] as const] : []),
          ['Then', login ? `GitSpace keeps the install when an owner of ${login} approves it, whenever that is` : 'GitHub doesn’t tell GitSpace which organization you asked. When an owner approves, GitSpace asks you whether the install is yours'],
        ]} /></PanelSection>
        <OwnerSteps appName={app.name} organization={login} repository={entry.repository} />
      </SidePanel>;
    }
  }
}
