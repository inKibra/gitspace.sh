// Text with separated values (CSV, TSV) as rows of cells, as RFC 4180 quotes them.

/** The separator of the first line: the one of comma, semicolon, tab and bar it holds most of, outside quotes. */
function separatorOf(text: string): string {
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0, '|': 0 };
  let quoted = false;
  for (const character of text) {
    if (character === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (character === '\n') break;
    else if (counts[character] !== undefined) counts[character] += 1;
  }
  return Object.entries(counts).reduce((best, next) => next[1] > best[1] ? next : best)[0];
}

/** Every row, the header first. A quote left open takes the rest of the text into its cell; empty lines are no rows. */
export function parseDelimited(input: string): string[][] {
  const text = input.replace(/^\uFEFF/u, '');
  const separator = separatorOf(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let at = 0;
  const end = (): void => { if (row.length > 1 || row[0] !== '') rows.push(row); row = []; };
  while (at <= text.length) {
    let cell = '';
    if (text[at] === '"') {
      let from = at + 1;
      for (;;) {
        const quote = text.indexOf('"', from);
        if (quote < 0) { cell += text.slice(from); at = text.length; break; }
        cell += text.slice(from, quote);
        if (text[quote + 1] !== '"') { at = quote + 1; break; }
        cell += '"';
        from = quote + 2;
      }
    }
    const start = at;
    while (at < text.length && text[at] !== separator && text[at] !== '\n') at += 1;
    cell += text.slice(start, at);
    row.push(cell.endsWith('\r') && text[at] !== separator ? cell.slice(0, -1) : cell);
    if (at >= text.length) { end(); break; }
    if (text[at] === '\n') end();
    at += 1;
  }
  return rows;
}

/** A cell's number, for sorting and setting it right: plain numbers only, so a date or a code stays text. */
export function cellNumber(cell: string): number | null {
  return /^\s*[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*%?\s*$/u.test(cell) ? Number(cell.replace(/[,%\s]/gu, '')) : null;
}
