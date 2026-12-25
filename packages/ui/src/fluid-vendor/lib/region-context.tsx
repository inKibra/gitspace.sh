"use client";

import { createContext, useContext, useEffect } from "react";

// GitSpace local addition (keep on registry refresh).

/**
 * Whether the region of the page these components are in is on screen. Popups draw over the whole page, so a region
 * that stays mounted while hidden (a kept workspace pane) provides `false`: its dialogs close and open again with it,
 * and its menus, lists and tooltips close.
 */
export const RegionShown = createContext(true);

/** The open state of a menu, list or tooltip: closed with its region, and still closed when the region returns. */
export function useRegionOpen(open: boolean, setOpen: (open: boolean) => void): boolean {
  const shown = useContext(RegionShown);
  useEffect(() => {
    if (!shown) setOpen(false);
  }, [shown, setOpen]);
  return open && shown;
}
