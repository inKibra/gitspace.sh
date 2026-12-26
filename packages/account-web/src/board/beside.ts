import { createContext } from 'react';

/** The workspace open beside the board: its header's sidebar toggle folds the board back to the list (`onFold`), its ✕
 * closes it, leaving the whole board (`onClose`). Null outside the board. */
export const BoardBesideContext = createContext<{ onFold(): void; onClose(): void } | null>(null);

/** Under this width the list is a sheet over the page (the kit's `mobileBreakpoint`), and nothing sits beside the board. */
export const PHONE_WIDTH = 768;
