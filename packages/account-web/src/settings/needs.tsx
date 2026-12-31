// What waits for the viewer in Settings, from the one list the server reads (`needsYou.list`'s `settings`): the page
// Needs you, the band that heads each page with rows, and one row, which the Inbox shows too. A row's button opens its
// page with a word for what to open there (`?do=`), and that page answers it (`useNeedAction`). A row waiting for
// somebody the viewer asked is gray, and in no count.
import type { NeedPage, NeedPart, SettingsNeed } from '@gitspace/protocol/needs-you';
import { Button } from '@gitspace/ui';
import { useContext, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { EmptyState } from '../GitSpaceShell.js';
import { InboxSourcesContext, useNeedsYouRead, useRefreshNeedsYou } from '../inbox/data.js';
import { inspectionUrl, navigateProductUrl, ownSitesUrl, PROJECT_SETTINGS_PAGE_LABELS, projectSettingsUrl, settingsForUrl, SETTINGS_DO_PARAM, SETTINGS_ITEM_PARAM, SETTINGS_PAGE_LABELS, SETTINGS_PART_PARAM } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import { SettingsCanvas, Term, useAddressParam, useChangeLine, useSettingsProject, type SettingsHeading } from './frame.js';
import { valueOf } from './page-parts.js';
import type { SettingsPageProps } from './props.js';
import { FlowError, refusalOf, RowField } from './team-kit.js';

type Projects = SettingsPageProps['projects'];
export interface SettingsNeeds {
  /** What needs the viewer: what every band and count is cut from. */
  rows: readonly SettingsNeed[];
  /** What waits for somebody the viewer asked. */
  waiting: readonly SettingsNeed[];
  /** The parts that could not be read just now. */
  unread: readonly NeedPart[];
}
const NOTHING: SettingsNeeds = { rows: [], waiting: [], unread: [] };
export function useSettingsNeeds(): SettingsNeeds {
  const read = useContext(InboxSourcesContext)?.needsYou;
  return useMemo(() => read === undefined ? NOTHING
    : { rows: read.settings.filter(({ waitsFor }) => waitsFor === null), waiting: read.settings.filter(({ waitsFor }) => waitsFor !== null), unread: read.unread }, [read]);
}
/** Calls `read` when another row of `pages` came or one went: what this page read is from before. */
export function useNeedsChange(pages: readonly NeedPage[], read: () => void): void {
  const { rows, waiting } = useSettingsNeeds();
  const now = [...rows, ...waiting].filter(({ page }) => pages.includes(page)).map(({ id }) => id).sort().join('\n');
  const seen = useRef(now), latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    if (seen.current === now) return;
    seen.current = now;
    latest.current();
  }, [now]);
}
/** Whether a row is about `project`: one about no project in particular is about each. */
export const needIn = ({ projectIds }: SettingsNeed, project: string | null): boolean => project === null || projectIds === null || projectIds.includes(project);

/** The page a row is fixed on: a project's own Sites, the part of Your browsers its button means, or a page of Settings. */
function needPageUrl({ page, projectIds }: SettingsNeed, does: string): URL {
  if (page === 'project-sites') return projectIds?.[0] === undefined ? settingsForUrl('needs', null) : projectSettingsUrl(projectIds[0], 'sites');
  if (page !== 'my-browsers') return settingsForUrl(page, null);
  const url = ownSitesUrl();
  if (does !== 'sites') url.searchParams.delete(SETTINGS_PART_PARAM);
  return url;
}
/** The address a row's button opens. `read` opens the row's item and nothing more; `workspace` the row's workspace. */
export function needUrl(need: SettingsNeed, does: string): URL {
  if (does === 'workspace' && need.workspace !== null) return inspectionUrl(need.workspace.projectId, need.workspace.workspaceId);
  const url = needPageUrl(need, does);
  if (need.item === null) url.searchParams.delete(SETTINGS_ITEM_PARAM);
  else url.searchParams.set(SETTINGS_ITEM_PARAM, need.item);
  if (does === 'read') url.searchParams.delete(SETTINGS_DO_PARAM);
  else url.searchParams.set(SETTINGS_DO_PARAM, does);
  return url;
}
/** Answers what a row's button asked of this page, once `ready`: `act` opens a dialog or a panel for `item`, and never
 * changes anything by itself, since an address can be sent to somebody. It says whether it knew the word, which then
 * leaves the address; two parts of a page may each know some. */
export function useNeedAction(act: (does: string, item: string | null) => boolean, ready = true): void {
  const does = useAddressParam(SETTINGS_DO_PARAM), item = useAddressParam(SETTINGS_ITEM_PARAM);
  const latest = useRef(act);
  latest.current = act;
  useEffect(() => {
    if (does === null || !ready || !latest.current(does, item)) return;
    const url = new URL(window.location.href);
    url.searchParams.delete(SETTINGS_DO_PARAM);
    navigateProductUrl(url, 'replace');
  }, [does, item, ready]);
}

/** Where a row belongs: its projects and, away from its own page, that page. */
export function needWhere({ projectIds, page }: SettingsNeed, projects: Projects, full: boolean): string {
  const names = (projectIds ?? []).map((id) => projects.find((project) => project.id === id)?.name ?? 'Another project');
  const label = page === 'project-sites' ? `Project settings › ${PROJECT_SETTINGS_PAGE_LABELS.sites}` : SETTINGS_PAGE_LABELS[page];
  // A page the team and a person both have says whose it is.
  const named = Object.values(SETTINGS_PAGE_LABELS).filter((other) => other === label).length > 1 ? `${page.startsWith('my-') ? 'Your' : 'Team'} ${label.toLowerCase()}` : label;
  return [names.length > 2 ? `${names.length} projects` : names.join(' and '), full ? named : ''].filter(Boolean).join(' · ');
}

/** One row: what waits, where, why, and what to do about it. `main`: how its button looks where it stands. `onSaved`:
 * the viewer's own secret of that name was saved in it. */
export function NeedRow({ need, where, main, onSaved }: { need: SettingsNeed; where: string; main: 'primary' | 'tertiary'; onSaved?: (secret: string) => void }) {
  const { action, more, ask, note, text, title, waitsFor } = need;
  const button = ({ label, does }: SettingsNeed['action'], variant: 'primary' | 'tertiary' | 'ghost') => <Button key={does} variant={variant} size="compact" data-main={variant === 'ghost' ? undefined : ''} aria-label={`${label} ${title}`} onClick={() => navigateProductUrl(needUrl(need, does))}>{label}</Button>;
  const typed = ask !== null && waitsFor === null;
  return <div data-need={need.id} className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2 text-caption [overflow-wrap:anywhere]">
    <div className="flex min-w-0 flex-[1_1_16rem] flex-col gap-0.5">
      <span className="text-body font-medium text-foreground">{title}</span>
      {where ? <span className="text-muted-foreground">{where}</span> : null}
      {note ? <span className="text-foreground">{note}</span> : null}
      <span className={waitsFor === null ? 'text-foreground' : 'text-muted-foreground'}>{text}</span>
    </div>
    {typed ? <OwnSecret ask={ask} main={main} onSaved={onSaved} more={more === null ? null : button(more, 'ghost')} />
      : <span className="flex flex-wrap items-center gap-1.5">{more === null ? null : button(more, 'ghost')}{button(action, waitsFor === null ? main : 'ghost')}</span>}
  </div>;
}
/** The viewer's own secret, typed where it is asked for. */
function OwnSecret({ ask, main, more, onSaved }: { ask: NonNullable<SettingsNeed['ask']>; main: 'primary' | 'tertiary'; more: ReactNode; onSaved?: (secret: string) => void }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const refresh = useRefreshNeedsYou();
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!value) { setError('Paste it here first.'); return; }
    setSaving(true);
    try {
      await valueOf(rpcClient.secrets.personal.set({ ...ask, value }));
      setValue('');
      onSaved?.(ask.name);
      await refresh();
    } catch (cause) { setError(refusalOf(cause, `Save your ${ask.name}`)); }
    finally { setSaving(false); }
  };
  return <form aria-label={`Add your ${ask.name}`} onSubmit={(event) => void save(event)} className="flex basis-full flex-col gap-1.5">
    <div className="flex flex-wrap items-start gap-2">
      <RowField className="min-w-52 flex-1" type="password" label={`Your ${ask.name}`} placeholder="Paste it here" value={value} onChange={(next) => { setValue(next); setError(null); }} error={error} />
      <Button variant={main} type="submit" loading={saving} disabled={saving}>Save</Button>
      {more}
    </div>
    <span className="text-muted-foreground">Nobody can view it after you save it, including you. It is used only in <Term of="workspace">workspaces</Term> you’re <Term of="driving">driving</Term>.</span>
  </form>;
}

const AMBER = 'bg-[color-mix(in_oklab,var(--warning)_10%,transparent)] shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--warning)_45%,transparent)]';
/** Rows under one heading. When the row the viewer was on goes, the focus moves to the one that takes its place. */
function NeedList({ title, needs, projects, full, tone, onSaved, children }: { title: string; needs: readonly SettingsNeed[]; projects: Projects; full: boolean; tone: 'amber' | 'gray'; onSaved?: (secret: string) => void; children?: ReactNode }) {
  const list = useRef<HTMLUListElement>(null);
  const on = useRef<{ id: string; at: number } | null>(null);
  const ids = needs.map(({ id }) => id);
  const named = ids.join('\n');
  useEffect(() => {
    const was = on.current;
    if (was === null || ids.includes(was.id)) return;
    on.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const next = list.current?.children[Math.min(was.at, ids.length - 1)];
    (next?.querySelector<HTMLElement>('input, [data-main]') ?? document.querySelector<HTMLElement>('main'))?.focus();
  }, [named]);
  return <section aria-label={title} className={`mb-4 rounded-xl ${tone === 'amber' ? AMBER : 'bg-muted'}`}>
    {needs.length ? <>
      <h2 className={`px-4 pb-1 pt-3 text-body font-semibold ${tone === 'amber' ? 'text-foreground' : 'text-muted-foreground'}`}>{full && tone === 'amber' ? `${needs.length} ${needs.length === 1 ? 'item' : 'items'}` : `${title} · ${needs.length}`}</h2>
      <ul ref={list} className="flex flex-col divide-y divide-border">{needs.map((need, at) => <li key={need.id} onFocus={() => { on.current = { id: need.id, at }; }} className="flex px-4 py-2.5"><NeedRow need={need} where={needWhere(need, projects, full)} main="tertiary" onSaved={onSaved} /></li>)}</ul>
    </> : null}
    {children}
  </section>;
}

/** The band on `page`: exactly the rows its menu entry counts, less those of other projects than the one picked, which
 * it numbers; under it, what waits for somebody the viewer asked. */
export function NeedsBand({ page, projects }: { page: NeedPage; projects: Projects }) {
  const { rows, waiting } = useSettingsNeeds();
  const { project, pick } = useSettingsProject(projects);
  const all = rows.filter((need) => need.page === page), here = all.filter((need) => needIn(need, project)), more = all.length - here.length;
  const asked = waiting.filter((need) => need.page === page && needIn(need, project));
  return <>
    {all.length ? <NeedList title="Needs you" tone="amber" needs={here} projects={projects} full={false}>
      {more ? <p className="px-4 py-2.5 text-caption text-foreground">{more}{here.length ? ' more' : ''} {more === 1 ? 'needs' : 'need'} you in other projects. <button type="button" className="underline underline-offset-2" onClick={() => pick(null)}>Show</button></p> : null}
    </NeedList> : null}
    {asked.length ? <NeedList title="Waiting for others" tone="gray" needs={asked} projects={projects} full={false} /> : null}
  </>;
}

/** Settings › Needs you: every row, whatever page it belongs to. */
export function NeedsYouPage({ heading, projects }: { heading: SettingsHeading; projects: Projects }) {
  const { rows, waiting, unread } = useSettingsNeeds();
  const refresh = useRefreshNeedsYou(), read = useNeedsYouRead();
  const problem = read === 'failed' ? 'GitSpace couldn’t read what waits for you.' : unread.length ? `GitSpace couldn’t read what waits under ${unread.join(', ')}. Something may be missing here.` : null;
  const { project, pick, picker } = useSettingsProject(projects);
  const { line, said } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const here = rows.filter((need) => needIn(need, project)), more = rows.length - here.length, asked = waiting.filter((need) => needIn(need, project));
  const name = projects.find(({ id }) => id === project)?.name;
  return <SettingsCanvas {...heading} picker={picker} line={line}>
    {problem ? <div className="mb-4 flex flex-col items-start gap-2"><FlowError>{problem}</FlowError><Button variant="tertiary" size="compact" onClick={() => void refresh()}>Try again</Button></div> : null}
    {here.length ? <NeedList title="Needs you" tone="amber" needs={here} projects={projects} full onSaved={(secret) => said(`Your ${secret} is saved. ${rows.length > 1 ? `${rows.length - 1} left.` : 'Nothing else needs you.'}`)} />
      : read === 'reading' ? <EmptyState title="Loading what needs you…" />
      : problem ? null : <EmptyState title={`Nothing needs you${name === undefined ? '' : ` in ${name}`}.`} description="When an agent or a project waits for you, it appears here." />}
    {more ? <p className="my-3 text-caption text-muted-foreground">{more} more in other projects. <button type="button" className="underline underline-offset-2" onClick={() => pick(null)}>Show</button></p> : null}
    {asked.length ? <NeedList title="Waiting for others" tone="gray" needs={asked} projects={projects} full /> : null}
  </SettingsCanvas>;
}
