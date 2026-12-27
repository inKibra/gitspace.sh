// What an agent points at in a picture it shows: numbers on the picture, and beside it what each is. Numbered from top to
// bottom as they are read, whatever order they came in.
import type { UiCallout } from '@gitspace/protocol/gitspace-ui';

export interface NumberedCallout extends UiCallout { n: number }

/** Places whose middles are this close in height, in parts of the picture, are in one line, and read from the left. */
const LINE = 0.03;

export function numbered(callouts: readonly UiCallout[]): readonly NumberedCallout[] {
  const lineOf = ({ at }: UiCallout): number => Math.round((at.y + at.h / 2) / LINE);
  return callouts.toSorted((left, right) => lineOf(left) - lineOf(right) || left.at.x - right.at.x).map((callout, index) => ({ ...callout, n: index + 1 }));
}

const DOT = 'flex shrink-0 items-center justify-center rounded-full bg-blue-600 font-semibold tabular-nums text-white';

/** The numbers over the whole picture, each at the right of its outlined place, or at the left where the picture ends.
 * `zoom`: how much larger the picture is drawn than laid out. `lit`: the one looked at. */
export function CalloutMarks({ callouts, zoom = 1, lit }: { callouts: readonly NumberedCallout[]; zoom?: number; lit: number | null }) {
  return <span aria-hidden className="pointer-events-none absolute inset-0">{callouts.map(({ n, at }) => {
    const left = at.x + at.w > 0.94;
    return <span key={n} data-callout={n}>
      <span className={`absolute rounded-[2px] outline-blue-600 ${lit === n ? 'bg-blue-600/25' : ''}`}
        style={{ left: `${at.x * 100}%`, top: `${at.y * 100}%`, width: `${at.w * 100}%`, height: `${at.h * 100}%`, outlineWidth: 1.5 / zoom, outlineOffset: 2.5 / zoom, outlineStyle: 'solid' }} />
      <span className="absolute size-0" style={{ left: `${(left ? at.x : at.x + at.w) * 100}%`, top: `${(at.y + at.h / 2) * 100}%`, transform: `scale(${1 / zoom})` }}>
        <span className={`absolute size-[18px] -translate-y-1/2 border border-white text-[10.5px] shadow-surface-2 ${DOT} ${left ? 'right-0.5' : 'left-0.5'}`}>{n}</span>
      </span>
    </span>;
  })}</span>;
}

/** What the numbers say. */
export function CalloutList({ callouts, onLit }: { callouts: readonly NumberedCallout[]; onLit(n: number | null): void }) {
  return <ol aria-label="Explained" className="flex flex-col gap-2.5">{callouts.map(({ n, text }) =>
    <li key={n} onMouseEnter={() => onLit(n)} onMouseLeave={() => onLit(null)} className="flex gap-2 text-caption leading-snug text-foreground">
      <span className={`size-[18px] text-[10.5px] ${DOT}`}>{n}</span><span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    </li>)}</ol>;
}
