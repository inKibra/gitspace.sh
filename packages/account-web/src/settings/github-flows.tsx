// What Team › GitHub does, each change in its dialog: installing the team's App on an organization, replacing its private
// key, uninstalling it, cancelling a request, clearing the installs GitSpace removed, and removing the App. Creating the
// App is a form on the page itself: GitHub's create page opens with a real browser POST.
import { GITHUB_REMOVED_KEPT, GitHubLoginSchema, type GitHubAppManifestForm, type GitHubAppOwner, type GitHubAppView, type GitHubInstallationView, type GitHubInstallRequestView, type GitHubState } from '@gitspace/protocol/github';
import { Button, Select, SelectContent, SelectItem, SelectTrigger, useShape } from '@gitspace/ui';
import { LinkExternal01 } from '@untitledui/icons';
import { useState } from 'react';
import { githubTime, rememberGitHubInstall } from '../GitHubAccess.js';
import { glyph } from '../glyph.js';
import { rpcClient } from '../rpc-client.js';
import { makeChange, valueOf, type ChangeLine } from './page-parts.js';
import { Act, ActionDialog, Callout, Facts, FlowDialog, FlowError, Hint, refusalOf, Row, RowField, Rows, Section } from './team-kit.js';

/** The App's settings page on GitHub, where its private keys are made and deleted. */
export function githubAppSettingsUrl(app: GitHubAppView): string {
  return app.owner.kind === 'organization' ? `https://github.com/organizations/${app.owner.login}/settings/apps/${app.slug}` : `https://github.com/settings/apps/${app.slug}`;
}

/** Opens GitHub's install page, remembering that this browser went there: GitHub may drop GitSpace's state on the way. */
async function openInstall(): Promise<void> {
  const { url } = await valueOf(rpcClient.github.install.start({}));
  rememberGitHubInstall(null);
  window.location.assign(url);
}

/** GitHub's manifest flow starts with a real browser POST; GitHub shows its create page, then redirects back here. */
function submitManifest({ action, manifest }: GitHubAppManifestForm): void {
  const form = document.createElement('form');
  form.method = 'post';
  form.action = action;
  form.hidden = true;
  const field = document.createElement('input');
  field.type = 'hidden';
  field.name = 'manifest';
  field.value = manifest;
  form.append(field);
  // Browsers navigate only for forms connected to the document.
  document.body.append(form);
  form.submit();
}

/** Creates the team's App. `refusal`: why the viewer may not, or null. */
export function CreateApp({ refusal }: { refusal: string | null }) {
  const [kind, setKind] = useState<GitHubAppOwner['kind']>('user');
  const [login, setLogin] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const organization = GitHubLoginSchema.safeParse(login.trim());
  const owner: GitHubAppOwner | null = kind === 'user' ? { kind: 'user' } : organization.success ? { kind: 'organization', login: organization.data } : null;
  const create = async () => {
    if (!owner) return;
    setPending(true);
    setError(null);
    try { submitManifest(await valueOf(rpcClient.github.app.start({ owner }))); }
    catch (cause) { setError(refusalOf(cause, 'Create the GitHub App')); }
    finally { setPending(false); }
  };
  const owners = [{ id: 'user', label: 'My GitHub account' }, { id: 'organization', label: 'An organization I administer' }];
  return <Section title="Create the team’s GitHub App" description="Without it, GitSpace reads a private repository only through a machine of yours.">
    <Rows label="Create the team’s GitHub App">
      <Row title="Who owns it" description="GitHub makes the App under this account.">
        <Select value={kind} onValueChange={(value) => setKind(value === 'organization' ? 'organization' : 'user')}><SelectTrigger aria-label="Who owns it" /><SelectContent>{owners.map((option, index) => <SelectItem key={option.id} value={option.id} index={index}>{option.label}</SelectItem>)}</SelectContent></Select>
      </Row>
      {kind === 'organization' ? <Row title="Organization" description="Its login, as in github.com/login. Only its administrators can create Apps for it.">
        <RowField label="Organization" placeholder="crumbco" value={login} onChange={setLogin} error={login.trim() && !organization.success ? 'That isn’t a GitHub login.' : null} />
      </Row> : null}
      <Row title="GitHub App" description="GitHub opens a page where you confirm its name, then brings you back here. GitSpace keeps its key in the team’s vault.">
        <Act reason={refusal} variant="primary" size="compact" loading={pending} disabled={!owner || pending} onClick={() => void create()}>Create GitHub App</Act>
      </Row>
    </Rows>
    {error ? <FlowError>{error}</FlowError> : null}
  </Section>;
}

export type GitHubFlow = { kind: 'install' | 'key' | 'removed' } | { kind: 'uninstall'; installation: GitHubInstallationView } | { kind: 'cancel'; request: GitHubInstallRequestView };

/** The open dialog. `onChanged`: reads the page's state again. `refusal`: why the viewer may not change the App. */
export function GitHubDialog({ flow, app, state, refusal, line, onChanged, onClose }: { flow: GitHubFlow; app: GitHubAppView; state: GitHubState; refusal: string | null; line: ChangeLine; onChanged(): Promise<void>; onClose(): void }) {
  const make = (operation: string, call: () => Promise<unknown>, done: string) => makeChange(line, operation, async () => { await call(); await onChanged(); onClose(); }, done);
  switch (flow.kind) {
    case 'install': return <ActionDialog id="github-install" title={`Install ${app.name} on GitHub`} description="GitHub opens its own page. There you pick the account and the repositories, and it brings you back." label="Continue to GitHub" onClose={onClose}
      act={async () => { try { await openInstall(); return null; } catch (error) { return refusalOf(error, 'Install the GitHub App'); } }}>
      <Facts title="What happens next" items={['On an account you own, it is installed at once', 'Elsewhere, GitHub sends its owners a request, and you follow it here']} />
      <Hint>To give one project access, start from that project instead. GitSpace then knows which organization you mean.</Hint>
    </ActionDialog>;
    case 'key': return <KeyDialog app={app} onClose={onClose} act={(privateKey) => make('Replace the private key', () => valueOf(rpcClient.github.app.rotateKey({ privateKey })), 'The private key is replaced. Delete the old one on GitHub.')} />;
    case 'uninstall': {
      const { account, projects, id } = flow.installation;
      return <ActionDialog id="github-uninstall" title={`Uninstall from ${account.login}?`} description={`This removes ${app.name} on GitHub, for the whole ${account.kind === 'organization' ? 'organization' : 'account'}.`} label={`Uninstall from ${account.login}`} onClose={onClose}
        act={() => make('Uninstall the App', () => valueOf(rpcClient.github.installation.uninstall({ installationId: id })), `The App is uninstalled from ${account.login}.`)}>
        <Facts title={projects.length ? `What stops for ${projects.map(({ name }) => name).join(', ')}` : 'What stops'} items={['Reading and syncing these private repositories', 'Pushes, pull requests and checks made as the App', 'GitHub’s events, for automations']} />
        <Hint>Workspaces keep their copies and branches. An owner can install it again.</Hint>
      </ActionDialog>;
    }
    case 'cancel': {
      const { id, organization } = flow.request;
      return <ActionDialog id="github-cancel" title="Cancel this request?" label="Forget request" close="Keep it" onClose={onClose}
        act={() => make('Cancel the request', () => valueOf(rpcClient.github.request.cancel({ requestId: id })), 'The request is forgotten.')}>
        <p className="text-body text-foreground">GitSpace forgets it. GitHub keeps it until an owner answers. To take it back there too, open the App’s install page and choose Cancel Request{organization ? ` next to ${organization}` : ''}.</p>
        <div><Button variant="tertiary" size="compact" trailingIcon={glyph(LinkExternal01)} onClick={() => window.open(`https://github.com/apps/${encodeURIComponent(app.slug)}/installations/select_target`, '_blank', 'noopener,noreferrer')}>Open GitHub</Button></div>
      </ActionDialog>;
    }
    case 'removed': return <RemovedDialog state={state} refusal={refusal} onClose={onClose} clear={() => make('Clear the list', () => valueOf(rpcClient.github.removed.clear({})), 'The list is cleared.')} />;
  }
}

function KeyDialog({ app, act, onClose }: { app: GitHubAppView; act(privateKey: string): Promise<string | null>; onClose(): void }) {
  const shape = useShape();
  const [privateKey, setPrivateKey] = useState('');
  const [unread, setUnread] = useState(false);
  return <ActionDialog id="github-key" title="Replace the private key" description="Make a new one on the App’s settings page on GitHub, and give it here. Then delete the old one there. GitSpace changes over only once GitHub accepts it." label="Replace key" ready={privateKey.trim() !== ''} act={() => act(privateKey)} onClose={onClose}>
    <div><Button variant="tertiary" size="compact" trailingIcon={glyph(LinkExternal01)} onClick={() => window.open(githubAppSettingsUrl(app), '_blank', 'noopener,noreferrer')}>Open on GitHub</Button></div>
    <label className="flex flex-col gap-1.5 text-body font-medium text-foreground">The key’s file
      <input type="file" accept=".pem" aria-label="Private key file" className="text-caption font-normal" onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        if (file) void file.text().then((text) => { setPrivateKey(text); setUnread(false); }, () => setUnread(true));
      }} /></label>
    {unread ? <FlowError>The file couldn’t be read.</FlowError> : null}
    <label className="flex flex-col gap-1.5 text-body font-medium text-foreground">Or paste it
      <textarea aria-label="Private key" rows={5} spellCheck={false} autoComplete="off" placeholder="-----BEGIN RSA PRIVATE KEY-----" value={privateKey} className={`${shape.input} w-full border border-border bg-surface-2 p-2 font-mono text-caption font-normal text-foreground`} onChange={(event) => setPrivateKey(event.currentTarget.value)} /></label>
  </ActionDialog>;
}

function RemovedDialog({ state, refusal, clear, onClose }: { state: GitHubState; refusal: string | null; clear(): Promise<string | null>; onClose(): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => { setBusy(true); setError(await clear()); setBusy(false); };
  return <FlowDialog id="github-removed" title="Installs GitSpace removed" description={`Nobody here asked for these, or nobody said they were yours in time, so GitSpace uninstalled them. It keeps the latest ${GITHUB_REMOVED_KEPT}.`} onClose={onClose} footer={<>
    <Act reason={refusal} variant="ghost" loading={busy} disabled={busy} onClick={() => void go()}>Clear the list</Act>
    <Button variant="primary" onClick={onClose}>Close</Button>
  </>}>
    <ul className="flex max-h-80 flex-col gap-2 overflow-y-auto text-caption">{state.removed.map((removed, index) => <li key={`${removed.account}:${removed.removedAt}:${index}`} className="flex items-baseline justify-between gap-3">
      <span className="min-w-0 truncate text-foreground">{removed.account} <span className="font-mono text-muted-foreground">by {removed.installedBy}</span></span>
      <span className="shrink-0 tabular-nums text-muted-foreground">{githubTime(removed.removedAt)}</span>
    </li>)}</ul>
    <Hint>Was one of them yours? Install it again from here, so GitSpace expects it.</Hint>
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}

/** Removes the App, then says what is left to do on GitHub. `app`: as it was when the dialog opened, since the page has
 * none once it is removed. `onRemoved` takes the page's state after it. */
export function RemoveAppDialog({ app, line, onRemoved, onClose }: { app: GitHubAppView; line: ChangeLine; onRemoved(state: GitHubState): void; onClose(): void }) {
  const [removed, setRemoved] = useState<{ deleteUrl: string; left: readonly string[]; people: number } | null>(null);
  if (removed) return <FlowDialog id="github-app-removed" title={`${app.name} is removed from GitSpace`} done onClose={onClose} footer={<>
    <Button variant="ghost" onClick={onClose}>Close</Button>
    <Button variant="primary" trailingIcon={glyph(LinkExternal01)} asChild><a href={removed.deleteUrl} target="_blank" rel="noopener noreferrer">Delete it on GitHub</a></Button>
  </>}>
    <p className="text-body text-foreground">The App itself is still on GitHub. GitHub lets only its owner, <span className="font-mono">{app.owner.login}</span>, delete it, on GitHub’s own page.</p>
    {removed.left.length ? <Callout warn title={`It could not be uninstalled from ${removed.left.join(', ')}.`}><span>Deleting the App on GitHub ends it there.</span></Callout> : null}
    {removed.people > 0 ? <Hint>{removed.people === 1 ? 'The GitHub sign-in of 1 person' : `The GitHub sign-ins of ${removed.people} people`} ended.</Hint> : null}
  </FlowDialog>;
  return <ActionDialog id="github-app-remove" title={`Remove ${app.name}?`} description="It is uninstalled from every account, and its keys are deleted." label="Remove the App" onClose={onClose}
    act={() => makeChange(line, 'Remove the GitHub App', async () => {
      const { state, ...rest } = await valueOf(rpcClient.github.app.remove({}));
      setRemoved(rest);
      onRemoved(state);
    }, 'The GitHub App is removed.')}>
    <Facts title="What stops" items={['GitHub’s events, and the automations they start', 'Checks made as the App', 'Agents pushing through the App', 'Joining the team with GitHub']} />
  </ActionDialog>;
}
