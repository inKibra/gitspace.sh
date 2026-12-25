import type { TranscriptRow, TurnBlock } from '@gitspace/blocks';
import { parseAutomationMessage } from '@gitspace/protocol/automations-contract';
import { captureMention, captureSummariesIn } from '@gitspace/protocol-runtime';
import { withoutChatAttachments } from '@gitspace/protocol-runtime/chat-attachments';
import { useEffect, useMemo, useState } from 'react';
import { shortTime } from './chat/time.js';
import { usePaneActive } from './pane.js';
import type { TranscriptHistory } from './useTranscriptHistory.js';

export interface TimelineTurnMarker {
  readonly id: string;
  readonly turnId: string;
  readonly ordinal: number;
  readonly index: number;
  readonly preview: string;
  readonly length: number;
  readonly at?: string;
  readonly automation: boolean;
}

/** Strips chat attachment / capture wrapper tokens so the hover preview shows the human's actual opening words. */
export function cleanTurnPreview(raw: string, maxChars = 140): string {
  const withoutFiles = withoutChatAttachments(raw);
  const captures = captureSummariesIn(withoutFiles);
  const stripped = captures.captures
    .reduce((text, { captureId }) => text.replaceAll(captureMention(captureId), ''), captures.text)
    .replace(/\s+/gu, ' ')
    .trim();
  if (!stripped) return '(attachment)';
  return stripped.length <= maxChars ? stripped : `${stripped.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Maps a message's character length (log-scaled) onto a compact horizontal bar width (8px–20px). */
export function timelineBarWidthPx(length: number): number {
  const safe = Math.max(1, length);
  const norm = Math.min(1, Math.log10(safe + 4) / Math.log10(1200));
  return Math.round(8 + norm * 12);
}

/** Extracts user-turn markers from either a virtualized `TranscriptHistory` or an in-memory `TranscriptTurn[]`. */
export function extractTimelineTurns(
  transcript?: TranscriptHistory,
  turns?: readonly TurnBlock[],
): TimelineTurnMarker[] {
  const markers: TimelineTurnMarker[] = [];
  if (transcript) {
    const seenTurns = new Set<string>();
    for (const row of transcript.rows as readonly TranscriptRow[]) {
      if (row.item.type !== 'message' || row.item.role !== 'user') continue;
      if (seenTurns.has(row.turnId)) continue;
      seenTurns.add(row.turnId);
      const automation = parseAutomationMessage(row.item.text);
      const text = automation ? `${automation.name}: ${automation.instruction}` : row.item.text;
      const preview = cleanTurnPreview(text);
      markers.push({
        id: row.id,
        turnId: row.turnId,
        ordinal: row.ordinal,
        index: markers.length + 1,
        preview,
        length: text.trim().length,
        at: row.item.at,
        automation: automation !== null,
      });
    }
    return markers;
  }
  if (turns) {
    for (const turn of turns) {
      const userItem = turn.items.find((item) => item.type === 'message' && item.role === 'user');
      if (!userItem || userItem.type !== 'message') continue;
      const automation = parseAutomationMessage(userItem.text);
      const text = automation ? `${automation.name}: ${automation.instruction}` : userItem.text;
      markers.push({
        id: userItem.id,
        turnId: turn.id,
        ordinal: markers.length * 1024,
        index: markers.length + 1,
        preview: cleanTurnPreview(text),
        length: text.trim().length,
        at: userItem.at,
        automation: automation !== null,
      });
    }
  }
  return markers;
}

/**
 * Distributes vertical positions (0–100%) proportionally by ordinal while guaranteeing a minimum gap
 * so adjacent bars never overlap, even when many short turns cluster together.
 */
function computeBarPositions(markers: readonly TimelineTurnMarker[]): number[] {
  const n = markers.length;
  if (n === 0) return [];
  if (n === 1) return [50];
  const minOrd = markers[0]!.ordinal;
  const maxOrd = markers[n - 1]!.ordinal;
  const span = maxOrd - minOrd;
  const raw = markers.map((marker, i) =>
    span > 0 ? ((marker.ordinal - minOrd) / span) * 100 : (i / (n - 1)) * 100,
  );
  // Guarantee at least minGap% separation so every bar has a clean hover/click target.
  const minGap = Math.min(4.5, 92 / Math.max(1, n - 1));
  const pos = [...raw];
  pos[0] = Math.max(2, Math.min(98 - minGap * (n - 1), pos[0]!));
  for (let i = 1; i < n; i++) {
    pos[i] = Math.max(pos[i - 1]! + minGap, pos[i]!);
  }
  if (pos[n - 1]! > 98) {
    pos[n - 1] = 98;
    for (let i = n - 2; i >= 0; i--) {
      pos[i] = Math.min(pos[i]!, pos[i + 1]! - minGap);
    }
  }
  return pos;
}

/**
 * Compact right-edge user-turn timeline minimap (OMP-style):
 * - Renders subtle right-aligned horizontal bars proportional to each user message's length, spaced along the rail.
 * - Hovering any bar floats a crisp preview card with the turn number, timestamp, and opening text.
 * - Clicking any bar smoothly jumps to & highlights that exact user turn in the transcript.
 */
export function TranscriptTurnTimeline({
  transcript,
  turns,
  viewportContainer,
}: {
  transcript?: TranscriptHistory;
  turns?: readonly TurnBlock[];
  viewportContainer: HTMLDivElement | null;
}) {
  const markers = useMemo(() => extractTimelineTurns(transcript, turns), [transcript, turns]);
  const positions = useMemo(() => computeBarPositions(markers), [markers]);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);

  const onScreen = usePaneActive();
  useEffect(() => {
    if (!viewportContainer || markers.length === 0 || !onScreen) return;
    const scroller = viewportContainer.querySelector<HTMLElement>('[data-slot=scroll-area-viewport]');
    if (!scroller) return;
    const markerTurns = new Set(markers.map((m) => m.turnId));
    const updateActive = () => {
      const rect = scroller.getBoundingClientRect();
      const probeY = rect.top + rect.height * 0.3;
      const rows = scroller.querySelectorAll<HTMLElement>('[data-turn-id]');
      let bestTurn: string | null = null;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const node of rows) {
        const turnId = node.dataset.turnId;
        if (!turnId || !markerTurns.has(turnId)) continue;
        const r = node.getBoundingClientRect();
        const dist = Math.abs(r.top - probeY);
        if (dist < bestDistance) {
          bestDistance = dist;
          bestTurn = turnId;
        }
      }
      if (bestTurn) setActiveTurnId(bestTurn);
    };
    updateActive();
    scroller.addEventListener('scroll', updateActive, { passive: true });
    return () => scroller.removeEventListener('scroll', updateActive);
  }, [viewportContainer, markers, onScreen]);

  if (markers.length < 2 && !transcript?.hasBefore) return null;

  const hoveredIndex = hoveredId === null ? -1 : markers.findIndex((m) => m.id === hoveredId);
  const hovered = hoveredIndex >= 0 ? markers[hoveredIndex]! : null;
  const hoveredTopPct = hoveredIndex >= 0 ? positions[hoveredIndex]! : 0;

  const jumpTo = (marker: TimelineTurnMarker) => {
    setActiveTurnId(marker.turnId);
    if (transcript) {
      transcript.jumpToOrdinal(marker.ordinal);
      return;
    }
    const target = viewportContainer?.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(marker.turnId)}"]`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <nav
      aria-label="Conversation timeline"
      data-turn-timeline
      className="pointer-events-none absolute right-2.5 top-5 bottom-[calc(var(--composer-overlay-height,0px)+1.5rem)] z-10 hidden w-7 select-none sm:flex flex-col items-end"
    >
      {transcript?.hasBefore ? (
        <button
          type="button"
          aria-label="Load earlier turns"
          title="Load earlier turns"
          onClick={() => void transcript.loadOlder()}
          className="pointer-events-auto mb-1.5 flex h-3 w-6 items-center justify-end opacity-60 transition-opacity hover:opacity-100"
        >
          <span className="h-[3px] w-2 rounded-full border border-dashed border-muted-foreground/70" />
        </button>
      ) : null}

      <div className="relative min-h-0 w-full flex-1">
        {markers.map((marker, idx) => {
          const width = timelineBarWidthPx(marker.length);
          const isActive = activeTurnId === marker.turnId;
          const isHovered = hoveredId === marker.id;
          return (
            <button
              key={marker.id}
              type="button"
              data-timeline-bar={marker.turnId}
              aria-label={`Jump to turn ${marker.index}: ${marker.preview}`}
              onClick={() => jumpTo(marker)}
              onMouseEnter={() => setHoveredId(marker.id)}
              onMouseLeave={() => setHoveredId((current) => (current === marker.id ? null : current))}
              onFocus={() => setHoveredId(marker.id)}
              onBlur={() => setHoveredId((current) => (current === marker.id ? null : current))}
              style={{ top: `${positions[idx]}%` }}
              className="pointer-events-auto absolute right-0 flex h-3 w-7 -translate-y-1/2 cursor-pointer items-center justify-end pr-0.5 focus-visible:outline-none"
            >
              <span
                style={{ width: `${isActive || isHovered ? Math.min(22, width + 4) : width}px` }}
                className={`block rounded-full transition-all duration-150 ${
                  isActive
                    ? 'h-[3px] bg-foreground/85'
                    : isHovered
                      ? 'h-[3px] bg-foreground/65'
                      : marker.automation
                        ? 'h-[2px] bg-primary/35'
                        : 'h-[2px] bg-foreground/25'
                }`}
              />
            </button>
          );
        })}

        {hovered ? (
          <div
            role="tooltip"
            data-timeline-preview
            style={{ top: `${Math.min(90, Math.max(8, hoveredTopPct))}%` }}
            className="pointer-events-none absolute right-8 z-30 w-64 -translate-y-1/2 rounded-lg border border-border/80 bg-surface-3/95 px-2.5 py-2 text-left shadow-surface-3 backdrop-blur-sm"
          >
            <div className="mb-1 flex items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
              <span className="tabular-nums text-foreground/80">
                Turn {hovered.index}
                {hovered.automation ? ' · Auto' : ''}
              </span>
              <span className="flex items-center gap-1.5 tabular-nums">
                {activeTurnId === hovered.turnId ? (
                  <span className="size-1.5 rounded-full bg-foreground/80" aria-hidden="true" />
                ) : null}
                {hovered.at && !Number.isNaN(Date.parse(hovered.at)) ? shortTime(new Date(hovered.at)) : ''}
              </span>
            </div>
            <p className="line-clamp-2 text-[12px] leading-snug text-foreground [overflow-wrap:anywhere]">
              {hovered.preview}
            </p>
          </div>
        ) : null}
      </div>
    </nav>
  );
}
