// A page at the width of a computer or a phone, whatever room the viewer has: laid out at that width and made smaller to
// fit, so a computer's page shows as one beside the conversation too. The page scrolls in its own frame.
import { useRef, type CSSProperties, type ReactNode, type Ref } from 'react';
import { useBoxSize } from '../use-box-size.js';
import type { PageWidth } from './ViewerFrame.js';

/** The width a page is laid out at. */
export const LAYOUT: Record<PageWidth, number> = { computer: 1280, phone: 390 };

/** `children` draws the page's frame with the style that sizes it and `scale`, how much smaller than laid out it is. A room
 * wider than a computer's page is the page's, unless it is to be laid out at `exact`ly the width comments name. */
export function PageStage({ width, exact = false, children }: { width: PageWidth; exact?: boolean; children(style: CSSProperties, scale: number): ReactNode }) {
  const stage = useRef<HTMLDivElement>(null);
  const room = useBoxSize(stage);
  const page = width === 'phone' || exact ? LAYOUT[width] : Math.max(LAYOUT.computer, room?.width ?? 0);
  const scale = room ? Math.min(1, room.width / page) : 1;
  return <div ref={stage} data-page-width={width} className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
    <div className={`relative mx-auto h-full overflow-hidden ${width === 'phone' ? 'border-x border-border' : ''}`} style={{ width: page * scale }}>
      {children({ width: page, height: room ? room.height / scale : '100%', transform: `scale(${scale})`, transformOrigin: '0 0' }, scale)}
    </div>
  </div>;
}

/** An HTML document in a sealed frame: its scripts run, in an origin of their own, with no way to this page, its sign-in
 * or its storage. The only place the app gives HTML from a file a frame. */
export function SealedPage({ html, title, style, className = '', frame, onLoad }: { html: string; title: string; style?: CSSProperties; className?: string; frame?: Ref<HTMLIFrameElement>; onLoad?(): void }) {
  return <iframe ref={frame} title={title} sandbox="allow-scripts" srcDoc={html} onLoad={onLoad} style={style} className={`block border-0 ${className}`} />;
}
