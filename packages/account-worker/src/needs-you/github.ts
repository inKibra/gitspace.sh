// Installs of the team's GitHub App nobody here asked for by name: GitSpace leaves each unused until somebody who manages
// where the team's code comes from says it is theirs, and uninstalls it at its deadline.
import { whyAccount } from '@gitspace/protocol/teams';
import { accountObject } from '../account-objects.js';
import type { NeedRow, NeedsSource } from './reader.js';

export const githubNeeds: NeedsSource = {
  part: 'GitHub',
  async read({ env, userId, viewer }) {
    if (whyAccount(viewer.accountRole, 'account.source') !== null) return [];
    return (await accountObject(env.GITHUB_APP, userId).unconfirmedInstalls()).map(({ id, account, installedBy, installedAt, removeAt }): NeedRow => ({
      id: `install:${id}`, page: 'github', item: `confirm-${id}`, since: installedAt, title: `Is the GitHub install on ${account.login ?? 'an organization'} yours?`,
      text: `${installedBy ?? 'Somebody'} installed it. GitSpace doesn’t use it until you say, and uninstalls it on ${removeAt.slice(0, 10)} if you don’t.`, action: { label: 'Review…', does: 'read' },
    }));
  },
};
