import type { GitSpaceDomains } from '@gitspace/protocol-environment/domains';

export type OperatorWebApp = 'operator' | 'marketing' | 'platform';

/**
 * The app a page of the operator Worker shows: the operator console under `/operator` on any host, the marketing site
 * at the account domain's apex, and the platform site (account start) on any other host: `platform.<account>`, its
 * alias `api.<account>`, and local development.
 */
export function appForLocation(location: { hostname: string; pathname: string }, domains: GitSpaceDomains): OperatorWebApp {
  if (location.pathname === '/operator' || location.pathname.startsWith('/operator/')) return 'operator';
  return location.hostname === domains.account ? 'marketing' : 'platform';
}
