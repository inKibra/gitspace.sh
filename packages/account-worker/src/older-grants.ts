import type { CodemodeAllow } from '@gitspace/protocol/codemode-unit';

/** `allow` as rc.161 and older read it, or null when they read it as it is. They refuse a grant they don't know, and with
 * it all that is read beside it: a project's automations, a workspace's Space API. So a script that uses values, names
 * its hosts or reads GitSpace's state is stored with a grant that says less (no fetching where the hosts were named),
 * and with the whole one beside it, which counts only for what was saved and approved with it. */
export function olderAllow(allow: CodemodeAllow): CodemodeAllow | null {
  const { data, webFetchHosts, gitspace, ...known } = allow;
  if (data === undefined && webFetchHosts === undefined && gitspace === undefined) return null;
  return { ...known, webFetch: known.webFetch && webFetchHosts === undefined };
}

/** `allow` as rc.164 reads it from beside the action, which refuses `gitspace` there; null when nothing is left to say
 * beyond `olderAllow`. */
export function allowBeforeGitSpace({ gitspace: _gitspace, ...known }: CodemodeAllow): CodemodeAllow | null {
  return known.data === undefined && known.webFetchHosts === undefined ? null : known;
}
