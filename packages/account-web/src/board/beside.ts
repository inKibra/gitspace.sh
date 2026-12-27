/** Under this width the list is a sheet over the page (the kit's `mobileBreakpoint`), and the board is the page. */
export const PHONE_WIDTH = 768;

/** Whether a key pressed at `target` is somebody's text, or a dialog's or menu's own, and not one of the page's. */
export function typing(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [role="dialog"], [role="menu"]') !== null);
}
