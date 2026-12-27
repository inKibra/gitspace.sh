import { AnimatePresence, motion } from 'framer-motion';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { STATUS_COLOR } from '../GitSpaceShell.js';
import { usePaneActive, usePaneReturn } from '../pane.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { TOAST_HIDE_MS } from '../toasts.js';

/** How a change is taken back: resolves when it is, to what the pill says next (nothing: the pill hides). */
export type StackUndo = () => Promise<string | void>;

/** What the pill says: an applied change and how to take it back (null when it can't be), or why a change (or its
 * undo) was refused. `id` tells one change's pill from the next. */
type StackToast = { id: number; text: string; undo: StackUndo | null; refused: boolean; stays: boolean };

/** Every stack, relation and phase change the person makes reports here. */
export interface StackToastApi {
  /** A change landed (or started): says what it did, with Undo when `undo` (the reverse, through the same API) is
   * given. `stays`: it tells what the person has to know later, so it stands until they close it, whatever else is
   * reported. Returns what rewrites the text while the pill still shows this change, its Undo kept; null hides it. */
  applied(text: string, undo: StackUndo | null, stays?: boolean): (text: string | null) => void;
  /** A change or its undo was refused: says why. */
  refused(failure: unknown, operation: string): void;
  /** Hides the pill, as choosing in the list does; one that stays is left. */
  clear(): void;
}

const StackToastContext = createContext<StackToastApi | null>(null);

/** The pill at the bottom left (across the bottom on a phone) that reports stack, relation and phase changes. Nested
 * inside another it adds nothing, so the sidebar and the pane header share one. A rewrite starts its time over. Pills
 * that stay stand above the latest one. */
export function StackToasts({ children }: { children: ReactNode }): ReactElement {
  const outer = useContext(StackToastContext);
  const [toasts, setToasts] = useState<readonly StackToast[]>([]);
  const [pending, setPending] = useState<number | null>(null);
  const passing = toasts.find((toast) => !toast.stays);
  useEffect(() => {
    if (!passing) return;
    const timer = window.setTimeout(() => setToasts((current) => current.filter((toast) => toast !== passing)), TOAST_HIDE_MS);
    return () => window.clearTimeout(timer);
  }, [passing]);
  const api = useMemo((): StackToastApi => {
    let shown = 0;
    const show = (toast: StackToast): void => setToasts((current) => [...current.filter((earlier) => earlier.stays), toast]);
    return {
      applied: (text, undo, stays = false) => {
        const id = ++shown;
        show({ id, text, undo, refused: false, stays });
        return (revised) => setToasts((current) => current.flatMap((toast) => toast.id !== id ? [toast] : revised === null ? [] : [{ ...toast, text: revised }]));
      },
      refused: (failure, operation) => show({ id: ++shown, text: rpcErrorMessage(failure, operation), undo: null, refused: true, stays: false }),
      clear: () => setToasts((current) => current.filter((toast) => toast.stays)),
    };
  }, []);
  if (outer) return <>{children}</>;
  const close = (id: number): void => setToasts((current) => current.filter((toast) => toast.id !== id));
  const takeBack = async ({ id, undo }: StackToast): Promise<void> => {
    if (!undo || pending !== null) return;
    setPending(id);
    try {
      const after = await undo();
      close(id);
      if (after) api.applied(after, null);
    } catch (failure) { api.refused(failure, 'Undo'); } finally { setPending(null); }
  };
  return <StackToastContext.Provider value={api}>
    {children}
    {/* Above the phone drawer (the kit's sheet sits at z-50), so a change made in the drawer shows its Undo there. */}
    <div className="pointer-events-none fixed inset-x-3 bottom-3 z-[60] flex flex-col gap-2 sm:right-auto sm:w-[280px] [&>*]:pointer-events-auto">
      <AnimatePresence>
        {toasts.map((toast) => <motion.div key={toast.stays ? toast.id : 'stack-toast'} role={toast.refused ? 'alert' : 'status'} data-stack-toast="" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }} transition={{ duration: 0.18 }}
          className="flex min-h-9 items-center gap-3 rounded-[14px] bg-foreground px-3 py-1.5 text-caption text-background shadow-lg">
          {toast.refused ? <span className="size-1.5 shrink-0 rounded-full" style={{ background: STATUS_COLOR.red }} aria-hidden /> : null}
          <span className="min-w-0 flex-1 leading-snug [overflow-wrap:anywhere]">{toast.text}</span>
          {toast.undo ? <button type="button" className="shrink-0 font-medium opacity-90 hover:opacity-100 disabled:opacity-50" disabled={pending !== null} onClick={() => void takeBack(toast)}>Undo</button> : null}
          {!toast.undo || toast.stays ? <button type="button" className="shrink-0 font-medium opacity-90 hover:opacity-100" onClick={() => close(toast.id)}>Dismiss</button> : null}
        </motion.div>)}
      </AnimatePresence>
    </div>
  </StackToastContext.Provider>;
}

/** The pill, for a view to report to. What a hidden pane reports (a change that ended after the person left) waits until
 * the pane shows again; the latest report counts, and each that stays. */
export function useStackToast(): StackToastApi {
  const api = useContext(StackToastContext);
  if (!api) throw new Error('useStackToast needs a <StackToasts> provider above it.');
  const active = useRef(true);
  active.current = usePaneActive();
  const waiting = useRef<{ stays: boolean; report(): void }[]>([]);
  usePaneReturn(() => { for (const { report } of waiting.current.splice(0)) report(); });
  return useMemo(() => {
    const wait = (stays: boolean, report: () => void): void => { waiting.current = [...waiting.current.filter((earlier) => earlier.stays), { stays, report }]; };
    return {
      applied: (text, undo, stays = false) => {
        if (active.current) return api.applied(text, undo, stays);
        let latest: string | null = text;
        let revise: ((text: string | null) => void) | null = null;
        wait(stays, () => { if (latest !== null) revise = api.applied(latest, undo, stays); });
        return (revised) => {
          latest = revised;
          revise?.(revised);
        };
      },
      refused: (failure, operation) => {
        if (active.current) api.refused(failure, operation);
        else wait(false, () => api.refused(failure, operation));
      },
      clear: () => {
        waiting.current = waiting.current.filter((earlier) => earlier.stays);
        if (active.current) api.clear();
      },
    };
  }, [api]);
}
