// A Settings list and the side panel of its open row. A row is a name with a line under it and a few columns; a click
// anywhere on it opens its panel, whose address (`?item=`) can be shared. The panel sits beside the list, over it on a
// narrower screen, and in its place on a phone.
import { Button, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TabsSubtle, TabsSubtleItem } from '@gitspace/ui';
import { SearchMd, XClose } from '@untitledui/icons';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { glyph } from '../glyph.js';
import { SETTINGS_ITEM_PARAM, navigateProductUrl } from '../routes.js';
import { useAddressParam } from './frame.js';
import { RowField } from './team-kit.js';

export interface ListItem { id: string; name: string; detail?: ReactNode }
/** A column after the name, `width` px wide. `by`: what its header sorts by; absent, it doesn't sort. `stays`: shown on
 * a narrow list too. */
export interface ListColumn<Item extends ListItem> { id: string; label: string; width: number; cell(item: Item): ReactNode; by?(item: Item): string | number; stays?: boolean }
/** Rows under one heading; `title` null for a list without headings. */
export interface ListGroup<Item extends ListItem> { title: string | null; items: readonly Item[] }

const rowId = (id: string): string => `row-${id}`;
const byName = (item: ListItem): string => item.name;

function compare(left: string | number, right: string | number): number {
  return typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right));
}

/** `openId`: the row whose panel is open. Sorted by a column, the rows leave their groups. */
export function ItemList<Item extends ListItem>({ label, nameLabel = 'Name', columns, groups, openId, onOpen, mono = false }: {
  label: string; nameLabel?: string; columns: readonly ListColumn<Item>[]; groups: readonly ListGroup<Item>[]; openId: string | null; onOpen(id: string): void; mono?: boolean;
}) {
  const [sort, setSort] = useState<{ column: string; down: boolean } | null>(null);
  const by = sort === null ? undefined : sort.column === 'name' ? byName : columns.find((column) => column.id === sort.column)?.by;
  const shown = by === undefined ? groups.filter((group) => group.items.length)
    : [{ title: null, items: groups.flatMap((group) => group.items).sort((left, right) => compare(by(left), by(right)) * (sort?.down ? -1 : 1)) }];
  const turn = (column: string) => setSort((now) => now?.column !== column ? { column, down: false } : now.down ? null : { column, down: true });
  const header = (column: string, text: string, sorts: boolean) => {
    const direction = sort?.column === column ? sort.down ? 'descending' as const : 'ascending' as const : undefined;
    return { 'aria-sort': direction, children: sorts ? <button type="button" className="rounded font-semibold hover:underline" onClick={() => turn(column)}>{text}{direction === 'ascending' ? ' ↑' : direction === 'descending' ? ' ↓' : ''}</button> : text };
  };
  const narrow = (column: ListColumn<Item>) => column.stays ? '' : '@max-[620px]:hidden';
  // A group's row has a cell of its own for each column a narrow list hides. Spanning them would bring them back, and
  // the names would share their room with them.
  const hidden = columns.filter((column) => !column.stays);
  let index = 0;
  return <div className="@container"><Table size="compact" aria-label={label} className="table-fixed">
    <TableHeader><TableRow>
      <TableHead scope="col" {...header('name', nameLabel, true)} />
      {columns.map((column) => <TableHead key={column.id} scope="col" className={narrow(column)} style={{ width: column.width }} {...header(column.id, column.label, column.by !== undefined)} />)}
    </TableRow></TableHeader>
    <TableBody>{shown.map((group) => [
      group.title === null ? null : <TableRow key={`group:${group.title}`} data-list-group={group.title}>
        <TableHead scope="colgroup" colSpan={columns.length + 1 - hidden.length} className="pt-4 font-semibold">{group.title}</TableHead>
        {hidden.map((column) => <TableCell key={column.id} className={narrow(column)} />)}
      </TableRow>,
      ...group.items.map((item) => {
        const open = item.id === openId;
        return <TableRow key={item.id} index={index++} data-item={item.id} data-open={open || undefined} onClick={() => onOpen(item.id)} className={`cursor-pointer ${open ? 'bg-hover shadow-[inset_2px_0_0_var(--foreground)]' : ''}`}>
          <TableCell>
            <button type="button" id={rowId(item.id)} aria-expanded={open} title={item.name} className={`block max-w-full truncate rounded text-left font-medium text-foreground ${mono ? 'font-mono' : ''}`}>{item.name}</button>
            {item.detail ? <div className="truncate">{item.detail}</div> : null}
          </TableCell>
          {columns.map((column) => <TableCell key={column.id} className={`truncate ${narrow(column)}`}>{column.cell(item)}</TableCell>)}
        </TableRow>;
      }),
    ])}</TableBody>
  </Table></div>;
}

/** The line over a list: its tabs (`ListTabs`) and its filter (`ListFilter`). It takes no room while it has neither. */
export function ListBar({ children }: { children: ReactNode }) {
  return <div className="mb-3 flex flex-wrap items-center gap-2 empty:hidden">{children}</div>;
}
/** Whose rows a list shows, each tab with how many it has. */
export function ListTabs<Id extends string>({ label, tabs, current, onPick }: { label: string; tabs: readonly { id: Id; label: string; count: number }[]; current: Id; onPick(id: Id): void }) {
  return <TabsSubtle size="compact" aria-label={label} selectedIndex={Math.max(0, tabs.findIndex((tab) => tab.id === current))} onSelect={(index) => { const tab = tabs[index]; if (tab) onPick(tab.id); }}>
    {tabs.map((tab, index) => <TabsSubtleItem key={tab.id} index={index} label={`${tab.label} · ${tab.count}`} />)}
  </TabsSubtle>;
}
/** A list gets a filter once it has more rows than this. */
const FILTER_ROWS = 10;
/** The filter of a list of `rows` rows, unfiltered. A short list has none. */
export function ListFilter({ rows, value, onChange, label }: { rows: number; value: string; onChange(value: string): void; label: string }) {
  if (rows <= FILTER_ROWS && value === '') return null;
  return <RowField className="ml-auto w-60 max-md:w-full" label={label} icon={glyph(SearchMd)} placeholder="Filter" value={value} onChange={onChange} />;
}

/** The open row, from the address. Opening adds a step to the history and moving to another row doesn't; closing takes
 * the step back, so Back never reopens what was closed. The focus returns to the row. */
export function useOpenItem(): { item: string | null; open(id: string): void; close(): void } {
  const item = useAddressParam(SETTINGS_ITEM_PARAM);
  const stepped = useRef(false);
  const last = useRef(item);
  useEffect(() => {
    const was = last.current;
    last.current = item;
    if (item !== null) return;
    stepped.current = false;
    if (was !== null) document.getElementById(rowId(was))?.focus();
  }, [item]);
  const go = (id: string | null, mode: 'push' | 'replace') => {
    const url = new URL(window.location.href);
    if (id === null) url.searchParams.delete(SETTINGS_ITEM_PARAM);
    else url.searchParams.set(SETTINGS_ITEM_PARAM, id);
    navigateProductUrl(url, mode);
  };
  const close = () => { if (stepped.current) window.history.back(); else go(null, 'replace'); };
  return {
    item, close,
    open: (id) => {
      if (id === item) { close(); return; }
      if (item === null) stepped.current = true;
      go(id, item === null ? 'push' : 'replace');
    },
  };
}

/** The panel of an open row, named `id`: its title with a badge and a line under it, its sections (`PanelSection`), the
 * change line, and its actions at the bottom. Escape closes it. */
export function SidePanel({ id, title, mono = false, badge, detail, line, footer, onClose, children }: {
  id: string; title: string; mono?: boolean; badge?: ReactNode; detail?: ReactNode; line?: ReactNode; footer?: ReactNode; onClose(): void; children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [id]);
  useEffect(() => {
    // A dialog or menu over the panel takes Escape first.
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')) close.current(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  return <aside aria-label={title} data-side-panel={id} className="flex min-h-0 w-[400px] shrink-0 flex-col border-l border-border bg-surface-3 max-xl:absolute max-xl:inset-y-0 max-xl:right-0 max-xl:z-30 max-xl:shadow-surface-6 max-md:static max-md:w-full max-md:border-l-0 max-md:shadow-none">
    <header className="flex shrink-0 items-start gap-2 border-b border-border px-5 py-4">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <h2 ref={heading} tabIndex={-1} className={`text-title font-semibold text-foreground outline-none [overflow-wrap:anywhere] ${mono ? 'font-mono' : ''}`}>{title}</h2>
        {badge || detail ? <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">{badge}{detail}</div> : null}
      </div>
      <Button variant="ghost" size="icon-compact" aria-label="Close" onClick={onClose}><XClose width={16} height={16} strokeWidth={1.5} /></Button>
    </header>
    <div key={id} className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-5">{children}</div>
    {line}
    {footer ? <footer className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-border px-5 py-3">{footer}</footer> : null}
  </aside>;
}
export function PanelSection({ title, children }: { title: string; children: ReactNode }) {
  return <section aria-label={title} className="flex flex-col gap-2 text-body"><h3 className="font-medium text-foreground">{title}</h3>{children}</section>;
}
