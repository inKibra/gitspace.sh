import { INBOX_LINE_PARAM, navigateProductUrl, setProductRoute } from '../routes.js';

/** Goes to a line of the Inbox, from any page. */
export function openInboxLine(key: string): void {
  const url = setProductRoute(new URL(window.location.href), 'inbox');
  url.searchParams.set(INBOX_LINE_PARAM, key);
  navigateProductUrl(url);
}

/** The Inbox's open line, as the address names it; null when none is. */
export function readOpenLine(): string | null {
  return new URL(window.location.href).searchParams.get(INBOX_LINE_PARAM);
}

/** Opens a line of the Inbox, or closes the open one (null). Going from one to another leaves one step to go back. */
export function openLine(key: string | null): void {
  const url = new URL(window.location.href), one = url.searchParams.has(INBOX_LINE_PARAM);
  if (key === null) url.searchParams.delete(INBOX_LINE_PARAM);
  else url.searchParams.set(INBOX_LINE_PARAM, key);
  navigateProductUrl(url, one ? 'replace' : 'push');
}

const PROJECT_KEY = 'gitspace.inbox.project';

/** The project the Inbox was last narrowed to in this browser; null for all. */
export function readInboxProject(): string | null {
  try { return window.localStorage.getItem(PROJECT_KEY); } catch { return null; }
}

export function storeInboxProject(project: string | null): void {
  try { if (project === null) window.localStorage.removeItem(PROJECT_KEY); else window.localStorage.setItem(PROJECT_KEY, project); } catch { /* private mode */ }
}
