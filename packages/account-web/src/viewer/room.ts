import type { PageWidth } from './ViewerFrame.js';

/** The room the viewer has. `whole`: it takes the whole window. `alone`: the window is the viewer's own, and holds nothing
 * else to go back to. */
export interface ViewerRoom { whole: boolean; alone: boolean; onWhole(whole: boolean): void }

/** What everything open in the Inspector gives its frame. */
export interface ViewFrame {
  projectId: string;
  spaceId: string;
  /** Where the thing is among those it was opened from. */
  run: { at: number; of: number; onStep(by: 1 | -1): void } | null;
  /** Null where the viewer cannot take the window. */
  room: ViewerRoom | null;
  width: PageWidth;
  onWidth(width: PageWidth): void;
}
