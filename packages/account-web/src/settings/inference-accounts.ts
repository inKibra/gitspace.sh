// Accounts at providers, as the inference pages read and change them: where they are kept (a team profile's, a person's
// own, or a bot's), reading profiles with their models and accounts, and a sign-in to a subscription, which runs in the
// cloud and goes on when this browser closes.
import type { ProviderLoginEvent, ProviderUsage, ProviderView } from '@gitspace/protocol';
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import { useCallback, useEffect, useRef, useState } from 'react';
import { liveTicks } from '../live-notices.js';
import { forgetProviderLogin, readProviderLogin, saveProviderLogin, type RecoverableProviderLogin } from '../provider-login-recovery.js';
import { rpcClient } from '../rpc-client.js';
import { accountsIn, catalogOf, type Account, type Catalog, type RoleAutomation } from '@gitspace/protocol/inference-model';
import { refusalOf } from './team-kit.js';

type Answer<T> = { status: 'ok'; value: T } | { status: 'error'; error: unknown };
async function kept<T>(call: Promise<Answer<T>>): Promise<T> {
  const answer = await call;
  if (answer.status === 'error') throw answer.error;
  return answer.value;
}

/** Where accounts are kept, with the calls that read and change them. Each rejects with its refusal. `key`: names it in
 * this browser's saved sign-ins. */
export interface AccountStore {
  key: string;
  list(): Promise<readonly ProviderView[]>;
  usage(refresh: boolean): Promise<ProviderUsage>;
  setKey(company: string, value: string): Promise<unknown>;
  enable(account: Account): Promise<unknown>;
  disable(account: Account): Promise<unknown>;
  remove(account: Account): Promise<unknown>;
  /** Turns GitSpace credits on; null where only the team can. */
  useCredits: (() => Promise<unknown>) | null;
  login: {
    start(company: string, accountId: string | null): Promise<{ flowId: string }>;
    events(flowId: string, after: number, signal: AbortSignal): Promise<{ events: readonly ProviderLoginEvent[] }>;
    respond(flowId: string, promptId: string, value: string): Promise<unknown>;
    cancel(flowId: string): Promise<unknown>;
  };
}

/** The accounts a team profile has. */
export function teamAccounts(profileId: string): AccountStore {
  const { providers } = rpcClient;
  const of = (account: Account) => ({ profileId, providerId: account.company, credentialId: account.id });
  return {
    key: profileId,
    list: async () => (await kept(providers.list({ profileId }))).providers,
    usage: (refresh) => kept(providers.usage({ profileId, providerId: null, refresh })),
    setKey: (providerId, key) => kept(providers.apiKey.set({ profileId, providerId, key })),
    enable: (account) => kept(providers.account.enable(of(account))),
    disable: (account) => kept(providers.account.disable(of(account))),
    remove: (account) => kept(providers.account.remove(of(account))),
    useCredits: () => kept(providers.credits.enable({ profileId })),
    login: {
      start: (providerId, accountId) => kept(providers.login.start({ profileId, providerId, ...(accountId === null ? {} : { accountId }) })),
      events: (flowId, after, signal) => kept(providers.login.events({ profileId, flowId, after }, { signal })),
      respond: (flowId, promptId, value) => kept(providers.login.respond({ profileId, flowId, promptId, value })),
      cancel: (flowId) => kept(providers.login.cancel({ profileId, flowId })),
    },
  };
}
/** The own accounts of whom `client` acts as: the viewer, or a bot they manage. */
export function ownAccounts(client: typeof rpcClient): AccountStore {
  const { providers } = client.personal;
  const of = (account: Account) => ({ providerId: account.company, credentialId: account.id });
  return {
    key: 'personal',
    list: async () => (await kept(providers.list({}))).providers,
    usage: (refresh) => kept(providers.usage({ providerId: null, refresh })),
    setKey: (providerId, key) => kept(providers.apiKey.set({ providerId, key })),
    enable: (account) => kept(providers.account.enable(of(account))),
    disable: (account) => kept(providers.account.disable(of(account))),
    remove: (account) => kept(providers.account.remove(of(account))),
    useCredits: null,
    login: {
      start: (providerId, accountId) => kept(providers.login.start({ providerId, ...(accountId === null ? {} : { accountId }) })),
      events: (flowId, after, signal) => kept(providers.login.events({ flowId, after }, { signal })),
      respond: (flowId, promptId, value) => kept(providers.login.respond({ flowId, promptId, value })),
      cancel: (flowId) => kept(providers.login.cancel({ flowId })),
    },
  };
}

/** What a profile can have (its models, by provider) and what the team connected in it. */
export interface ProfileRead { catalog: Catalog; accounts: readonly Account[] }
export interface ProfileReads { reads: ReadonlyMap<string, ProfileRead>; error: string | null; refresh(profileId: string): Promise<void> }
/** Reads the models and accounts of each profile named, those not read yet as they are named. */
export function useProfileReads(profileIds: readonly string[]): ProfileReads {
  const [reads, setReads] = useState<ReadonlyMap<string, ProfileRead>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const asked = useRef(new Set<string>());
  const refresh = useCallback(async (profileId: string): Promise<void> => {
    asked.current.add(profileId);
    try {
      const [models, providers] = await Promise.all([kept(rpcClient.inference.models({ profileId })), kept(rpcClient.providers.list({ profileId }))]);
      if (!live.current) return;
      setReads((now) => new Map(now).set(profileId, { catalog: catalogOf(models.providers), accounts: accountsIn(providers.providers) }));
      setError(null);
    } catch (cause) {
      asked.current.delete(profileId);
      if (live.current) setError(refusalOf(cause, 'Read the models and connections'));
    }
  }, []);
  const ids = [...profileIds].sort().join('\n');
  useEffect(() => { for (const id of ids.split('\n')) if (id && !asked.current.has(id)) void refresh(id); }, [ids, refresh]);
  return { reads, error, refresh };
}

/** The automations of some projects that are on, and the role each starts with. `missing`: the projects whose
 * automations could not be read. */
export interface AutomationsRead { automations: readonly RoleAutomation[]; missing: readonly string[] }
/** Reads the automations of `projectIds`: `read` is null until it is there, and `ready` waits for it. */
export function useAutomations(projectIds: readonly string[]): { read: AutomationsRead | null; ready(): Promise<AutomationsRead> } {
  const ids = [...projectIds].sort().join('\n');
  const [found, setFound] = useState<{ ids: string; read: AutomationsRead } | null>(null);
  const reading = useRef<{ ids: string; promise: Promise<AutomationsRead> } | null>(null);
  const ready = (): Promise<AutomationsRead> => {
    if (reading.current?.ids === ids) return reading.current.promise;
    const projects = ids ? ids.split('\n') : [];
    const promise = Promise.all(projects.map(async (projectId) => ({ projectId, answer: await rpcClient.automations.list({ projectId }) }))).then((answers): AutomationsRead => ({
      automations: answers.flatMap(({ answer }) => answer.status === 'ok' ? answer.value.automations : []).filter((automation) => automation.enabled && automation.proposal === null)
        .map(({ id, projectId, name, action }) => ({ id, projectId, name, role: action.kind === 'startWorkspace' ? action.role ?? 'default' : 'default' })),
      missing: answers.flatMap(({ projectId, answer }) => answer.status === 'ok' ? [] : [projectId]),
    }));
    reading.current = { ids, promise };
    return promise;
  };
  const latest = useRef(ready);
  latest.current = ready;
  useEffect(() => {
    let live = true;
    void latest.current().then((read) => { if (live) setFound({ ids, read }); });
    return () => { live = false; };
  }, [ids]);
  return { read: found?.ids === ids ? found.read : null, ready };
}

/** A sign-in under way. `flowId` null: it is being started. `error`: it could not start, or this browser lost it. */
export interface SignIn { company: string; accountId: string | null; flowId: string | null; events: readonly ProviderLoginEvent[]; error: string | null }
export interface SignInControl {
  now: SignIn | null;
  /** Starts a sign-in, in place of one under way. `accountId`: the account to sign in again. */
  start(company: string, accountId: string | null): void;
  respond(promptId: string, value: string): Promise<void>;
  /** Stops a sign-in that isn't done, and closes it. */
  close(): void;
  reconnect(): void;
}
/** The sign-ins to the accounts of `store`. One this browser started before is taken up again, unless `resumes` is
 * false. `done`: called once a sign-in stored an account, with what it says of it. */
export function useSignIn(store: AccountStore, resumes: boolean, done: (company: string, message: string | null) => void): SignInControl {
  const [now, setNow] = useState<SignIn | null>(null);
  const stream = useRef<AbortController | null>(null);
  const finished = useRef(done);
  finished.current = done;
  const stop = () => { stream.current?.abort(); stream.current = null; };
  const follow = (flow: RecoverableProviderLogin): void => {
    stop();
    const { signal } = stream.current = new AbortController();
    setNow({ company: flow.providerId, accountId: flow.accountId ?? null, flowId: flow.flowId, events: [], error: null });
    void (async () => {
      try {
        let after = 0;
        for await (const _tick of liveTicks([accountLiveKey(`provider-login:${flow.flowId}`)], signal)) {
          const { events } = await store.login.events(flow.flowId, after, signal);
          if (signal.aborted) return;
          after += events.length;
          if (events.length) setNow((current) => current?.flowId === flow.flowId ? { ...current, events: [...current.events, ...events] } : current);
          const end = events.find((event) => event.type === 'done');
          if (end?.type !== 'done') continue;
          forgetProviderLogin(store.key);
          if (end.ok) { setNow(null); finished.current(flow.providerId, end.message ?? null); }
          return;
        }
      } catch (cause) {
        if (!signal.aborted) setNow((current) => current?.flowId === flow.flowId ? { ...current, error: refusalOf(cause, 'Read your sign-in') } : current);
      }
    })();
  };
  useEffect(() => {
    if (resumes) {
      try {
        const saved = readProviderLogin(store.key);
        if (saved) follow(saved);
      } catch { forgetProviderLogin(store.key); }
    }
    return () => { stop(); setNow(null); };
  }, [store]);
  const cancel = async (flow: SignIn | null): Promise<void> => {
    stop();
    forgetProviderLogin(store.key);
    if (flow?.flowId && !flow.events.some((event) => event.type === 'done')) await store.login.cancel(flow.flowId).catch(() => undefined);
  };
  const starting = useRef(0);
  return {
    now,
    start: (company, accountId) => {
      const turn = ++starting.current;
      setNow({ company, accountId, flowId: null, events: [], error: null });
      void (async () => {
        await cancel(now);
        try {
          const { flowId } = await store.login.start(company, accountId);
          if (turn !== starting.current) { await store.login.cancel(flowId).catch(() => undefined); return; }
          const flow = { flowId, profileId: store.key, providerId: company, ...(accountId === null ? {} : { accountId }) };
          follow(flow);
          // Without browser storage the sign-in still runs, only a reload can't take it up again.
          try { saveProviderLogin(flow); } catch { /* private mode */ }
        } catch (cause) {
          if (turn === starting.current) setNow({ company, accountId, flowId: null, events: [], error: refusalOf(cause, 'Start the sign-in') });
        }
      })();
    },
    respond: async (promptId, value) => { if (now?.flowId) await store.login.respond(now.flowId, promptId, value); },
    close: () => { starting.current += 1; void cancel(now); setNow(null); },
    reconnect: () => { if (now?.flowId) follow({ flowId: now.flowId, profileId: store.key, providerId: now.company, ...(now.accountId === null ? {} : { accountId: now.accountId }) }); },
  };
}
