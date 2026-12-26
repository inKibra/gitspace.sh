// A page at the width of a computer or a phone, whatever room the viewer has: laid out at that width and made smaller to
// fit, so a computer's page shows as one beside the conversation too. The page scrolls in its own frame.
import { useRef, type CSSProperties, type ReactNode, type Ref } from 'react';
import { useBoxSize } from '../use-box-size.js';
import type { PageWidth } from './ViewerFrame.js';

const COMPUTER_WIDTH = 1280;
const PHONE_WIDTH = 390;

/** `children` draws the page's frame with the style that sizes it. A room wider than a computer's page is the page's. */
export function PageStage({ width, children }: { width: PageWidth; children(style: CSSProperties): ReactNode }) {
  const stage = useRef<HTMLDivElement>(null);
  const room = useBoxSize(stage);
  const page = width === 'phone' ? PHONE_WIDTH : Math.max(COMPUTER_WIDTH, room?.width ?? 0);
  const scale = room ? Math.min(1, room.width / page) : 1;
  return <div ref={stage} data-page-width={width} className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
    <div className={`mx-auto h-full overflow-hidden ${width === 'phone' ? 'border-x border-border' : ''}`} style={{ width: page * scale }}>
      {children({ width: page, height: room ? room.height / scale : '100%', transform: `scale(${scale})`, transformOrigin: '0 0' })}
    </div>
  </div>;
}

/** An HTML document in a sealed frame: its scripts run, in an origin of their own, with no way to this page, its sign-in
 * or its storage. The only place the app gives HTML from a file a frame. */
export function SealedPage({ html, title, style, className = '', frame, onLoad }: { html: string; title: string; style?: CSSProperties; className?: string; frame?: Ref<HTMLIFrameElement>; onLoad?(): void }) {
  return <iframe ref={frame} title={title} sandbox="allow-scripts" srcDoc={html} onLoad={onLoad} style={style} className={`block border-0 ${className}`} />;
}
