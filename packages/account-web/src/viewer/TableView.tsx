// A CSV or TSV file as a table: its first line names the columns, a press on one sorts by it, numbers sit at the right.
// Rows are drawn as they are scrolled to, so a file of many thousands opens at once.
import { ChevronDown, ChevronUp } from '@untitledui/icons';
import { useEffect, useMemo, useRef, useState } from 'react';
import { cellNumber, parseDelimited } from './delimited.js';

const ROWS_AT_ONCE = 200;
/** Rows read to tell whether a column holds numbers. */
const SAMPLED = 50;

export function TableView({ text, name }: { text: string; name: string }) {
  const [head = [], ...rows] = useMemo(() => parseDelimited(text), [text]);
  const [sort, setSort] = useState<{ column: number; down: boolean } | null>(null);
  const [drawn, setDrawn] = useState(ROWS_AT_ONCE);
  const columns = useMemo(() => rows.reduce((most, row) => Math.max(most, row.length), head.length), [text]);
  const numeric = useMemo(() => Array.from({ length: columns }, (_, column) => {
    const cells = rows.slice(0, SAMPLED).map((row) => row[column] ?? '').filter((cell) => cell.trim());
    return cells.length > 0 && cells.every((cell) => cellNumber(cell) !== null);
  }), [text, columns]);
  const sorted = useMemo(() => {
    if (!sort) return rows;
    const { column, down } = sort;
    return rows.toSorted((left, right) => {
      const a = left[column] ?? '', b = right[column] ?? '';
      const order = numeric[column] ? (cellNumber(a) ?? -Infinity) - (cellNumber(b) ?? -Infinity) : a.localeCompare(b, undefined, { numeric: true });
      return down ? -order : order;
    });
  }, [text, sort, numeric]);
  const more = useRef<HTMLTableRowElement>(null);
  const left = sorted.length - drawn;
  useEffect(() => {
    if (left <= 0 || !more.current) return;
    const observer = new IntersectionObserver(([entry]) => { if (entry?.isIntersecting) setDrawn((count) => count + ROWS_AT_ONCE); }, { rootMargin: '600px' });
    observer.observe(more.current);
    return () => observer.disconnect();
  }, [drawn, left > 0]);
  /** Up, then down, then as in the file. */
  const press = (column: number): void => setSort((current) => current?.column !== column ? { column, down: false } : current.down ? null : { column, down: true });
  if (!columns) return <p className="p-6 text-center text-caption text-muted-foreground">This table is empty.</p>;
  return <div className="min-h-0 flex-1 overflow-auto" tabIndex={0} role="region" aria-label={`${name}, ${rows.length} ${rows.length === 1 ? 'row' : 'rows'}`}>
    <table className="w-full border-separate border-spacing-0 text-body">
      <thead><tr>{Array.from({ length: columns }, (_, column) => {
        const by = sort?.column === column ? sort : null;
        return <th key={column} scope="col" aria-sort={by ? by.down ? 'descending' : 'ascending' : 'none'} className={`sticky top-0 z-10 border-b border-border bg-surface-2 p-0 ${numeric[column] ? 'text-right' : 'text-left'}`}>
          <button type="button" onClick={() => press(column)} className="inline-flex min-h-9 items-center gap-1 whitespace-nowrap px-3 font-medium">{head[column] || `Column ${column + 1}`}{by ? by.down ? <ChevronDown width={13} height={13} /> : <ChevronUp width={13} height={13} /> : null}</button>
        </th>;
      })}</tr></thead>
      <tbody>
        {sorted.slice(0, drawn).map((row, index) => <tr key={index} className="hover:bg-hover">{Array.from({ length: columns }, (_, column) => <td key={column} className={`max-w-[32rem] break-words border-b border-border px-3 py-2 align-top ${numeric[column] ? 'text-right tabular-nums' : ''}`}>{row[column] ?? ''}</td>)}</tr>)}
        {left > 0 ? <tr ref={more}><td colSpan={columns} className="p-3 text-center text-caption tabular-nums text-muted-foreground">{left.toLocaleString()} more</td></tr> : null}
      </tbody>
    </table>
  </div>;
}
