// Which sites agents open in somebody's Chrome. A project has a list: its Leads allow a site, everybody else proposes one.
// Each person has their own: their Chrome opens a site only when both allow it (`commonBrowserSites`). A team Chrome goes
// by the project's alone, and the cloud browser, which has nobody's logins, by neither.
import { BROWSER_SITE_LEVELS } from '@gitspace/protocol-environment/browser-site-level';
import type { InputOf } from 'result-rpc';
import { wire } from './json-wire.js';

const LevelCodec = wire.enum(BROWSER_SITE_LEVELS);

/** `level`: what agents may do there. `app`: the project's own app, where its test people sign in. `by`: who added or
 * proposed it, by name; null when it came from the project's Environment. `proposed`: it waits for a Lead. */
export const ProjectSiteCodec = wire.object({ pattern: wire.string, level: LevelCodec, app: wire.boolean, by: wire.nullable(wire.string), proposed: wire.boolean });
export type ProjectSite = InputOf<typeof ProjectSiteCodec>;

/** `mayAllow`: the caller allows sites here. `leads`: who does, by name. */
export const ProjectSitesCodec = wire.object({ sites: wire.array(ProjectSiteCodec), mayAllow: wire.boolean, leads: wire.array(wire.string) });
export type ProjectSites = InputOf<typeof ProjectSitesCodec>;

/** `projects`: those of the caller's projects that allow the site, by name; with none, only their own assistant opens it. */
export const OwnSiteCodec = wire.object({ pattern: wire.string, projects: wire.array(wire.string) });

/** A project of the caller's that allows sites. `always`: what it allows goes on their list by itself. `missing`: what it
 * allows and their list lacks. `offer`: they have not yet said what to do with its sites. */
export const OwnSitesProjectCodec = wire.object({ id: wire.string, name: wire.string, always: wire.boolean, offer: wire.boolean, missing: wire.array(ProjectSiteCodec) });
export type OwnSitesProject = InputOf<typeof OwnSitesProjectCodec>;

export const OwnSitesCodec = wire.object({ sites: wire.array(OwnSiteCodec), projects: wire.array(OwnSitesProjectCodec) });
export type OwnSites = InputOf<typeof OwnSitesCodec>;

/** `add`: puts sites on the list; with `project`, it also answers that project's offer, and `always` says whether to add
 * what it allows later. `later`: the offer is answered with nothing. */
export const OwnSitesChangeCodec = wire.union([
  wire.object({ kind: wire.literal('add'), patterns: wire.array(wire.string), project: wire.nullable(wire.object({ id: wire.string, always: wire.boolean })) }),
  wire.object({ kind: wire.literal('remove'), pattern: wire.string }),
  wire.object({ kind: wire.literal('always'), projectId: wire.string, on: wire.boolean }),
  wire.object({ kind: wire.literal('later'), projectId: wire.string }),
]);
export type OwnSitesChange = InputOf<typeof OwnSitesChangeCodec>;

/** What a person answers an agent that needs a site in their Chrome. `open`: it goes on their list, and where they allow
 * sites also on the project's. `ask`: on their list, and a Lead is asked. `cloud`: the agent takes the cloud browser. */
export const SITE_ANSWERS = ['open', 'ask', 'cloud', 'no'] as const;
export type SiteAnswer = (typeof SITE_ANSWERS)[number];

/** The host pattern somebody typed or pasted: an address becomes its host. */
export function sitePatternOf(text: string): string {
  return text.trim().toLowerCase().replace(/^https?:\/\//u, '').replace(/[/?#].*$/u, '').replace(/:\d+$/u, '');
}
