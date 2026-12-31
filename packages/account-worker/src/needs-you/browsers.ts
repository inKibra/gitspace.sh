// What waits in a Chrome or for one. Paired Chromes wait for whoever manages them: one whose fingerprint nobody compared,
// which nothing can use, and one whose extension is too old. Nothing an unchecked Chrome says of itself is repeated: its
// name could claim anything. A proposed site waits for whoever allows sites in its project, and what a project allows for
// a person whose Chrome can't open it yet.
import { browserOriginCovers } from '@gitspace/protocol-environment/browser-origin';
import { accountObject } from '../account-objects.js';
import { ownSites } from '../chrome-sites.js';
import { acrossRelease } from '../release-worker.js';
import { joined, type NeedRow, type NeedsReader, type NeedsSource } from './reader.js';

/** `own`: the reader has a Chrome agents can use. */
async function siteNeeds(reader: NeedsReader, own: boolean): Promise<NeedRow[]> {
  const { env, userId, viewer } = reader;
  const [projects, lists] = await Promise.all([reader.projects(), acrossRelease(() => accountObject(env.USER_PROJECTS, userId).siteLists())]);
  const listed = [...projects.values()].flatMap((project) => (lists[project.id] ?? []).length > 0 ? [{ project, sites: lists[project.id] ?? [] }] : []);
  const proposed = listed.filter(({ project }) => project.allowed.includes('project.settings')).flatMap(({ project, sites }) => sites.filter((site) => site.proposed).map((site): NeedRow => ({
    id: `site:${project.id}:${site.pattern}`, page: 'project-sites', item: site.pattern, projectIds: [project.id], title: `Allow ${site.pattern}?`,
    text: `${site.by === null ? `${project.name}’s Environment names it` : `${reader.nameOf(site.by)} proposes it for ${project.name}`}. Agents open it in people’s Chromes once you allow it.${site.asks.length > 0 ? ' An agent waits for it.' : ''}`,
    action: { label: 'Decide…', does: 'site' },
  })));
  if (!own) return proposed;
  const allowing = listed.map(({ project, sites }) => ({ project, allowed: sites.filter((site) => !site.proposed).map(({ pattern }) => pattern) })).filter(({ allowed }) => allowed.length > 0);
  const list = await ownSites(env, viewer.principalId, allowing.map(({ project, allowed }) => ({ projectId: project.id, allowed })));
  return [...proposed, ...allowing.flatMap(({ project, allowed }): NeedRow[] => {
    // Somebody who answered the offer reads what is missing with their sites, and isn't asked again.
    const missing = list.projects[project.id] ? [] : allowed.filter((pattern) => !list.patterns.some((entry) => browserOriginCovers(entry, pattern)));
    if (missing.length === 0) return [];
    return [{
      id: `own-sites:${project.id}`, page: 'my-browsers', item: project.id, projectIds: [project.id], title: `Let agents open ${project.name}’s sites in your Chrome?`,
      text: `${missing.length > 3 ? `${missing.length} sites` : joined(missing)}. Until you add them, agents use the cloud browser, which has none of your logins.`, action: { label: 'Choose…', does: 'sites' },
    }];
  })];
}

export const browserNeeds: NeedsSource = {
  part: 'browsers',
  async read(reader) {
    const { env, viewer } = reader;
    const { pairings } = await env.RELAY.getByName(env.RELAY_NAME).browserRelayStatus(viewer);
    const chromes = pairings.filter(({ canManage }) => canManage).flatMap((chrome): NeedRow[] => {
      const row = { item: chrome.pairingId, page: reader.pageOf('browsers', chrome.owner?.principalId ?? null) };
      if (chrome.state === 'pending-confirmation') return [{
        ...row, id: `chrome-check:${chrome.pairingId}`, title: chrome.owner === null ? 'Check a Chrome for the team' : 'A Chrome is waiting to be checked', text: 'Nothing can use it until you compare its fingerprint.',
        action: { label: 'Check it…', does: 'check' }, more: { label: 'Discard…', does: 'discard' },
      }];
      if (chrome.state !== 'confirmed' || chrome.extension?.updateRequired !== true) return [];
      return [{ ...row, id: `chrome-update:${chrome.pairingId}`, title: `Update the extension in ${chrome.name}`, text: 'It is too old, so agents can’t use this Chrome.', action: { label: 'Update…', does: 'update' } }];
    });
    return [...chromes, ...await siteNeeds(reader, pairings.some((chrome) => chrome.yours && chrome.state === 'confirmed'))];
  },
};
