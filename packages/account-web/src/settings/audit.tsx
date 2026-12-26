// Settings › Audit log, for Owners and Admins (TEAMS-DESIGN §9): who did what, newest first. Filters: person (or any
// person, or GitSpace automation), kind, project (or account-wide), date range and text; they filter the list, and
// Export reads the filtered log part by part as CSV or JSON. An Admin's rows of projects they are not in show the time,
// kind and project with who and what hidden (Q-A5). Removed people keep their name, marked removed.
import { Button, InputField, InputGroup, Select, SelectContent, SelectItem, SelectTrigger } from '@gitspace/ui';
import { Download01, SearchMd } from '@untitledui/icons';
import { useEffect, useState } from 'react';
import { AUDIT_GROUPS, SYSTEM_ACTOR, type AuditGroup } from '@gitspace/protocol/audit';
import type { AuditFilter, AuditRow, PersonView } from '@gitspace/protocol/rpc-contract';
import { whyAccount } from '@gitspace/protocol/teams';
import { glyph } from '../glyph.js';
import { rpcClient } from '../rpc-client.js';
import type { SettingsPageProps } from '../SettingsPage.js';
import { useViewer } from '../SynchronizationProvider.js';
import { SettingsCanvas, useSettingsProject, type SettingsHeading } from './frame.js';
import { FlowDialog, FlowError, Hint, Note, Pill, Row, Rows, Section, UserName, refusalOf } from './team-kit.js';

const KIND_LABEL: Readonly<Record<AuditGroup, string>> = {
  team: 'Team', prompt: 'Prompt', comment: 'Comment', handle: 'Handle', phase: 'Phase', approval: 'Approval', resource: 'Resource', setting: 'Setting', agent: 'Agent permission', bot: 'Bot',
};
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

export function AuditLogPage({ projects, heading }: Pick<SettingsPageProps, 'projects'> & { heading: SettingsHeading }) {
  const viewer = useViewer();
  const { project, pick, picker } = useSettingsProject(projects);
  const refused = viewer === null ? 'Loading who you are…' : whyAccount(viewer.accountRole, 'account.audit');
  return <SettingsCanvas {...heading} picker={refused === null ? picker : undefined}>
    {viewer === null ? <Note>{refused}</Note> : refused !== null ? <Note>{refused}.</Note> : <AuditLog viewerId={viewer.principalId} projects={projects} project={project} onPick={pick} />}
  </SettingsCanvas>;
}

/** The log as `viewerId` reads it. `projects`: the projects they see; `project`: the one picked at the top. */
function AuditLog({ viewerId, projects, project, onPick }: { viewerId: string; projects: SettingsPageProps['projects']; project: string | null; onPick(projectId: string | null): void }) {
  const [filters, setFilters] = useState<Filters>(() => ({ ...NO_FILTERS, actor: new URLSearchParams(window.location.search).get('actor') ?? 'all' }));
  const [people, setPeople] = useState<readonly PersonView[]>([]);
  const [rows, setRows] = useState<readonly AuditRow[] | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(0);
  const [exporting, setExporting] = useState(false);
  const filter = auditFilter(filters, project, new Date());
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
  const shown = [
    filters.actor === 'all' ? null : filters.actor === ANY_PERSON ? 'any person' : filters.actor === SYSTEM_ACTOR ? 'GitSpace automation' : person.get(filters.actor)?.displayName ?? filters.actor,
    filters.kind === 'all' ? null : KIND_LABEL[filters.kind],
    project !== null ? projectName(project) : filters.teamWide ? 'team-wide' : null,
    filters.range === 'all' ? null : RANGES.find((entry) => entry.id === filters.range)?.label ?? null,
    filters.text.trim() ? `“${filters.text.trim()}”` : null,
  ].filter((entry) => entry !== null);
  return <Section title="Activity" description="A person’s MCP client is recorded as that person, with the client named. Removed people keep their name here."
    actions={<Button variant="secondary" leadingIcon={glyph(Download01)} onClick={() => setExporting(true)}>Export</Button>}>
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filters">
      <Select value={filters.actor} onValueChange={(actor) => set({ actor })}><SelectTrigger aria-label="Person" /><SelectContent>
        <SelectItem value="all" index={0}>Everyone</SelectItem>
        <SelectItem value={ANY_PERSON} index={1}>Any person</SelectItem>
        <SelectItem value={SYSTEM_ACTOR} index={2}>GitSpace automation</SelectItem>
        {people.map((entry, index) => <SelectItem key={entry.principalId} value={entry.principalId} index={index + 3}>{entry.displayName ?? entry.email ?? entry.principalId}{entry.status === 'removed' ? ' (removed)' : ''}</SelectItem>)}
      </SelectContent></Select>
      {project === null ? <Select value={filters.teamWide ? 'team' : 'all'} onValueChange={(where) => set({ teamWide: where === 'team' })}><SelectTrigger aria-label="Where" /><SelectContent>
        <SelectItem value="all" index={0}>Projects and team-wide</SelectItem>
        <SelectItem value="team" index={1}>Team-wide only</SelectItem>
      </SelectContent></Select> : null}
      <Select value={filters.range} onValueChange={(range) => set({ range })}><SelectTrigger aria-label="Date range" /><SelectContent>
        {RANGES.map((entry, index) => <SelectItem key={entry.id} value={entry.id} index={index}>{entry.label}</SelectItem>)}
      </SelectContent></Select>
      <InputGroup size="compact" className="w-64"><InputField index={0} label="Search the log" labelHidden icon={glyph(SearchMd)} placeholder="Search what happened" value={filters.text} onChange={(text) => set({ text })} /></InputGroup>
    </div>
    <div role="group" aria-label="Kind" className="flex flex-wrap gap-1.5">
      {(['all', ...AUDIT_GROUPS] as const).map((entry) => <Button key={entry} size="compact" variant={filters.kind === entry ? 'secondary' : 'ghost'} aria-pressed={filters.kind === entry} onClick={() => set({ kind: entry })}>{entry === 'all' ? 'All' : KIND_LABEL[entry]}</Button>)}
    </div>
    {shown.length ? <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground" data-audit-filters="">
      <span>{shown.join(' · ')}</span>
      <Button size="compact" variant="ghost" onClick={() => { setFilters(NO_FILTERS); if (project !== null) onPick(null); }}>Clear filters</Button>
    </div> : null}
    {error ? <FlowError>{error}</FlowError> : rows === null ? <Note>Loading the log…</Note> : rows.length === 0
      ? <Note>{shown.length ? 'Nothing matches. Clear a filter or widen the date range.' : 'Nothing recorded yet.'}</Note>
      : <Rows label="Audit log">{rows.map((entry, index) => <Row key={entry.id} index={index}
        title={<span data-audit-row={entry.id} data-redacted={entry.redacted ? '' : undefined} className="inline-flex flex-wrap items-center gap-2">
          {entry.redacted ? <span className="text-muted-foreground">Hidden</span> : <UserName name={entry.actor} person={entry.actorId === null ? undefined : person.get(entry.actorId)} you={entry.actorId === viewerId} />}
          {entry.via ? <Pill tone="blue">MCP</Pill> : null}<Pill tone={entry.group === 'handle' ? 'violet' : 'gray'}>{KIND_LABEL[entry.group]}</Pill>
          {entry.projectId ? <Pill>{projectName(entry.projectId)}</Pill> : null}
          {entry.confirmedWith ? <Pill tone="amber">{entry.confirmedWith === 'passkey' ? 'Passkey' : 'Recovery key'}</Pill> : null}
          {entry.outcome === 'unknown' ? <span data-outcome="unknown"><Pill tone="amber">Outcome unknown</Pill></span> : null}
        </span>}
        description={entry.text}>
        <time dateTime={entry.at} className="text-caption tabular-nums text-muted-foreground">{new Date(entry.at).toLocaleString()}</time>
      </Row>)}</Rows>}
    {rows !== null && cursor !== null ? <Button variant="ghost" onClick={() => setMore((value) => value + 1)}>Show older</Button> : null}
    {exporting ? <ExportFlow filter={filter} filters={shown.join(' · ') || 'no filters'} onClose={() => setExporting(false)} /> : null}
  </Section>;
}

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
  return <FlowDialog id="export-audit" title="Export the audit log" description={`The filtered log (${filters}), newest first.`} onClose={onClose}
    footer={done ? <Button variant="primary" onClick={onClose}>Done</Button> : <>
      <Button variant="ghost" onClick={onClose}>Cancel</Button>
      <Button variant="primary" disabled={busy} onClick={() => void run()}>{busy ? 'Exporting…' : 'Export'}</Button>
    </>}>
    <div role="group" aria-label="Format" className="flex gap-1.5">
      {(['csv', 'json'] as const).map((entry) => <Button key={entry} size="compact" variant={format === entry ? 'secondary' : 'ghost'} aria-pressed={format === entry} onClick={() => setFormat(entry)}>{entry.toUpperCase()}</Button>)}
    </div>
    {done ? <Hint>Exported {done.rows} rows{done.truncated ? '; more matched than an export holds, so narrow the filters for the rest' : ''}.</Hint> : null}
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}
