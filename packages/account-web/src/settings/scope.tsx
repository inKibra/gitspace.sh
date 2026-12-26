// Whose a Settings page is (TEAMS-DESIGN §2): the heading it sits under says so. Your own pages sit under "You ·
// <name>", the team's under "Team · <team name>", and each page's kicker is its group's title. A list that holds more
// than one owner (a team page's Everyone section) says whose each row is (`ScopeBadge`).
import { Badge } from '@gitspace/ui';
import { useHandle } from '../handle.js';
import { useAccountHandle, useViewer } from '../SynchronizationProvider.js';

/** Whose a row is: the team's, the viewer's, or another person's, by name. */
export function ScopeBadge({ whose }: { whose: 'team' | 'yours' | { name: string } }) {
  return <Badge color={whose === 'team' ? 'gray' : 'blue'}>{whose === 'team' ? 'Team' : whose === 'yours' ? 'Yours' : `${whose.name}’s`}</Badge>;
}

/** The title of the viewer's own Settings group and the kicker of its pages: "You · <name>", the name being the
 * viewer's as the team's people name them; "You" when it has none. */
export function useYouTitle(): string {
  const viewerName = useHandle()?.viewerName?.trim() || null;
  return viewerName === null ? 'You' : `You · ${viewerName}`;
}

/** The title of the team's Settings group and the kicker of its pages: "Team · <name>", the name being the one somebody
 * gave the team, else its Owner's, else its handle; "Team" when it has none of them. */
export function useTeamTitle(): string {
  const viewer = useViewer();
  const handle = useAccountHandle();
  const name = viewer?.team ?? viewer?.owner.name ?? handle;
  return name === null ? 'Team' : `Team · ${name}`;
}
