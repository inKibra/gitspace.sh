// The open rows of `needsYou.list` that are fixed in Settings: a proposed machine profile, a profile version somebody's
// own machine waits on, and a Slack app to install again. Who each is for was settled when `items` was read.
import type { NeedsYouItem } from '@gitspace/protocol/rpc-contract';
import { SLACK_ASSISTANT_SCOPES } from '@gitspace/protocol/slack';
import type { NeedRow, NeedsSource } from './reader.js';

export function approvalNeeds(items: readonly NeedsYouItem[]): NeedsSource {
  return {
    part: 'approvals',
    async read() {
      return items.flatMap((item): NeedRow[] => {
        const { id, since } = item;
        if (item.kind === 'machine-profile') {
          const { proposal } = item;
          return [{
            id, since, page: 'machine-profiles', item: proposal.proposalId, title: proposal.base === null ? `Approve the new machine profile ${proposal.name}` : `Approve a change to the machine profile ${proposal.name}`,
            text: `Proposed by ${proposal.by.name}.`, note: proposal.note ? `“${proposal.note}”` : null, action: { label: 'Review…', does: 'proposal' },
          }];
        }
        if (item.kind === 'profile-machine') {
          const { machineId, machine, profileId, name, n } = item.profileMachine;
          return [{
            id, since, page: 'my-machines', item: machineId, title: `${name} setup v${n} wants to run on ${machine}`, text: 'A workspace needs it there. Work that needs it goes to another machine if you decline.',
            action: { label: 'Approve…', does: `approve:${profileId}` }, more: { label: 'Decline…', does: `decline:${profileId}` },
          }];
        }
        if (item.kind === 'slack-update') {
          // An app from before the assistant answers only mentions; one that lacks its panel's permission only lacks the panel.
          const lacksAnswers = SLACK_ASSISTANT_SCOPES.some((scope) => item.slackUpdate.scopes.includes(scope));
          return [{
            id, since, page: 'team-slack', title: 'Reinstall the Slack app', action: { label: 'Reinstall…', does: 'update' },
            text: lacksAnswers ? 'It was made from an older manifest. Until you do, it answers only mentions, in fixed sentences, and no direct messages.' : 'Slack’s assistant panel is off until you do. Everything else works.',
          }];
        }
        return [];
      });
    },
  };
}
