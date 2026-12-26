// "Lost a device?" on Passkeys and devices: the dialog People & roles has for anybody (`LostDeviceDialog`), for the viewer
// themself, over what they are signed in on as it is when it opens.
import { Button } from '@gitspace/ui';
import type { PersonConnections, PersonView } from '@gitspace/protocol/rpc-contract';
import { useEffect, useState } from 'react';
import { rpcClient } from '../rpc-client.js';
import { valueOf, type ChangeLine } from './page-parts.js';
import { LostDeviceDialog } from './people-flows.js';
import { usePeopleScene, type PeopleViewer } from './people-scene.js';
import type { SettingsMachineView } from './props.js';
import { FlowDialog, FlowError, refusalOf } from './team-kit.js';

export function OwnLostDevice({ viewer, machines, line, onCutOff, onClose }: { viewer: PeopleViewer; machines: readonly SettingsMachineView[]; line: ChangeLine; onCutOff(): void; onClose(): void }) {
  const { principalId } = viewer;
  const [read, setRead] = useState<{ person: PersonView; connections: PersonConnections } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scene = usePeopleScene({ viewer, view: undefined, projects: [], picked: null, round: 0, machines, reload: onCutOff, ...line, openItem: () => undefined });
  useEffect(() => {
    let live = true;
    Promise.all([valueOf(rpcClient.people.get({ principalId })), valueOf(rpcClient.people.connections({ principalId }))])
      .then(([{ person }, connections]) => { if (live) setRead({ person, connections }); }, (cause: unknown) => { if (live) setError(refusalOf(cause, 'Read what you are signed in on')); });
    return () => { live = false; };
  }, [principalId]);
  if (read) return <LostDeviceDialog scene={scene} person={read.person} connections={read.connections} onLink={onClose} onClose={onClose} />;
  return <FlowDialog id="lost-device" title="You lost a device" onClose={onClose} footer={<Button variant="ghost" onClick={onClose}>Cancel</Button>}>
    {error ? <FlowError>{error}</FlowError> : <p role="status" className="text-caption text-muted-foreground">Reading what you are signed in on…</p>}
  </FlowDialog>;
}
