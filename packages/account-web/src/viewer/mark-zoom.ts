import { createContext } from 'react';

/** How much larger than its own size the picture under the marks is drawn (PanZoom, a page made smaller to fit): the marks
 * on it stay their size. */
export const MarkZoom = createContext(1);
