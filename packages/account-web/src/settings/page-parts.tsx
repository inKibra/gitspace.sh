// Small parts of a Settings page: one that stays folded until asked for, a link to another Settings page, and making a
// change that says on the page's change line how it went.
import { Button } from '@gitspace/ui';
import { ChevronDown, ChevronRight } from '@untitledui/icons';
import { useState, type ReactNode } from 'react';
import { glyph } from '../glyph.js';
import { navigateProductUrl, settingsForUrl, type SettingsPageId } from '../routes.js';
import { refusalOf } from './team-kit.js';

/** A day, as every list and panel here writes it: 17 Oct 2026. */
export function dateText(at: string | number): string {
  return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
/** A day with its time, for something that begins or ends within days: 17 Oct, 14:05. */
export function momentText(at: string | number): string {
  return new Date(at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

/** What few people need: `label` alone until it is pressed. `open`: it starts open. */
export function Fold({ label, open: startsOpen = false, children }: { label: string; open?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(startsOpen);
  return <section aria-label={label} className="flex flex-col items-start gap-2">
    <Button variant="ghost" size="compact" className="-ml-2" leadingIcon={glyph(open ? ChevronDown : ChevronRight)} aria-expanded={open} onClick={() => setOpen((now) => !now)}>{label}</Button>
    {open ? <div className="flex w-full min-w-0 flex-col gap-3">{children}</div> : null}
  </section>;
}

/** A link in a sentence to another of the viewer's or the team's Settings pages; a plain click stays in the app. */
export function PageLink({ page, children }: { page: SettingsPageId; children: ReactNode }) {
  return <a href={settingsForUrl(page, null).href} className="underline underline-offset-2"
    onClick={(event) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); navigateProductUrl(settingsForUrl(page, null)); }}>{children}</a>;
}

/** What a call to the server answers. */
export type Answer<T> = { status: 'ok'; value: T } | { status: 'error'; error: Error };
/** A call's value; its error is thrown, for `refusalOf` to word. */
export async function valueOf<T>(call: Promise<Answer<T>>): Promise<T> {
  const answer = await call;
  if (answer.status === 'error') throw answer.error;
  return answer.value;
}

/** A page's change line (`useChangeLine`), as what writes to it. */
export interface ChangeLine { said(text: string, undo?: () => Promise<void>): void; failed(text: string): void }
/** Makes one change and says on `line` what it did (`done`, which `undo` puts back) or why it was refused. Answers the
 * refusal too, for the dialog it was made in (`ActionDialog`'s `act`); null once it is made. */
export async function makeChange(line: ChangeLine, operation: string, work: () => Promise<void>, done: string, undo?: () => Promise<void>): Promise<string | null> {
  try {
    await work();
    line.said(done, undo);
    return null;
  } catch (error) {
    const refusal = refusalOf(error, operation);
    line.failed(refusal);
    return refusal;
  }
}
