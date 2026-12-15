// Settings › Inference, Yours: the person's own provider accounts (`personal.providers.*`), shown with the Inference page's
// provider cards. Only they see them, Owners included. A profile pays with them, of the kinds it allows
// (Inference › Providers), while they hold a workspace or start its turn (`orderedAccounts`). A bot's Inference page is
// the same over `botRpcClient`, with API keys only: a bot signs in to no subscription.
import type { ProviderUsage, ProviderView } from '@gitspace/protocol';
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import { useEffect, useRef, useState } from 'react';
import { liveTicks } from '../live-notices.js';
import { forgetProviderLogin, readProviderLogin, saveProviderLogin, type RecoverableProviderLogin } from '../provider-login-recovery.js';
import { ProvidersSection, type ProviderLoginFlow } from '../ProvidersSection.js';
import { rpcClient } from '../rpc-client.js';
import { rpcErrorMessage } from '../rpc-error-message.js';

/** This browser's saved sign-in for the person's own accounts; never sent to the server, which fixes the store. */
const OWN = 'personal';

/** `client`: whose accounts, the viewer's or, with `bot`, a bot's they manage (`botRpcClient`). `onRead`: called after
 * each read of the accounts, which follows every change made here. */
export function MyInferenceSettings({ client = rpcClient, bot = false, onRead }: { client?: typeof rpcClient; bot?: boolean; onRead?: () => void }) {
  const [providers, setProviders] = useState<readonly ProviderView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [usage, setUsage] = useState<ProviderUsage | null>(null);
  const [usageState, setUsageState] = useState<{ status: 'idle' | 'loading' | 'ready' } | { status: 'error'; error: string }>({ status: 'idle' });
  const [flow, setFlow] = useState<(ProviderLoginFlow & { done: boolean }) | null>(null);
  const stream = useRef<AbortController | null>(null);

  const refresh = async (): Promise<void> => {
    const listed = await client.personal.providers.list({});
    if (listed.status === 'error') { setError(rpcErrorMessage(listed.error, 'personal.providers.list')); return; }
    setError(null);
    setProviders(listed.value.providers);
    onRead?.();
  };
  const readUsage = async (fresh: boolean): Promise<void> => {
    setUsageState({ status: 'loading' });
    const read = await client.personal.providers.usage({ providerId: null, refresh: fresh });
    if (read.status === 'error') { setUsageState({ status: 'error', error: rpcErrorMessage(read.error, 'personal.providers.usage') }); return; }
    setUsage(read.value);
    setUsageState({ status: 'ready' });
  };
  const follow = (started: RecoverableProviderLogin): void => {
    stream.current?.abort();
    const controller = new AbortController();
    stream.current = controller;
    setFlow({ ...started, events: [], done: false });
    void (async () => {
      try {
        let after = 0;
        for await (const _tick of liveTicks([accountLiveKey(`provider-login:${started.flowId}`)], controller.signal)) {
          const page = await client.personal.providers.login.events({ flowId: started.flowId, after }, { signal: controller.signal });
          if (controller.signal.aborted) return;
          if (page.status === 'error') throw page.error;
          const events = page.value.events;
          after += events.length;
          if (events.length > 0) setFlow((current) => current?.flowId === started.flowId ? { ...current, events: [...current.events, ...events], done: page.value.done } : current);
          const done = events.find((event) => event.type === 'done');
          if (done?.type === 'done') {
            forgetProviderLogin(OWN);
            if (done.ok) await refresh();
            return;
          }
        }
      } catch (cause) {
        if (!controller.signal.aborted) setFlow((current) => current?.flowId === started.flowId ? { ...current, connectionError: rpcErrorMessage(cause, 'Read your sign-in') } : current);
      }
    })();
  };
  useEffect(() => {
    void refresh();
    // This browser's saved sign-in is the viewer's own; a bot has none.
    if (!bot) {
      try {
        const saved = readProviderLogin(OWN);
        if (saved) follow(saved);
      } catch (cause) { setError(rpcErrorMessage(cause, 'Resume your sign-in')); }
    }
    return () => { stream.current?.abort(); };
  }, []);

  const changed = (result: { status: 'ok' } | { status: 'error'; error: unknown }): Promise<void> => {
    if (result.status === 'error') throw result.error;
    return refresh();
  };
  return <ProvidersSection
    owner={bot ? 'bot' : 'you'}
    providers={providers ?? []}
    loading={providers === null && error === null}
    {...(error === null ? {} : { error })}
    usage={usage}
    usageStatus={usageState.status}
    {...(usageState.status === 'error' ? { usageError: usageState.error } : {})}
    onShow={() => { if (usageState.status === 'idle') void readUsage(false); }}
    onRefreshUsage={async () => { await refresh(); await readUsage(true); }}
    onSignIn={async (providerId, accountId) => {
      if (flow && !flow.done) {
        const cancelled = await client.personal.providers.login.cancel({ flowId: flow.flowId });
        if (cancelled.status === 'error') throw cancelled.error;
      }
      const named = accountId === null ? {} : { accountId };
      const started = await client.personal.providers.login.start({ providerId, ...named });
      if (started.status === 'error') throw started.error;
      const own = { flowId: started.value.flowId, profileId: OWN, providerId, ...named };
      follow(own);
      saveProviderLogin(own);
    }}
    onDisableAccount={async (providerId, credentialId) => changed(await client.personal.providers.account.disable({ providerId, credentialId }))}
    onEnableAccount={async (providerId, credentialId) => changed(await client.personal.providers.account.enable({ providerId, credentialId }))}
    onRemoveAccount={async (providerId, credentialId) => changed(await client.personal.providers.account.remove({ providerId, credentialId }))}
    onSetApiKey={async (providerId, key) => changed(await client.personal.providers.apiKey.set({ providerId, key }))}
    login={{
      flow,
      respond: async (promptId, value) => {
        if (!flow) throw new Error('No sign-in in progress');
        const result = await client.personal.providers.login.respond({ flowId: flow.flowId, promptId, value });
        if (result.status === 'error') throw result.error;
      },
      cancel: async () => {
        if (!flow) return;
        if (!flow.done) {
          const result = await client.personal.providers.login.cancel({ flowId: flow.flowId });
          if (result.status === 'error') throw result.error;
        }
        forgetProviderLogin(OWN);
        stream.current?.abort();
        stream.current = null;
        setFlow(null);
      },
      reconnect: () => { if (flow) follow(flow); },
    }}
  />;
}
