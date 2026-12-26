// What every Settings page stands on. `FullPage` replaces the app sidebar (there are never two sidebars): its nav column
// starts with "← Back to work", then, for someone who manages a bot, "Settings for", then the page groups; the page sits
// beside it. On a phone one of the two shows at a time. `SettingsCanvas` is a page: the group it is in and, where a
// project changes what it shows, the project dropdown, over its title, one line and Learn more; its body; and beside
// that the side panel of an open row (`list.tsx`). What waits for the viewer on a page (`CanvasTop`) heads its body, and
// its nav entry counts it.
import { Button, Select, SelectContent, SelectItem, SelectTrigger, Tooltip, type IconComponent } from '@gitspace/ui';
import { ArrowLeft } from '@untitledui/icons';
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { PageCanvas, PageHeader } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { ProjectPicker } from '../ProjectPicker.js';
import { SETTINGS_PART_PARAM, SETTINGS_PROJECT_PARAM, navigateProductUrl } from '../routes.js';

/** The user documentation's site; a page's Learn more names a path on it. */
const DOCS_URL = 'https://docs.gitspace.sh';

/** `atMenu`: the address names no page, so a phone shows the menu in place of the page. */
export function FullPage({ back, onBack, atMenu, onMenu, nav, children }: { back: string; onBack(): void; atMenu: boolean; onMenu(): void; nav: ReactNode; children: ReactNode }) {
  const frame = useRef<HTMLDivElement>(null);
  const shown = useRef(atMenu);
  // On a phone the pane that held the focus is gone once the other shows: the focus moves with it.
  useEffect(() => {
    if (shown.current === atMenu) return;
    shown.current = atMenu;
    const { activeElement } = document;
    if (activeElement && activeElement !== document.body && activeElement.getClientRects().length > 0) return;
    frame.current?.querySelector<HTMLElement>(atMenu ? 'aside [aria-current="page"]' : 'main')?.focus();
  }, [atMenu]);
  return <div ref={frame} data-full-page="" className="flex min-h-0 min-w-0 flex-1 bg-background text-foreground">
    <aside aria-label="Settings navigation" className={`flex w-52 shrink-0 flex-col gap-5 overflow-y-auto border-r border-border bg-surface-1 px-2.5 pb-6 pt-3 max-md:w-full max-md:border-r-0 max-md:px-4 lg:w-64 lg:px-3 ${atMenu ? '' : 'max-md:hidden'}`}>
      <Button variant="tertiary" data-back="" leadingIcon={glyph(ArrowLeft)} onClick={onBack} className="w-full shrink-0">
        <span className="truncate">{back}</span>
      </Button>
      {nav}
    </aside>
    <main tabIndex={-1} className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden outline-none ${atMenu ? 'max-md:hidden' : ''}`}>
      <div className="shrink-0 px-2 pt-2 md:hidden"><Button variant="ghost" size="compact" data-menu="" leadingIcon={glyph(ArrowLeft)} onClick={onMenu}>Settings</Button></div>
      {children}
    </main>
  </div>;
}

export function NavGroup({ id, title, children }: { id: string; title: ReactNode; children: ReactNode }) {
  return <div className="flex flex-col gap-0.5" data-settings-group={id}>
    <span className="flex items-center gap-2 truncate px-2 pb-1 text-caption font-semibold uppercase tracking-wide text-muted-foreground">{title}</span>
    {children}
  </div>;
}

/** A page's nav entry: a link to its own address, so it opens in a new tab too; a plain click stays in place. `note`: a
 * few words after its name. `count`: how many things there need the viewer. */
export function NavItem({ id, label, icon: Icon, href, active, note, count = 0, onOpen }: { id: string; label: string; icon: IconComponent; href: string; active: boolean; note?: string; count?: number; onOpen(): void }) {
  const link = useRef<HTMLAnchorElement>(null);
  // A page opened by its address may be far down the nav. What loads above it later pushes it down by less than its
  // scroll margin, so it stays in view.
  useEffect(() => { if (active) link.current?.scrollIntoView({ block: 'nearest' }); }, [active]);
  const said = [note, count ? `${count} ${count === 1 ? 'needs' : 'need'} you` : undefined].filter((part) => part !== undefined);
  return <a ref={link} href={href} data-settings-nav={id} title={label} aria-label={said.length ? [label, ...said].join(', ') : undefined} aria-current={active ? 'page' : undefined}
    onClick={(event) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); onOpen(); }}
    className={`flex min-h-8 w-full min-w-0 scroll-mb-24 items-center gap-2 rounded-lg px-2 text-left text-[13px] max-md:min-h-10 ${active ? 'bg-active font-medium text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground'}`}>
    <span className="shrink-0"><Icon size={15} strokeWidth={1.5} /></span><span className="truncate">{label}</span>
    {note !== undefined ? <span aria-hidden className="ml-auto shrink-0 text-caption tabular-nums text-muted-foreground">{note}</span> : null}
    {count ? <span aria-hidden data-count="" className={`${note === undefined ? 'ml-auto' : ''} min-w-5 shrink-0 rounded-full bg-[color-mix(in_oklab,var(--warning)_18%,transparent)] px-1.5 text-center text-caption font-medium tabular-nums text-foreground`}>{count}</span> : null}
  </a>;
}

/** "Settings for": whose own pages the nav shows, the viewer's (first) or a bot's they manage, by principal id. Shown
 * only to someone who manages a bot (Q-B9). */
export function SettingsFor({ choices, current, onPick }: { choices: readonly { id: string; label: string }[]; current: string; onPick(id: string): void }) {
  return <div data-settings-for="" className="flex flex-col gap-1">
    <span className="px-2 text-caption font-semibold uppercase tracking-wide text-muted-foreground">Settings for</span>
    <Select value={current} onValueChange={onPick}>
      <SelectTrigger aria-label="Settings for" className="w-full" />
      <SelectContent>{choices.map((choice, index) => <SelectItem key={choice.id} value={choice.id} index={index}>{choice.label}</SelectItem>)}</SelectContent>
    </Select>
  </div>;
}

/** A page's heading: the group it sits under, its title, one line on what it is, and the path of the documentation that
 * says more. */
export interface SettingsHeading { kicker: ReactNode; title: ReactNode; description?: ReactNode; learnMore?: string }

/** What heads the body of every page: what waits for the viewer there. Null draws nothing. */
export const CanvasTop = createContext<ReactNode>(null);

/** A Settings page. `picker`: the project dropdown (`useSettingsProject`), where a project changes what the page shows.
 * `panel`: the side panel of its open row; on a phone it takes the page's place. `line`: what the last change did. */
export function SettingsCanvas({ kicker, title, description, learnMore, picker, actions, panel, line, children }: SettingsHeading & { picker?: ReactNode; actions?: ReactNode; panel?: ReactNode; line?: ReactNode; children: ReactNode }) {
  const top = useContext(CanvasTop);
  return <div className="relative flex min-h-0 min-w-0 flex-1">
    <div className={`flex min-h-0 min-w-0 flex-1 flex-col ${panel ? 'max-md:hidden' : ''}`}>
      <PageCanvas className="max-md:px-4 max-md:pb-12 max-md:pt-1 max-md:[&_h1]:text-[22px]">
        <PageHeader title={title} actions={actions}
          kicker={<span className="flex min-h-7 flex-wrap items-center gap-x-1.5">{kicker}{picker ? <><span aria-hidden>/</span>{picker}</> : null}</span>}
          description={description || learnMore ? <>{description}{learnMore ? <> <a href={`${DOCS_URL}${learnMore}`} target="_blank" rel="noreferrer" className="underline underline-offset-2">Learn more</a></> : null}</> : undefined} />
        {top}
        {children}
      </PageCanvas>
      {panel ? null : line}
    </div>
    {panel}
  </div>;
}

function onAddressChange(changed: () => void): () => void {
  window.addEventListener('popstate', changed);
  return () => window.removeEventListener('popstate', changed);
}
/** The address's parameter `name`, followed as the address changes. */
export function useAddressParam(name: string): string | null {
  return useSyncExternalStore(onAddressChange, () => new URLSearchParams(window.location.search).get(name), () => null);
}

/** The project picked at the top of the page, kept in the address from page to page, and the dropdown that picks it. A
 * project not among `projects`, those the viewer sees, counts as none. Someone in one project only sees its name, and
 * someone in none, nothing. */
export function useSettingsProject(projects: readonly { id: string; name: string }[]): { project: string | null; pick(projectId: string | null): void; picker: ReactNode } {
  const named = useAddressParam(SETTINGS_PROJECT_PARAM);
  const project = projects.some((entry) => entry.id === named) ? named : null;
  const pick = (id: string | null) => {
    const url = new URL(window.location.href);
    if (id === null) url.searchParams.delete(SETTINGS_PROJECT_PARAM);
    else url.searchParams.set(SETTINGS_PROJECT_PARAM, id);
    navigateProductUrl(url);
  };
  const [only, ...others] = projects;
  return { project, pick, picker: only === undefined ? null : others.length === 0 ? <span className="font-medium text-foreground">{only.name}</span> : <ProjectPicker projects={projects} project={project} onPick={pick} /> };
}

/** The id of the heading of a long page's part (`Section`'s `part`). */
export const partId = (part: string): string => `part-${part}`;

/** Links to a long page's parts, which stay in view while it scrolls, with the page's one Save at the end. The page opens
 * at the part its address names. */
export function PartIndex({ parts, action }: { parts: readonly { id: string; label: string }[]; action?: ReactNode }) {
  useEffect(() => {
    const show = () => {
      const part = new URLSearchParams(window.location.search).get(SETTINGS_PART_PARAM);
      const heading = part === null ? null : document.getElementById(partId(part));
      heading?.scrollIntoView({ block: 'start' });
      heading?.focus({ preventScroll: true });
    };
    show();
    return onAddressChange(show);
  }, []);
  return <nav aria-label="Parts of this page" className="sticky top-0 z-20 -mx-2 mb-6 flex items-center gap-0.5 border-b border-border bg-background py-2 max-md:-mx-4 max-md:px-4">
    <div className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto max-md:-ml-2">{parts.map(({ id, label }) => {
      const url = new URL(window.location.href);
      url.searchParams.set(SETTINGS_PART_PARAM, id);
      return <a key={id} href={`${url.pathname}${url.search}`} data-part={id} className="flex h-8 shrink-0 items-center rounded-lg px-2.5 text-body text-muted-foreground hover:bg-hover hover:text-foreground"
        onClick={(event) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); navigateProductUrl(url, 'replace'); }}>{label}</a>;
    })}</div>
    {action ? <div className="shrink-0 pl-2">{action}</div> : null}
  </nav>;
}

/** What a page's last change did, or why it failed. `undo` puts back what was there. */
interface Said { text: string; failed: boolean; undo: (() => Promise<void>) | null }
/** The line at the bottom of a page that says what its last change did, with Undo where it can be undone, until the next
 * change. `undo` rejects with its refusal, and `refusal` words it. */
export function useChangeLine(refusal: (error: unknown) => string): { line: ReactNode; said(text: string, undo?: () => Promise<void>): void; failed(text: string): void } {
  const [now, setNow] = useState<Said | null>(null);
  const [undoing, setUndoing] = useState(false);
  const said = useCallback((text: string, undo?: () => Promise<void>) => setNow({ text, failed: false, undo: undo ?? null }), []);
  const failed = useCallback((text: string) => setNow({ text, failed: true, undo: null }), []);
  const putBack = async (undo: () => Promise<void>) => {
    setUndoing(true);
    try { await undo(); said('Undone.'); }
    catch (error) { failed(refusal(error)); }
    finally { setUndoing(false); }
  };
  const undo = now?.undo ?? null;
  return { said, failed, line: now === null ? null : <div data-change-line="" className="flex shrink-0 items-center gap-2 border-t border-border bg-surface-3 px-5 py-2 text-caption">
    <span role={now.failed ? 'alert' : 'status'} className={`min-w-0 [overflow-wrap:anywhere] ${now.failed ? 'text-destructive' : ''}`}>{now.text}</span>
    {undo ? <span className="ml-auto shrink-0"><Button variant="tertiary" size="compact" loading={undoing} disabled={undoing} onClick={() => void putBack(undo)}>Undo</Button></span> : null}
  </div> };
}

/** The words Settings uses that a newcomer can't know. */
const TERMS = {
  driving: 'You’re the one its agent takes messages from. Several people can drive at once.',
  'project agent': 'The project’s own agent. It starts the project’s workspaces and looks after them.',
  workspace: 'One piece of work, with its own agent and its own copy of the files.',
} as const;
/** A word with its one-line definition, shown on hover and focus. */
export function Term({ of, children }: { of: keyof typeof TERMS; children: ReactNode }) {
  return <Tooltip content={TERMS[of]}><button type="button" className="cursor-help rounded-sm underline decoration-dotted underline-offset-[3px]">{children}</button></Tooltip>;
}
