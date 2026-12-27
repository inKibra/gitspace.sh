import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useComposerStaging } from './chat/staging.js';
import type { WorkspaceDraftBinding } from './workspace-draft.js';

const UNCHANGING = () => () => {};

/** The message box (`children`), or `noteBar` in its place for whoever doesn't hold a held workspace. Somebody else taking
 * the workspace takes nothing from who is writing there: their box stays with what they wrote and picked, `heldBy` over
 * it, until it is empty. */
export function MessageOrNote({ noteBar, heldBy, draft, children }: { noteBar?: ReactNode; heldBy?: ReactNode; draft?: WorkspaceDraftBinding; children: ReactNode }) {
  const current = (): string => draft?.snapshot ? draft.snapshot().text : draft?.text ?? '';
  const text = useSyncExternalStore(draft?.subscribe ?? UNCHANGING, current, current);
  const chips = useComposerStaging()?.chips.length ?? 0, written = text.trim() !== '' || chips > 0;
  const [writing, setWriting] = useState(!noteBar);
  useEffect(() => { if (!noteBar) setWriting(true); else if (!written) setWriting(false); }, [noteBar, written]);
  // The box keeps its place in the tree, and with it its files.
  return noteBar && !(writing && written) ? noteBar : <>{noteBar ? <div className="mb-1">{heldBy}</div> : null}{children}</>;
}
