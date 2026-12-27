// A CSV or TSV file as a table: its first line names the columns, a press on one sorts by it, numbers sit at the right.
// Rows are drawn as they are scrolled to, so a file of many thousands opens at once. A comment on a row is on
// `rows/<n>`, on a cell `rows/<n>/<column>`, on a column `columns/<n>`, counted from 0, the first row under the names.
import { ChevronDown, ChevronUp } from '@untitledui/icons';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { cellNumber, parseDelimited } from './delimited.js';
import { PLACING, useItemMarks, type ItemMarks } from './item-marks.js';

const ROWS_AT_ONCE = 200;
/** Rows read to tell whether a column holds numbers. */
const SAMPLED = 50;

export function TableView({ text, name }: { text: string; name: string }) {
  const { head, rows } = useMemo(() => { const [head = [], ...rows] = parseDelimited(text); return { head, rows }; }, [text]);
  const [sort, setSort] = useState<{ column: number; down: boolean } | null>(null);
  const [drawn, setDrawn] = useState(ROWS_AT_ONCE);
  const columns = useMemo(() => rows.reduce((most, row) => Math.max(most, row.length), head.length), [text]);
  const numeric = useMemo(() => Array.from({ length: columns }, (_, column) => {
    const cells = rows.slice(0, SAMPLED).map((row) => row[column] ?? '').filter((cell) => cell.trim());
    return cells.length > 0 && cells.every((cell) => cellNumber(cell) !== null);
  }), [text, columns]);
  /** The rows' places in the file, in the order shown. */
  const sorted = useMemo(() => {
    const order = rows.map((_, index) => index);
    if (!sort) return order;
    const { column, down } = sort;
    return order.sort((left, right) => {
      const a = rows[left]?.[column] ?? '', b = rows[right]?.[column] ?? '';
      const by = numeric[column] ? (cellNumber(a) ?? -Infinity) - (cellNumber(b) ?? -Infinity) : a.localeCompare(b, undefined, { numeric: true });
      return down ? -by : by;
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
  const nameOf = (column: number): string => head[column]?.trim() || `Column ${column + 1}`;
  const marks = useItemMarks('cells', (path) => {
    const [part, at, column] = path.split('/');
    if (part === 'columns') return { label: `column ${nameOf(Number(at))}`, quote: nameOf(Number(at)) };
    const row = rows[Number(at)] ?? [];
    if (column === undefined) return { label: `row ${Number(at) + 1}`, quote: row.filter((cell) => cell.trim()).join(' · ') };
    return { label: `row ${Number(at) + 1}, ${nameOf(Number(column))}`, quote: row[Number(column)] ?? '' };
  });
  // The row of the comment looked at can be further down than what is drawn.
  const [part, wanted] = marks.active?.split('/') ?? [];
  const at = part === 'rows' ? sorted.indexOf(Number(wanted)) : -1;
  useEffect(() => { if (at >= drawn) setDrawn(at + ROWS_AT_ONCE); }, [at]);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (marks.active !== null) list.current?.querySelector(`[data-item="${CSS.escape(marks.active)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [marks.active, at < drawn]);
  if (!columns) return <p className="p-6 text-center text-caption text-muted-foreground">This table is empty.</p>;
  return <div ref={list} className={`min-h-0 flex-1 overflow-auto ${marks.placing ? PLACING : ''}`} onClickCapture={marks.onClickCapture} tabIndex={0} role="region" aria-label={`${name}, ${rows.length} ${rows.length === 1 ? 'row' : 'rows'}`}>
    <table className="w-full border-separate border-spacing-0 text-body">
      <thead><tr><th scope="col" className="sticky top-0 z-10 w-px border-b border-border bg-surface-2"><span className="sr-only">Row</span></th>{Array.from({ length: columns }, (_, column) => {
        const by = sort?.column === column ? sort : null;
        const path = `columns/${column}`;
        return <th key={column} data-item={path} scope="col" aria-sort={by ? by.down ? 'descending' : 'ascending' : 'none'} className={`sticky top-0 z-10 border-b border-border bg-surface-2 p-0 ${numeric[column] ? 'text-right' : 'text-left'}`}>
          <span className={`inline-flex items-center ${marks.look(path)}`}><button type="button" onClick={() => press(column)} className="inline-flex min-h-9 items-center gap-1 whitespace-nowrap px-3 font-medium">{nameOf(column)}{by ? by.down ? <ChevronDown width={13} height={13} /> : <ChevronUp width={13} height={13} /> : null}</button>{marks.at(path)}</span>
        </th>;
      })}</tr></thead>
      <Rows rows={rows} order={sorted} drawn={drawn} columns={columns} numeric={numeric} at={marks.at} look={marks.look} />
      {left > 0 ? <tfoot><tr ref={more}><td colSpan={columns + 1} className="p-3 text-center text-caption tabular-nums text-muted-foreground">{left.toLocaleString()} more</td></tr></tfoot> : null}
    </table>
  </div>;
}

/** The rows, drawn again only when they or the marks on them change, not with each letter of a comment. Each has its
 * number in the file, whatever the order. */
const Rows = memo(function Rows({ rows, order, drawn, columns, numeric, at, look }: { rows: readonly string[][]; order: readonly number[]; drawn: number; columns: number; numeric: readonly boolean[] } & Pick<ItemMarks, 'at' | 'look'>) {
  return <tbody>{order.slice(0, drawn).map((index) => {
    const row = `rows/${index}`;
    return <tr key={index} className={`hover:bg-hover ${look(row)}`}>
      <th data-item={row} scope="row" className="w-px scroll-mt-12 whitespace-nowrap border-b border-border py-2 pl-3 pr-1 text-right align-top text-caption font-normal tabular-nums text-muted-foreground">{at(row)}{index + 1}</th>
      {Array.from({ length: columns }, (_, column) => {
        const cell = `${row}/${column}`;
        return <td key={column} data-item={cell} className={`max-w-[32rem] scroll-mt-12 break-words border-b border-border px-3 py-2 align-top ${numeric[column] ? 'text-right tabular-nums' : ''} ${look(cell)}`}>{at(cell)}{rows[index]?.[column] ?? ''}</td>;
      })}
    </tr>;
  })}</tbody>;
});
