// An app of the workspace: `apps/<name>.html` in its drive, in a sealed frame. It reads the workspace's values and calls
// routes of its Space API as the person who has it open, through this page and nothing else. Above it GitSpace says how
// old what it shows is, which the app can't change.
import { Button, ThinkingIndicator } from '@gitspace/ui';
import { AlertTriangle, Clock } from '@untitledui/icons';
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { z } from 'zod';
import type { AutomationView } from '@gitspace/protocol/automations-contract';
import { CodemodeJsonSchema, SpaceApiRouteSchema, type CodemodeJson } from '@gitspace/protocol/codemode-unit';
import { describeDataWriter, type WorkspaceDataView } from '@gitspace/protocol/workspace-data';
import { useDarkScheme } from '../appearance.js';
import { shortTime } from '../chat/time.js';
import { useNow } from '../pane.js';
import { formatRelativeTime } from '../relative-time.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { SealedPage } from '../viewer/SealedPage.js';
import { appAge, type AppAge } from './app-age.js';

/** What an app's page can do: `gitspace.on(route, draw)` draws what a route answers, now and whenever it changes;
 * `gitspace.call(route, body)` calls one. `<html>` has the class `dark` while GitSpace is dark. */
const IN_APP = `(() => {
  const waiting = new Map(), drawn = new Map(), root = document.documentElement;
  let count = 0;
  const tell = (message) => parent.postMessage({ gitspaceApp: 1, ...message }, '*');
  addEventListener('message', ({ source, data }) => {
    if (source !== parent || data?.gitspaceApp !== 1) return;
    if (data.kind === 'dark') { root.classList.toggle('dark', data.dark); root.style.colorScheme = data.dark ? 'dark' : 'light'; }
    if (data.kind === 'answer') {
      const { resolve, reject } = waiting.get(data.id) ?? {};
      waiting.delete(data.id);
      if (data.error === undefined) resolve?.(data.body); else reject?.(new Error(data.error));
    }
    if (data.kind === 'show') {
      const route = drawn.get(data.route);
      if (!route) return;
      route.body = data.body; route.known = true;
      for (const draw of route.draws) draw(data.body);
    }
  });
  addEventListener('error', ({ message }) => tell({ kind: 'broke', why: String(message) }));
  addEventListener('unhandledrejection', ({ reason }) => tell({ kind: 'broke', why: String(reason?.message ?? reason) }));
  addEventListener('securitypolicyviolation', ({ effectiveDirective, blockedURI }) => { if (effectiveDirective !== 'frame-src') tell({ kind: 'broke', why: blockedURI + ' is outside: an app loads and sends nothing itself' }); });
  window.gitspace = Object.freeze({
    call(route, body) {
      const { promise, resolve, reject } = Promise.withResolvers();
      waiting.set(++count, { resolve, reject });
      tell({ kind: 'call', id: count, route, ...(body === undefined ? {} : { body }) });
      return promise;
    },
    on(route, draw) {
      const known = drawn.get(route);
      if (known) { known.draws.push(draw); if (known.known) draw(known.body); return; }
      drawn.set(route, { draws: [draw], known: false });
      tell({ kind: 'on', route });
    },
  });
  tell({ kind: 'ready' });
})()`;

const AppMessageSchema = z.discriminatedUnion('kind', [
  z.object({ gitspaceApp: z.literal(1), kind: z.literal('ready') }),
  z.object({ gitspaceApp: z.literal(1), kind: z.literal('on'), route: SpaceApiRouteSchema }),
  z.object({ gitspaceApp: z.literal(1), kind: z.literal('call'), id: z.number(), route: SpaceApiRouteSchema, body: CodemodeJsonSchema.optional() }),
  z.object({ gitspaceApp: z.literal(1), kind: z.literal('broke'), why: z.string().transform((why) => why.slice(0, 300)) }),
]);
/** Calls the page may have under way at once. */
const CALLS_AT_ONCE = 8;
/** Routes one app may draw. */
const ROUTES_MAX = 32;

export interface AppAnswer { status: number; body: CodemodeJson; from: readonly string[] }
export interface AppSurfaceProps {
  /** The app's name: its file's, without `.html`. */
  name: string;
  /** Its page; null while it is read. */
  html: string | null;
  data: WorkspaceDataView | undefined;
  /** The project's automations; null until they are read. */
  automations: readonly AutomationView[] | null;
  /** Changes when the Space API does: another version answers. */
  apiVersion: number | null;
  onCall(app: string, route: string, body: CodemodeJson | undefined): Promise<AppAnswer>;
  /** Runs the automation once now; absent for who may not. */
  onCheck?: ((automationId: string) => Promise<void>) | undefined;
  /** What stands at the end of the line above the page. */
  beside?: ReactNode;
}

/** What is wrong with the checks, or how old what the app shows is. */
function ageText(age: AppAge, now: number): ReactNode {
  const seen = <> What you see is from {shortTime(new Date(age.at), new Date(now))}.</>;
  switch (age.trouble?.kind) {
    case 'late': return <><b className="font-semibold">No check since then.</b> The next was due at {shortTime(new Date(age.trouble.due), new Date(now))}.{seen}</>;
    case 'failed': return <><b className="font-semibold">The last check failed</b> at {shortTime(new Date(age.trouble.at), new Date(now))}.{seen}</>;
    case 'off': return <><b className="font-semibold">The checks are off.</b>{age.trouble.waits ? ' A change to them waits for approval.' : ''}{seen}</>;
    case 'gone': return <><b className="font-semibold">Nothing checks this any more.</b>{seen}</>;
    default: {
      // The account's clock may be ahead of this one.
      const ago = formatRelativeTime(new Date(Math.min(age.at, now - 1)), now);
      return age.kind === 'checked' ? `Checked ${ago}` : `${describeDataWriter(age.by)} changed it ${ago}`;
    }
  }
}

export function AppSurface({ name, html, data, automations, apiVersion, onCall, onCheck, beside }: AppSurfaceProps): ReactElement {
  const now = useNow(15_000), dark = useDarkScheme(), frame = useRef<HTMLIFrameElement>(null);
  /** The routes the page draws: the values the last answer came from, and how often it was read. */
  const routes = useRef(new Map<string, { from: readonly string[]; reads: number }>());
  const [names, setNames] = useState<ReadonlySet<string>>(new Set());
  /** Why a route it draws can't be read. */
  const [unread, setUnread] = useState<ReadonlyMap<string, string>>(new Map());
  const [broke, setBroke] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const underway = useRef(0);
  const call = useRef(onCall), isDark = useRef(dark);
  call.current = onCall;
  isDark.current = dark;
  const post = (message: object): void => frame.current?.contentWindow?.postMessage({ gitspaceApp: 1, ...message }, '*');

  /** What a route answers; the values behind it count for the age from then on. */
  const ask = async (route: string, body: CodemodeJson | undefined): Promise<AppAnswer> => {
    const answer = await call.current(name, route, body);
    if (answer.status >= 400) throw new Error(z.object({ error: z.string() }).safeParse(answer.body).data?.error ?? `${route} answered ${answer.status}`);
    setNames((known) => answer.from.every((value) => known.has(value)) ? known : new Set([...known, ...answer.from]));
    return answer;
  };
  /** Has the page draw what `route` answers now, unless it was read again meanwhile. */
  const draw = async (route: string): Promise<void> => {
    const drawn = routes.current.get(route);
    if (!drawn) return;
    const read = drawn.reads += 1;
    try {
      const { body, from } = await ask(route, undefined);
      if (drawn.reads !== read || routes.current.get(route) !== drawn) return;
      drawn.from = from;
      post({ kind: 'show', route, body });
      setUnread((known) => known.has(route) ? new Map([...known].filter(([other]) => other !== route)) : known);
    } catch (cause) {
      if (drawn.reads === read && routes.current.get(route) === drawn) setUnread((known) => new Map(known).set(route, rpcErrorMessage(cause, `Read ${route}`)));
    }
  };

  // Before the frame, put in the page by the same render, can say its first word: what nobody hears is never drawn.
  useLayoutEffect(() => {
    routes.current = new Map();
    setNames(new Set());
    setUnread(new Map());
    setBroke(null);
    const hear = (event: MessageEvent<unknown>): void => {
      if (event.source === null || event.source !== frame.current?.contentWindow) return;
      const { data: message } = AppMessageSchema.safeParse(event.data);
      switch (message?.kind) {
        // The page began, again if it was reloaded: what it drew before is gone.
        case 'ready': routes.current = new Map(); post({ kind: 'dark', dark: isDark.current }); break;
        case 'on':
          if (routes.current.size >= ROUTES_MAX) break;
          routes.current.set(message.route, { from: [], reads: 0 });
          void draw(message.route);
          break;
        case 'call': {
          const { id, route, body } = message;
          if (underway.current >= CALLS_AT_ONCE) { post({ kind: 'answer', id, error: 'Too many calls at once' }); break; }
          underway.current += 1;
          void ask(route, body).then((answer) => post({ kind: 'answer', id, body: answer.body }), (cause: unknown) => post({ kind: 'answer', id, error: rpcErrorMessage(cause, `Call ${route}`) }))
            .finally(() => { underway.current -= 1; });
          break;
        }
        case 'broke': setBroke(message.why); break;
      }
    };
    window.addEventListener('message', hear);
    return () => window.removeEventListener('message', hear);
  }, [html, name]);
  useEffect(() => post({ kind: 'dark', dark }), [dark]);

  // A route is read again when one of the values it came from has changed, and all of them when the Space API has.
  const seen = useRef<{ api: number | null; revisions: ReadonlyMap<string, number> }>({ api: apiVersion, revisions: new Map() });
  useEffect(() => {
    if (!data) return;
    const revisions = new Map(data.values.map((value) => [value.name, value.revision])), before = seen.current;
    seen.current = { api: apiVersion, revisions };
    for (const [route, { from }] of routes.current) {
      if (apiVersion !== before.api || from.some((value) => revisions.get(value) !== before.revisions.get(value))) void draw(route);
    }
  }, [data, apiVersion]);

  const age = data ? appAge(names, data, automations, now) : null, trouble = age?.trouble ?? null;
  const automation = age?.automation?.enabled ? age.automation : null;
  const check = async (automationId: string): Promise<void> => {
    if (!onCheck) return;
    setChecking(true);
    setFailed(null);
    try { await onCheck(automationId); }
    catch (cause) { setFailed(rpcErrorMessage(cause, 'Check now')); }
    finally { setChecking(false); }
  };
  const wrong = [...[...unread].map(([route, why]) => `${route}: ${why}`), ...(broke === null ? [] : [`The app has an error: ${broke}`]), ...(failed === null ? [] : [failed])];
  return <section aria-label={name} data-app={name} className="flex min-h-0 min-w-0 flex-1 flex-col">
    {age || beside || wrong.length ? <div role="status" data-app-age={trouble?.kind ?? 'fine'} className={`flex shrink-0 flex-col gap-1 border-b border-border px-3 py-1.5 text-caption ${trouble ? 'bg-amber-500/15 text-foreground' : 'text-muted-foreground'}`}>
      {age || beside ? <div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1">
        <span className="flex min-w-0 flex-1 basis-52 items-start gap-2">
          {age === null ? null : trouble ? <AlertTriangle width={14} height={14} strokeWidth={1.75} className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" /> : <Clock width={14} height={14} strokeWidth={1.5} className="mt-0.5 shrink-0" />}
          {age === null ? null : <span className="min-w-0">{ageText(age, now)}</span>}
        </span>
        {automation && onCheck ? <Button variant={trouble ? 'secondary' : 'ghost'} size="compact" type="button" disabled={checking} onClick={() => void check(automation.id)}>{checking ? 'Checking…' : 'Check now'}</Button> : null}
        {beside}
      </div> : null}
      {wrong.map((line) => <p key={line} className="[overflow-wrap:anywhere]">{line}</p>)}
    </div> : null}
    <div className={`relative flex min-h-0 flex-1 ${trouble ? 'opacity-50 grayscale' : ''}`}>
      {html === null ? <span className="m-auto p-6"><ThinkingIndicator aria-label={`Opening ${name}…`} /></span>
        : <SealedPage html={html} title={name} app={IN_APP} frame={frame} className="min-h-0 w-full flex-1 bg-background" style={{ colorScheme: dark ? 'dark' : 'light' }} />}
    </div>
  </section>;
}
