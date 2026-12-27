// A JSON file as a tree that opens and closes. Only what is open is drawn, a hundred entries of a list at a time, so a
// file of some megabytes opens at once. A comment is on a value or its name, by its JSON pointer.
import { ChevronDown, ChevronRight } from '@untitledui/icons';
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PLACING, useItemMarks, type ItemMarks } from './item-marks.js';

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const ENTRIES_AT_ONCE = 100;
/** Levels open at first, and how many entries a level may hold to be. */
const OPEN_DEPTH = 2;
const OPEN_ENTRIES = 30;
/** A list of this many plain values shows on one line. */
const INLINE = 12;

function plain(value: Json): value is string | number | boolean | null {
  return value === null || typeof value !== 'object';
}
function Value({ value }: { value: string | number | boolean | null }) {
  if (typeof value === 'string') return <span className="whitespace-pre-wrap break-words text-foreground">{value === '' ? '""' : value}</span>;
  return <span className="tabular-nums text-[color:light-dark(#1d4ed8,#93b4ff)]">{String(value)}</span>;
}

/** A comment's place holds at most this much; an entry deeper than that takes none. */
const PATH_MAX = 200;

/** `path`: the entry's JSON pointer, which a comment on it holds. */
const Entry = memo(function Entry({ name, path, value, depth, at, look, active }: { name: string | null; path: string; value: Json; depth: number } & Pick<ItemMarks, 'at' | 'look' | 'active'>) {
  const entries = useMemo(() => plain(value) ? [] : Object.entries(value), [value]);
  const [open, setOpen] = useState(depth === 0 || (depth < OPEN_DEPTH && entries.length <= OPEN_ENTRIES));
  const [drawn, setDrawn] = useState(ENTRIES_AT_ONCE);
  const own = useRef<HTMLDivElement>(null);
  const pointers = useMemo(() => entries.map(([key]) => `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`), [entries, path]);
  // The entry of the comment looked at comes into view, with what it is in opened.
  useEffect(() => {
    if (active === null) return;
    if (active === path) { own.current?.scrollIntoView({ block: 'nearest' }); return; }
    const inside = active.startsWith(`${path}/`) ? pointers.findIndex((pointer) => active === pointer || active.startsWith(`${pointer}/`)) : -1;
    if (inside < 0) return;
    setOpen(true);
    setDrawn((count) => Math.max(count, inside + 1));
  }, [active, path, pointers]);
  const label: ReactNode = name === null ? null : <span className="shrink-0 font-medium text-muted-foreground">{name}</span>;
  const row = { ref: own, ...(path && path.length <= PATH_MAX ? { 'data-item': path } : {}) };
  if (plain(value)) return <li><div {...row} className={`flex min-w-0 gap-2 rounded py-0.5 pl-5 ${look(path)}`}>{label}<span className="min-w-0">{at(path)}<Value value={value} /></span></div></li>;
  const list = Array.isArray(value);
  if (list && value.length <= INLINE && value.every(plain)) return <li><div {...row} className={`flex min-w-0 gap-2 rounded py-0.5 pl-5 ${look(path)}`}>{label}<span className="min-w-0 break-words">{at(path)}{value.length ? value.map((item, index) => <span key={index}>{index ? ', ' : null}<Value value={item} /></span>) : <span className="text-muted-foreground">empty list</span>}</span></div></li>;
  const left = entries.length - drawn;
  return <li className="min-w-0 py-0.5">
    <div {...row} className={`flex min-w-0 items-center gap-2 rounded ${look(path)}`}><button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-w-0 items-center gap-1.5 rounded text-left hover:bg-hover">
      {open ? <ChevronDown width={14} height={14} className="shrink-0 text-muted-foreground" /> : <ChevronRight width={14} height={14} className="shrink-0 text-muted-foreground" />}
      {label ?? <span className="font-medium text-muted-foreground">All</span>}
      <span className="text-caption tabular-nums text-muted-foreground">{entries.length} {list ? entries.length === 1 ? 'item' : 'items' : entries.length === 1 ? 'field' : 'fields'}</span>
    </button>{at(path)}</div>
    {open ? <ul className="ml-[7px] min-w-0 border-l border-border pl-2.5">
      {entries.slice(0, drawn).map(([key, item], index) => <Entry key={key} name={list ? String(index + 1) : key} path={pointers[index] ?? path} value={item} depth={depth + 1} at={at} look={look} active={active} />)}
      {left > 0 ? <li className="pl-5"><button type="button" onClick={() => setDrawn(drawn + ENTRIES_AT_ONCE)} className="text-caption text-muted-foreground underline underline-offset-2 hover:text-foreground">Show {Math.min(ENTRIES_AT_ONCE, left)} more of {left.toLocaleString()}</button></li> : null}
    </ul> : null}
  </li>;
});

/** `fallback`: what shows for text that is not JSON, under the line that says so. */
export function JsonTree({ text, fallback }: { text: string; fallback: ReactNode }) {
  const read = useMemo((): { value: Json } | { problem: string } => {
    try { const value: Json = JSON.parse(text); return { value }; } catch (error) { return { problem: error instanceof Error ? error.message : String(error) }; }
  }, [text]);
  if ('problem' in read) return <div className="flex min-h-0 flex-1 flex-col">
    <p role="note" className="shrink-0 border-b border-border px-4 py-1.5 text-caption text-muted-foreground">This isn’t valid JSON, so it shows as text. {read.problem}</p>
    {fallback}
  </div>;
  return <Tree value={read.value} />;
}

/** The value at a pointer, and the way there as people read it: list items counted from 1. */
function valueAt(root: Json, path: string): { value: Json | undefined; way: string[] } {
  let value: Json | undefined = root;
  const way: string[] = [];
  for (const step of path.split('/').slice(1)) {
    const key = step.replaceAll('~1', '/').replaceAll('~0', '~');
    if (value === undefined || plain(value)) return { value: undefined, way };
    way.push(Array.isArray(value) ? String(Number(key) + 1) : key);
    value = Array.isArray(value) ? value[Number(key)] : value[key];
  }
  return { value, way };
}

function Tree({ value: root }: { value: Json }) {
  const marks = useItemMarks('values', (path) => {
    const { value, way } = valueAt(root, path);
    return { label: way.join(' › '), quote: typeof value === 'string' ? value : JSON.stringify(value) ?? '' };
  });
  return <div className={`min-h-0 flex-1 overflow-auto px-3 py-3 text-body ${marks.placing ? PLACING : ''}`} onClickCapture={marks.onClickCapture}>
    <ul><Entry name={null} path="" value={root} depth={0} at={marks.at} look={marks.look} active={marks.active} /></ul>
  </div>;
}
