// Disconnecting at once: apps over MCP that come into GitSpace, and plugins, which GitSpace signs in to; the viewer's own,
// or everybody's on the team. MCP clients, Plugins and People & roles open the same dialog.
import { Button } from '@gitspace/ui';
import { useState } from 'react';
import { rpcClient } from '../rpc-client.js';
import { valueOf, type ChangeLine } from './page-parts.js';
import { Tick } from './people-parts.js';
import { joined, plural } from './people-words.js';
import { ActionDialog, Callout, FlowDialog, refusalOf } from './team-kit.js';

/** What needs somebody afterwards: plugins turned off since they use a key, or since Composio didn't answer, and the
 * people whose apps stay. */
interface Left { done: string; off: readonly string[]; failed: readonly string[]; kept: readonly string[] }

/** `onChanged`: reads what the page shows again. What is left to do stays in the dialog until it is closed. */
export function DisconnectAppsDialog({ everyone, line, onChanged, onClose }: { everyone: boolean; line: ChangeLine; onChanged(): void; onClose(): void }) {
  const [apps, setApps] = useState(true);
  const [plugins, setPlugins] = useState(true);
  const [bots, setBots] = useState(true);
  const [left, setLeft] = useState<Left | null>(null);
  const act = async (): Promise<string | null> => {
    try {
      const { off, failed, kept, ...count } = await valueOf(rpcClient.people.disconnectApps({ everyone, apps, plugins, bots: everyone && bots }));
      const done = `Disconnected ${joined([...(apps ? [plural(count.apps, 'app')] : []), ...(plugins ? [plural(count.plugins, 'plugin')] : [])])}.`;
      onChanged();
      line.said(done);
      if (off.length || failed.length || kept.length) setLeft({ done, off, failed, kept }); else onClose();
      return null;
    } catch (error) {
      const refusal = refusalOf(error, 'Disconnect them');
      line.failed(refusal);
      return refusal;
    }
  };
  if (left) return <FlowDialog id="disconnected" title={left.done} done onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Close</Button>}>
    {left.failed.length ? <Callout warn title={`Composio didn’t answer for ${joined(left.failed)}.`}><span>{left.failed.length === 1 ? 'It is' : 'They are'} turned off here, but the login at Composio still exists. Remove the account there, or try again.</span></Callout> : null}
    {left.off.length ? <Callout title={`${joined(left.off)} ${left.off.length === 1 ? 'uses a key and is' : 'use a key and are'} turned off.`}><span>Change the key under Secrets & values, then turn {left.off.length === 1 ? 'it' : 'them'} on.</span></Callout> : null}
    {left.kept.length ? <Callout title={`What ${joined(left.kept)} connected stays.`}><span>An Owner can disconnect it.</span></Callout> : null}
  </FlowDialog>;
  return <ActionDialog id="disconnect-apps" title={everyone ? 'Disconnect everybody’s apps and plugins' : 'Disconnect all of mine'} label={everyone ? 'Disconnect everybody’s' : 'Disconnect all of mine'} ready={apps || plugins} act={act} onClose={onClose}>
    <p className="text-body text-foreground">They stop working at once, and each has to be connected or signed in to again.</p>
    <div className="flex flex-col gap-2">
      <Tick checked={apps} onChange={setApps}>Apps that connect to GitSpace, such as Claude</Tick>
      <Tick checked={plugins} onChange={setPlugins}>{everyone ? 'Plugins, the team’s and everybody’s own, such as Gmail' : 'My plugins, such as Gmail'}</Tick>
      {everyone ? <Tick checked={bots} onChange={setBots}>The bots’ too</Tick> : null}
    </div>
  </ActionDialog>;
}
