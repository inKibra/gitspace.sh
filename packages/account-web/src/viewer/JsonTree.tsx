// A JSON file as a tree that opens and closes. Only what is open is drawn, a hundred entries of a list at a time, so a
// file of some megabytes opens at once.
import { ChevronDown, ChevronRight } from '@untitledui/icons';
import { useMemo, useState, type ReactNode } from 'react';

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
  return <span className="tabular-nums text-[#1d4ed8] dark:text-[#93b4ff]">{String(value)}</span>;
}

function Entry({ name, value, depth }: { name: string | null; value: Json; depth: number }) {
  const entries = useMemo(() => plain(value) ? [] : Object.entries(value), [value]);
  const [open, setOpen] = useState(depth === 0 || (depth < OPEN_DEPTH && entries.length <= OPEN_ENTRIES));
  const [drawn, setDrawn] = useState(ENTRIES_AT_ONCE);
  const label: ReactNode = name === null ? null : <span className="shrink-0 font-medium text-muted-foreground">{name}</span>;
  if (plain(value)) return <li className="flex min-w-0 gap-2 py-0.5 pl-5">{label}<Value value={value} /></li>;
  const list = Array.isArray(value);
  if (list && value.length <= INLINE && value.every(plain)) return <li className="flex min-w-0 gap-2 py-0.5 pl-5">{label}<span className="min-w-0 break-words">{value.length ? value.map((item, index) => <span key={index}>{index ? ', ' : null}<Value value={item} /></span>) : <span className="text-muted-foreground">empty list</span>}</span></li>;
  const left = entries.length - drawn;
  return <li className="min-w-0 py-0.5">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-w-0 items-center gap-1.5 rounded text-left hover:bg-hover">
      {open ? <ChevronDown width={14} height={14} className="shrink-0 text-muted-foreground" /> : <ChevronRight width={14} height={14} className="shrink-0 text-muted-foreground" />}
      {label ?? <span className="font-medium text-muted-foreground">All</span>}
      <span className="text-caption tabular-nums text-muted-foreground">{entries.length} {list ? entries.length === 1 ? 'item' : 'items' : entries.length === 1 ? 'field' : 'fields'}</span>
    </button>
    {open ? <ul className="ml-[7px] min-w-0 border-l border-border pl-2.5">
      {entries.slice(0, drawn).map(([key, item]) => <Entry key={key} name={list ? String(Number(key) + 1) : key} value={item} depth={depth + 1} />)}
      {left > 0 ? <li className="pl-5"><button type="button" onClick={() => setDrawn(drawn + ENTRIES_AT_ONCE)} className="text-caption text-muted-foreground underline underline-offset-2 hover:text-foreground">Show {Math.min(ENTRIES_AT_ONCE, left)} more of {left.toLocaleString()}</button></li> : null}
    </ul> : null}
  </li>;
}

/** `fallback`: what shows for text that is not JSON, under the line that says so. */
export function JsonTree({ text, fallback }: { text: string; fallback: ReactNode }) {
  const read = useMemo((): { value: Json } | { problem: string } => {
    try { const value: Json = JSON.parse(text); return { value }; } catch (error) { return { problem: error instanceof Error ? error.message : String(error) }; }
  }, [text]);
  if ('problem' in read) return <div className="flex min-h-0 flex-1 flex-col">
    <p role="note" className="shrink-0 border-b border-border px-4 py-1.5 text-caption text-muted-foreground">This isn’t valid JSON, so it shows as text. {read.problem}</p>
    {fallback}
  </div>;
  return <div className="min-h-0 flex-1 overflow-auto px-3 py-3 text-body"><ul><Entry name={null} value={read.value} depth={0} /></ul></div>;
}
