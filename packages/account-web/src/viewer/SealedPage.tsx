// An HTML document from a file: its scripts run, in an origin of their own, with no way to this page, its sign-in or its
// storage. It runs in a frame of ours, whose policy says what it may put in frames: itself and what it makes, no other
// site. A policy given to the document itself would not cover where the document's own frame goes. That frame also passes
// messages on, so whoever draws a page talks to it as if it stood here alone.
import { Button } from '@gitspace/ui';
import { XClose } from '@untitledui/icons';
import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { z } from 'zod';

/** Put in front of the document's own scripts. Its address is not a web address, so a link would open GitSpace's in the
 * frame: a link to a place in the document goes there, any other is told, and so is a site it wanted to show in it. */
const IN_PAGE = `(() => {
  document.currentScript.remove();
  const tell = (message) => parent.postMessage({ gitspacePage: 1, ...message }, '*');
  addEventListener('click', (event) => {
    const link = event.defaultPrevented ? null : event.target.closest?.('a[href], area[href]');
    const href = link?.getAttribute('href')?.trim();
    if (href === undefined || /^javascript:/i.test(href)) return;
    event.preventDefault();
    if (!href.startsWith('#')) return tell({ kind: 'link', href });
    location.hash = href;
    const name = decodeURIComponent(href.slice(1));
    (name ? document.getElementById(name) ?? document.getElementsByName(name)[0] : document.documentElement)?.scrollIntoView();
  });
  addEventListener('securitypolicyviolation', ({ effectiveDirective, blockedURI }) => {
    if (effectiveDirective === 'frame-src') tell({ kind: 'inside', site: blockedURI });
  });
})()`;

const AROUND = `const page = document.querySelector('iframe');
  addEventListener('message', ({ source, data }) => {
    if (source === parent) page.contentWindow.postMessage(data, '*');
    else if (source === page.contentWindow) parent.postMessage(data, '*');
  });
  addEventListener('securitypolicyviolation', ({ blockedURI }) => parent.postMessage({ gitspacePage: 1, kind: 'gone', site: blockedURI }, '*'));`;

/** `html` with `script` first, behind its document type, which decides how the browser lays it out. */
export function scriptFirst(html: string, script: string): string {
  const type = /^\s*<!doctype[^>]*>/iu.exec(html)?.[0] ?? '';
  return `${type}<script>${script}</script>${html.slice(type.length)}`;
}

/** Our frame's document around a page, whose scripts it holds already. `policy` counts for the page too. Its colours are
 * those of the app, as the page's own frame had them. */
function around(page: string, policy: string): string {
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="color-scheme" content="light dark"><style>html,body,iframe{display:block;width:100%;height:100%;margin:0;border:0}</style><iframe title="Page" sandbox="allow-scripts" srcdoc="${page.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></iframe><script>${AROUND}</script>`;
}
/** The page `html`, which may show `sites` in it. */
export function sealed(html: string, sites: readonly string[] = NO_SITES): string {
  return around(scriptFirst(html, IN_PAGE), ['frame-src blob:', ...sites].join(' '));
}
/** An app of the workspace: `script` gives it what GitSpace lets it do, and it loads and sends nothing itself. */
export function sealedApp(html: string, script: string): string {
  return around(scriptFirst(html, `${IN_PAGE};${script}`), "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; worker-src blob:; frame-src blob:; form-action 'none'; base-uri 'none'");
}

const PageMessageSchema = z.discriminatedUnion('kind', [
  z.object({ gitspacePage: z.literal(1), kind: z.literal('link'), href: z.string().max(8_192) }),
  z.object({ gitspacePage: z.literal(1), kind: z.enum(['inside', 'gone']), site: z.string().max(8_192) }),
]);
type PageMessage = z.infer<typeof PageMessageSchema>;

/** What a link may open: a web address, an email or a telephone number. */
const OPENS: Readonly<Record<string, true>> = { 'https:': true, 'http:': true, 'mailto:': true, 'tel:': true };
/** A site whose address says no more in a policy than itself: a host may hold `*` or `;`. */
const PLAIN_SITE = /^https?:\/\/[a-z0-9.-]+(?::\d+)?$/u;
const NO_SITES: readonly string[] = [];

/** What the page couldn't do, in its place, and the way there: the person goes, not the page. `onShow` lets the page show
 * a site in it; null where it may show none. */
function Refused({ message, onShow, onBack, onClose }: { message: PageMessage; onShow: ((site: string) => void) | null; onBack(): void; onClose(): void }) {
  const to = message.kind === 'link' ? message.href : message.site;
  // `//site/path` is a web address without its scheme.
  const url = URL.parse(to.startsWith('//') ? `https:${to}` : to);
  const target = url !== null && OPENS[url.protocol] ? url : null;
  const name = target === null ? null : target.host || target.pathname;
  const text = message.kind === 'gone' ? `The page left for ${name ?? 'another one'}, which can’t be shown here.`
    : message.kind === 'inside' ? `${name ?? 'Another page'} isn’t shown in this page.`
      : name === null ? `“${to}” can’t be opened from inside a page.` : `This link goes to ${name}.`;
  return <div role="status" className="absolute inset-x-2 bottom-2 z-10 mx-auto flex w-fit max-w-[calc(100%-1rem)] flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-border bg-card py-1.5 pl-3 pr-1.5 text-[12.5px] text-foreground shadow-surface-3">
    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{text}</span>
    {target ? <Button variant="secondary" size="compact" type="button" onClick={() => { window.open(target.href, '_blank', 'noopener,noreferrer'); onClose(); }}>Open</Button> : null}
    {onShow && message.kind === 'inside' && target && PLAIN_SITE.test(target.origin) ? <Button variant="secondary" size="compact" type="button" onClick={() => onShow(target.origin)}>Show it here</Button> : null}
    {message.kind === 'gone' ? <Button variant="secondary" size="compact" type="button" onClick={onBack}>Back to the page</Button>
      : <Button variant="ghost" size="icon-compact" type="button" aria-label="Close" onClick={onClose}><XClose width={14} height={14} strokeWidth={1.5} /></Button>}
  </div>;
}

/** The only place the app gives HTML from a file a frame. It stands in a positioned box, at whose foot it says what the
 * page couldn't do. `app`: the script of an app of the workspace (`sealedApp`); it holds the workspace's values, so no
 * site is shown in it, whoever asks. */
export function SealedPage({ html, title, style, className = '', frame, app }: { html: string; title: string; style?: CSSProperties; className?: string; frame?: RefObject<HTMLIFrameElement | null>; app?: string }) {
  const own = useRef<HTMLIFrameElement>(null);
  const shown = frame ?? own;
  /** The sites the person let this page show, until its text changes. */
  const [allowed, setAllowed] = useState<{ html: string; sites: readonly string[] }>({ html, sites: NO_SITES });
  const sites = allowed.html === html ? allowed.sites : NO_SITES;
  const document = useMemo(() => app === undefined ? sealed(html, sites) : sealedApp(html, app), [html, sites, app]);
  const [refused, setRefused] = useState<PageMessage | null>(null);
  /** How often the page was started again after it left. */
  const [started, setStarted] = useState(0);
  useEffect(() => {
    setRefused(null);
    const hear = (event: MessageEvent<unknown>): void => {
      if (event.source === null || event.source !== shown.current?.contentWindow) return;
      const { data: message } = PageMessageSchema.safeParse(event.data);
      if (message) setRefused(message);
    };
    window.addEventListener('message', hear);
    return () => window.removeEventListener('message', hear);
  }, [shown, document, started]);
  return <>
    <iframe key={started} ref={shown} title={title} sandbox="allow-scripts" srcDoc={document} style={style} className={`block border-0 ${className}`} />
    {refused ? <Refused message={refused} onShow={app === undefined ? (site) => setAllowed({ html, sites: [...sites, site] }) : null} onBack={() => setStarted((count) => count + 1)} onClose={() => setRefused(null)} /> : null}
  </>;
}
