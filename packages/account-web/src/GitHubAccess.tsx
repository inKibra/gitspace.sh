import type { ProjectCopyOperation } from '@gitspace/protocol';
import type { GitHubInstallationView, GitHubProjectAccess, GitHubProjectBridge, GitHubRemoteReach } from '@gitspace/protocol/github';
import { Badge, Button, Select, SelectContent, SelectItem, SelectTrigger, useShape } from '@gitspace/ui';
import { Check, Clock, Copy01, LinkExternal01, Lock01, Monitor01 } from '@untitledui/icons';
import { useState, type ReactElement, type ReactNode } from 'react';
import { z } from 'zod';
import { glyph } from './glyph.js';
import { MachineCopyProgress } from './OperationProgress.js';
import { formatRelativeTime } from './relative-time.js';
import { rpcErrorMessage } from './rpc-error-message.js';
import { useToasts, type Toast } from './toasts.js';

/** A project's repository access while its agent cannot read it. */
export type BlockedProjectAccess = Exclude<GitHubProjectAccess, { state: 'ready' }>;
/** Access the project's bridge reads through: an SSH origin off GitHub, or a private GitHub repository the App does not
 * cover. */
export type BridgedProjectAccess = Exclude<BlockedProjectAccess, { state: 'awaits-copy' }>;
/** Blocked access to a private GitHub repository the App does not cover. */
export type GitHubBlockedAccess = Exclude<BridgedProjectAccess, { state: 'needs-machine' }>;

const INSTALL_INTENT_KEY = 'gitspace.github.install';
/** An install started longer ago than this is not the one GitHub just returned from. */
const INSTALL_INTENT_MS = 60 * 60_000;
const InstallIntentSchema = z.object({ projectId: z.string().min(1).nullable(), at: z.number() });

/** Remembers, in this browser, what an install about to open on GitHub is for: GitHub drops GitSpace's state when it
 * routes the install through its own pages, and Settings then records the request from this. */
export function rememberGitHubInstall(projectId: string | null): void {
  try { window.localStorage.setItem(INSTALL_INTENT_KEY, JSON.stringify({ projectId, at: Date.now() })); }
  catch { /* Storage unavailable: the request is recorded as of unknown organization. */ }
}

/** What the last install this browser started was for, read once; null when none started within the hour. */
export function takeGitHubInstall(): { projectId: string | null } | null {
  try {
    const stored = window.localStorage.getItem(INSTALL_INTENT_KEY);
    window.localStorage.removeItem(INSTALL_INTENT_KEY);
    const intent = InstallIntentSchema.safeParse(JSON.parse(stored ?? 'null'));
    return intent.success && Date.now() - intent.data.at < INSTALL_INTENT_MS ? { projectId: intent.data.projectId } : null;
  } catch { return null; }
}

/** Where an organization's owners answer install requests and see what each installation may read. */
export function githubInstallationsUrl(organization: string): string {
  return `https://github.com/organizations/${encodeURIComponent(organization)}/settings/installations`;
}

/** Where an installation's repositories are chosen: its account's owners change them there. */
export function githubInstallationUrl(installation: Pick<GitHubInstallationView, 'id' | 'account'>): string {
  return installation.account.kind === 'organization'
    ? `${githubInstallationsUrl(installation.account.login)}/${installation.id}`
    : `https://github.com/settings/installations/${installation.id}`;
}

/** What an organization owner does on GitHub to approve a request, written to be forwarded as is. `organization` is null
 * when GitSpace does not know which organization the request was for. */
export function ownerStepsText(appName: string, organization: string | null, repository: string | null): string {
  const allow = repository ? `Allow ${repository.slice(repository.indexOf('/') + 1)} (or all repositories)` : 'Choose the repositories GitSpace should read';
  return [
    `To install ${appName} on ${organization ?? 'your organization'}:`,
    `1. Open ${organization ? githubInstallationsUrl(organization) : 'https://github.com/organizations/<organization>/settings/installations'}`,
    `2. Under "Pending GitHub Apps installation requests", find ${appName} and choose Review.`,
    `3. ${allow}, then Install.`,
  ].join('\n');
}

export function OwnerSteps({ appName, organization, repository }: { appName: string; organization: string | null; repository: string | null }): ReactElement {
  const shape = useShape();
  return <div className={`flex flex-col gap-2 bg-surface-2 p-3 ${shape.container}`}>
    <span className="text-caption font-medium text-foreground">{organization ? `For an owner of ${organization}` : 'For an owner of the organization'}</span>
    <ol className="flex list-decimal flex-col gap-1 pl-5 text-caption text-muted-foreground">
      <li>Open <span className="font-mono text-foreground [overflow-wrap:anywhere]">{organization ? githubInstallationsUrl(organization).replace('https://', '') : 'github.com/organizations/<organization>/settings/installations'}</span></li>
      <li>Under <span className="text-foreground">Pending GitHub Apps installation requests</span>, find <span className="text-foreground">{appName}</span> and choose <span className="text-foreground">Review</span>.</li>
      <li>{repository ? <>Allow <span className="text-foreground">{repository.slice(repository.indexOf('/') + 1)}</span> (or all repositories)</> : 'Choose the repositories GitSpace should read'}, then <span className="text-foreground">Install</span>.</li>
    </ol>
    <span className="text-caption text-muted-foreground">GitHub also emails the owners about the request.{organization ? null : " Not sure which organization you picked? GitHub lists your requests on the App's install page."}</span>
  </div>;
}

export function CopyStepsButton({ text, label = 'Copy steps for the owner', variant = 'primary' }: { text: string; label?: string; variant?: 'primary' | 'secondary' }): ReactElement {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setFailed(false); }
    catch { setFailed(true); }
  };
  return <Button variant={variant} size="compact" type="button" leadingIcon={glyph(copied ? Check : Copy01)} onClick={() => void copy()}>{failed ? 'Copy failed: select the steps above' : copied ? 'Copied' : label}</Button>;
}

/** One step of getting access: done, current, or still to come. */
function Step({ state, title, detail }: { state: 'done' | 'current' | 'next'; title: ReactNode; detail?: ReactNode }): ReactElement {
  const shape = useShape();
  return <li className="flex gap-3">
    <span className={`mt-0.5 inline-flex size-5 shrink-0 items-center justify-center ${shape.bg} ${state === 'done' ? 'bg-foreground text-background' : state === 'current' ? 'bg-active text-foreground ring-1 ring-inset ring-border' : 'text-muted-foreground ring-1 ring-inset ring-border'}`}>
      {state === 'done' ? <Check width={12} height={12} strokeWidth={1.5} /> : state === 'current' ? <Clock width={12} height={12} strokeWidth={1.5} /> : null}
    </span>
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className={`text-body ${state === 'next' ? 'text-muted-foreground' : 'text-foreground'}`}>{title}</span>
      {detail ? <span className="text-caption text-muted-foreground">{detail}</span> : null}
    </span>
  </li>;
}

/** "Oct 31, 3:22 AM": when something happened on GitHub, in the reader's time zone. */
export function githubTime(iso: string): string {
  return new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** Opens the App's install page `onInstall` resolves to, holding the failure to show when it cannot. */
function useInstall(onInstall: () => Promise<string>): { installing: boolean; error: string | null; install(): Promise<void> } {
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const install = async () => {
    setInstalling(true);
    setError(null);
    try { window.location.assign(await onInstall()); }
    catch (cause) { setError(rpcErrorMessage(cause, 'Install GitHub App')); setInstalling(false); }
  };
  return { installing, error, install };
}

/** The other way in once the project has its cloud copy: a machine of the person's that can read the repository, attached
 * to the project, bridges it to GitHub. */
function MachineWayIn({ repository, onAttachMachine }: { repository: string; onAttachMachine(): void }): ReactElement {
  const shape = useShape();
  return <div className={`flex flex-col gap-2 bg-surface-2 p-3 ${shape.container}`}>
    <span className="text-caption font-medium text-foreground">Or attach a machine that can read it</span>
    <span className="text-caption text-muted-foreground">Attach one of your machines that can read <span className="font-mono text-foreground">{repository}</span> (its SSH key on GitHub: yours on your own machine, the team’s read-only key on a team machine) to this project, and GitSpace syncs with GitHub through that machine, using your own access. The App also adds pull requests, checks, automations and syncing without a machine.</span>
    <div className="flex flex-wrap gap-2"><Button variant="secondary" size="compact" type="button" leadingIcon={glyph(Monitor01)} onClick={onAttachMachine}>Attach a machine</Button></div>
  </div>;
}

/** An online machine of the account a project's repository can be copied through. */
export interface CopyMachine { id: string; label: string }

/** Copying a repository the cloud could not import through one of the person's online machines; `onCopy` hands the
 * machine's copy to `progress` as it runs, resolves once the machine copied the base branch in, and rejects with the
 * reason it could not. */
export interface MachineCopyProps { machines: readonly CopyMachine[]; onCopy(machineId: string, progress: (copy: ProjectCopyOperation) => void): Promise<void> }

/** The way in for a project whose cloud import was refused: one of the person's online machines that can read the
 * repository copies its base branch in with their own access. A failed copy shows its reason, with `alternative` naming
 * what else there is to do, and leaves the machine choice open. */
function MachineCopy({ target, lead, alternative, machines, onCopy }: MachineCopyProps & { target: string; lead: string; alternative: string }): ReactElement {
  const shape = useShape();
  const [chosen, setChosen] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);
  const [failure, setFailure] = useState<{ label: string; message: string } | null>(null);
  const [progress, setProgress] = useState<ProjectCopyOperation | null>(null);
  const machine = machines.find((candidate) => candidate.id === chosen) ?? machines[0] ?? null;
  const copy = async (through: CopyMachine) => {
    setCopying(true);
    setFailure(null);
    try { await onCopy(through.id, setProgress); }
    catch (cause) { setFailure({ label: through.label, message: rpcErrorMessage(cause, `Copy through ${through.label}`) }); }
    finally { setCopying(false); setProgress(null); }
  };
  return <div className={`flex flex-col gap-2 bg-surface-2 p-3 ${shape.container}`}>
    <span className="text-caption font-medium text-foreground">{lead}</span>
    <span className="text-caption text-muted-foreground">One of your machines that can read <span className="font-mono text-foreground [overflow-wrap:anywhere]">{target}</span> (with its SSH key: yours on your own machine, the team’s read-only key on a team machine) copies its base branch into GitSpace with your own access, then stays attached to this project to keep it in sync.</span>
    {machine === null
      ? <span role="status" className="text-caption text-muted-foreground">None of your machines is online. Start one that can read it, or add a computer in Settings → Machines.</span>
      : <div className="flex flex-wrap items-center gap-2">
        {machines.length > 1 ? <div className="w-48"><Select size="compact" value={machine.id} disabled={copying} onValueChange={setChosen}><SelectTrigger aria-label="Machine to copy through" /><SelectContent>{machines.map((candidate, index) => <SelectItem key={candidate.id} value={candidate.id} index={index}>{candidate.label}</SelectItem>)}</SelectContent></Select></div> : null}
        <Button variant="secondary" size="compact" type="button" loading={copying} leadingIcon={glyph(Monitor01)} onClick={() => void copy(machine)}>Copy through {machine.label}</Button>
      </div>}
    {progress?.state === 'running' ? <MachineCopyProgress copy={progress} /> : null}
    {failure ? <div role="alert" className="flex flex-col gap-1 text-caption">
      <span className="text-destructive">Copying through {failure.label} failed: {failure.message}</span>
      <span className="text-muted-foreground">{alternative}</span>
    </div> : null}
  </div>;
}

/**
 * The project page's card while its agent cannot read its repository and no machine bridges it. For a private GitHub
 * repository it offers both ways in, installing the account's App or a machine that can read the repository, and tracks
 * an App install; the machine copies the repository in while the cloud's import was refused (`awaitsCopy`), and is
 * attached to bridge an existing cloud copy otherwise. An SSH origin off GitHub is walled only while it waits for its
 * copy, and any repository whose import was refused offers the copy only. `onInstall` resolves to the App's install page
 * with the repository's owner chosen; `onAttachMachine` opens the project's Environment.
 */
export function RepositoryAccessCard({ access, copy, onInstall, onOpenSettings, onAttachMachine }: { access: BlockedProjectAccess; copy: MachineCopyProps; onInstall(): Promise<string>; onOpenSettings(): void; onAttachMachine(): void }): ReactElement {
  return access.state === 'awaits-copy'
    ? <OriginCopyCard origin={access.origin} copy={copy} />
    : access.state === 'needs-machine'
      ? <MachineOriginCard origin={access.origin} copy={copy} />
      : <GitHubAccessCard access={access} copy={copy} onInstall={onInstall} onOpenSettings={onOpenSettings} onAttachMachine={onAttachMachine} />;
}

/**
 * Project creation's "Connect repositories" step: how GitSpace will reach a repository no project holds yet
 * (`github.remoteAccess`). A private GitHub repository the App does not cover offers the App's next step in a new tab,
 * Check again, and the machine way in (`onUseMachine`); an SSH origin off GitHub names the machine way in. Both machine
 * ways in happen on the project page once the project exists. `onInstall` resolves to the App's install page.
 */
export function RemoteReachPanel({ reach, viaMachine, checking, onCheckAgain, onUseMachine, onInstall, onOpenSettings }: { reach: GitHubRemoteReach; viaMachine: boolean; checking: boolean; onCheckAgain(): void; onUseMachine(): void; onInstall(): Promise<string>; onOpenSettings(): void }): ReactElement {
  const shape = useShape();
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const access = reach.access;
  const install = async () => {
    setInstalling(true);
    setError(null);
    try { window.open(await onInstall(), '_blank', 'noopener,noreferrer'); }
    catch (cause) { setError(rpcErrorMessage(cause, 'Install GitHub App')); }
    finally { setInstalling(false); }
  };
  const machineLine = 'Once the project exists, one of your machines that can read it (with its SSH key: yours on your own machine, the team’s read-only key on a team machine) copies it in from the project page and keeps it in sync.';
  return <section aria-label="Repository access" className={`flex flex-col gap-2 bg-surface-2 p-3 ${shape.container}`}>
    <div className="flex items-start justify-between gap-3">
      <span className="min-w-0 font-mono text-caption text-muted-foreground [overflow-wrap:anywhere]">{reach.url}</span>
      {access.state === 'ready' ? <Badge variant="dot" size="compact" color="green">GitSpace Cloud</Badge>
        : access.state === 'needs-machine' || access.state === 'awaits-copy' || viaMachine ? <Badge variant="dot" size="compact" color="gray">Needs a machine</Badge>
          : access.state === 'requested' ? <Badge variant="dot" size="compact" color="amber">Waiting on {access.organization}</Badge>
            : access.state === 'not-selected' ? <Badge variant="dot" size="compact" color="amber">Repository not allowed</Badge>
              : <Badge variant="dot" size="compact" color="gray">Not connected</Badge>}
    </div>
    {access.state === 'ready'
      ? <p className="text-caption text-muted-foreground">GitSpace reads it itself: it is public, or your GitHub App covers it.</p>
      : access.state === 'needs-machine' || access.state === 'awaits-copy'
        ? <p className="text-caption text-muted-foreground">GitSpace reads an SSH origin only through one of your machines, with that machine’s SSH key. {machineLine}</p>
        : viaMachine
          ? <p className="text-caption text-muted-foreground">This repository is private, and you chose one of your machines instead of the App. {machineLine}</p>
          : <>
            {access.state === 'needs-app' && access.appName === null
              ? <p className="text-caption text-muted-foreground">This repository is private, and this account has no GitHub App yet. Create it in Settings → GitHub, then install it on {access.organization}, or use one of your machines that can read the repository.</p>
              : access.state === 'needs-app'
                ? <p className="text-caption text-muted-foreground">This repository is private, and your GitHub App, <span className="text-foreground">{access.appName}</span>, isn't installed on {access.organization}. If you're not an owner of {access.organization}, GitHub sends your install to its owners as a request.</p>
                : access.state === 'requested'
                  ? <><p className="text-caption text-muted-foreground">You asked to install <span className="text-foreground">{access.appName}</span> on {access.organization}. Only an organization owner can approve it.</p><OwnerSteps appName={access.appName} organization={access.organization} repository={access.repository} /></>
                  : <p className="text-caption text-muted-foreground"><span className="text-foreground">{access.appName}</span> is installed on {access.organization}, but only for selected repositories, and <span className="font-mono text-foreground">{access.repository.slice(access.repository.indexOf('/') + 1)}</span> isn't one of them. An owner adds it in the App's repository access.</p>}
            <div className="flex flex-wrap gap-2">
              {access.state === 'needs-app' && access.appName === null ? <Button variant="primary" size="compact" type="button" onClick={onOpenSettings}>Open Settings → GitHub</Button>
                : access.state === 'needs-app' ? <Button variant="primary" size="compact" type="button" loading={installing} trailingIcon={glyph(LinkExternal01)} onClick={() => void install()}>Install on {access.organization}</Button>
                  : access.state === 'requested' ? <CopyStepsButton text={ownerStepsText(access.appName, access.organization, access.repository)} />
                    : <Button variant="primary" size="compact" type="button" trailingIcon={glyph(LinkExternal01)} onClick={() => window.open(githubInstallationUrl(access.installation), '_blank', 'noopener,noreferrer')}>Add {access.repository.slice(access.repository.indexOf('/') + 1)} on GitHub</Button>}
              <Button variant="secondary" size="compact" type="button" loading={checking} onClick={onCheckAgain}>Check again</Button>
              <Button variant="ghost" size="compact" type="button" leadingIcon={glyph(Monitor01)} onClick={onUseMachine}>Use one of my machines instead</Button>
            </div>
          </>}
    {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
  </section>;
}

/** An SSH origin off GitHub waiting for its copy: one of the person's machines copies it in with that machine's SSH key. */
function MachineOriginCard({ origin, copy }: { origin: string; copy: MachineCopyProps }): ReactElement {
  const shape = useShape();
  return <section aria-label="Repository access" className={`flex w-full max-w-[560px] flex-col gap-4 border border-border bg-card p-5 ${shape.container}`}>
    <div className="flex items-start justify-between gap-3">
      <span className="min-w-0 font-mono text-caption text-muted-foreground [overflow-wrap:anywhere]">{origin}</span>
      <Badge variant="dot" size="compact" color="gray">Needs a machine</Badge>
    </div>
    <div className="flex flex-col gap-1.5">
      <h2 className="text-subtitle font-semibold text-foreground">Copy this repository in through one of your machines</h2>
      <p className="text-body text-muted-foreground">GitSpace reads an SSH origin only through one of your machines, with that machine’s SSH key. This project's agent and workspaces start once a machine copies it in.</p>
    </div>
    <MachineCopy target={origin} lead="Copy through a machine" alternative="Choose another machine that can read it." {...copy} />
  </section>;
}

/** A repository the cloud reads but could not import (private outside GitHub, larger than the import limit, or too large
 * to copy in the cloud). */
function OriginCopyCard({ origin, copy }: { origin: string; copy: MachineCopyProps }): ReactElement {
  const shape = useShape();
  return <section aria-label="Repository access" className={`flex w-full max-w-[560px] flex-col gap-4 border border-border bg-card p-5 ${shape.container}`}>
    <div className="flex items-start justify-between gap-3">
      <span className="min-w-0 font-mono text-caption text-muted-foreground [overflow-wrap:anywhere]">{origin}</span>
      <Badge variant="dot" size="compact" color="gray">Not copied yet</Badge>
    </div>
    <div className="flex flex-col gap-1.5">
      <h2 className="text-subtitle font-semibold text-foreground">Copy this repository in through one of your machines</h2>
      <p className="text-body text-muted-foreground">GitSpace couldn't import it itself: it is private outside GitHub, larger than Cloudflare Artifacts' 40 MB import limit, or too large to copy in the cloud, where Cloudflare Artifacts takes at most 64 MiB in one push. This project's agent and workspaces start once it is copied in.</p>
    </div>
    <MachineCopy target={origin} lead="Copy through a machine" alternative="Choose another machine that can read it." {...copy} />
  </section>;
}

function GitHubAccessCard({ access, copy, onInstall, onOpenSettings, onAttachMachine }: { access: GitHubBlockedAccess; copy: MachineCopyProps; onInstall(): Promise<string>; onOpenSettings(): void; onAttachMachine(): void }): ReactElement {
  const shape = useShape();
  const { installing, error, install } = useInstall(onInstall);
  const { repository, organization, appName } = access;
  const name = repository.slice(repository.indexOf('/') + 1);
  const badge = access.state === 'needs-app' ? <Badge variant="dot" size="compact" color="gray">Not connected</Badge>
    : access.state === 'requested' ? <Badge variant="dot" size="compact" color="amber">Waiting on {organization}</Badge>
      : <Badge variant="dot" size="compact" color="amber">Repository not allowed</Badge>;
  const alternative = access.state === 'needs-app' && access.appName === null ? 'Choose another machine that can read it, or create your GitHub App in Settings → GitHub and install it on its owner.'
    : access.state === 'needs-app' ? `Choose another machine that can read it, or install ${access.appName} on ${organization} instead.`
      : access.state === 'requested' ? `Choose another machine that can read it, or wait for an owner of ${organization} to approve ${access.appName}.`
        : `Choose another machine that can read it, or have an owner of ${organization} add ${name} to ${access.appName}.`;
  return <section aria-label="Repository access" className={`flex w-full max-w-[560px] flex-col gap-4 border border-border bg-card p-5 ${shape.container}`}>
    <div className="flex items-start justify-between gap-3">
      <span className="flex items-center gap-2 text-caption text-muted-foreground"><Lock01 width={14} height={14} strokeWidth={1.5} /><span className="font-mono">{repository}</span> · private</span>
      {badge}
    </div>
    {access.state === 'needs-app' && access.appName === null ? <>
      <div className="flex flex-col gap-1.5">
        <h2 className="text-subtitle font-semibold text-foreground">Create your GitHub App first, or use one of your machines</h2>
        <p className="text-body text-muted-foreground">This repository is private, and this account has no GitHub App yet. Create it in Settings → GitHub, then install it on {organization} from here, or use one of your machines that can read the repository.</p>
      </div>
      <div className="flex flex-wrap gap-2"><Button variant="primary" size="compact" type="button" onClick={onOpenSettings}>Open Settings → GitHub</Button></div>
    </> : access.state === 'needs-app' ? <>
      <div className="flex flex-col gap-1.5">
        <h2 className="text-subtitle font-semibold text-foreground">Install your GitHub App on {organization}, or use one of your machines</h2>
        <p className="text-body text-muted-foreground">This repository is private, and your GitHub App, <span className="text-foreground">{appName}</span>, isn't installed on {organization}. This project's agent and workspaces start once GitSpace can read it, through the App or through one of your machines.</p>
      </div>
      <p className="text-caption text-muted-foreground">If you're not an owner of {organization}, GitHub sends your install to its owners as a request, and this page tracks it.</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" size="compact" type="button" loading={installing} trailingIcon={glyph(LinkExternal01)} onClick={() => void install()}>Install on {organization}</Button>
      </div>
    </> : access.state === 'requested' ? <>
      <div className="flex flex-col gap-1.5">
        <h2 className="text-subtitle font-semibold text-foreground">Waiting for an owner of {organization} to approve</h2>
        <p className="text-body text-muted-foreground">You asked to install <span className="text-foreground">{access.appName}</span> on {organization}. Only an organization owner can approve it. GitSpace keeps the install and imports <span className="font-mono text-foreground">{name}</span> as soon as they do.</p>
      </div>
      <ol className="flex flex-col gap-3">
        <Step state="done" title="Requested by you" detail={`${githubTime(access.request.firstRequestedAt)}${access.request.times > 1 ? ` · asked ${access.request.times} times, last ${githubTime(access.request.lastRequestedAt)}` : ''}`} />
        <Step state="current" title={`An owner of ${organization} approves it on GitHub`} detail={`Pending · requested ${formatRelativeTime(new Date(access.request.firstRequestedAt))}`} />
        <Step state="next" title={`GitSpace imports ${name}`} detail="Starts on its own when GitHub reports the install." />
      </ol>
      <OwnerSteps appName={access.appName} organization={organization} repository={repository} />
      <div className="flex flex-wrap items-center gap-2">
        <CopyStepsButton text={ownerStepsText(access.appName, organization, repository)} />
        <Button variant="secondary" size="compact" type="button" trailingIcon={glyph(LinkExternal01)} onClick={() => window.open(githubInstallationsUrl(organization), '_blank', 'noopener,noreferrer')}>I'm an owner: open on GitHub</Button>
      </div>
    </> : <>
      <div className="flex flex-col gap-1.5">
        <h2 className="text-subtitle font-semibold text-foreground">Allow {name} in the App on {organization}</h2>
        <p className="text-body text-muted-foreground"><span className="text-foreground">{access.appName}</span> is installed on {organization}, but only for selected repositories, and <span className="font-mono text-foreground">{name}</span> isn't one of them. An owner adds it in the App's repository access.</p>
      </div>
      <ol className="flex flex-col gap-3">
        <Step state="done" title={`Installed on ${organization}`} detail={access.installation.repositories.length ? `Selected repositories: ${access.installation.repositories.map((full) => full.slice(full.indexOf('/') + 1)).join(', ')}` : 'No repositories selected'} />
        <Step state="current" title={`${name} added to the App's repositories`} detail={`GitHub → ${organization} settings → GitHub Apps → ${access.appName} → Configure → Repository access`} />
        <Step state="next" title={`GitSpace imports ${name}`} />
      </ol>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" size="compact" type="button" trailingIcon={glyph(LinkExternal01)} onClick={() => window.open(githubInstallationUrl(access.installation), '_blank', 'noopener,noreferrer')}>Add {name} on GitHub</Button>
        <CopyStepsButton variant="secondary" label="Copy steps for an owner" text={[`To let ${access.appName} read ${repository}:`, `1. Open ${githubInstallationUrl(access.installation)}`, `2. Under Repository access, add ${name} (or choose All repositories), then Save.`].join('\n')} />
      </div>
    </>}
    {access.awaitsCopy
      ? <MachineCopy target={repository} lead="Or copy it in through one of your machines" alternative={alternative} {...copy} />
      : <MachineWayIn repository={repository} onAttachMachine={onAttachMachine} />}
    {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
  </section>;
}

/**
 * The project page's toast while a machine bridges its repository. For a private GitHub repository, in place of the App:
 * which machine syncs (or that sync is paused while it is offline), and what the App would add, with the next step
 * towards it. For an SSH origin off GitHub, only that sync is paused while the machine is offline.
 */
export function useRepositoryBridgeToasts(bridged: { access: BridgedProjectAccess; bridge: GitHubProjectBridge } | null, onInstall: () => Promise<string>, onOpenSettings: () => void): void {
  const { installing, error, install } = useInstall(onInstall);
  const [copied, setCopied] = useState<'copied' | 'failed' | null>(null);
  const bridgeToast = ((): Toast | null => {
    if (!bridged) return null;
    const { access, bridge } = bridged;
    if (access.state === 'needs-machine') {
      return bridge.online ? null : { key: `repository-bridge:${access.origin}:${bridge.label}:offline`, tone: 'warning', persistent: true, message: `Origin sync paused: ${bridge.label} is offline.` };
    }
    const { repository, organization } = access;
    const name = repository.slice(repository.indexOf('/') + 1);
    const adds = 'for pull requests, checks, automations and syncing without a machine.';
    const lead = bridge.online ? `Syncs with GitHub through ${bridge.label}, using your own access.` : `GitHub sync paused: ${bridge.label} is offline.`;
    const steps = access.state === 'requested' ? ownerStepsText(access.appName, organization, repository) : null;
    const hint = access.state === 'needs-app' && access.appName === null ? `Create your GitHub App in Settings → GitHub, then install it on ${organization} ${adds}`
      : access.state === 'needs-app' ? `Install ${access.appName} on ${organization} ${adds}`
        : access.state === 'requested' ? `Waiting for an owner of ${organization} to approve ${access.appName}: only an organization owner can approve it.`
          : `${access.appName} is installed on ${organization}, but ${name} isn't one of its selected repositories. An owner adds it in the App's repository access.`;
    const action: Toast['action'] = access.state === 'needs-app' && access.appName === null ? { label: 'Open Settings → GitHub', onClick: onOpenSettings }
      : access.state === 'needs-app' ? { label: `Install on ${organization}`, onClick: () => void install(), pending: installing }
        : access.state === 'requested' ? { label: copied === 'copied' ? 'Copied' : 'Copy steps for the owner', onClick: () => void navigator.clipboard.writeText(ownerStepsText(access.appName, organization, repository)).then(() => setCopied('copied'), () => setCopied('failed')) }
          : { label: `Add ${name} on GitHub`, onClick: () => window.open(githubInstallationUrl(access.installation), '_blank', 'noopener,noreferrer') };
    return {
      key: `repository-bridge:${repository}:${access.state}:${bridge.label}:${bridge.online}`, tone: bridge.online ? 'info' : 'warning', persistent: true,
      // A failed copy shows the steps themselves, to select by hand.
      message: copied === 'failed' && steps !== null ? `${lead} ${hint}\n\nCopying failed. The steps for the owner:\n${steps}` : `${lead} ${hint}`,
      action,
    };
  })();
  useToasts([bridgeToast, error ? { key: `github-install:${error}`, tone: 'error', message: error } : null]);
}
