// Settings › Browsers. You › Browsers lists the viewer's own paired Chromes, and for a Member the team's too, where a
// Lead turns them on in their projects, and on a tab of its own the sites agents may open in the viewer's Chromes
// (`own-sites.tsx`); Team › Browsers, for Owners and Admins, lists every Chrome, with whose it is. The last row is the
// cloud browser, which every project has. A Chrome's panel says where it is on and what agents may do with it there, each
// switch saved at once with an Undo, and names, notes and unpairs it.
import { Badge, Button, Switch, TabsSubtle, TabsSubtleItem } from '@gitspace/ui';
import { Plus } from '@untitledui/icons';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BROWSER_POWER_LABELS, BROWSER_POWERS, type RuntimeAccountBrowserRelayStatus, type RuntimeProjectBrowserPreferences, type RuntimeProjectBrowserSettings } from '@gitspace/protocol-runtime';
import { useBrowserPlugins, useLinkedPairing, type BrowserPluginsState } from '../BrowserPlugins.js';
import { approveChrome, becomesProjectDefault, projectApprovals, withPower } from '../browser-approvals.js';
import { useOwnSites } from '../browser-sites.js';
import { EmptyState, StatusDot } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { formatRelativeTime } from '../relative-time.js';
import { navigateProductUrl, OWN_SITES_PART, ownSitesUrl, SETTINGS_PART_PARAM } from '../routes.js';
import type { SettingsPageProps } from './props.js';
import { SettingsCanvas, Term, useAddressParam, useChangeLine, useSettingsProject, type SettingsHeading } from './frame.js';
import { ItemList, ListBar, ListFilter, ListTabs, PanelSection, SidePanel, useOpenItem, type ListColumn, type ListItem } from './list.js';
import { useNeedAction, useNeedsChange } from './needs.js';
import { OwnSitesPart } from './own-sites.js';
import { PairChromeDialog, shortFingerprint, UpdateExtensionDialog } from './pair-chrome.js';
import { ScopeBadge } from './scope.js';
import { ActionDialog, Callout, Field, FlowError, Hint, refusalOf, Row, Rows, Summary } from './team-kit.js';

type Chrome = Extract<RuntimeAccountBrowserRelayStatus['pairings'][number], { state: 'confirmed' }>;
type Named = { id: string; name: string };
type Scope = 'all' | 'yours' | 'team' | 'people';
const SCOPE_LABEL: Readonly<Record<Scope, string>> = { all: 'All', yours: 'Yours', team: 'Team', people: 'People’s' };
/** `chrome` null: the cloud browser. `on`: the viewer's projects it is on in. */
interface BrowserItem extends ListItem { chrome: Chrome | null; on: readonly Named[]; whose: string }
const CLOUD = 'cloud-browser';
type Flow = { kind: 'edit' | 'unpair' | 'update'; chrome: Chrome };

const entryIn = (settings: RuntimeProjectBrowserSettings | undefined, pairingId: string) => settings?.browsers.find((entry) => entry.pairingId === pairingId);

/** A Chrome's state in words; `manages`: an old extension is the viewer's to update. */
function ChromeStatus({ chrome, manages }: { chrome: Chrome; manages: boolean }) {
  if (chrome.extension?.updateRequired) return <span className="inline-flex items-center gap-1.5"><StatusDot color={manages ? 'orange' : 'dim'} />Extension too old</span>;
  if (chrome.connected) return <>Online</>;
  return <span className="inline-flex items-center gap-1.5"><StatusDot color="dim" />Offline{chrome.seenAt ? ` · ${formatRelativeTime(new Date(chrome.seenAt))}` : ''}</span>;
}

export function BrowsersPage({ whose, heading, projects }: Pick<SettingsPageProps, 'projects'> & { whose: 'yours' | 'team'; heading: SettingsHeading }) {
  const browsers = useBrowserPlugins(projects);
  const { manage, pairing, setPairing } = useLinkedPairing();
  const { project, picker } = useSettingsProject(projects);
  const { item: openId, open, close } = useOpenItem();
  const { line, said, failed } = useChangeLine((cause) => refusalOf(cause, 'Undo the change'));
  const [picked, setPicked] = useState<Scope>('all');
  const [filter, setFilter] = useState('');
  const [flow, setFlow] = useState<Flow | null>(null);
  const sites = useOwnSites(whose === 'yours');
  const onSites = useAddressParam(SETTINGS_PART_PARAM) === OWN_SITES_PART && whose === 'yours';
  const showPart = (index: number) => {
    const url = ownSitesUrl();
    if (index === 0) url.searchParams.delete(SETTINGS_PART_PARAM);
    navigateProductUrl(url, 'replace');
  };
  // A link from a Chrome's popup (`manage`) opens its panel.
  const opening = useRef(manage);
  useEffect(() => { if (opening.current !== null) { open(opening.current); opening.current = null; } });
  const { relay } = browsers;
  const manager = relay?.teamManager ?? false;
  // You › Browsers of someone who has a Team page is their own; a Member's is every Chrome they see.
  const own = whose === 'yours' && manager;
  const listed = relay?.pairings.filter((entry) => own ? entry.yours : manager || entry.owner === null || entry.yours) ?? [];
  const items = listed.flatMap((entry): BrowserItem[] => {
    if (entry.state !== 'confirmed') return [];
    const defaults = projects.filter(({ id }) => browsers.settings[id]?.defaultPairingId === entry.pairingId).length;
    return [{
      id: entry.pairingId, name: entry.name, chrome: entry, on: projects.filter(({ id }) => entryIn(browsers.settings[id], entry.pairingId)?.approved),
      whose: entry.owner === null ? 'The team' : entry.yours ? 'You' : entry.owner.name,
      detail: [entry.platform ?? 'Chrome', entry.yourDefault ? 'your default' : defaults ? `default in ${defaults} ${defaults === 1 ? 'project' : 'projects'}` : null].filter((part) => part !== null).join(' · '),
    }];
  });
  const cloud: BrowserItem = { id: CLOUD, name: 'Cloud browser', detail: 'Built in', chrome: null, on: projects, whose: 'Built in' };
  const found = [...items, ...(own ? [] : [cloud])].filter((item) => [item.name, item.detail, item.whose, ...item.on.map(({ name }) => name)].join(' ').toLowerCase().includes(filter.trim().toLowerCase()));
  const scopes: readonly Scope[] = own ? [] : manager ? ['all', 'team', 'people'] : ['all', 'yours', 'team'];
  const scope = scopes.includes(picked) ? picked : 'all';
  const within = (id: Scope) => found.filter(({ chrome }) => id === 'all' || (id === 'team' ? chrome === null || chrome.owner === null : chrome !== null && (id === 'yours' ? chrome.yours : chrome.owner !== null)));
  // A Chrome that is off in the picked project, or for a Member a team Chrome off in all of theirs, sits below the rest.
  const off = ({ chrome, on }: BrowserItem) => chrome !== null && (project === null ? !manager && !chrome.yours && on.length === 0 : !on.some(({ id }) => id === project));
  const needs = ({ chrome }: BrowserItem) => chrome === null ? 2 : chrome.canManage && chrome.extension?.updateRequired ? 0 : 1;
  const shown = within(scope).sort((left, right) => needs(left) - needs(right) || left.name.localeCompare(right.name));
  const here = projects.find(({ id }) => id === project)?.name;
  const groups = [{ title: null, items: shown.filter((item) => !off(item)) }, { title: here ? `Off in ${here}` : 'Off in your projects', items: shown.filter(off) }];
  const badge = ({ chrome }: BrowserItem) => chrome === null ? <Badge>Built in</Badge> : <ScopeBadge whose={chrome.owner === null ? 'team' : chrome.yours ? 'yours' : { name: chrome.owner.name }} />;
  const onText = ({ chrome, on }: BrowserItem) => chrome === null || (on.length === projects.length && on.length > 1) ? 'All projects' : on.length === 0 ? 'Not in use' : `${on[0]?.name ?? ''}${on.length > 1 ? ` +${on.length - 1}` : ''}`;
  const columns: ListColumn<BrowserItem>[] = [
    ...(own ? [] : [{ id: 'whose', label: 'Belongs to', width: 140, cell: badge, by: (item: BrowserItem) => item.whose }]),
    // A narrow list has no Belongs to column, so whose it is sits under the status there.
    { id: 'status', label: 'Status', width: 170, stays: true, by: ({ chrome }) => chrome === null ? 'Available' : chrome.extension?.updateRequired ? 'Extension too old' : chrome.connected ? 'Online' : 'Offline',
      cell: (item) => <>{item.chrome === null ? 'Available' : <ChromeStatus chrome={item.chrome} manages={item.chrome.canManage} />}{own ? null : <div className="hidden pt-1 @max-[620px]:block">{badge(item)}</div>}</> },
    { id: 'on', label: 'On in', width: 160, cell: onText, by: onText },
  ];
  const pair = <Button variant="primary" leadingIcon={glyph(Plus)} onClick={() => setPairing({ projectId: project })}>Pair a Chrome…</Button>;
  // One that answered and waits to be checked is a row of Needs you, over the page.
  const started = listed.filter((entry) => entry.state === 'awaiting-key' && entry.canManage);
  const [discarding, setDiscarding] = useState<string | null>(null);
  useNeedAction((does, item) => {
    if (!['check', 'discard', 'update'].includes(does)) return false;
    const entry = listed.find(({ pairingId, canManage }) => pairingId === item && canManage);
    if (does === 'check' && entry?.state === 'pending-confirmation') setPairing({ projectId: null, pairingId: entry.pairingId });
    if (does === 'discard' && entry?.state === 'pending-confirmation') setDiscarding(entry.pairingId);
    if (does === 'update' && entry?.state === 'confirmed') setFlow({ kind: 'update', chrome: entry });
    return true;
  }, relay !== null);
  useNeedsChange(['browsers', 'my-browsers'], () => void browsers.refresh());
  const at = [...items, cloud].find(({ id }) => id === openId);
  const discard = async (pairingId: string) => {
    try { await browsers.forget(pairingId); said('That Chrome was forgotten. Nothing can use it.'); }
    catch (cause) { failed(refusalOf(cause, 'Forget the Chrome')); }
  };
  return <SettingsCanvas {...heading} picker={onSites ? undefined : picker} line={line} actions={!onSites && (shown.length || filter) ? pair : undefined}
    panel={at && relay && !onSites ? at.chrome ? <ChromePanel key={at.id} chrome={at.chrome} projects={projects} picked={project} browsers={browsers} onFlow={setFlow} said={said} failed={failed} line={line} onClose={close} />
      : <CloudPanel workspaces={relay.cloudWorkspaces} onClose={close} /> : null}>
    {whose === 'yours' ? <div className="mb-5"><TabsSubtle size="compact" aria-label="Your browsers" selectedIndex={onSites ? 1 : 0} onSelect={showPart} idPrefix="own-browsers">
      <TabsSubtleItem index={0} label={relay ? `Chromes · ${items.length}` : 'Chromes'} /><TabsSubtleItem index={1} label={sites.value ? `Sites · ${sites.value.sites.length}` : 'Sites'} />
    </TabsSubtle></div> : null}
    {onSites ? <OwnSitesPart sites={sites} line={{ said, failed }} /> : <>
    {browsers.error ? <div className="mb-3 flex flex-wrap items-center gap-2"><FlowError>{browsers.error}</FlowError><Button variant="tertiary" size="compact" onClick={() => void browsers.refresh()}>Try again</Button></div> : null}
    {started.length ? <section aria-label="Pairing" className="mb-6"><Rows label="Chromes being paired">{started.map((entry, index) => <Row key={entry.pairingId} index={index}
      title={`A Chrome${entry.owner === null ? ' for the team' : ''} hasn’t answered yet`} description="It answers once its code is typed into the extension.">
      <Button variant="ghost" size="compact" onClick={() => void discard(entry.pairingId)}>Discard</Button>
      <Button variant="primary" size="compact" onClick={() => setPairing({ projectId: null, pairingId: entry.pairingId })}>Continue…</Button>
    </Row>)}</Rows></section> : null}
    {!manager && relay && scope === 'all' && project === null && !filter && !items.some(({ chrome }) => chrome?.yours) ? <div className="mb-3"><Hint>You haven’t paired a Chrome. Agents use the cloud browser until they need a site you’re signed in to.</Hint></div> : null}
    <ListBar>
      {relay && scopes.length ? <ListTabs<Scope> label="Belongs to" tabs={scopes.map((id) => ({ id, label: SCOPE_LABEL[id], count: within(id).length }))} current={scope} onPick={setPicked} /> : null}
      <ListFilter rows={items.length} value={filter} onChange={setFilter} label="Filter browsers" />
    </ListBar>
    {shown.length ? relay === null ? null : <ItemList label="Browsers" columns={columns} groups={groups} openId={openId} onOpen={open} />
      : filter.trim() ? <EmptyState title={`No browser matches “${filter.trim()}”`} action={<Button variant="tertiary" size="compact" onClick={() => setFilter('')}>Clear filter</Button>} />
        : relay === null ? null : <EmptyState title={scope === 'people' ? 'Nobody has paired a Chrome of their own.' : 'You haven’t paired a Chrome.'} description="Agents can still use the cloud browser. Pair yours when they need a site you’re signed in to." action={scope === 'people' ? undefined : pair} />}
    {relay === null && !browsers.error ? <Hint>Loading browsers…</Hint> : null}
    </>}
    {pairing ? <PairChromeDialog request={pairing} startTeam={whose === 'team'} projects={projects} browsers={browsers} onClose={() => setPairing(null)}
      onPaired={(pairingId, name, on) => { said(`${name} is paired, and ${on.length ? `on in ${on.length === 1 ? projects.find(({ id }) => id === on[0])?.name ?? 'a project' : `${on.length} projects`}` : 'not in use yet'}.`); if (openId !== pairingId) open(pairingId); }} /> : null}
    {flow?.kind === 'update' ? <UpdateExtensionDialog name={flow.chrome.name} version={flow.chrome.extension?.version ?? null} browsers={browsers} onClose={() => setFlow(null)} /> : null}
    {flow?.kind === 'edit' ? <EditDialog chrome={flow.chrome} onClose={() => setFlow(null)} act={async (change) => {
      const { pairingId, name, note } = flow.chrome;
      try { await browsers.updateChrome(pairingId, change); } catch (cause) { return refusalOf(cause, 'Save its name and note'); }
      setFlow(null);
      said(`${change.name} is saved.`, () => browsers.updateChrome(pairingId, { name, note }));
      return null;
    }} /> : null}
    {flow?.kind === 'unpair' ? <ActionDialog id="unpair-chrome" title={`Unpair ${flow.chrome.name}?`} label="Unpair" onClose={() => setFlow(null)} act={async () => {
      try { await browsers.forget(flow.chrome.pairingId); } catch (cause) { return refusalOf(cause, 'Unpair the Chrome'); }
      setFlow(null);
      close();
      said(`${flow.chrome.name} is unpaired.`);
      return null;
    }}><p className="text-body text-foreground">Agents stop using it in every project{flow.chrome.agentsUsing ? `, ${flow.chrome.agentsUsing} ${flow.chrome.agentsUsing === 1 ? 'agent' : 'agents'} right now` : ''}. Using it again means pairing it again.</p></ActionDialog> : null}
    {discarding ? <ActionDialog id="discard-chrome" title="Discard this Chrome?" label="Discard" onClose={() => setDiscarding(null)} act={async () => {
      try { await browsers.forget(discarding); } catch (cause) { return refusalOf(cause, 'Forget the Chrome'); }
      setDiscarding(null);
      said('That Chrome was forgotten. Nothing can use it.');
      return null;
    }}><p className="text-body text-foreground">Nobody compared its fingerprint yet. Using it means pairing it again.</p></ActionDialog> : null}
  </SettingsCanvas>;
}

function EditDialog({ chrome, act, onClose }: { chrome: Chrome; act(change: { name: string; note: string }): Promise<string | null>; onClose(): void }) {
  const [name, setName] = useState(chrome.name);
  const [note, setNote] = useState(chrome.note);
  return <ActionDialog id="edit-chrome" title="Name and note" label="Save" ready={name.trim() !== ''} act={() => act({ name: name.trim(), note: note.trim() })} onClose={onClose}>
    <Field label="Name" value={name} onChange={setName} />
    <Field label="Note for agents" value={note} onChange={setNote} placeholder="Signed in to the supplier portal" />
  </ActionDialog>;
}

function CloudPanel({ workspaces, onClose }: { workspaces: number; onClose(): void }) {
  return <SidePanel id={CLOUD} title="Cloud browser" badge={<Badge>Built in</Badge>} detail="Available" onClose={onClose}>
    <p className="text-body text-foreground">Built in and on in every project, with its own profile for each <Term of="workspace">workspace</Term>. It isn’t limited to a project’s approved sites. There is nothing to set.</p>
    <Summary rows={[['Open now', workspaces === 0 ? 'Nowhere' : `In ${workspaces} ${workspaces === 1 ? 'workspace' : 'workspaces'}`]]} />
  </SidePanel>;
}

/** How many projects a Chrome's panel lists before those where it is off fold. */
const PROJECTS_SHOWN = 6;

/** One Chrome. `picked`: the project picked at the top, which comes first where it is off. */
function ChromePanel({ chrome, projects, picked, browsers, onFlow, said, failed, line, onClose }: {
  chrome: Chrome; projects: readonly Named[]; picked: string | null; browsers: BrowserPluginsState; onFlow(flow: Flow): void; said(text: string, undo?: () => Promise<void>): void; failed(text: string): void; line: ReactNode; onClose(): void;
}) {
  const { pairingId, name, owner, canManage } = chrome;
  const [all, setAll] = useState(false);
  const [details, setDetails] = useState(false);
  const [busy, setBusy] = useState(false);
  // An Undo pressed later saves over the project's settings of that moment.
  const latest = useRef(browsers);
  latest.current = browsers;
  const save = async (projectId: string, change: (settings: RuntimeProjectBrowserSettings) => RuntimeProjectBrowserPreferences) => {
    const settings = latest.current.settings[projectId];
    if (settings) await latest.current.updateProject(projectId, settings.revision, change(settings));
  };
  const change = async (projectId: string, make: (settings: RuntimeProjectBrowserSettings) => RuntimeProjectBrowserPreferences, text: string) => {
    const was = browsers.settings[projectId];
    if (!was) return;
    const before = projectApprovals(was).find((entry) => entry.pairingId === pairingId);
    setBusy(true);
    try {
      await save(projectId, make);
      // Back to this Chrome's approval and the default as they were; the project's other Chromes stay as they are then.
      said(text, () => save(projectId, (now) => ({
        defaultPairingId: before === undefined && was.defaultPairingId === pairingId ? null : was.defaultPairingId,
        approvals: [...projectApprovals(now).filter((entry) => entry.pairingId !== pairingId), ...(before ? [before] : [])],
      })));
    } catch (cause) { failed(refusalOf(cause, `Change ${name}`)); }
    finally { setBusy(false); }
  };
  const rank = ({ id }: Named) => entryIn(browsers.settings[id], pairingId)?.approved ? 0 : id === picked ? 1 : 2;
  const ordered = [...projects].sort((left, right) => rank(left) - rank(right));
  const on = ordered.filter((entry) => rank(entry) === 0);
  const folded = Math.max(PROJECTS_SHOWN, on.length + (picked && !on.some(({ id }) => id === picked) ? 1 : 0));
  const old = chrome.extension?.updateRequired === true;
  const powersSupported = projects.some(({ id }) => entryIn(browsers.settings[id], pairingId)?.powersSupported);
  const anyone = projects.some(({ id }) => entryIn(browsers.settings[id], pairingId)?.canApprove);
  const setDefault = async () => {
    const before = browsers.relay?.pairings.find((entry) => entry.yourDefault)?.pairingId ?? null;
    setBusy(true);
    try {
      await browsers.setDefault(chrome.yourDefault ? null : pairingId);
      said(chrome.yourDefault ? 'You have no default Chrome.' : `${name} is your default.`, () => latest.current.setDefault(before));
    } catch (cause) { failed(refusalOf(cause, 'Save your default Chrome')); }
    finally { setBusy(false); }
  };
  const update = <Button variant={old ? 'primary' : 'tertiary'} size="compact" onClick={() => onFlow({ kind: 'update', chrome })}>Update…</Button>;
  const footer = <>
    {/* A relay that keeps no defaults reports no `yourDefault`. */}
    {chrome.yours && chrome.yourDefault !== undefined ? <Button variant="tertiary" size="compact" disabled={busy} onClick={() => void setDefault()}>{chrome.yourDefault ? 'Clear default' : 'Make my default'}</Button> : null}
    {canManage ? <Button variant="tertiary" size="compact" onClick={() => onFlow({ kind: 'edit', chrome })}>Name and note…</Button> : null}
    {chrome.canUnpair ? <Button variant="ghost" size="compact" className="ml-auto text-destructive" onClick={() => onFlow({ kind: 'unpair', chrome })}>Unpair…</Button> : null}
  </>;
  return <SidePanel id={pairingId} title={name} badge={<ScopeBadge whose={owner === null ? 'team' : chrome.yours ? 'yours' : { name: owner.name }} />} line={line} onClose={onClose}
    detail={<><ChromeStatus chrome={chrome} manages={canManage} /><span>{[chrome.chromeVersion ? `Chrome ${chrome.chromeVersion}` : 'Chrome', chrome.platform, chrome.yourDefault ? 'your default' : null].filter((part) => part !== null).join(' · ')}</span></>}
    footer={chrome.canUnpair || canManage || chrome.yours ? footer : null}>
    {old ? <Callout warn={canManage} title="Its extension is too old." actions={canManage ? update : undefined}><span>Agents can’t use this Chrome until {canManage ? 'you update it' : `${owner === null ? 'an Owner or Admin' : owner.name} updates it`}.</span></Callout>
      : chrome.connected && !powersSupported ? <Callout title="Update the extension to 5.11." actions={canManage ? update : undefined}><span>Agents can use this Chrome. The extra permissions below, such as recording video, don’t work until then.</span></Callout> : null}
    <PanelSection title="On in">
      {on.length ? null : <p>{projects.length ? 'Not in use. Choose a project to use it in.' : 'There is no project yet to use it in.'}</p>}
      <ul className="flex flex-col divide-y divide-border">{(all ? ordered : ordered.slice(0, folded)).map((project) => {
        const settings = browsers.settings[project.id];
        const entry = entryIn(settings, pairingId);
        const approved = entry?.approved ?? false;
        const may = entry?.canApprove ?? false;
        const powers = entry?.powers ?? [];
        return <li key={project.id} data-project={project.id} className="flex flex-col gap-1.5 py-2">
          <div className="flex items-center justify-between gap-3">
            <span className="min-w-0 [overflow-wrap:anywhere]">{project.name}{!approved && may && settings && becomesProjectDefault(settings, pairingId) ? <span className="block text-caption text-muted-foreground">Becomes the default</span> : null}</span>
            {may ? <Switch aria-label={`On in ${project.name}`} label="" checked={approved} disabled={busy} onToggle={() => void change(project.id, (now) => approved
              ? { defaultPairingId: now.defaultPairingId === pairingId ? null : now.defaultPairingId, approvals: projectApprovals(now).filter((item) => item.pairingId !== pairingId) } : approveChrome(now, pairingId), `${name} is ${approved ? 'off' : 'on'} in ${project.name}.`)} />
              : <span className="text-caption text-muted-foreground">{approved ? 'On' : 'Off'}</span>}
          </div>
          {approved ? <div role="group" aria-label={`What agents may do in ${project.name}`} className="flex flex-col border-l-2 border-border pl-2">
            {may ? BROWSER_POWERS.map((power) => <Switch key={power} size="compact" aria-label={`${BROWSER_POWER_LABELS[power]} in ${project.name}`} label={BROWSER_POWER_LABELS[power]} checked={powers.includes(power)} disabled={busy}
              onToggle={() => void change(project.id, (now) => withPower(now, pairingId, power, !powers.includes(power)), `${BROWSER_POWER_LABELS[power].replace(/ \(.*/u, '')} is ${powers.includes(power) ? 'off' : 'on'} for ${name} in ${project.name}.`)} />)
              : <span className="text-caption text-muted-foreground">{powers.length ? powers.map((power) => BROWSER_POWER_LABELS[power]).join(', ') : 'No extra permissions'}</span>}
            {owner !== null ? null : settings?.defaultPairingId === pairingId ? <span className="px-2 pt-1 text-caption text-muted-foreground">This project’s default</span>
              : may && !old ? <div className="pt-1"><Button variant="tertiary" size="compact" aria-label={`Make it ${project.name}’s default`} disabled={busy} onClick={() => void change(project.id, (now) => ({ defaultPairingId: pairingId, approvals: projectApprovals(now) }), `${name} is ${project.name}’s default.`)}>Make it this project’s default</Button></div> : null}
          </div> : null}
        </li>;
      })}</ul>
      {ordered.length > folded ? <div><Button variant="tertiary" size="compact" onClick={() => setAll((now) => !now)}>{all ? 'Show fewer' : `Show ${ordered.length - folded} more, all off`}</Button></div> : null}
      {anyone || projects.length === 0 ? null : <Hint>{owner === null ? 'A project’s Lead, an Owner or an Admin' : owner.name} can turn it on or off for a project.</Hint>}
      <Hint>{owner === null ? <>Agents reach only sites approved for the <Term of="workspace">workspace</Term>. A project’s default is used when a request names no Chrome, after the person’s own default.</>
        : <>Used only in <Term of="workspace">workspaces</Term> {chrome.yours ? 'you’re' : `${owner.name} is`} <Term of="driving">driving</Term>. It opens a site only when the project and {chrome.yours ? 'your' : 'their'} own list allow it.</>}</Hint>
    </PanelSection>
    {chrome.note || canManage ? <PanelSection title="Note for agents"><p className="[overflow-wrap:anywhere]">{chrome.note || <span className="text-muted-foreground">None. Say which account it is signed in to.</span>}</p></PanelSection> : null}
    <section aria-label="Details" className="flex flex-col gap-2">
      <div className="-ml-2"><Button variant="ghost" size="compact" aria-expanded={details} onClick={() => setDetails((now) => !now)}>Details</Button></div>
      {details ? <Summary rows={[
        ['Extension', chrome.extension?.version ?? 'Not reported yet'], ['Fingerprint', <span key="fingerprint" className="font-mono" title={`SHA-256 ${chrome.pairedKeyFingerprint}`}>{shortFingerprint(chrome.pairedKeyFingerprint)}</span>],
        ['Paired', chrome.pairedAt ? new Date(chrome.pairedAt).toLocaleDateString() : 'Before GitSpace recorded when'], ['Agents using it', chrome.agentsUsing ? `${chrome.agentsUsing} now` : 'None'],
      ]} /> : null}
    </section>
  </SidePanel>;
}
