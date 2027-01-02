// Connecting a provider and looking after its accounts, for the team's profiles, a person's own accounts and a bot's: a
// subscription somebody signs in to, an API key, or GitSpace credits; turning an account off and on, replacing it, and
// disconnecting it.
import type { ProviderLoginEvent, ProviderUsage } from '@gitspace/protocol';
import type { CreditsView } from '@gitspace/protocol/credits';
import type { ModelProvider } from '@gitspace/protocol/inference-profiles';
import { Button, DropdownContent, DropdownMenu, DropdownTrigger, InputCopy, InputField, InputGroup, MenuItem, ThinkingIndicator } from '@gitspace/ui';
import { DotsHorizontal } from '@untitledui/icons';
import { useEffect, useMemo, useState, type ReactElement, type ReactNode } from 'react';
import { creditDollars } from '../GitSpaceCredits.js';
import { StatusDot } from '../GitSpaceShell.js';
import { UsageMeter } from '../provider-usage.js';
import { rpcClient } from '../rpc-client.js';
import { useSignIn, type AccountStore, type SignIn, type SignInControl } from './inference-accounts.js';
import { accountState, credentialName, listed, outWhy, stateText, type Account, type Catalog } from '@gitspace/protocol/inference-model';
import { ActionDialog, ChoiceCards, FlowDialog, FlowError, Hint, refusalOf, Row } from './team-kit.js';

/** A menu entry of a row. */
export interface MoreAction { label: string; run(): void }
export function MoreMenu({ label, actions, disabled }: { label: string; actions: readonly MoreAction[]; disabled?: boolean }) {
  return <DropdownMenu>
    <DropdownTrigger render={<Button variant="ghost" size="icon-compact" aria-label={label} disabled={disabled}><DotsHorizontal width={16} height={16} strokeWidth={1.5} /></Button>} />
    <DropdownContent align="end" className="w-[230px]">{actions.map((action, index) => <MenuItem key={action.label} index={index} label={action.label} onSelect={action.run} />)}</DropdownContent>
  </DropdownMenu>;
}

/** What a provider takes besides a key, by its name in the `providers.*` calls. Workers AI needs the Cloudflare account
 * its token is of; Vertex takes a service account's JSON too, and where to run. */
const ALSO: Readonly<Record<string, { key: string; label: string; needed: boolean; placeholder?: string; join(key: string, also: string): string }>> = {
  'cloudflare-workers-ai': { key: 'Workers AI token', label: 'Cloudflare account ID', needed: true, join: (token, accountId) => JSON.stringify({ token, accountId }) },
  'google-vertex': { key: 'Service account JSON or API key', label: 'Location (optional)', needed: false, placeholder: 'global', join: (key, location) => {
    if (!key.startsWith('{') || !location) return key;
    const account: unknown = JSON.parse(key);
    return JSON.stringify({ ...(account !== null && typeof account === 'object' ? account : {}), location });
  } },
};

/** Whose accounts a page changes. `team`: a profile's. */
export type Whose = 'team' | 'you' | 'bot';
const WHOSE: Readonly<Record<Whose, string>> = { team: 'the team’s', you: 'your', bot: 'its' };
const capital = (text: string): string => `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;

export function KeyDialog({ title, description, provider, label, note, act, onClose }: { title: string; description: string; provider: ModelProvider; label: string; note: ReactNode; act(key: string): Promise<string | null>; onClose(): void }) {
  const [key, setKey] = useState('');
  const [also, setAlso] = useState('');
  const extra = ALSO[provider.company];
  const submit = async (): Promise<string | null> => {
    let value = key.trim();
    try { value = extra ? extra.join(value, also.trim()) : value; }
    catch { return 'That JSON isn’t complete. Paste the whole file.'; }
    return act(value);
  };
  return <ActionDialog id="connect-key" title={title} description={description} label={label} ready={key.trim() !== '' && (!extra?.needed || also.trim() !== '')} act={submit} onClose={onClose}>
    <InputGroup className="w-full"><InputField index={0} label={extra?.key ?? `${provider.name} key`} type="password" autoComplete="off" autoFocus value={key} onChange={setKey} /></InputGroup>
    {extra ? <InputGroup className="w-full"><InputField index={0} label={extra.label} autoComplete="off" value={also} placeholder={extra.placeholder} onChange={setAlso} /></InputGroup> : null}
    <Hint>{provider.models.length && !provider.connect.apiKey ? 'The key your server asks for.' : `Create one in your ${provider.name.replace(/ API$/u, '')} account.`} Nobody can view it after you save it.</Hint>
    {note}
  </ActionDialog>;
}

/** A subscription's sign-in, from its first step to its refusal: the provider's page, the code it wants or gives, and who
 * turned out to be signed in. It closes by itself once an account is stored. */
function SignInDialog({ flow, control, title, description, name, note }: { flow: SignIn; control: SignInControl; title: string; description: string; name: string; note: ReactNode }) {
  const [code, setCode] = useState('');
  const [answered, setAnswered] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  // Another try is another sign-in, with a code of its own.
  useEffect(() => { setCode(''); setRefusal(null); }, [flow.flowId]);
  const ofType = <T extends ProviderLoginEvent['type']>(type: T) => flow.events.findLast((event): event is Extract<ProviderLoginEvent, { type: T }> => event.type === type);
  const done = ofType('done'), auth = ofType('auth'), confirm = ofType('confirm');
  const step = flow.events.findLast((event) => event.type === 'prompt' || event.type === 'progress');
  const prompt = step?.type === 'prompt' && !answered.includes(step.promptId) ? step : null;
  const failed = done?.ok === false ? done.error : flow.error;
  const answer = async (promptId: string, value: string): Promise<boolean> => {
    setBusy(true);
    setRefusal(null);
    try { await control.respond(promptId, value); setAnswered((now) => [...now, promptId]); return true; }
    catch (cause) { setRefusal(refusalOf(cause, 'Finish the sign-in')); return false; }
    finally { setBusy(false); }
  };
  if (confirm && !failed && !answered.includes(confirm.promptId)) return <FlowDialog id="sign-in-other" title={`You signed in as ${confirm.signedInAs}`} description={`This row is ${confirm.account}, which stays signed out. To sign it in, sign in to ${name} as ${confirm.account} first, then try again.`} onClose={() => { void answer(confirm.promptId, 'cancel').then((sent) => { if (sent) control.close(); }); }} footer={<>
    <Button variant="ghost" disabled={busy} onClick={() => { void answer(confirm.promptId, 'cancel').then((sent) => { if (sent) control.close(); }); }}>Cancel</Button>
    <Button variant="primary" loading={busy} disabled={busy} onClick={() => void answer(confirm.promptId, 'confirm')}>{confirm.connected ? `Refresh ${confirm.signedInAs}` : `Add ${confirm.signedInAs} as a new account`}</Button>
  </>}>{refusal ? <FlowError>{refusal}</FlowError> : null}</FlowDialog>;
  return <FlowDialog id="sign-in" title={title} description={description} onClose={control.close} footer={<>
    <Button variant="ghost" onClick={control.close}>{failed ? 'Close' : 'Cancel'}</Button>
    {failed ? flow.flowId !== null && done === undefined ? <Button variant="primary" onClick={control.reconnect}>Look again</Button> : <Button variant="primary" onClick={() => control.start(flow.company, flow.accountId)}>Try again</Button>
      : prompt ? <Button variant="primary" loading={busy} disabled={busy || !code.trim()} onClick={() => void answer(prompt.promptId, code.trim())}>Connect</Button> : null}
  </>}>
    {failed ? <FlowError>{failed}</FlowError> : null}
    {!failed && auth ? <>
      <p className="text-body text-foreground">Sign in on {name}’s page{prompt ? ', then paste here what it gives you.' : '. This closes by itself once you have.'}</p>
      {auth.instructions ? <p className="rounded-lg bg-muted px-3 py-2 text-body font-medium text-foreground [overflow-wrap:anywhere]">{auth.instructions}</p> : null}
      <div><Button variant={prompt ? 'tertiary' : 'primary'} asChild><a href={auth.url} target="_blank" rel="noopener noreferrer">Open the sign-in page</a></Button></div>
      <InputCopy label="Copy its address" value={auth.url} />
      {auth.launchUrl && prompt ? <Hint>If it ends on a page that can’t load, copy that page’s whole address and paste it below.</Hint> : null}
    </> : null}
    {!failed && prompt ? <InputGroup className="w-full"><InputField index={0} label={prompt.message} value={code} placeholder={prompt.placeholder ?? undefined} autoComplete="off" onChange={setCode} onKeyDown={(event) => { if (event.key === 'Enter' && code.trim() && !busy) { event.preventDefault(); void answer(prompt.promptId, code.trim()); } }} /></InputGroup> : null}
    {!failed && !prompt ? <span role="status" className="flex items-center gap-2 text-caption text-muted-foreground"><ThinkingIndicator aria-hidden />{auth ? step?.type === 'progress' ? step.message : 'Waiting for you to sign in…' : 'Starting the sign-in…'}</span> : null}
    {refusal ? <FlowError>{refusal}</FlowError> : null}
    {note}
  </FlowDialog>;
}

/** The team's GitSpace credits, read while `shown`: a line on what is left. */
function useCreditsLine(shown: boolean): string | null {
  const [view, setView] = useState<CreditsView | null>(null);
  useEffect(() => {
    if (!shown) return;
    let live = true;
    void rpcClient.credits.view({}).then((read) => { if (live && read.status === 'ok') setView(read.value.view); });
    return () => { live = false; };
  }, [shown]);
  if (!view) return null;
  const free = view.allowance ? `${creditDollars(view.allowance.leftMicros)} of ${creditDollars(view.allowance.amountMicros)} free left this ${view.allowance.period}` : null;
  const balance = view.account ? `Balance ${creditDollars(view.account.balanceMicros)}` : null;
  return [balance, free].filter((part) => part !== null).join(', and ') || null;
}

export interface Connections {
  /** Opens what connects a provider. */
  connect(provider: string): void;
  /** Opens signing in to an account again, or replacing its key. */
  fix(account: Account): void;
  /** Turns accounts on again, with an Undo. */
  turnOn(accounts: readonly Account[]): Promise<void>;
  /** An account's row. `more`: further menu entries. `note`: what else to say. `within`: it stands under its provider's
   * name already, so the row is called after the account. */
  row(account: Account, options?: { more?: readonly MoreAction[]; note?: ReactNode; within?: boolean }): ReactElement;
  /** When usage was read, and reading it again; null while no account reports any. */
  usageLine: ReactNode;
  dialogs: ReactNode;
}
/**
 * The accounts of `store`, and changing them. `where`: the profile's name, for the team's. `losing`: what a dialog says
 * happens once an account is off or gone. `others`: other profiles that have a provider connected. `changed`: reads the
 * accounts again.
 */
export function useConnections({ store, catalog, accounts, whose, where = null, losing, others, said, failed, changed }: {
  store: AccountStore; catalog: Catalog; accounts: readonly Account[]; whose: Whose; where?: string | null; losing(account: Account): ReactNode; others?(provider: string): readonly string[];
  said(text: string, undo?: () => Promise<void>): void; failed(text: string): void; changed(): Promise<void>;
}): Connections {
  const [open, setOpen] = useState<{ kind: 'connect'; provider: string; account: Account | null; by: 'signIn' | 'apiKey' } | { kind: 'off' | 'drop'; account: Account } | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [usage, setUsage] = useState<ProviderUsage | null>(null);
  const [reading, setReading] = useState(false);
  const close = () => setOpen(null);
  const own = (account: Account) => `${capital(WHOSE[whose])} ${credentialName(catalog.provider(account.provider), account.type)}`;
  const connected = (provider: ModelProvider, type: Account['type'], again: boolean) => `${capital(WHOSE[whose])} ${credentialName(provider, type)} ${again ? type === 'oauth' ? 'works again' : 'works with its new key' : 'is connected'}.`;
  const signInProvider = (company: string): ModelProvider => catalog.providers.find((entry) => entry.company === company && entry.connect.signIn) ?? catalog.provider(company);
  const signIn = useSignIn(store, whose !== 'bot', (company, message) => { void changed(); said(message ?? connected(signInProvider(company), 'oauth', false)); });

  const reports = accounts.some((account) => account.hasUsage && !account.disabled && account.type === 'oauth');
  const readUsage = async (fresh: boolean): Promise<void> => {
    setReading(true);
    try { setUsage(await store.usage(fresh)); }
    catch (cause) { if (fresh) failed(refusalOf(cause, 'Read the usage')); }
    finally { setReading(false); }
  };
  const on = useMemo(() => accounts.filter(({ disabled }) => !disabled).map(({ id }) => id).join(), [accounts]);
  useEffect(() => { if (reports) void readUsage(false); }, [store, on, reports]);
  const credits = useCreditsLine(accounts.some(({ provider }) => catalog.provider(provider).connect.credits));

  /** Makes a dialog's change, reads the accounts again and says so; answers the refusal. */
  const act = async (change: () => Promise<unknown>, text: string, undo?: () => Promise<void>): Promise<string | null> => {
    try { await change(); } catch (cause) { const refusal = refusalOf(cause, 'Change the connection'); failed(refusal); return refusal; }
    await changed();
    close();
    said(text, undo);
    return null;
  };
  const turn = async (these: readonly Account[], to: 'on' | 'off'): Promise<void> => {
    try { for (const account of these) await (to === 'on' ? store.enable(account) : store.disable(account)); } finally { await changed(); }
  };
  const turnOn = async (these: readonly Account[]): Promise<void> => {
    const [first] = these;
    if (!first) return;
    setBusy((now) => new Set([...now, ...these.map(({ id }) => id)]));
    try { await turn(these, 'on'); said(these.length > 1 ? `${these.length} accounts of ${catalog.provider(first.provider).name} are on again.` : `${own(first)} is on again.`, () => turn(these, 'off')); }
    catch (cause) { failed(refusalOf(cause, 'Turn it on')); }
    finally { setBusy((now) => new Set([...now].filter((id) => !these.some((account) => account.id === id)))); }
  };
  const fix = (account: Account) => { if (account.type === 'oauth') signIn.start(account.company, account.id); else setOpen({ kind: 'connect', provider: account.provider, account, by: 'apiKey' }); };
  const connect = (id: string) => {
    const provider = catalog.provider(id), signs = provider.connect.signIn && whose !== 'bot';
    if (signs && !provider.connect.apiKey) signIn.start(provider.company, null);
    else setOpen({ kind: 'connect', provider: id, account: null, by: signs ? 'signIn' : 'apiKey' });
  };
  const place = (oauth: boolean) => whose === 'team' ? `${where ? `In ${where}. ` : ''}${oauth ? 'Everyone shares its limits, you included.' : ''}`.trim() : whose === 'you' ? 'Only you see it.' : 'Its sponsor, Owners and Admins look after it.';
  const title = (provider: ModelProvider, type: Account['type']) => whose === 'team' ? `Connect ${provider.name} for the team` : whose === 'you' ? `Connect your ${credentialName(provider, type)}` : `Connect ${provider.name} for this bot`;
  const elsewhere = (provider: ModelProvider, thing: 'account' | 'key') => {
    const names = others?.(provider.id) ?? [];
    return names.length ? <Hint>{listed(names)} {names.length > 1 ? 'have' : 'has'} it already. Profiles don’t share connections; the same {thing} works here.</Hint> : null;
  };

  const row: Connections['row'] = (account, { more = [], note, within = false } = {}) => {
    const provider = catalog.provider(account.provider), state = accountState(account), refused = state.kind === 'refused', again = account.type === 'oauth' ? 'Sign in again…' : 'Replace its key…';
    const name = `${credentialName(provider, account.type)}${account.email ? `, ${account.email}` : ''}`, isCredits = provider.connect.credits, person = account.type === 'oauth' ? account.label : '';
    const report = usage?.reports.find((entry) => entry.credentialId === account.id), problem = usage?.errors.find((entry) => entry.credentialId === account.id);
    const actions: MoreAction[] = [
      ...(refused || isCredits ? [] : [{ label: again, run: () => fix(account) }]),
      state.kind === 'off' ? { label: 'Turn on', run: () => void turnOn([account]) } : { label: 'Turn off…', run: () => setOpen({ kind: 'off', account }) },
      ...more, { label: 'Disconnect…', run: () => setOpen({ kind: 'drop', account }) },
    ];
    const why = outWhy(account);
    return <Row key={account.id} title={!within || isCredits ? provider.name : person || (account.type === 'oauth' ? 'Signed-in account' : 'API key')} description={<span className="flex flex-col gap-0.5" data-account={account.id}>
      <span className="flex flex-wrap items-center gap-x-1.5">{refused || state.kind === 'paused' ? <StatusDot color="orange" /> : null}<span className={refused || state.kind === 'paused' ? 'text-foreground' : ''}>{stateText(account)}</span>{person && !within ? <span>· {person}</span> : null}</span>
      {why ? <span>{why}.</span> : null}
      {note ? <span>{note}</span> : null}
      {isCredits && credits ? <span>{credits}</span> : null}
    </span>} extra={state.kind === 'off' ? null : report ? <span className="mt-2 flex w-full max-w-80 flex-col gap-2">{report.limits.map((limit) => <UsageMeter key={limit.id} limit={limit} now={Date.now()} />)}{report.notes.map((line) => <Hint key={line}>{line}</Hint>)}</span>
      : problem ? <span className="text-caption text-muted-foreground">Its usage can’t be read: {problem.message}</span> : null}>
      {refused ? <Button variant="primary" size="compact" aria-label={`${again} ${name}`} onClick={() => fix(account)}>{again}</Button> : null}
      <MoreMenu label={`More for ${name}`} actions={actions} disabled={busy.has(account.id)} />
    </Row>;
  };

  const dialogs = <>
    {open?.kind === 'connect' ? (() => {
      const provider = catalog.provider(open.provider);
      if (provider.connect.credits) return <ActionDialog id="connect-credits" title="Turn on GitSpace credits for the team" description={place(false)} label="Turn on" act={() => store.useCredits ? act(store.useCredits, 'GitSpace credits are on.') : Promise.resolve('Only the team can turn this on.')} onClose={close}>
        <p className="text-body text-foreground">GitSpace runs the models, and the team pays from its credits: the free ones first, then its balance.</p>
      </ActionDialog>;
      if (open.by === 'signIn') return <FlowDialog id="connect-how" title={title(provider, 'oauth')} description={place(false)} onClose={close} footer={<><Button variant="ghost" onClick={close}>Cancel</Button></>}>
        <ChoiceCards label={`How to connect ${provider.name}`} value="" onChange={(how) => { if (how === 'key') setOpen({ ...open, by: 'apiKey' }); else { close(); signIn.start(provider.company, null); } }} choices={[{ id: 'in', title: 'Sign in', detail: `With a ${provider.name} account.` }, { id: 'key', title: 'Paste an API key', detail: `Made in your ${provider.name} account.` }]} />
      </FlowDialog>;
      const { account } = open;
      return <KeyDialog provider={provider} title={account ? `Replace the ${credentialName(provider, 'api_key')}` : title(provider, 'api_key')} description={place(false)} label={account ? 'Replace key' : 'Connect'} note={account ? null : elsewhere(provider, 'key')}
        act={(key) => act(() => store.setKey(provider.company, key), connected(provider, 'api_key', account !== null))} onClose={close} />;
    })() : null}
    {open?.kind === 'off' ? <ActionDialog id="account-off" title={`Turn off ${WHOSE[whose]} ${credentialName(catalog.provider(open.account.provider), open.account.type)}?`} description={open.account.type === 'oauth' ? open.account.label : undefined} label="Turn off"
      act={() => act(() => store.disable(open.account), `${own(open.account)} is off.`, () => turn([open.account], 'on'))} onClose={close}>
      {losing(open.account)}<Hint>{catalog.provider(open.account.provider).connect.credits ? 'It stays connected.' : `The ${open.account.type === 'oauth' ? 'sign-in' : 'key'} stays stored.`} You can turn it on again.</Hint>
    </ActionDialog> : null}
    {open?.kind === 'drop' ? <ActionDialog id="account-drop" title={`Disconnect ${WHOSE[whose]} ${credentialName(catalog.provider(open.account.provider), open.account.type)}?`} description={open.account.type === 'oauth' ? open.account.label : undefined} label="Disconnect"
      act={() => act(() => store.remove(open.account), `${own(open.account)} is ${catalog.provider(open.account.provider).connect.credits ? 'disconnected' : `deleted from ${where ?? 'GitSpace'}`}.`)} onClose={close}>
      {losing(open.account)}<Hint>{catalog.provider(open.account.provider).connect.credits ? 'The balance stays.' : open.account.type === 'oauth' ? `The sign-in is deleted from ${where ?? 'GitSpace'}. The subscription itself carries on.` : `The key is deleted from ${where ?? 'GitSpace'}. It still works until you delete it where you made it.`}</Hint>
    </ActionDialog> : null}
    {signIn.now ? <SignInDialog flow={signIn.now} control={signIn} name={signInProvider(signIn.now.company).name.replace(/ subscription$/u, '')} note={signIn.now.accountId === null ? elsewhere(signInProvider(signIn.now.company), 'account') : null}
      title={signIn.now.accountId === null ? title(signInProvider(signIn.now.company), 'oauth') : `Sign in to ${signInProvider(signIn.now.company).name.replace(/ subscription$/u, '')} again`} description={place(true)} /> : null}
  </>;

  const times = usage?.reports.map((report) => Date.parse(report.fetchedAt)).filter(Number.isFinite) ?? [];
  const usageLine = !reports ? null : <p className="text-caption text-muted-foreground">
    {times.length ? `Usage as of ${new Date(Math.min(...times)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : reading ? 'Reading usage…' : 'No usage was reported'} · <button type="button" className="rounded-sm underline underline-offset-2 disabled:opacity-60" disabled={reading} onClick={() => void readUsage(true)}>Check again</button>
  </p>;
  return { connect, fix, turnOn, row, usageLine, dialogs };
}
