// The Team | Yours toggle of a Settings page whose resource is the team's or a person's, as Settings › Machines has it
// (TEAMS-DESIGN §2): one page per resource, Team listing the team's and Yours the viewer's own. It opens on the
// address's `whose` (`settingsScopeFromLocation`), else on Team for those who manage the team's (Owners and Admins) and
// on Yours for everyone else. Choosing a side writes it to the address, so a reload opens the same side. A row whose
// list holds more than one owner says whose it is (`ScopeBadge`). The team's pages sit under the team's name.
import { Badge, TabsSubtle, TabsSubtleItem } from '@gitspace/ui';
import { useState } from 'react';
import { SETTINGS_SCOPE_PARAM, settingsScopeFromLocation } from '../routes.js';
import { useAccountHandle, useViewer } from '../SynchronizationProvider.js';

export type SettingsScope = 'Team' | 'Yours';
const SCOPES: readonly SettingsScope[] = ['Team', 'Yours'];

function addressScope(): SettingsScope | null {
  if (typeof window === 'undefined') return null;
  const whose = settingsScopeFromLocation(window.location);
  return whose === 'yours' ? 'Yours' : whose === 'team' ? 'Team' : null;
}

/** The side a page shows and how to choose another. `manager`: whether the viewer manages the team's resource. */
export function useSettingsScope(manager: boolean): { scope: SettingsScope; choose(scope: SettingsScope): void } {
  const [chosen, setChosen] = useState<SettingsScope | null>(addressScope);
  return {
    scope: chosen ?? (manager ? 'Team' : 'Yours'),
    choose: (scope) => {
      setChosen(scope);
      const url = new URL(window.location.href);
      url.searchParams.set(SETTINGS_SCOPE_PARAM, scope === 'Yours' ? 'yours' : 'team');
      window.history.replaceState(window.history.state, '', url);
    },
  };
}

/** The toggle; `labels` replace a side's name (with a count, say). Its panels use `idPrefix`. */
export function ScopeTabs({ scope, onChoose, idPrefix, labels }: { scope: SettingsScope; onChoose(scope: SettingsScope): void; idPrefix: string; labels?: Readonly<Record<SettingsScope, string>> }) {
  return <TabsSubtle selectedIndex={SCOPES.indexOf(scope)} idPrefix={idPrefix} aria-label="Whose" onSelect={(index) => onChoose(SCOPES[index] ?? 'Team')}>
    {SCOPES.map((item, index) => <TabsSubtleItem key={item} index={index} label={labels?.[item] ?? item} />)}
  </TabsSubtle>;
}

/** Whose a row is: the team's, the viewer's, or another person's, by name. */
export function ScopeBadge({ whose }: { whose: 'team' | 'yours' | { name: string } }) {
  return <Badge color={whose === 'team' ? 'gray' : 'blue'}>{whose === 'team' ? 'Team' : whose === 'yours' ? 'Yours' : `${whose.name}’s`}</Badge>;
}

/** The title of the team's Settings group and the kicker of its pages: "Team · <name>", the name being the team's
 * display name, else its handle; "Team" when it has neither. */
export function useTeamTitle(): string {
  const viewer = useViewer();
  const handle = useAccountHandle();
  const name = viewer?.owner.name ?? handle ?? null;
  return name === null ? 'Team' : `Team · ${name}`;
}
