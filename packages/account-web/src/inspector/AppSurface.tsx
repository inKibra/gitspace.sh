// An app of the workspace: `apps/<name>.html` in its drive, in a sealed frame. It reads the workspace's values and calls
// routes of its Space API as the person who has it open, through this page and nothing else. Above it GitSpace says how
// old what it shows is, which the app can't change.
import { Button, ThinkingIndicator } from '@gitspace/ui';
import { AlertTriangle, Clock } from '@untitledui/icons';
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { z } from 'zod';
import type { AutomationView } from '@gitspace/protocol/automations-contract';
import { CodemodeJsonSchema, SpaceApiRouteSchema, type CodemodeJson } from '@gitspace/protocol/codemode-unit';
import { AppActSchema, type AppActDone, type AppActInput } from '@gitspace/protocol/app-acts';
import { describeDataWriter, type WorkspaceDataView } from '@gitspace/protocol/workspace-data';
import { useDarkScheme } from '../appearance.js';
import { shortTime } from '../chat/time.js';
import { useNow } from '../pane.js';
import { formatRelativeTime } from '../relative-time.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { SealedPage } from '../viewer/SealedPage.js';
import { appAge, type AppAge } from './app-age.js';
import type { ShownWorkspaces, WorkspaceNews } from './workspace-news.js';

/** What an app's page can do: `gitspace.on(route, draw)` draws what a route answers, now and whenever it changes;
 * `gitspace.call(route, body)` calls one; `gitspace.save(name, change)` changes a value of the workspace. From a click only:
 * `gitspace.act(act, input)` does something to a workspace, `gitspace.send(text)` messages this workspace's agent,
 * `gitspace.run(script, inputs)` runs an approved script and `gitspace.open(workspaceId)` goes to a workspace. `<html>` has
 * the class `dark` while GitSpace is dark. */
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
  const ask = (message) => {
    const { promise, resolve, reject } = Promise.withResolvers();
    waiting.set(++count, { resolve, reject });
    tell({ id: count, ...message });
    return promise;
  };
  const act = (act, input) => ask({ kind: 'act', act: { ...input, act } });
  window.gitspace = Object.freeze({
    call: (route, body) => ask({ kind: 'call', route, ...(body === undefined ? {} : { body }) }),
    act,
    send: (text) => act('message', { text }),
    run: async (script, inputs = {}) => (await act('run', { script, inputs })).ran,
    async save(name, change) {
      let now = await ask({ kind: 'value', name });
      for (let tries = 0; tries < 8; tries++) {
        const given = now.value, returned = typeof change === 'function' ? await change(given) : change;
        const value = returned === undefined ? given : returned;
        const { moved } = await act('save', { name, value, revision: now.revision });
        if (!moved) return value;
        now = moved;
      }
      throw new Error('Others keep changing ' + name + '; try again');
    },
    open(workspaceId) { tell({ kind: 'open', workspaceId }); },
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
  z.object({ gitspaceApp: z.literal(1), kind: z.literal('act'), id: z.number(), act: z.unknown() }),
  z.object({ gitspaceApp: z.literal(1), kind: z.literal('value'), id: z.number(), name: z.string() }),
  z.object({ gitspaceApp: z.literal(1), kind: z.literal('open'), workspaceId: z.string().max(200) }),
  z.object({ gitspaceApp: z.literal(1), kind: z.literal('broke'), why: z.string().transform((why) => why.slice(0, 300)) }),
]);
/** Calls the page may have under way at once. */
const CALLS_AT_ONCE = 8;
/** Routes one app may draw. */
const ROUTES_MAX = 32;
/** An app that shows workspaces draws them again once in this time at most. */
const BOARD_MS = 3_000;
const CHECKS_MS = 60_000;

/** `workspaces`: of an answer that shows workspaces, whose. */
export interface AppAnswer { status: number; body: CodemodeJson; from: readonly string[]; workspaces?: ShownWorkspaces | undefined }
const ShowsPullRequestsSchema = z.object({ workspaces: z.array(z.object({ pullRequests: z.array(z.unknown()).default([]) })) });
export interface AppSurfaceProps {
  /** The app's name: its file's, without `.html`. */
  name: string;
  /** Its page; null while it is read. */
  html: string | null;
  /** The version of the page; null for one whose errors its agent isn't told of. */
  version: string | null;
  data: WorkspaceDataView | undefined;
  /** What happens on the board, for an app that shows workspaces. */
  news: WorkspaceNews;
  /** The project's automations; null until they are read. */
  automations: readonly AutomationView[] | null;
  /** Changes when the Space API does: another version answers. */
  apiVersion: number | null;
  onCall(app: string, route: string, body: CodemodeJson | undefined): Promise<AppAnswer>;
  /** Does what the page asks for, as the person who has it open. */
  onAct(app: string, act: AppActInput): Promise<AppActDone>;
  onOpen(workspaceId: string): void;
  /** Runs the automation once now; absent for who may not. */
  onCheck?: ((automationId: string) => Promise<void>) | undefined;
  /** What stands at the end of the line above the page. */
  beside?: ReactNode;
}

/** What is wrong with the checks, or how old what the app shows is. */
function ageText(age: AppAge, now: number): ReactNode {
  const seen = <> What you see is from {shortTime(new Date(age.at), new Date(now))}.</>;
  switch (age.trouble?.kind) {
    case 'late': return <><b className="font-semibold">No check since {shortTime(new Date(age.at), new Date(now))}.</b> The next was due at {shortTime(new Date(age.trouble.due), new Date(now))}.</>;
    case 'failed': return <><b className="font-semibold">The last check failed</b> at {shortTime(new Date(age.trouble.at), new Date(now))}.{seen}</>;
    case 'off': return <><b className="font-semibold">The checks are off.</b>{seen}</>;
    case 'gone': return <><b className="font-semibold">Nothing checks this any more.</b>{seen}</>;
    default: {
      // The account's clock may be ahead of this one.
      const ago = formatRelativeTime(new Date(Math.min(age.at, now - 1)), now);
      return age.kind === 'checked' ? `Checked ${ago}` : `${describeDataWriter(age.by)} changed it ${ago}`;
    }
  }
}

export function AppSurface({ name, html, version, data, automations, apiVersion, news, onCall, onAct, onOpen, onCheck, beside }: AppSurfaceProps): ReactElement {
  const now = useNow(15_000), dark = useDarkScheme(), frame = useRef<HTMLIFrameElement>(null);
  /** The routes the page draws: the values the last answer came from, how often it was read, and of an answer that shows
   * workspaces whose they are, how the board read then, and whether pull requests are among it. */
  const routes = useRef(new Map<string, { from: readonly string[]; reads: number; shown: ShownWorkspaces | null; seen: string; pullRequests: boolean }>());
  /** How often the board has changed, and the look at it that is due. */
  const heard = useRef(0), soon = useRef<number | null>(null);
  const look = (): void => {
    soon.current ??= window.setTimeout(() => {
      soon.current = null;
      for (const [route, { shown, seen: read }] of routes.current) if (shown !== null && news.read(shown) !== read) void draw(route);
    }, BOARD_MS);
  };
  const [live, setLive] = useState(false);
  const [names, setNames] = useState<ReadonlySet<string>>(new Set());
  /** Why a route it draws can't be read. */
  const [unread, setUnread] = useState<ReadonlyMap<string, string>>(new Map());
  const [broke, setBroke] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const underway = useRef(0);
  const call = useRef(onCall), doAct = useRef(onAct), open = useRef(onOpen), isDark = useRef(dark);
  call.current = onCall;
  doAct.current = onAct;
  open.current = onOpen;
  const acts = useRef<Promise<void>>(Promise.resolve()), values = useRef(data);
  values.current = data;
  /** Whether a person just clicked or typed in the app: a click in a frame counts for the pages around it too, and the
   * page here has its focus on the frame only when the click was there. The app itself can make neither happen. */
  const clicked = (): boolean => navigator.userActivation.isActive && document.activeElement === frame.current;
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
    const read = drawn.reads += 1, before = heard.current;
    try {
      const { body, from, workspaces } = await ask(route, undefined);
      if (drawn.reads !== read || routes.current.get(route) !== drawn) return;
      drawn.from = from;
      drawn.shown = workspaces ?? null;
      if (workspaces) {
        setLive(true);
        drawn.pullRequests = ShowsPullRequestsSchema.safeParse(body).data?.workspaces.some(({ pullRequests }) => pullRequests.length > 0) ?? false;
        // What changed while the account answered may be missing from the answer.
        drawn.seen = heard.current === before ? news.read(workspaces) : '';
        if (drawn.seen === '') look();
      }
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
    setLive(false);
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
          routes.current.set(message.route, { from: [], reads: 0, shown: null, seen: '', pullRequests: false });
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
        case 'value': {
          const kept = values.current?.values.find((value) => value.name === message.name);
          post({ kind: 'answer', id: message.id, body: { value: kept?.value ?? null, revision: kept?.revision ?? 0 } });
          break;
        }
        case 'act': {
          const { id } = message, asked = AppActSchema.safeParse(message.act);
          if (!asked.success) { post({ kind: 'answer', id, error: asked.error.issues.map((issue) => `${issue.path.join('.') || 'act'}: ${issue.message}`).join('; ') }); break; }
          const act = asked.data;
          if (act.act !== 'save' && !clicked()) { post({ kind: 'answer', id, error: 'GitSpace does this from a click or a key on the page only' }); break; }
          const done = act.act === 'run' || act.act === 'save' ? doAct.current(name, act)
            // One after the other: a button may do the same to several workspaces.
            : acts.current.then(() => doAct.current(name, act));
          if (act.act !== 'run' && act.act !== 'save') acts.current = done.then(() => undefined, () => undefined);
          void done.then((body) => post({ kind: 'answer', id, body }), (cause: unknown) => post({ kind: 'answer', id, error: rpcErrorMessage(cause, `Do ${act.act}`) }));
          break;
        }
        case 'open': if (clicked()) open.current(message.workspaceId); break;
        case 'broke':
          setBroke(message.why);
          // Its agent repairs it; a new version of the page then opens by itself.
          if (version !== null) void doAct.current(name, { act: 'broke', page: version, why: message.why }).catch(() => undefined);
          break;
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

  // Workspaces are read again when a row the app shows reads differently, once in a while however much happens on the
  // board. Nothing tells the page of a pull request's checks, so an app that shows any asks for those by the minute.
  useEffect(() => {
    const stop = news.subscribe(() => {
      heard.current += 1;
      if ([...routes.current.values()].some(({ shown }) => shown !== null)) look();
    });
    const checks = setInterval(() => {
      if (document.visibilityState === 'visible') for (const [route, { pullRequests }] of routes.current) if (pullRequests) void draw(route);
    }, CHECKS_MS);
    return () => { stop(); clearInterval(checks); window.clearTimeout(soon.current ?? undefined); soon.current = null; };
  }, [news]);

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
    {age || live || beside || wrong.length ? <div role="status" data-app-age={trouble?.kind ?? 'fine'} className={`flex shrink-0 flex-col gap-1 border-b border-border px-3 py-1.5 text-caption ${trouble ? 'bg-amber-500/15 text-foreground' : 'text-muted-foreground'}`}>
      {age || live || beside ? <div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1">
        <span className="flex min-w-0 flex-1 basis-52 items-start gap-2">
          {age === null ? null : trouble ? <AlertTriangle width={14} height={14} strokeWidth={1.75} className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" /> : <Clock width={14} height={14} strokeWidth={1.5} className="mt-0.5 shrink-0" />}
          {age ? <span className="min-w-0">{ageText(age, now)}</span> : live ? <span className="min-w-0">Live from the board</span> : null}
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
