// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TranscriptTurnTimeline, timelineBarWidthPx } from './TranscriptTurnTimeline.js';
import type { TranscriptHistory } from './useTranscriptHistory.js';

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function makeHistory(rows: TranscriptHistory['rows'], hasBefore = false): TranscriptHistory {
  return {
    generation: 'gen-1',
    loading: false,
    initialLoading: false,
    error: null,
    saved: false,
    navigation: null,
    hasBefore,
    hasAfter: false,
    total: rows.length,
    rows,
    refresh: vi.fn(),
    loadOlder: vi.fn(),
    loadNewer: vi.fn(),
    jumpToLatest: vi.fn(),
    jumpToRow: vi.fn(),
    jumpToOrdinal: vi.fn(),
    setViewport: vi.fn(),
    content: vi.fn(async () => ({ text: '{}', offset: 0, nextOffset: null, totalCharacters: 2 })),
    executionPage: vi.fn(async () => ({ generation: 'gen-1', revision: 0, rows: [], hasBefore: false, hasAfter: false, total: 0 })),
  };
}

it('renders proportional horizontal bars per user turn, previews message start on hover, and jumps on click', async () => {
  const history = makeHistory([
    { id: 'r1', ordinal: 1024, turnId: 't1', turnStatus: 'done', truncated: false, contentBytes: 4, item: { id: 'm1', type: 'message', role: 'user', text: 'yes', at: '2026-12-15T18:00:00.000Z' } },
    { id: 'r2', ordinal: 1025, turnId: 't1', turnStatus: 'done', truncated: false, contentBytes: 20, item: { id: 'm2', type: 'message', role: 'assistant', text: 'Done!' } },
    { id: 'r3', ordinal: 3072, turnId: 't2', turnStatus: 'done', truncated: false, contentBytes: 200, item: { id: 'm3', type: 'message', role: 'user', text: 'Please implement createMultipartUpload on the R2 S3 adapter so workspace drive uploads larger than 32 MiB succeed cleanly end to end.', at: '2026-12-15T18:05:00.000Z' } },
  ]);

  await act(async () => {
    root.render(<TranscriptTurnTimeline transcript={history} viewportContainer={null} />);
  });

  const bars = [...container.querySelectorAll<HTMLButtonElement>('[data-timeline-bar]')];
  expect(bars.length).toBe(2);

  // Longer message produces a wider bar than a short message
  expect(timelineBarWidthPx(140)).toBeGreaterThan(timelineBarWidthPx(3));

  // Hovering/focusing the second bar displays its floating preview tooltip
  await act(async () => {
    bars[1]!.focus();
  });
  const preview = container.querySelector('[data-timeline-preview]');
  expect(preview?.textContent).toContain('Turn 2');
  expect(preview?.textContent).toContain('Please implement createMultipartUpload');

  // Clicking the second bar jumps straight to ordinal 3072
  await act(async () => {
    bars[1]!.click();
  });
  expect(history.jumpToOrdinal).toHaveBeenCalledExactlyOnceWith(3072);
});
