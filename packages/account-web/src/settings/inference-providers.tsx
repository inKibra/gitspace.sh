// The providers of an inference profile, a card each: which of its models agents may use, how its accounts are, and which
// roles use it. "⋯" opens the accounts, with all that can be done to them. The profile's page and first-run setup show a
// profile that is there (`Providers`), a new profile's steps one that isn't made yet (`DraftProviders`).
import {
  allowing, connectionFault, held, listedProvider, listedProviders, ownPays, paysText, plural, providerState, rolesAt, someModels, tokensText, withOwnFirst,
  type Account, type Catalog, type Held, type ListedProvider, type ProfileChange, type ProviderState, type RoleAutomation,
} from '@gitspace/protocol/inference-model';
import { roleLabel } from '@gitspace/protocol/inference-profiles';
import { Button } from '@gitspace/ui';
import { DotsHorizontal, Plus, XClose } from '@untitledui/icons';
import { useEffect, useState, type ReactNode } from 'react';
import { StatusDot } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { ModelCombobox } from '../ModelCombobox.js';
import { MoreMenu, type Connections, type MoreAction } from './inference-connect.js';
import type { Desk, OpenProfile } from './inference-desk.js';
import { Choose, Warned } from './inference-kit.js';
import { losing, ownServer, type InferenceFlow } from './inference-parts.js';
import { serverOf, withServer } from './inference-server.js';
import { Note, Row, Rows } from './team-kit.js';

/** What somebody changed of a provider's models: all of them, only some, or one more or less. */
type Allowing = { kind: 'all' } | { kind: 'some' } | { kind: 'add' | 'drop'; model: string };
/** The models of a provider that are allowed after `change`; `all` for what comes out later too. */
function allowedAfter(profile: Held, { provider, on }: ListedProvider, change: Allowing): readonly string[] | 'all' {
  switch (change.kind) {
    case 'all': return 'all';
    case 'some': return someModels(profile, provider.id);
    case 'add': return provider.models.map(({ id }) => id).filter((id) => id === change.model || on.includes(id));
    case 'drop': return on.filter((id) => id !== change.model);
  }
}

/** More tags than this fold, since a gateway has hundreds of models. */
const MOST_TAGS = 12;
/** The allowed models of a provider as tags, and a field that adds another. */
function Tags({ group: { provider, on }, onAllow }: { group: ListedProvider; onAllow(change: Allowing): void }) {
  const [unfolded, setUnfolded] = useState(false);
  const allowed = provider.models.filter(({ id }) => on.includes(id)), left = provider.models.filter(({ id }) => !on.includes(id)), folds = allowed.length > MOST_TAGS;
  return <div role="group" aria-label={`Allowed models of ${provider.name}`} className="flex flex-wrap items-center gap-1.5">
    {(folds && !unfolded ? allowed.slice(0, MOST_TAGS) : allowed).map((model) => <span key={model.id} title={model.id} data-model={model.id} className="inline-flex min-h-7 max-w-full items-center gap-0.5 rounded-lg bg-muted pl-2.5 pr-1 text-caption text-foreground max-md:min-h-9">
      <span className="min-w-0 [overflow-wrap:anywhere]">{model.name}</span>
      <button type="button" aria-label={`Take out ${model.name} · ${provider.name}`} onClick={() => onAllow({ kind: 'drop', model: model.id })} className="flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground max-md:size-8"><XClose width={12} height={12} strokeWidth={2} /></button>
    </span>)}
    {folds ? <Button variant="ghost" size="compact" aria-expanded={unfolded} onClick={() => setUnfolded(!unfolded)}>{unfolded ? 'Show fewer' : `Show ${allowed.length - MOST_TAGS} more`}</Button> : null}
    {left.length ? <span className="w-44 max-w-full"><ModelCombobox ariaLabel={`Add a model of ${provider.name}`} placeholder="Add a model" icon={glyph(Plus)} size="compact" variant="borderless" value=""
      options={left.map((model) => ({ value: model.id, label: model.name, provider: [model.contextWindow === null ? null : tokensText(model.contextWindow), model.images ? null : 'can’t see images'].filter((part) => part !== null).join(', ') }))}
      onValueChange={(model) => { if (model) onAllow({ kind: 'add', model }); }} /></span> : null}
  </div>;
}

/** Whether all of a provider's models are allowed, those that come out later too, or only some. */
function HowMuch({ group: { provider, whole }, onAllow }: { group: ListedProvider; onAllow(change: Allowing): void }) {
  return <span role="radiogroup" aria-label={`What agents may use of ${provider.name}`} className="inline-flex shrink-0 rounded-lg bg-muted p-0.5">
    {([['all', 'All models'], ['some', 'Only some']] as const).map(([kind, label]) => {
      const on = whole === (kind === 'all');
      return <button key={kind} type="button" role="radio" aria-checked={on} aria-label={`${label} of ${provider.name}`} disabled={kind === 'some' && !provider.models.length} onClick={() => { if (!on) onAllow({ kind }); }}
        className={`h-7 rounded-md px-2.5 text-caption transition-colors disabled:opacity-50 max-md:h-9 ${on ? 'bg-card font-medium text-foreground shadow-surface-1' : 'text-muted-foreground hover:text-foreground'}`}>{label}</button>;
    })}
  </span>;
}

const DOT = { ok: 'green', wrong: 'orange', none: 'dim' } as const;
/** A provider's card. `says`: its line, after the dot. `fix`: what to do about it. `off`: nothing of it works and nothing
 * needs it, so `fix` is all it offers. `inside`: what "⋯" opens; `menu`: or the little it has instead. */
function ProviderCard({ group, state, says, fault = null, fix, off = false, inside, menu, opened = false, onOpened, onAllow }: {
  group: ListedProvider; state: ProviderState['kind']; says: readonly string[]; fault?: string | null; fix?: ReactNode; off?: boolean; inside?: ReactNode; menu?: readonly MoreAction[]; opened?: boolean; onOpened?(opened: boolean): void; onAllow(change: Allowing): void;
}) {
  const { provider, on, whole } = group;
  const line = <span className="flex items-start gap-1.5 text-caption text-muted-foreground"><span className="flex h-[1lh] shrink-0 items-center"><StatusDot color={DOT[state]} /></span><span className="min-w-0 [overflow-wrap:anywhere]">{says.join(' · ')}</span></span>;
  return <section aria-label={provider.name} data-provider={provider.id} data-off={off || undefined} className={`flex flex-col gap-3 rounded-xl px-4 py-3 ${off ? 'bg-muted' : 'bg-card shadow-[inset_0_0_0_1px_var(--border)]'}`}>
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2.5">
      <div className="flex min-w-0 flex-[1_1_16rem] flex-col gap-0.5">
        <h3 className={`text-body font-semibold ${off ? 'text-muted-foreground' : 'text-foreground'}`}>{provider.name}</h3>
        {line}
        {fault ? <span className="text-caption"><Warned>{fault}</Warned></span> : null}
        {fix && !off ? <span className="pt-1.5">{fix}</span> : null}
      </div>
      <div className="flex shrink-0 items-center gap-1.5 max-md:w-full max-md:justify-between">
        {off ? <span className="flex gap-1.5">{fix}</span> : <>
          {provider.models.length || whole ? <HowMuch group={group} onAllow={onAllow} /> : null}
          {menu ? <MoreMenu label={`More for ${provider.name}`} actions={menu} />
            : <Button variant="ghost" size="icon-compact" aria-expanded={opened} aria-label={`Accounts and more of ${provider.name}`} onClick={() => onOpened?.(!opened)}><DotsHorizontal width={16} height={16} strokeWidth={1.5} /></Button>}
        </>}
      </div>
    </div>
    {off || whole || !provider.models.length && !on.length ? null : <Tags group={group} onAllow={onAllow} />}
    {opened && !off ? <div className="flex flex-col gap-3 border-t border-border pt-3">{inside}</div> : null}
  </section>;
}
const usedBy = (profile: Held, id: string): string => {
  const roles = rolesAt(profile, id).map(roleLabel);
  return roles.length ? `used by ${roles.join(', ')}` : 'no role uses it';
};

/** Whose connections pay in a profile, and the choice between people's own first and the team's only. A profile from
 * before there was one may let only some kinds of people's own pay; it keeps them until somebody chooses. */
function WhoPays({ desk, open }: { desk: Desk; open: OpenProfile }) {
  const { profile, stored } = open, now = profile.own === null ? 'own' : profile.own.length ? 'some' : 'team';
  return <Rows label="Who pays"><Row title="People’s own connections" description={`${paysText(profile)} This is for every provider of ${stored.name}.`}>
    <Choose className="w-48 max-md:w-full" label="People’s own connections" value={now} choices={[{ id: 'own', label: 'Used first' }, ...(now === 'some' ? [{ id: 'some', label: 'Only some are used' }] : []), { id: 'team', label: 'Not used' }]}
      onChange={(next) => { if (next !== now && next !== 'some') void desk.save(stored.id, next === 'own' ? `People’s own connections are used first in ${stored.name}.` : `Only the team’s connections are used in ${stored.name}.`, withOwnFirst(next === 'own')); }} />
  </Row></Rows>;
}

const connects = ({ connect }: ListedProvider['provider']): boolean => connect.signIn || connect.apiKey || connect.credits;
function ConnectButton({ provider, connections, primary }: { provider: ListedProvider['provider']; connections: Connections; primary: boolean }) {
  const { connect: { credits }, name, id } = provider;
  return <Button variant={primary ? 'primary' : 'tertiary'} size="compact" aria-label={`${credits ? 'Turn on' : 'Connect'} ${name} for the team…`} onClick={() => connections.connect(id)}>{credits ? 'Turn on…' : 'Connect for the team…'}</Button>;
}

/** What "⋯" of a provider's card opens: its accounts, its address, who pays, and taking it out. */
function Inside({ desk, open, connections, accounts, group: { provider }, onFlow }: { desk: Desk; open: OpenProfile; connections: Connections; accounts: readonly Account[]; group: ListedProvider; onFlow(flow: InferenceFlow): void }) {
  const { stored } = open, { id, name, connect } = provider, server = serverOf(stored, id), own = ownServer(open, id);
  return <>
    {accounts.length ? <Rows label={`Accounts of ${name}`}>{accounts.map((account) => connections.row(account, { within: true }))}</Rows> : null}
    {accounts.some((account) => account.hasUsage && account.type === 'oauth') ? connections.usageLine : null}
    {typeof server?.baseUrl === 'string' ? <Note>Its requests go to <span className="font-mono [overflow-wrap:anywhere]">{server.baseUrl}</span></Note> : null}
    <WhoPays desk={desk} open={open} />
    <div className="flex flex-wrap gap-1.5">
      {connect.signIn && accounts.some(({ type }) => type === 'oauth') ? <Button variant="tertiary" size="compact" onClick={() => connections.connect(id)}>Add another account…</Button> : null}
      {connect.credits ? null : <Button variant="tertiary" size="compact" onClick={() => onFlow({ kind: 'server', profileId: stored.id, provider: id })}>{own ? 'Edit its address and models…' : server ? 'Edit its address…' : 'Use another address…'}</Button>}
      {server && !own ? <Button variant="tertiary" size="compact" onClick={() => void desk.save(stored.id, `Requests go to ${name}’s own address.`, withServer(id, null)).then(() => desk.reads.refresh(stored.id))}>Back to its own address</Button> : null}
      <Button variant="ghost" size="compact" className="text-destructive" onClick={() => onFlow({ kind: 'dropProvider', profileId: stored.id, provider: id })}>Remove from this profile…</Button>
    </div>
  </>;
}

const ADD_PROVIDER = 'add-provider';
/** Finds a provider by its name or a model's and adds it, with all its models: its card then says what of it agents may
 * use. `has`: those that have a card; `onServer`: adds a model server of the team's own. */
function AddProvider({ catalog, has, onAdd, onServer }: { catalog: Catalog; has: ReadonlySet<string>; onAdd(id: string): void; onServer?(): void }) {
  return <div id={ADD_PROVIDER} className="flex flex-wrap items-center gap-2">
    <span className="min-w-0 flex-[1_1_16rem]"><ModelCombobox ariaLabel="Add a provider" placeholder="Add a provider…" nothing="No provider has that" icon={glyph(Plus)} value=""
      options={catalog.providers.filter(({ id }) => !has.has(id)).map(({ id, name, models }) => ({ value: id, label: name, provider: plural(models.length, 'model'), words: models.map((model) => model.name).join(' ') }))}
      onValueChange={(id) => { if (id) onAdd(id); }} /></span>
    {onServer ? <Button variant="ghost" onClick={onServer}>A model server of your own…</Button> : null}
  </div>;
}
/** Goes to the field that adds a provider and opens its list, as the arrow key does. */
export function showAddProvider(): void {
  const field = document.getElementById(ADD_PROVIDER)?.querySelector('input');
  field?.scrollIntoView({ block: 'center' });
  field?.focus({ preventScroll: true });
  field?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
}

/** The providers a profile allows something of, or has a connection to. `children`: what stands before adding one. */
export function Providers({ desk, open, connections, automations, ready, onFlow, children }: {
  desk: Desk; open: OpenProfile; connections: Connections; automations: readonly RoleAutomation[]; ready(): Promise<{ automations: readonly RoleAutomation[] }>; onFlow(flow: InferenceFlow): void; children?: ReactNode;
}) {
  const { profile, read, stored } = open, { catalog } = profile;
  // A provider whose last model was just taken out stays in sight, to be given another.
  const [kept, setKept] = useState<readonly string[]>([]);
  const [opened, setOpened] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  const on = listedProviders(profile), listed = new Set(on.map(({ provider }) => provider.id));
  const others = [...new Set([...read.accounts.map(({ provider }) => provider), ...kept])].filter((id) => !listed.has(id)).map((id) => listedProvider(profile, id));
  const place = (id: string) => { const at = catalog.providers.findIndex((provider) => provider.id === id); return at < 0 ? catalog.providers.length : at; };
  const groups = [...on, ...others].sort((left, right) => place(left.provider.id) - place(right.provider.id));
  const allow = async (group: ListedProvider, asked: Allowing) => {
    const { provider } = group, next = allowedAfter(profile, group, asked);
    // Made on the list as it is by then: two tags taken out in a row are both gone.
    const change: ProfileChange = (form) => { const then = held(stored.name, form, catalog); return allowing(catalog.providers, provider.id, allowedAfter(then, listedProvider(then, provider.id), asked))(form); };
    const model = 'model' in asked ? catalog.full(`${provider.id}/${asked.model}`) : null;
    const text = next === 'all' ? `All of ${provider.name} is allowed in ${stored.name}, new models too.` : asked.kind === 'add' ? `${model} is allowed in ${stored.name}.` : asked.kind === 'drop' ? `${model} is not allowed any more in ${stored.name}.`
      : `Only ${plural(next.length, 'model')} of ${provider.name} ${next.length === 1 ? 'is' : 'are'} allowed in ${stored.name}.`;
    if (next !== 'all' && asked.kind !== 'add') {
      setKept((now) => now.includes(provider.id) ? now : [...now, provider.id]);
      const lost = losing(desk, open, change, (await ready()).automations), gone = next.length === 0 && read.accounts.some((account) => account.provider === provider.id) ? provider.name : null;
      if (lost.length || gone) { onFlow({ kind: 'untick', profileId: stored.id, what: model ?? `the other models of ${provider.name}`, text, change, lost, gone }); return; }
    }
    void desk.save(stored.id, text, change);
  };
  // Its card may stand further up, and connecting it is next.
  const stands = added !== null && listed.has(added);
  useEffect(() => {
    if (stands) document.querySelector(`[data-provider="${CSS.escape(added)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [stands, added]);
  return <div className="flex flex-col gap-2.5">
    {groups.length ? null : <Note>None yet, so agents can’t run.</Note>}
    {groups.map((group) => {
      const { provider } = group, { id, name } = provider, accounts = read.accounts.filter((account) => account.provider === id), state = providerState(profile, read.accounts, id), fault = connectionFault(profile, read.accounts, id, automations);
      const says = [...state.says, listed.has(id) ? usedBy(profile, id) : 'nothing of it is allowed'], off = accounts.length > 0 && accounts.every(({ disabled }) => disabled) && !rolesAt(profile, id).length;
      const refused = accounts.filter((account) => !account.disabled && account.outUntil === null && account.outReason !== null), [first] = refused;
      const fix = off ? <>
        <Button variant="tertiary" size="compact" aria-label={`Switch on ${name}`} onClick={() => void connections.turnOn(accounts)}>Switch on</Button>
        <Button variant="ghost" size="compact" aria-label={`Remove ${name}…`} onClick={() => onFlow({ kind: 'dropProvider', profileId: stored.id, provider: id })}>Remove…</Button>
      </> : !accounts.length ? connects(provider) ? <ConnectButton provider={provider} connections={connections} primary={fault !== null} /> : null
        : first && opened !== id ? <Button variant="tertiary" size="compact" aria-label={`Fix the connection to ${name}…`} onClick={() => { if (refused.length === 1) connections.fix(first); else setOpened(id); }}>{first.type === 'oauth' ? 'Sign in again…' : 'Replace its key…'}</Button> : null;
      return <ProviderCard key={id} group={group} state={fault ? 'wrong' : state.kind} says={says} fault={fault?.stuck ?? null} fix={fix} off={off} opened={opened === id} onOpened={(next) => setOpened(next ? id : null)} onAllow={(change) => void allow(group, change)}
        inside={<Inside desk={desk} open={open} connections={connections} accounts={accounts} group={group} onFlow={onFlow} />} />;
    })}
    {children}
    <AddProvider catalog={catalog} has={new Set(groups.map(({ provider }) => provider.id))} onServer={() => onFlow({ kind: 'server', profileId: stored.id, provider: null })}
      onAdd={(id) => { setAdded(id); void allow(listedProvider(profile, id), { kind: 'all' }); }} />
  </div>;
}

/** The providers of a profile that isn't made yet: nothing is connected in it, and a change changes only the draft. */
export function DraftProviders({ profile, onChange }: { profile: Held; onChange(change: ProfileChange): void }) {
  const { catalog } = profile, groups = listedProviders(profile), listed = new Set(groups.map(({ provider }) => provider.id));
  return <div className="flex flex-col gap-2.5">
    {groups.map((group) => {
      const { id } = group.provider, allow = (on: readonly string[] | 'all') => onChange(allowing(catalog.providers, id, on));
      // Its roles are chosen after this, unless it is a copy.
      const says = ['connected in a later step', ...(Object.keys(profile.roles).length ? [usedBy(profile, id)] : [])];
      return <ProviderCard key={id} group={group} state="none" says={says} menu={[{ label: 'Remove from this profile', run: () => allow([]) }]} onAllow={(change) => allow(allowedAfter(profile, group, change))} />;
    })}
    <AddProvider catalog={catalog} has={listed} onAdd={(id) => onChange(allowing(catalog.providers, id, 'all'))} />
  </div>;
}

/** The providers of a profile just made, only to connect them. */
export function ConnectionRows({ open, connections }: { open: OpenProfile; connections: Connections }) {
  const { profile, read } = open, groups = listedProviders(profile);
  return <Rows label="Connections">{groups.flatMap(({ provider }) => {
    const { id, name, connect } = provider, accounts = read.accounts.filter((account) => account.provider === id);
    if (accounts.length) return accounts.map((account) => connections.row(account, { more: connect.signIn && account.type === 'oauth' ? [{ label: 'Add another…', run: () => connections.connect(id) }] : [] }));
    return [<Row key={id} title={name} description={connect.credits ? 'Not turned on' : ownPays(profile, id) ? 'People connect their own' : 'Not connected'}>{connects(provider) ? <ConnectButton provider={provider} connections={connections} primary={false} /> : null}</Row>];
  })}</Rows>;
}
