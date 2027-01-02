// Every key and sign-in the team gave GitSpace for a model provider, once each however many profiles keep a copy of it:
// replacing a key, or deleting a key or sign-in, in all of them at once.
import { catalogOf, credentialName, listed, plural } from '@gitspace/protocol/inference-model';
import type { ModelProvider } from '@gitspace/protocol/inference-profiles';
import type { TeamKey } from '@gitspace/protocol/rpc-contract';
import { connectionProvider } from '@gitspace/protocol-runtime/model-providers';
import { Button } from '@gitspace/ui';
import { useEffect, useState } from 'react';
import { EmptyState } from '../GitSpaceShell.js';
import { useRefreshNeedsYou } from '../inbox/data.js';
import { rpcClient } from '../rpc-client.js';
import { KeyDialog } from './inference-connect.js';
import type { Desk } from './inference-desk.js';
import { dateText, valueOf, type Answer } from './page-parts.js';
import { ActionDialog, FlowError, Hint, refusalOf, Row, Rows, Section } from './team-kit.js';

/** A key's provider, by the catalog of a profile that knows it: a model server of the team's own has its name there. */
function providerOfKey(desk: Desk, { providerId, type }: TeamKey): ModelProvider {
  const id = connectionProvider(providerId, type), catalogs = [...desk.reads.reads.values()].map(({ catalog }) => catalog);
  return (catalogs.find(({ providers }) => providers.some((provider) => provider.id === id)) ?? catalogOf([])).provider(id);
}

/** The profiles that keep a copy, by name. `on`: where it is turned on; `off`: where it is only stored, those deleted since
 * at the end; `kept`: how many of them are there still; `deleted`: how many aren't; `restsOff`: one still there has it off. */
function placesOf({ places }: TeamKey): { all: string; on: string; off: string; kept: number; deleted: number; restsOff: boolean } {
  // A profile may keep a key twice, turned off and given again.
  const profiles = [...new Map(places.map((place) => [place.profileId, { ...place, on: places.some(({ profileId, on }) => on && profileId === place.profileId) }])).values()];
  const there = profiles.flatMap(({ profileName, on }) => profileName === null ? [] : [{ name: profileName, on }]), deleted = profiles.length - there.length;
  const gone = deleted ? [deleted === 1 ? 'a deleted profile' : `${deleted} deleted profiles`] : [], rests = there.filter(({ on }) => !on);
  return { all: listed([...there.map(({ name }) => name), ...gone]), on: listed(there.filter(({ on }) => on).map(({ name }) => name)), off: listed([...rests.map(({ name }) => name), ...gone]), kept: there.length, deleted, restsOff: rests.length > 0 };
}

/** `busy`: a dialog of the page is open, which may connect something; the list is read again once it closes. */
export function TeamKeys({ desk, busy }: { desk: Desk; busy: boolean }) {
  const refreshNeeds = useRefreshNeedsYou();
  const [keys, setKeys] = useState<readonly TeamKey[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState<{ kind: 'replace' | 'delete'; key: TeamKey } | null>(null);
  const close = () => setOpen(null);
  const read = async (): Promise<void> => {
    try { setKeys((await valueOf(rpcClient.providers.keys.list({}))).keys); setProblem(null); }
    catch (error) { setProblem(refusalOf(error, 'Read the keys and sign-ins')); }
  };
  useEffect(() => { if (!busy) void read(); }, [busy]);
  /** Makes a dialog's change, shows the keys it answers and reads the profiles that had this one again. */
  const change = async (call: Promise<Answer<{ keys: readonly TeamKey[] }>>, { places }: TeamKey, text: string): Promise<string | null> => {
    try { setKeys((await valueOf(call)).keys); setProblem(null); }
    catch (error) { const refusal = refusalOf(error, 'Change the key'); desk.failed(refusal); void read(); return refusal; }
    const profiles = new Set(places.flatMap(({ profileId, profileName }) => profileName === null ? [] : [profileId]));
    await Promise.all([...[...profiles].map((profileId) => desk.reads.refresh(profileId)), desk.inference.refresh()]);
    void refreshNeeds();
    close();
    desk.said(text);
    return null;
  };
  const named = (key: TeamKey): string => `${credentialName(providerOfKey(desk, key), key.type)}${key.type === 'oauth' ? ' sign-in' : ''}${key.ending ? ` that ends in ${key.ending}` : key.account ? ` of ${key.account}` : ''}`;
  const dialog = () => {
    if (open === null) return null;
    const { kind, key } = open, provider = providerOfKey(desk, key), { all, kept, deleted, restsOff } = placesOf(key), which = `${provider.name}${key.ending ? `, ends in ${key.ending}` : key.account ? `, ${key.account}` : ''}`, thing = key.type === 'oauth' ? 'sign-in' : 'key';
    if (kind === 'replace') return <KeyDialog provider={provider} title="Replace this key everywhere" description={`${which}. The new key is written over the old one in ${plural(kept, 'profile')}.`} label="Replace everywhere"
      note={restsOff || deleted ? <Hint>{[...(restsOff ? ['Where the key is turned off, it stays off.'] : []), ...(deleted ? [`The copy of ${deleted === 1 ? 'a deleted profile' : `${deleted} deleted profiles`} is deleted.`] : [])].join(' ')}</Hint> : null}
      act={(value) => change(rpcClient.providers.keys.replace({ id: key.id, key: value }), key, `Replaced the ${named(key)} in ${plural(kept, 'profile')}.`)} onClose={close} />;
    return <ActionDialog id="delete-key" title={`Delete this ${thing} everywhere?`} description={which} label="Delete everywhere" onClose={close}
      act={() => change(rpcClient.providers.keys.remove({ id: key.id }), key, `Deleted the ${named(key)}. GitSpace no longer has it.`)}>
      <p className="text-body text-foreground">It is deleted from GitSpace, in {all}, and can’t be brought back. Agents that run on it stop.</p>
      <Hint>The {thing} still works at the provider until you delete it there too.</Hint>
    </ActionDialog>;
  };
  return <div className="mt-10"><Section title="Keys and sign-ins" description="Every key and sign-in the team gave GitSpace for models. Replacing or deleting one does it in every profile that has it.">
    {problem ? <div className="flex flex-wrap items-center gap-2"><FlowError>{problem}</FlowError><Button variant="ghost" size="compact" onClick={() => void read()}>Try again</Button></div> : null}
    {keys === null ? problem ? null : <EmptyState title="Loading the keys and sign-ins…" /> : keys.length === 0 ? <EmptyState title="No key or sign-in is stored." /> : <Rows label="Keys and sign-ins">{keys.map((key) => {
      const { on, off, kept } = placesOf(key), name = named(key);
      return <Row key={key.id} title={providerOfKey(desk, key).name} description={<span className="flex flex-col gap-0.5" data-key={key.id}>
        <span>{[key.type === 'oauth' ? 'Sign-in' : 'Key', ...(key.ending ? [`ends in ${key.ending}`] : key.account ? [key.account] : []), `changed ${dateText(Math.max(...key.places.map(({ changedAt }) => Date.parse(changedAt))))}`].join(' · ')}</span>
        {on ? <span>In {on}</span> : null}
        {off ? <span>Turned off, but still stored, in {off}</span> : null}
      </span>}>
        {key.type === 'api_key' && kept ? <Button variant="tertiary" size="compact" aria-label={`Replace the ${name} everywhere…`} onClick={() => setOpen({ kind: 'replace', key })}>Replace everywhere…</Button> : null}
        <Button variant="ghost" size="compact" className="text-destructive" aria-label={`Delete the ${name} everywhere…`} onClick={() => setOpen({ kind: 'delete', key })}>Delete everywhere…</Button>
      </Row>;
    })}</Rows>}
    {dialog()}
  </Section></div>;
}
