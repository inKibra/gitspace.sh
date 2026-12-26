import { Button } from '@gitspace/ui';
import { ArrowLeft, Camera01, FileCode02, Globe01, HardDrive, Server01, XClose } from '@untitledui/icons';
import type { ReactNode } from 'react';
import { liveViewId, liveViewName, type LiveView } from '../viewer/live-view.js';

interface OpenDocument { id: string; label: string }
/** Something open in the viewer: a repository file, a drive file, a resource a link named, or a live view (a service, a
 * browser tab, a capture). */
export type InspectorOpenDocument = OpenDocument & (
  | { kind: 'file' | 'artifact'; target: string }
  /** `hash`: a drive file's earlier version (`sha256:…`) to show instead of its current one: the version a ghost read. */
  | { kind: 'resource'; target: string; hash?: string }
  | { kind: 'live'; view: LiveView }
);
/** What is open: its documents, the one shown, whether its tab shows it (true) or the tab's own page, and the documents
 * it was opened among, which next and previous go through. */
export interface OpenFiles {
  items: readonly InspectorOpenDocument[];
  active: string | null;
  viewing: boolean;
  run: readonly InspectorOpenDocument[];
}
export type DocumentHome = 'files' | 'artifacts' | 'services' | 'browser';
export const HOME_LABEL: Readonly<Record<DocumentHome, string>> = { files: 'Files', artifacts: 'Drive', services: 'Services', browser: 'Browser' };

/** The tab a document belongs to: where it opens when no tab that can show it is open. */
export function homeOf(document: InspectorOpenDocument): DocumentHome {
  switch (document.kind) {
    case 'file': return 'files';
    case 'artifact': return 'artifacts';
    case 'resource': return document.target.startsWith('repo://') ? 'files' : 'artifacts';
    case 'live': return document.view.kind === 'service' ? 'services' : 'browser';
  }
}
/** Files and Drive share one strip of open files; Services and Browser each show their own views. */
export function sharesStrip(document: InspectorOpenDocument, tab: DocumentHome): boolean {
  const home = homeOf(document);
  return home === tab || ((home === 'files' || home === 'artifacts') && (tab === 'files' || tab === 'artifacts'));
}

export function liveDocument(view: LiveView): InspectorOpenDocument {
  return { kind: 'live', id: liveViewId(view), label: liveViewName(view), view };
}

/** Opens a document into the strip, or shows it if it is already there, with what it was opened to show now. */
export function openInStrip(state: OpenFiles, document: InspectorOpenDocument, run: readonly InspectorOpenDocument[] = [document]): OpenFiles {
  const items = state.items.some((item) => item.id === document.id) ? state.items.map((item) => item.id === document.id ? document : item) : [...state.items, document];
  return { items, active: document.id, viewing: true, run };
}

/** Shows the next or previous of the run in the shown document's place, so a walk through a folder opens one tab. */
export function stepInStrip(state: OpenFiles, by: 1 | -1): OpenFiles {
  const at = state.run.findIndex((item) => item.id === state.active);
  const next = state.run[(at + by + state.run.length) % state.run.length];
  if (at < 0 || !next) return state;
  const open = state.items.some((item) => item.id === next.id);
  const items = open ? state.items.filter((item) => item.id === next.id || item.id !== state.active) : state.items.map((item) => item.id === state.active ? next : item);
  return { ...state, items, active: next.id };
}

/** Closes a document; closing the shown one shows its neighbour, closing the last returns to the tab's own page. */
export function closeInStrip(state: OpenFiles, id: string): OpenFiles {
  const closed = state.items.find((item) => item.id === id);
  const items = state.items.filter((item) => item.id !== id);
  if (!closed || state.active !== id) return { ...state, items };
  const beside = state.items.filter((item) => sharesStrip(item, homeOf(closed)));
  const at = beside.indexOf(closed);
  const active = (beside[at + 1] ?? beside[at - 1])?.id ?? null;
  return { items, active, viewing: state.viewing && active !== null, run: [] };
}

function DocumentIcon({ document }: { document: InspectorOpenDocument }) {
  const Icon = document.kind === 'live' ? { service: Server01, tab: Globe01, capture: Camera01 }[document.view.kind] : homeOf(document) === 'files' ? FileCode02 : HardDrive;
  return <Icon width={12} height={12} strokeWidth={1.75} className="shrink-0" />;
}

export function OpenFilesStrip({ items, active, onShow, onClose }: { items: readonly InspectorOpenDocument[]; active: string | null; onShow(id: string): void; onClose(id: string): void }) {
  return <div role="tablist" aria-label="Open files" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1.5">
    {items.map((item) => {
      const selected = item.id === active;
      const name = item.kind === 'live' ? item.label : item.label.split('/').at(-1) ?? item.label;
      return <span key={item.id} role="tab" aria-selected={selected} data-open-file={item.id} className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md pl-2 pr-1 text-caption ${selected ? 'bg-active text-foreground' : 'text-muted-foreground hover:bg-hover'}`}>
        <button type="button" className="inline-flex items-center gap-1.5" title={item.kind === 'live' || item.kind === 'artifact' ? item.label : item.target} onClick={() => onShow(item.id)}>
          <DocumentIcon document={item} />
          <span className={`max-w-48 truncate ${item.kind === 'live' ? '' : 'font-mono'}`}>{name}</span>
        </button>
        <button type="button" aria-label={`Close ${name}`} onClick={() => onClose(item.id)} className="flex size-5 items-center justify-center rounded hover:bg-hover"><XClose width={11} height={11} strokeWidth={2} /></button>
      </span>;
    })}
  </div>;
}

/** A tab whose documents open in it: its own page, and the strip of what is open. An open document replaces the page
 * until Back; with `beside`, the page stays on the left and the document shows on the right. With `whole` only the
 * document shows. The page stays mounted throughout, so its folders, filters and scroll survive, and the document's
 * element stays the same one, so a page in it does not start again. */
export function OpenFilesLayout({ beside, whole, viewing, home, strip, browser, document, onBack }: {
  beside: boolean;
  whole: boolean;
  viewing: boolean;
  home: string;
  strip: ReactNode;
  browser: ReactNode;
  /** The shown document, or null when none is shown here. */
  document: ReactNode;
  onBack(): void;
}) {
  const split = beside && !whole;
  const replaced = whole || (viewing && !beside);
  const back = viewing && !beside ? <Button variant="ghost" size="compact" className="shrink-0" onClick={onBack}><ArrowLeft width={14} height={14} strokeWidth={1.5} />{home}</Button> : null;
  return <div className={split ? 'grid min-h-0 flex-1 grid-cols-[24rem_minmax(0,1fr)] grid-rows-[minmax(0,1fr)]' : 'flex min-h-0 flex-1 flex-col'}>
    <div className={split ? 'col-start-2 row-start-1 flex min-h-0 min-w-0 flex-col' : replaced ? 'flex min-h-0 flex-1 flex-col' : 'flex shrink-0 flex-col'}>
      {back || strip ? <div className={whole ? 'hidden' : 'flex min-w-0 shrink-0 items-center gap-1 border-b border-border px-2'}>{back}{strip}</div> : null}
      {split || replaced ? document ?? <p className="px-4 pt-10 text-center text-caption text-muted-foreground">Open a file from the repository or the drive. Files and Drive share these tabs.</p> : null}
    </div>
    <div hidden={replaced} className={split ? 'col-start-1 row-start-1 flex min-h-0 min-w-0 flex-col border-r border-border' : replaced ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>{browser}</div>
  </div>;
}
