// Paired Chromes that wait for whoever manages them: one whose fingerprint nobody compared, which nothing can use, and
// one whose extension is too old. Nothing an unchecked Chrome says of itself is repeated: its name could claim anything.
import type { NeedRow, NeedsSource } from './reader.js';

export const browserNeeds: NeedsSource = {
  part: 'browsers',
  async read(reader) {
    const { env, viewer } = reader;
    const { pairings } = await env.RELAY.getByName(env.RELAY_NAME).browserRelayStatus(viewer);
    return pairings.filter(({ canManage }) => canManage).flatMap((chrome): NeedRow[] => {
      const row = { item: chrome.pairingId, page: reader.pageOf('browsers', chrome.owner?.principalId ?? null) };
      if (chrome.state === 'pending-confirmation') return [{
        ...row, id: `chrome-check:${chrome.pairingId}`, title: chrome.owner === null ? 'Check a Chrome for the team' : 'A Chrome is waiting to be checked', text: 'Nothing can use it until you compare its fingerprint.',
        action: { label: 'Check it…', does: 'check' }, more: { label: 'Discard…', does: 'discard' },
      }];
      if (chrome.state !== 'confirmed' || chrome.extension?.updateRequired !== true) return [];
      return [{ ...row, id: `chrome-update:${chrome.pairingId}`, title: `Update the extension in ${chrome.name}`, text: 'It is too old, so agents can’t use this Chrome.', action: { label: 'Update…', does: 'update' } }];
    });
  },
};
