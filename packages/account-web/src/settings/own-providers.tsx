// The viewer's own accounts at the providers their projects can use, as somebody who has to connect one sees them: while
// joining, and in a chat whose agent has nothing to run on. Settings › Inference (`my-inference.tsx`) has all of it.
import { accountState, connectedBy, listedProviders, ownPays, places, catalogOf, type Catalog } from '@gitspace/protocol/inference-model';
import { Button } from '@gitspace/ui';
import { useMemo, useState } from 'react';
import { useRefreshNeedsYou } from '../inbox/data.js';
import { rpcClient } from '../rpc-client.js';
import { ownAccounts } from './inference-accounts.js';
import { useConnections } from './inference-connect.js';
import { useOwn } from './my-inference.js';
import { FlowError, Hint, refusalOf, Row, Rows } from './team-kit.js';

/** `onChanged`: an account was connected, signed in again or let go of. */
export function OwnProviders({ projects, onChanged }: { projects: readonly { id: string; name: string }[]; onChanged?(): void }) {
  const own = useOwn(rpcClient, projects), store = useMemo(() => ownAccounts(rpcClient), []), refreshNeeds = useRefreshNeedsYou();
  const [error, setError] = useState<string | null>(null);
  const accounts = own.accounts ?? [];
  const providers = useMemo(() => [...new Map(own.projects.flatMap(({ profile }) => listedProviders(profile).map(({ provider }) => [provider.id, provider] as const))).values()], [own.projects]);
  const catalog = useMemo(() => catalogOf([...new Map(own.projects.flatMap(({ profile }) => profile.catalog.providers).map((provider) => [provider.id, provider])).values()]), [own.projects]);
  const connections = useConnections({
    store, catalog, accounts, whose: 'you', losing: () => <Hint>Your agents then use the team’s, or wait.</Hint>, said: () => setError(null), failed: setError,
    changed: async () => { await own.refresh(); await refreshNeeds(); onChanged?.(); },
  });
  if (own.error) return <div className="flex flex-wrap items-center gap-2"><FlowError>{own.error}</FlowError><Button variant="ghost" size="compact" onClick={() => void own.refresh()}>Try again</Button></div>;
  if (own.loading) return <Hint>Reading what you can use…</Hint>;
  const at = ({ id }: Catalog['providers'][number]) => own.projects.filter(({ profile }) => listedProviders(profile).some((entry) => entry.provider.id === id) && ownPays(profile, id));
  const shown = providers.filter((provider) => !provider.connect.credits && (provider.connect.signIn || provider.connect.apiKey) && at(provider).length > 0);
  return <div className="flex flex-col gap-2">
    <Rows label="Providers">{shown.flatMap((provider) => {
      const mine = accounts.filter((account) => account.provider === provider.id);
      if (mine.length) return mine.map((account) => connections.row(account));
      const theirs = at(provider), has = theirs.filter(({ team }) => team(provider.id));
      const text = has.length === 0 ? theirs.length < projects.length ? `For ${places(theirs.map(({ name }) => name))}` : null : has.length === theirs.length ? 'The team’s is connected. You can use your own instead' : `The team’s runs ${places(has.map(({ name }) => name))}`;
      return [<Row key={provider.id} title={provider.name} description={text}>
        <Button variant={has.length || !provider.connect.signIn ? 'tertiary' : 'primary'} size="compact" aria-label={`Connect your own ${provider.name}`} onClick={() => connections.connect(provider.id)}>{has.length ? 'Use my own' : provider.connect.signIn ? 'Log in' : 'Add a key'}</Button>
      </Row>];
    })}</Rows>
    {error ? <FlowError>{error}</FlowError> : null}
    {connections.dialogs}
  </div>;
}

/** Asks the Owners and Admins to connect a provider for the team. `asked`: they were, before. */
export function AskTheTeam({ owner, asked, onAsked }: { owner: string; asked: boolean; onAsked?(): void }) {
  const [state, setState] = useState<'no' | 'asking' | 'yes'>(asked ? 'yes' : 'no');
  const [error, setError] = useState<string | null>(null);
  const ask = async () => {
    setState('asking');
    const answer = await rpcClient.settings.joining.set({ kind: 'ask' });
    if (answer.status === 'error') { setError(refusalOf(answer.error, `Ask ${owner}`)); setState('no'); return; }
    setError(null); setState('yes'); onAsked?.();
  };
  return <div className="text-caption text-muted-foreground">
    {state === 'yes' ? <span role="status">{owner} is asked to connect one for the team.</span>
      : <>You have none? <button type="button" disabled={state === 'asking'} onClick={() => void ask()} className="font-medium text-foreground underline underline-offset-2 disabled:opacity-60">Ask {owner} to connect one for the team</button></>}
    {error ? <FlowError>{error}</FlowError> : null}
  </div>;
}
