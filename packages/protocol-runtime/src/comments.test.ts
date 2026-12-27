import { describe, expect, test } from 'bun:test';
import { STAGED_CHOICE_DATA } from './session-controls.js';
import { CommentsDocumentSchema, commentsMessage, findLines, findTextQuote, keepLines, messageComments, noteCommentId, notesMessage, textQuoteAt, withoutComments, type SentComment } from './comments.js';

describe('a text-quote anchor', () => {
  const reply = 'Use KV for the session cache. KV keeps reads at the edge; D1 would add a hop. Use KV for flags too.';
  const start = reply.indexOf('Use KV for flags');
  const quote = textQuoteAt(reply, start, start + 'Use KV'.length);

  test('finds its own place among repeats of its text', () => {
    expect(findTextQuote(reply, quote)).toEqual({ start, end: start + 6 });
  });

  test('is found again after text changes elsewhere', () => {
    const edited = `Short answer first.\n\n${reply.replace('D1 would add a hop', 'D1 adds a network hop per read')}`;
    const found = findTextQuote(edited, quote);
    expect(found && edited.slice(found.start, found.end)).toBe('Use KV');
    expect(found && edited.slice(found.end)).toBe(' for flags too.');
  });

  test('is missing once its text is gone', () => {
    expect(findTextQuote(reply.replaceAll('Use KV', 'Use D1'), quote)).toBeNull();
  });

  test('takes its prefix and suffix from its own block only', () => {
    const text = 'Ship it. Cache in KV now. Then measure.';
    const breaks = [text.indexOf('Cache'), text.indexOf('Then')];
    const at = text.indexOf('KV');
    expect(textQuoteAt(text, at, at + 2, breaks)).toEqual({ exact: 'KV', prefix: 'Cache in ', suffix: ' now.' });
  });
});

describe('a comment on lines of a repository file', () => {
  const file = ['const oven = 230;', '', 'bake(rye);', 'rest(rye);', '', 'bake(spelt);', 'rest(spelt);', ''].join('\n');
  const on = (start: number, end = start, of = file) => ({ start, end, text: keepLines(of, start, end) });

  test('moves with its lines, however the file ends its lines and however far they are indented', () => {
    const later = `// Winter\n\n${file}`;
    expect(findLines(later, on(3, 4))).toEqual({ start: 5, end: 6 });
    expect(findLines(later.replaceAll('\n', '\r\n'), on(3, 4))).toEqual({ start: 5, end: 6 });
    expect(findLines(later, on(1))).toEqual({ start: 3, end: 3 });
    expect(findLines(file.replace('bake(rye);\nrest(rye);', 'if (winter) {\n  bake(rye);\n  rest(rye);\n}'), on(3, 4))).toEqual({ start: 4, end: 5 });
  });

  test('stays when the lines beside it change, and is nowhere once it reads differently', () => {
    expect(findLines(file.replace('rest(rye);', '// Older ovens need longer.\ncool(rye);'), on(3))).toEqual({ start: 3, end: 3 });
    // What was asked for changes the line above and adds one below: the next above still says where.
    const opening = ['const NOON = 12;', '/** Orders close at noon. */', 'function canOrder(now: Date) {', '  return now.getHours() < NOON;', '}', ''].join('\n');
    expect(findLines(opening.replace('(now: Date)', '(now: Date, close = NOON)').replace('NOON;\n}', 'NOON;\n  // Older browsers choke on 204.\n}'), on(4, 4, opening))).toEqual({ start: 4, end: 4 });
    expect(findLines(file.replace('bake(rye)', 'bake(rye, 50)'), on(3))).toBeNull();
    expect(findLines(`${file}\n${file}`, on(6, 7))).toBeNull();
  });

  test('does not take a line for its own that only reads like it', () => {
    const before = ['function Oven() {', '  useEffect(() => {', '    heat();', '  });', '}', '', 'function Shelf() {', '  count();', '}'].join('\n');
    // Its own effect went, and another came.
    const after = ['function Shelf() {', '  useEffect(() => {', '    refill();', '  });', '  count();', '}'].join('\n');
    expect(findLines(after, on(2, 2, before))).toBeNull();
  });

  test('keeps a line that reads like others between the same two lines, and nowhere else', () => {
    const before = ['function bake() {', '  if (cold) return;', '  heat();', '}', '', 'function rest() {', '  if (cold) return;', '  wait();', '}'].join('\n');
    expect(findLines(`import { cold } from './oven';\n\n${before}`, on(2, 2, before))).toEqual({ start: 4, end: 4 });
    expect(findLines(before.replace('heat();', 'heat(230);'), on(2, 2, before))).toBeNull();
    // Now the other one is the only one.
    expect(findLines(before.split('\n').slice(5).join('\n'), on(2, 2, before))).toBeNull();
    expect(findLines(before.replace('wait();', 'wait(20);'), on(9, 9, before))).toBeNull();
    expect(findLines(`// Winter\n${before}`, on(9, 9, before))).toEqual({ start: 10, end: 10 });
  });

  test('stands on what is left of its lines, at least half of them, in order and close together', () => {
    const before = ['const oven = 230;', 'const fan = true;', 'const tray = 2;', '', 'bake(rye);'].join('\n');
    expect(findLines(before.replace('fan = true', 'fan = false'), on(1, 3, before))).toEqual({ start: 1, end: 3, part: true });
    expect(findLines(before.replace('oven = 230', 'oven = 210'), on(1, 3, before))).toEqual({ start: 2, end: 3, part: true });
    expect(findLines(before.replace('oven = 230', 'oven = 210').replace('fan = true', 'fan = false'), on(1, 3, before))).toBeNull();
    expect(findLines(['const tray = 2;', 'const oven = 230;', 'bake(rye);'].join('\n'), on(1, 3, before))).toBeNull();
    const apart = ['const oven = 230;', ...Array.from({ length: 10 }, (_, at) => `log(${at});`), 'const tray = 2;', 'bake(rye);'].join('\n');
    expect(findLines(apart, on(1, 3, before))).toBeNull();
  });

  test('one kept without what was beside it stands only between the lines above and below, in one place', () => {
    const { beside: _, ...text } = keepLines(file, 3, 3);
    expect(findLines(`// Winter\n\n${file}`, { start: 3, end: 3, text })).toEqual({ start: 5, end: 5 });
    expect(findLines(file.replace('rest(rye)', 'cool(rye)'), { start: 3, end: 3, text })).toBeNull();
    expect(findLines(`${file}\n${file}`, { start: 3, end: 3, text })).toBeNull();
  });

  test('keeps the beginning of many or long lines, and still finds all of them', () => {
    const long = Array.from({ length: 300 }, (_, at) => `line ${at} ${'x'.repeat(at === 20 ? 5000 : 60)}`).join('\n');
    const text = keepLines(long, 11, 200);
    expect(text.lines.length).toBeLessThanOrEqual(4000);
    expect(text.below).toStartWith('line 200 ');
    expect(findLines(`one more\n${long}`, { start: 11, end: 200, text })).toEqual({ start: 12, end: 201 });
    // Its end, which isn't kept, changed.
    const kept = text.lines.split('\n').length;
    expect(findLines(long.replace(/line 150 .*\n/u, ''), { start: 11, end: 200, text })).toEqual({ start: 11, end: 10 + kept, part: true });
  });

  test('keeps the lines beside it as far as the second that stands there once, five at most', () => {
    expect(keepLines(file, 3, 3).beside).toEqual({ above: ['', 'const oven = 230;'], below: ['rest(rye);', '', 'bake(spelt);'], once: [-2, 0, 1, 3] });
    expect(keepLines(`${'}\n'.repeat(9)}bake(rye);\n${'}\n'.repeat(9)}`, 10, 10).beside).toEqual({ above: Array(5).fill('}'), below: Array(5).fill('}'), once: [0] });
  });
});

describe('comments in a message', () => {
  const comment: SentComment = {
    id: 'cm-0123456789ab', note: 'Why not D1?\nIt is already bound.',
    anchor: { document: { kind: 'turn', conversationId: '1', turnId: 'pi:1:turn:1024' }, target: { kind: 'block', id: 'pi:1:turn:1024:message:2048:0#cache' }, quote: 'Cache choice' },
  };

  test('travel as a line and its data after the person\'s text, which people read without them', () => {
    const message = commentsMessage('Thanks.', [comment]);
    expect(message.startsWith('Thanks.\n\nComment on “Cache choice”: Why not D1? It is already bound.\n~~~json\n')).toBe(true);
    expect(messageComments(message)).toEqual([comment]);
    expect(withoutComments(message)).toBe('Thanks.');
    // Where a message is quoted (a journal citation), the line stays and its data goes.
    expect(message.replace(STAGED_CHOICE_DATA, '$1')).toBe('Thanks.\n\nComment on “Cache choice”: Why not D1? It is already bound.');
  });

  test('on a place of a picture name its file and say where it is, a point and an area', () => {
    const place: SentComment = {
      id: 'cm-1123456789ab', note: 'Make this shorter',
      anchor: { document: { kind: 'drive', path: 'drive://workspace/pages/menu.html', hash: 'sha256:1' }, target: { kind: 'area', block: 'drive', area: { x: 0.29, y: 0.16, w: 0, h: 0 }, layout: 1280 }, quote: 'Winter loaves are here' },
    };
    const message = commentsMessage('', [place]);
    expect(message).toStartWith('Comment on “Winter loaves are here” in drive://workspace/pages/menu.html, at 29% across and 16% down: Make this shorter\n');
    expect(messageComments(message)).toEqual([place]);
    const area: SentComment = { ...place, anchor: { ...place.anchor, target: { kind: 'area', block: 'drive', area: { x: 0.1, y: 0.2, w: 0.3, h: 0.3 }, page: 2 } } };
    expect(commentsMessage('', [area])).toContain(', on page 2, from 10% across and 20% down to 40% across and 50% down: ');
    // Somebody's note that a holder sent on says from whom.
    const sentOn: SentComment = { ...place, by: 'Ines Duarte' };
    expect(commentsMessage('', [sentOn])).toContain('at 29% across and 16% down, from Ines Duarte: Make this shorter\n');
    expect(messageComments(commentsMessage('', [sentOn]))).toEqual([sentOn]);
  });

  test('on a cell of a table name its row and column, on a text its lines', () => {
    const cell: SentComment = {
      id: 'cm-1123456789ab', note: 'Too low',
      anchor: { document: { kind: 'drive', path: 'drive://workspace/data/loaves.csv', hash: 'sha256:1' }, target: { kind: 'item', block: 'drive', path: 'rows/2/1', label: 'row 3, Price' }, quote: '5.40' },
    };
    expect(commentsMessage('', [cell])).toStartWith('Comment on “5.40” in drive://workspace/data/loaves.csv, row 3, Price: Too low\n');
    const lines: SentComment = { ...cell, anchor: { document: { kind: 'drive', path: 'drive://workspace/oven.ts', hash: 'sha256:1' }, target: { kind: 'lines', exhibit: 'drive', side: 'head', start: 8, end: 10, blobId: null }, quote: 'const base = grams / 20;' } };
    expect(commentsMessage('', [lines])).toStartWith('Comment on “const base = grams / 20;” in drive://workspace/oven.ts, lines 8 to 10: Too low\n');
    const removed: SentComment = { ...cell, anchor: { document: { kind: 'repo', path: 'src/oven.ts', commit: 'a'.repeat(40) }, target: { kind: 'lines', exhibit: 'repo', side: 'base', start: 8, end: 8, blobId: 'b'.repeat(40), text: { above: null, lines: 'const fan = true;', below: '' } }, quote: 'const fan = true;' } };
    expect(commentsMessage('', [removed])).toStartWith('Comment on “const fan = true;” in src/oven.ts, line 8 before the change: Too low\n');
    expect(messageComments(commentsMessage('', [removed]))).toEqual([removed]);
  });

  test('on a moment of a recording name it, with the place in its picture', () => {
    const about = (target: SentComment['anchor']['target']) => commentsMessage('', [{ id: 'cm-1123456789ab', note: 'Too fast', anchor: { document: { kind: 'drive', path: 'drive://workspace/door.mp4', hash: 'sha256:1' }, target, quote: 'door.mp4' } }]).split('\n')[0];
    expect(about({ kind: 'time', block: 'drive', seconds: 64.5 })).toBe('Comment on “door.mp4” in drive://workspace/door.mp4, at 1:04: Too fast');
    expect(about({ kind: 'area', block: 'drive', area: { x: 0, y: 0, w: 1, h: 1 }, seconds: 34 })).toBe('Comment on “door.mp4” in drive://workspace/door.mp4, at 0:34: Too fast');
    expect(about({ kind: 'area', block: 'drive', area: { x: 0.5, y: 0.25, w: 0, h: 0 }, seconds: 34 })).toBe('Comment on “door.mp4” in drive://workspace/door.mp4, at 0:34, at 50% across and 25% down: Too fast');
  });

  test('from a note on a file go as a comment of its writer, after the notes on the chat', () => {
    const anchor: SentComment['anchor'] = { document: { kind: 'drive', path: 'drive://workspace/poster.jpg', hash: 'sha256:1' }, target: { kind: 'area', block: 'drive', area: { x: 0.5, y: 0.5, w: 0, h: 0 } }, quote: 'poster.jpg' };
    const noteId = 'note-0a1b2c3d-4e5f-4000-8000-000000000001';
    const message = notesMessage('Go ahead', [{ noteId, writer: 'Mina', anchor, text: 'Larger date' }, { noteId: 'note-2', writer: 'Theo', anchor: null, text: 'Add a test' }]);
    expect(message).toStartWith('Go ahead\n\nNote from Theo:\nAdd a test\n\nComment on “poster.jpg” in drive://workspace/poster.jpg, at 50% across and 50% down, from Mina: Larger date\n');
    expect(messageComments(message)).toEqual([{ id: noteCommentId(noteId), anchor, note: 'Larger date', by: 'Mina' }]);
  });
});

test('a staged comment on a place this release does not know is left out, and the others stay', () => {
  const known = { id: 'cm-0123456789ab', note: 'Why?', anchor: { document: { kind: 'goal', revision: 1 }, target: { kind: 'entity', ref: 'requirement:speed' }, quote: 'Fast' }, stagedAt: '2026-12-27T10:00:00.000Z', deviceId: null };
  const later = { ...known, id: 'cm-1123456789ab', anchor: { ...known.anchor, target: { kind: 'hologram', depth: 3 } } };
  expect(CommentsDocumentSchema.parse({ staged: [later, known], lookupRevision: 1 }).staged.map(({ id }) => id)).toEqual([known.id]);
});
