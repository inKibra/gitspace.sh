// What a reload would end or lose, so the page never reloads itself over it: what a part of it says is going on, a dialog,
// a sound or video that plays, and words typed anywhere but in the message box, which keeps its own.
import { useEffect } from 'react';

const holds = new Set<object>();
/** Keeps the page from reloading itself while `active`. */
export function useHoldReload(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const hold = {};
    holds.add(hold);
    return () => { holds.delete(hold); };
  }, [active]);
}

const written = new Set<HTMLElement>();
/** Remembers the fields somebody types in. Returns the end of it. */
export function watchWriting(): () => void {
  const typed = ({ target }: Event): void => {
    if (target instanceof HTMLElement && target.closest('[data-slot="input-message"]') === null) written.add(target);
  };
  document.addEventListener('input', typed, true);
  return () => { document.removeEventListener('input', typed, true); written.clear(); };
}

function holdsWords(field: HTMLElement): boolean {
  if (!field.isConnected) { written.delete(field); return false; }
  return (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value : field.textContent ?? '').trim() !== '';
}

export function reloadHeld(): boolean {
  return holds.size > 0 || document.querySelector('[role="dialog"], [role="alertdialog"]') !== null
    || [...document.querySelectorAll<HTMLMediaElement>('audio, video')].some((media) => !media.paused)
    || [...written].some(holdsWords);
}
