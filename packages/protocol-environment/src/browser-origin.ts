/** Whether `hostname` falls under a browser origin pattern: a lowercase hostname, `*.hostname` or `*`. Imports nothing,
 * so the browser extension bundles it alone. */
export function browserOriginMatches(pattern: string, hostname: string): boolean {
  const validHost = (value: string): boolean => value.length > 0 && value.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u.test(value);
  if (pattern !== '*' && !validHost(pattern.startsWith('*.') ? pattern.slice(2) : pattern)) return false;
  const host = hostname.toLowerCase();
  if (!validHost(host)) return false;
  if (pattern === '*') return true;
  return pattern.startsWith('*.') ? host.endsWith(`.${pattern.slice(2)}`) : host === pattern;
}

/** Whether every host pattern `inner` allows, `outer` allows too. */
export function browserOriginCovers(outer: string, inner: string): boolean {
  if (outer === '*' || outer === inner) return true;
  return outer.startsWith('*.') && inner !== '*' && (inner.startsWith('*.') ? inner.slice(2) : inner).endsWith(`.${outer.slice(2)}`);
}

/** What of a project's `sites` a person's own list `own` allows too: a site as it is where the list covers it, and the
 * narrower patterns of the list where the site covers those. */
export function commonBrowserSites<Site extends { pattern: string }>(sites: readonly Site[], own: readonly string[]): Site[] {
  return sites.flatMap((site) => own.some((pattern) => browserOriginCovers(pattern, site.pattern)) ? [site]
    : own.filter((pattern) => browserOriginCovers(site.pattern, pattern)).map((pattern) => ({ ...site, pattern })));
}
