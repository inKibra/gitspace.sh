// Settings › Audit log, for Owners and Admins (TEAMS-DESIGN §9): who did what, newest first, by day. Filters: person (or
// any person, or GitSpace automation), kind, project (picked at the top, or team-wide), date range and text; the server
// filters, and Export reads the filtered log part by part as CSV or JSON. An entry's panel says everything about it. An
// Admin's rows of projects they are not in show the time, kind and project with who and what hidden (Q-A5). Removed
// people keep their name, marked removed.
import { Button, Select, SelectContent, SelectItem, SelectTrigger } from '@gitspace/ui';
import { SearchMd } from '@untitledui/icons';
import { useEffect, useState, type ReactNode } from 'react';
import { AUDIT_GROUPS, SYSTEM_ACTOR, type AuditGroup } from '@gitspace/protocol/audit';
import type { AuditFilter, AuditRow, PersonView } from '@gitspace/protocol/rpc-contract';
import { whyAccount } from '@gitspace/protocol/teams';
import { EmptyState } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { rpcClient } from '../rpc-client.js';
import { navigateProductUrl, SETTINGS_ITEM_PARAM, SETTINGS_PROJECT_PARAM } from '../routes.js';
import { useViewer } from '../SynchronizationProvider.js';
import { SettingsCanvas, Term, useSettingsProject, type SettingsHeading } from './frame.js';
import { ItemList, PanelSection, SidePanel, useOpenItem, type ListColumn, type ListGroup, type ListItem } from './list.js';
import { dateText, Fold } from './page-parts.js';
import type { SettingsPageProps } from './props.js';
import { Callout, ChoiceCards, FlowDialog, FlowError, Hint, Note, Pill, refusalOf, RowField, Summary, UserName } from './team-kit.js';

const KIND_LABEL: Readonly<Record<AuditGroup, string>> = {
  team: 'Team', prompt: 'Prompt', comment: 'Comment', handle: 'Handle', phase: 'Phase', approval: 'Approval', resource: 'Resource', setting: 'Setting', agent: 'Agent permission', bot: 'Bot',
};
const CONFIRMED = { passkey: 'a passkey', 'recovery-key': 'the recovery key' } as const;
const DAY_MS = 24 * 60 * 60_000;
/** Date ranges: `days` before today's start, null for any time. */
const RANGES: ReadonlyArray<{ id: string; label: string; days: number | null }> = [
  { id: 'all', label: 'Any time', days: null }, { id: 'today', label: 'Today', days: 0 }, { id: '7d', label: 'Last 7 days', days: 6 }, { id: '30d', label: 'Last 30 days', days: 29 },
];
const ANY_PERSON = 'any-person';

/** `teamWide`: only what belongs to no project; it counts only while no project is picked at the top. */
interface Filters { actor: string; kind: AuditGroup | 'all'; teamWide: boolean; range: string; text: string }
const NO_FILTERS: Filters = { actor: 'all', kind: 'all', teamWide: false, range: 'all', text: '' };

/** The log's filter for `filters` and the picked `project`, with the date range counted back from `now`'s day. */
export function auditFilter(filters: Filters, project: string | null, now: Date): AuditFilter {
  const days = RANGES.find((entry) => entry.id === filters.range)?.days ?? null;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return {
    ...(filters.actor === 'all' ? {} : filters.actor === ANY_PERSON ? { anyPerson: true } : { actor: filters.actor }),
    ...(filters.kind === 'all' ? {} : { group: filters.kind }),
    ...(project !== null ? { projectId: project } : filters.teamWide ? { projectId: null } : {}),
    ...(days === null ? {} : { from: new Date(start - days * DAY_MS).toISOString() }),
    ...(filters.text.trim() ? { text: filters.text.trim() } : {}),
  };
}

/** Reads the filtered log as `format`, part after part until the cursor ends, into one file's text. */
export async function exportAudit(filter: AuditFilter, format: 'csv' | 'json'): Promise<{ body: string; rows: number; truncated: boolean }> {
  const parts: string[] = [];
  const rows: unknown[] = [];
  let count = 0;
  let truncated = false;
  const read = async (cursor: { after: number; exported: number } | null): Promise<void> => {
    const part = await rpcClient.audit.export({ filter, format, cursor });
    if (part.status === 'error') throw new Error(refusalOf(part.error, 'Export the audit log'));
    if (format === 'csv') { if (part.value.body) parts.push(part.value.body); }
    else {
      const value: unknown = JSON.parse(part.value.body);
      if (Array.isArray(value)) rows.push(...value);
    }
    count += part.value.rows;
    truncated = part.value.truncated;
    if (part.value.cursor !== null) await read(part.value.cursor);
  };
  await read(null);
  return { body: format === 'csv' ? parts.join('\n') : JSON.stringify(rows, null, 2), rows: count, truncated };
}

function download(name: string, body: string, type: string): void {
  const url = URL.createObjectURL(new Blob([body], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

const clock = (at: string): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
/** Today, Yesterday, or the day. */
function dayName(at: string, now: Date): string {
  const day = new Date(at);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return day.getTime() >= start ? 'Today' : day.getTime() >= start - DAY_MS ? 'Yesterday' : dateText(at);
}

export function AuditLogPage({ projects, heading }: Pick<SettingsPageProps, 'projects'> & { heading: SettingsHeading }) {
  const viewer = useViewer();
  const refused = viewer === null ? 'Loading who you are…' : whyAccount(viewer.accountRole, 'account.audit');
  if (viewer === null || refused !== null) return <SettingsCanvas {...heading}><Note>{viewer === null ? refused : `${refused}.`}</Note></SettingsCanvas>;
  return <AuditLog heading={heading} viewerId={viewer.principalId} projects={projects} />;
}

interface EntryItem extends ListItem { row: AuditRow }

/** The log as `viewerId` reads it. `projects`: the projects they see. */
function AuditLog({ heading, viewerId, projects }: { heading: SettingsHeading; viewerId: string; projects: SettingsPageProps['projects'] }) {
  const { project, pick, picker } = useSettingsProject(projects);
  const { item: openId, open, close } = useOpenItem();
  const [filters, setFilters] = useState<Filters>(() => ({ ...NO_FILTERS, actor: new URLSearchParams(window.location.search).get('actor') ?? 'all' }));
  const [people, setPeople] = useState<readonly PersonView[]>([]);
  const [rows, setRows] = useState<readonly AuditRow[] | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(0);
  const [exporting, setExporting] = useState(false);
  const now = new Date();
  const filter = auditFilter(filters, project, now);
  const key = JSON.stringify(filter);
  useEffect(() => {
    let current = true;
    void rpcClient.people.list({}).then((answer) => { if (current && answer.status === 'ok') setPeople(answer.value); });
    return () => { current = false; };
  }, []);
  useEffect(() => {
    let current = true;
    setRows(null);
    setMore(0);
    void rpcClient.audit.list({ filter }).then((answer) => {
      if (!current) return;
      if (answer.status === 'error') { setError(refusalOf(answer.error, 'Read the audit log')); return; }
      setError(null);
      setRows(answer.value.entries);
      setCursor(answer.value.cursor);
    });
    return () => { current = false; };
  }, [key]);
  useEffect(() => {
    if (more === 0 || cursor === null) return;
    let current = true;
    void rpcClient.audit.list({ filter, cursor }).then((answer) => {
      if (!current) return;
      if (answer.status === 'error') { setError(refusalOf(answer.error, 'Read the audit log')); return; }
      setRows((shown) => [...(shown ?? []), ...answer.value.entries]);
      setCursor(answer.value.cursor);
    });
    return () => { current = false; };
  }, [more]);
  const set = (change: Partial<Filters>) => setFilters((value) => ({ ...value, ...change }));
  const person = new Map(people.map((entry) => [entry.principalId, entry]));
  const projectName = (id: string) => projects.find((entry) => entry.id === id)?.name ?? id;
  const words = [
    filters.actor === 'all' ? null : filters.actor === ANY_PERSON ? 'any person' : filters.actor === SYSTEM_ACTOR ? 'GitSpace automation' : person.get(filters.actor)?.displayName ?? filters.actor,
    filters.kind === 'all' ? null : KIND_LABEL[filters.kind],
    project !== null ? projectName(project) : filters.teamWide ? 'team-wide' : null,
    filters.range === 'all' ? null : RANGES.find((entry) => entry.id === filters.range)?.label ?? null,
    filters.text.trim() ? `“${filters.text.trim()}”` : null,
  ].filter((entry) => entry !== null);
  const clear = () => { setFilters(NO_FILTERS); if (project !== null) pick(null); };
  const items = (rows ?? []).map((row): EntryItem => ({
    id: String(row.id), name: row.redacted ? 'Hidden' : row.text, row,
    detail: <span data-audit-row={row.id} data-redacted={row.redacted ? '' : undefined}>{[KIND_LABEL[row.group], row.projectId ? projectName(row.projectId) : row.group === 'team' ? null : 'Team-wide', row.confirmedWith ? `confirmed with ${CONFIRMED[row.confirmedWith]}` : null].filter(Boolean).join(' · ')}{row.outcome === 'unknown' ? <span data-outcome="unknown"> · outcome unknown</span> : null}</span>,
  }));
  const columns: ListColumn<EntryItem>[] = [
    { id: 'who', label: 'Who', width: 210, cell: ({ row }) => <span data-audit-who={row.id}>{row.redacted ? <span className="text-muted-foreground">Hidden</span> : <><UserName name={row.actor} person={row.actorId === null ? undefined : person.get(row.actorId)} you={row.actorId === viewerId} />{row.via ? <span className="text-muted-foreground"> via {row.via}</span> : null}</>}</span> },
    { id: 'when', label: 'When', width: 80, stays: true, cell: ({ row }) => <time dateTime={row.at} className="tabular-nums">{clock(row.at)}</time> },
  ];
  const days = [...Map.groupBy(items, ({ row }) => dayName(row.at, now))].map(([title, entries]): ListGroup<EntryItem> => ({ title, items: entries }));
  const at = items.find(({ id }) => id === openId);
  /** The list again, for `projectId` or the project picked: from a panel, which covers it on a phone. */
  const showList = (projectId: string | null) => {
    const url = new URL(window.location.href);
    url.searchParams.delete(SETTINGS_ITEM_PARAM);
    if (projectId !== null) url.searchParams.set(SETTINGS_PROJECT_PARAM, projectId);
    navigateProductUrl(url, 'replace');
  };
  return <SettingsCanvas {...heading} picker={picker} actions={<Button variant="secondary" onClick={() => setExporting(true)}>Export…</Button>}
    panel={at ? <EntryPanel row={at.row} actor={at.row.actorId === null ? undefined : person.get(at.row.actorId)} you={at.row.actorId === viewerId} project={at.row.projectId === null ? null : projectName(at.row.projectId)} when={`${dayName(at.row.at, now)}, ${clock(at.row.at)}`}
      onActor={() => { if (at.row.actorId !== null) { setFilters({ ...NO_FILTERS, actor: at.row.actorId }); showList(null); } }}
      onProject={at.row.projectId === null || at.row.projectId === project || !projects.some((entry) => entry.id === at.row.projectId) ? null : () => showList(at.row.projectId)} onClose={close} /> : null}>
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filters">
        <Select value={filters.actor} onValueChange={(actor) => set({ actor })}><SelectTrigger aria-label="Person" /><SelectContent>
          <SelectItem value="all" index={0}>Everyone</SelectItem>
          <SelectItem value={ANY_PERSON} index={1}>Any person</SelectItem>
          <SelectItem value={SYSTEM_ACTOR} index={2}>GitSpace automation</SelectItem>
          {people.map((entry, index) => <SelectItem key={entry.principalId} value={entry.principalId} index={index + 3}>{entry.displayName ?? entry.email ?? entry.principalId}{entry.status === 'removed' ? ' (removed)' : ''}</SelectItem>)}
        </SelectContent></Select>
        <Select value={filters.range} onValueChange={(range) => set({ range })}><SelectTrigger aria-label="Date range" /><SelectContent>
          {RANGES.map((entry, index) => <SelectItem key={entry.id} value={entry.id} index={index}>{entry.label}</SelectItem>)}
        </SelectContent></Select>
        {project === null ? <Select value={filters.teamWide ? 'team' : 'all'} onValueChange={(where) => set({ teamWide: where === 'team' })}><SelectTrigger aria-label="Where" /><SelectContent>
          <SelectItem value="all" index={0}>Projects and team-wide</SelectItem>
          <SelectItem value="team" index={1}>Team-wide only</SelectItem>
        </SelectContent></Select> : null}
        <RowField className="ml-auto w-60 max-md:w-full" label="Search the log" icon={glyph(SearchMd)} placeholder="Search what happened" value={filters.text} onChange={(text) => set({ text })} />
      </div>
      <div role="group" aria-label="Kind" className="flex gap-1 overflow-x-auto">
        {(['all', ...AUDIT_GROUPS] as const).map((entry) => <Button key={entry} size="compact" className="shrink-0" variant={filters.kind === entry ? 'secondary' : 'ghost'} aria-pressed={filters.kind === entry} onClick={() => set({ kind: entry })}>{entry === 'all' ? 'All' : KIND_LABEL[entry]}</Button>)}
      </div>
      {words.length ? <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground" data-audit-filters="">
        <span>{rows !== null && cursor === null ? `${rows.length} ${rows.length === 1 ? 'entry' : 'entries'} · ` : ''}{words.join(' · ')}</span>
        <Button size="compact" variant="ghost" onClick={clear}>Clear filters</Button>
      </div> : null}
      {error ? <FlowError>{error}</FlowError> : rows === null ? <EmptyState title="Loading the log…" /> : rows.length === 0
        ? words.length ? <EmptyState title="Nothing matches." description="Clear a filter, or choose a longer time." action={<Button variant="tertiary" size="compact" onClick={clear}>Clear filters</Button>} /> : <EmptyState title="Nothing recorded yet." description="What people and agents do in the team appears here." />
        : <ItemList label="Audit log" nameLabel="What happened" columns={columns} groups={days} openId={openId} onOpen={open} />}
      {rows !== null && cursor !== null ? <div><Button variant="ghost" onClick={() => setMore((value) => value + 1)}>Show older</Button></div> : null}
      <Fold label="Who sees what">
        <ul className="flex list-disc flex-col gap-1.5 pl-5 text-body text-foreground">
          <li><strong className="font-medium">Owners</strong> see everything.</li>
          <li><strong className="font-medium">Admins</strong> see what is team-wide, and the projects they are in. For other projects they see when, what kind and which project, with who and what hidden.</li>
          <li><strong className="font-medium">Members</strong> can’t open the log.</li>
          <li>What someone did through an app is recorded as them, with the app named. People who were removed keep their name here.</li>
          <li>A secret’s value, and the answers people give a script, are never recorded.</li>
        </ul>
      </Fold>
    </div>
    {exporting ? <ExportFlow filter={filter} filters={words.join(' · ')} onClose={() => setExporting(false)} /> : null}
  </SettingsCanvas>;
}

/** Everything about one entry. `actor`: who did it, as they are now. `onProject`: null where the log shows that project
 * alone already, or the viewer isn't in it. */
function EntryPanel({ row, actor, you, project, when, onActor, onProject, onClose }: { row: AuditRow; actor: PersonView | undefined; you: boolean; project: string | null; when: string; onActor(): void; onProject: (() => void) | null; onClose(): void }) {
  const kept = new Date(row.at);
  kept.setFullYear(kept.getFullYear() + 1);
  const sponsor = actor?.bot?.sponsor?.name;
  const rows: Array<readonly [string, ReactNode]> = [
    ['Who', row.redacted ? 'Hidden' : <UserName key="who" name={row.actor} person={actor} you={you} />],
    ...(sponsor ? [['Sponsored by', sponsor] as const] : []),
    ...(row.via ? [['Through', `${row.via}, an MCP client`] as const] : []),
    ['When', `${dateText(row.at)}, ${clock(row.at)}`],
    ['Project', project ?? 'Team-wide'],
    ['Confirmed', row.confirmedWith ? `With ${CONFIRMED[row.confirmedWith]}` : 'Not asked for'],
    ['Kept until', dateText(kept.toISOString())],
  ];
  return <SidePanel id={String(row.id)} title={row.redacted ? 'Hidden' : row.text} badge={<Pill>{KIND_LABEL[row.group]}</Pill>} detail={when} onClose={onClose} footer={row.redacted ? undefined : <>
    {row.actorId === null ? null : <Button variant="tertiary" size="compact" onClick={onActor}>Everything by {row.actor}</Button>}
    {onProject ? <Button variant="tertiary" size="compact" onClick={onProject}>Everything in {project}</Button> : null}
  </>}>
    {row.redacted ? <Callout title="You’re not in this project."><span>Admins see that something happened there, not who did what. Join the project to read it.</span></Callout> : null}
    {row.outcome === 'unknown' ? <Callout warn title="Outcome unknown."><span>GitSpace asked for this and never heard whether it finished. It doesn’t repeat it by itself.</span></Callout> : null}
    <PanelSection title="Details"><Summary rows={rows} /></PanelSection>
    {row.group === 'handle' ? <Note>The handle of a workspace says who is <Term of="driving">driving</Term> it.</Note> : null}
  </SidePanel>;
}

/** `filters`: those that are on, in words; '' for none. */
function ExportFlow({ filter, filters, onClose }: { filter: AuditFilter; filters: string; onClose(): void }) {
  const [format, setFormat] = useState<'csv' | 'json'>('csv');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ rows: number; truncated: boolean } | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const file = await exportAudit(filter, format);
      download(`audit-log.${format}`, file.body, format === 'csv' ? 'text/csv' : 'application/json');
      setDone({ rows: file.rows, truncated: file.truncated });
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    setBusy(false);
  };
  if (done) return <FlowDialog id="export-audit" title={`Exported ${done.rows} ${done.rows === 1 ? 'row' : 'rows'}`} onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
    <p className="text-body text-foreground">audit-log.{format} is in your downloads.</p>
    {done.truncated ? <Hint>More matched than an export holds. Use a filter for the rest.</Hint> : null}
  </FlowDialog>;
  return <FlowDialog id="export-audit" title="Export the audit log" description={`Newest first. ${filters ? `Only what the filters show: ${filters}.` : 'No filter is on.'}`} onClose={onClose} footer={<>
    <Button variant="ghost" onClick={onClose}>Cancel</Button>
    <Button variant="primary" loading={busy} disabled={busy} onClick={() => void run()}>Export</Button>
  </>}>
    <ChoiceCards label="Format" value={format} onChange={(id) => setFormat(id === 'json' ? 'json' : 'csv')} choices={[{ id: 'csv', title: 'CSV', detail: 'For a spreadsheet' }, { id: 'json', title: 'JSON', detail: 'For a script' }]} />
    <Hint>An export holds up to 100,000 rows. Use a filter if you have more.</Hint>
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}
