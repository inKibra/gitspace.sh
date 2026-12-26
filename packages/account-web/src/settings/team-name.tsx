// What the team is called, set beside its title at the top of Team › People & roles. While nobody named it, GitSpace
// calls it by its Owner's name (`useTeamTitle`).
import { Button } from '@gitspace/ui';
import { useState } from 'react';
import { rpcClient } from '../rpc-client.js';
import { useAccountSettings, type Viewer } from '../SynchronizationProvider.js';
import { makeChange, valueOf, type ChangeLine } from './page-parts.js';
import { ActionDialog, Field } from './team-kit.js';

export function TeamName({ viewer, line }: { viewer: Pick<Viewer, 'team' | 'owner'>; line: ChangeLine }) {
  const { refetch } = useAccountSettings();
  const [typed, setTyped] = useState<string | null>(null);
  const named = viewer.team;
  const save = async (name: string | null) => {
    await valueOf(rpcClient.team.name.set({ name }));
    await refetch();
  };
  const act = async (): Promise<string | null> => {
    const name = typed?.trim() || null;
    const refusal = await makeChange(line, 'Save the team’s name', () => save(name), name === null ? 'The team goes by its Owner’s name again.' : `The team is called ${name}.`, () => save(named));
    if (refusal === null) setTyped(null);
    return refusal;
  };
  return <>
    <Button variant="ghost" size="compact" onClick={() => setTyped(named ?? '')}>{named === null ? 'Name the team…' : 'Rename…'}</Button>
    {typed === null ? null : <ActionDialog id="team-name" title={named === null ? 'Name the team' : 'Rename the team'} label="Save" ready={typed.trim() !== (named ?? '')} act={act} onClose={() => setTyped(null)}>
      <Field label="Team name" value={typed} onChange={setTyped} autoFocus placeholder={viewer.owner.name ?? undefined}
        hint={`Shown in Settings and on invitations. The team’s address stays the same.${named === null ? '' : ` Leave it empty to use ${viewer.owner.name ?? 'the Owner’s name'}.`}`} />
    </ActionDialog>}
  </>;
}
