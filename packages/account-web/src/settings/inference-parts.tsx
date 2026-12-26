// The parts of an inference profile that first-run setup shows too: the models it allows, its roles, and what the team
// connected in it. A change that stops something asks first (`InferenceFlow`).
import { modelRoleThinkingSchema } from '@gitspace/protocol/inference';
import { roleLabel } from '@gitspace/protocol/inference-profiles';
import { Button } from '@gitspace/ui';
import { useMemo, useState, type ReactNode } from 'react';
import { useRefreshNeedsYou } from '../inbox/data.js';
import { teamAccounts, useAutomations } from './inference-accounts.js';
import { MoreMenu, useConnections, type Connections } from './inference-connect.js';
import { changed, type Desk, type OpenProfile } from './inference-desk.js';
import { AllowList, AutomationsNote, Choose, FindModel, LostList, ModelSelect, Warned } from './inference-kit.js';
import {
  afterLosing, aliasOf, allowedModels, allowing, allows, automationNames, connectionFault, credentialName, isBuiltInRole, limitChoices, limitOf, listed, listedProvider, listedProviders, lostTo, ownPays, paysText, providerOf, sameModelName, roleIds, roleNote, roleOf, roleSelector,
  runsOn, selectorName, stopsIn, tokensText, tries, withOwnFirst, withRoleBack, withRoleLimit, withRoleModel, withRoleThinking, type Account, type Held, type Lost, type ProfileChange, type RoleAutomation, type Thinking,
} from '@gitspace/protocol/inference-model';
import { serverOf, withServer } from './inference-server.js';
import { Hint, Note, Row, Rows } from './team-kit.js';

/** A change to a role, in words: "Main uses Claude Opus · Claude subscription". */
export interface RoleChange { text: string; change: ProfileChange }
/** The dialogs of Team › Inference. */
export type InferenceFlow =
  /** Sets up a new profile: from another's models and roles (`from`), with one change made, for some projects. */
  | { kind: 'new'; from: string | null; copy: boolean; name: string; projectIds: readonly string[]; change: RoleChange | null }
  | { kind: 'rename' | 'delete' | 'default' | 'allow'; profileId: string }
  | { kind: 'move'; projectId: string; to: string | null }
  | { kind: 'projects' }
  /** Another model for a role, where several projects use the profile or something stops. */
  | { kind: 'split'; profileId: string; change: RoleChange }
  /** Allowing less, where something is lost. `gone`: the provider that leaves the list with a connection of the team's. */
  | { kind: 'untick'; profileId: string; what: string; text: string; change: ProfileChange; lost: readonly Lost[]; gone: string | null }
  | { kind: 'server'; profileId: string; provider: string | null }
  | { kind: 'role'; profileId: string; mode: 'new' | 'copy' | 'edit'; role: string | null }
  | { kind: 'renameRole' | 'dropRole'; profileId: string; role: string };

export const THINKING: readonly { id: Thinking | 'auto'; label: string }[] = [{ id: 'auto', label: 'Automatic' }, ...modelRoleThinkingSchema.unwrap().options.map((level) => ({ id: level, label: level === 'xhigh' ? 'Extra high' : `${level.slice(0, 1).toUpperCase()}${level.slice(1)}` }))];
/** What a menu's `auto` stands for. */
export const thinkingOf = (id: Thinking | 'auto'): Thinking | null => id === 'auto' ? null : id;

/** What a profile loses when it allows less, with its automations and the viewer's own choices there. */
export function losing(desk: Desk, open: OpenProfile, change: ProfileChange, automations: readonly RoleAutomation[]): Lost[] {
  const { team } = desk, { id } = open.stored, used = desk.usedIn(id);
  return lostTo(open.profile, changed(open, change), {
    on: open.on, automations: automations.filter(({ projectId }) => used.includes(projectId)),
    assistant: (team.assistant.profileId ?? team.defaultProfileId) === id ? team.assistant.model : null,
    mine: open.profile.ownModels && used.length ? desk.choices.filter(({ projectId }) => projectId === null || used.includes(projectId)) : [],
  });
}

// ── Allowed models ──
export function AllowedModels({ desk, open, ready, onFlow }: { desk: Desk; open: OpenProfile; ready(): Promise<{ automations: readonly RoleAutomation[] }>; onFlow(flow: InferenceFlow): void }) {
  const { profile, read, stored } = open, { catalog } = profile;
  const [find, setFind] = useState('');
  // A provider just unticked stays in sight, to be ticked again.
  const [kept, setKept] = useState<readonly string[]>([]);
  const on = listedProviders(profile), extra = kept.filter((id) => !on.some(({ provider }) => provider.id === id)).map((id) => listedProvider(profile, id));
  const order = catalog.providers.map(({ id }) => id), groups = [...on, ...extra].sort((left, right) => order.indexOf(left.provider.id) - order.indexOf(right.provider.id));
  const tick = async (id: string, model: string | null, next: readonly string[] | 'all') => {
    const provider = catalog.provider(id), was = listedProvider(profile, id), change = allowing(catalog.providers, id, next);
    const what = model === null ? provider.name : catalog.full(`${id}/${model}`), more = next === 'all' || next.length > was.on.length;
    const text = more ? `${model === null ? 'All of ' : ''}${what} is allowed in ${stored.name}.` : `${what} is not allowed any more in ${stored.name}.`;
    if (!more) {
      setKept((now) => now.includes(id) ? now : [...now, id]);
      const lost = losing(desk, open, change, (await ready()).automations), gone = next.length === 0 && read.accounts.some((account) => account.provider === id) ? provider.name : null;
      if (lost.length || gone) { onFlow({ kind: 'untick', profileId: stored.id, what: model === null ? `all of ${provider.name}` : what, text, change, lost, gone }); return; }
    }
    void desk.save(stored.id, text, change);
  };
  return <>
    <FindModel models={groups.reduce((sum, { provider }) => sum + provider.models.length, 0)} value={find} onChange={setFind} />
    {groups.length ? <AllowList groups={groups} find={find} onTick={(id, model, next) => void tick(id, model, next)} /> : <Note>None yet, so agents can’t run.</Note>}
  </>;
}

// ── Roles ──
/** What uses a role by itself: GitSpace's own agents and services, and automations that start with it. */
export function usesOf(profile: Held, role: string, automations: readonly RoleAutomation[]): string[] {
  const own = automations.filter((automation) => automation.role === role), tester = ['taste', 'fast'].find((id) => profile.roles[id] !== undefined) ?? 'default';
  return [...(role === 'default' ? ['the Reviewer agent'] : []), ...(role === tester ? ['the Tester agent'] : []), ...(role === 'fast' ? ['Ghosts'] : []), ...(own.length > 2 ? [automationNames(own)] : own.map(({ name }) => name))];
}
/** What a role can fall back to, before the allowed models: nothing, or another role that has a model. */
export function backChoices(profile: Held, role: string | null): { value: string; label: string }[] {
  const others = roleIds(profile).filter((id) => id !== role && id !== 'default' && profile.roles[id] !== undefined && roleOf(profile, id).back !== (role === null ? null : roleSelector(role)));
  return [{ value: '', label: 'Nothing' }, ...(role === 'default' ? [] : [roleSelector('default')]), ...others.map(roleSelector)].map((choice) => typeof choice === 'string' ? { value: choice, label: `The ${roleLabel(aliasOf(choice) ?? choice)} role` } : choice);
}
export const limitLabel = (window: number | null, limit: number | null): string => limit === null ? window === null ? 'All it can' : `All, ${tokensText(window)}` : tokensText(limit);

/** Makes another model of a role count at once, unless several projects share the profile or something would stop: then
 * `split` asks who it is for. */
async function proposeModel(desk: Desk, open: OpenProfile, change: RoleChange, ready: () => Promise<{ automations: readonly RoleAutomation[] }>, onFlow: (flow: InferenceFlow) => void): Promise<void> {
  const used = desk.usedIn(open.stored.id), after = { profile: changed(open, change.change), on: open.on };
  if (used.length > 1) { onFlow({ kind: 'split', profileId: open.stored.id, change }); return; }
  const { automations } = await ready();
  if (used.some((projectId) => stopsIn(desk.nameOf(projectId), open, after, automations.filter((automation) => automation.projectId === projectId)).length)) onFlow({ kind: 'split', profileId: open.stored.id, change });
  else void desk.save(open.stored.id, `${change.text} in ${open.stored.name}.`, change.change);
}

/** One setting of a role: a cell of the table, and on a narrow page a line of the role's card with its name. */
function Setting({ label, children }: { label: string; children: ReactNode }) {
  return <td className="py-2.5 pr-3 align-top @max-[779px]:grid @max-[779px]:grid-cols-[112px_minmax(0,1fr)] @max-[779px]:items-center @max-[779px]:gap-2 @max-[779px]:p-0">
    <span className="hidden text-caption text-muted-foreground @max-[779px]:block">{label}</span><div className="flex min-w-0 flex-col gap-0.5">{children}</div>
  </td>;
}
export const roleAnchor = (role: string): string => `role-${role}`;

export function RolesTable({ desk, open, automations, ready, onFlow }: { desk: Desk; open: OpenProfile; automations: readonly RoleAutomation[]; ready(): Promise<{ automations: readonly RoleAutomation[] }>; onFlow(flow: InferenceFlow): void }) {
  const { profile, on, read, stored } = open, { catalog } = profile, models = allowedModels(profile), ids = roleIds(profile);
  const save = (text: string, change: ProfileChange) => void desk.save(stored.id, `${text} in ${stored.name}.`, change);
  const under = (selector: string | null, only = false) => selector === null || aliasOf(selector) !== null || !selector ? null : <span className="pl-3 text-caption text-muted-foreground">{catalog.provider(providerOf(selector)).name}{only ? ', only while nothing before it is connected' : ''}</span>;
  const heading = 'py-1.5 pr-3 text-left text-caption font-semibold text-foreground whitespace-nowrap';
  // Every conversation on a model shares its window, so the lowest limit of its roles counts for all of them.
  const byModel = new Map<string, { role: string; limit: number | null }[]>();
  for (const role of ids) { const { model, limit } = roleOf(profile, role), key = model === null || aliasOf(model) !== null ? null : [...byModel.keys()].find((other) => sameModelName(other, model)) ?? model; if (key !== null) byModel.set(key, [...(byModel.get(key) ?? []), { role, limit }]); }
  const shared = [...byModel].find(([, roles]) => new Set(roles.map(({ limit }) => limit)).size > 1);
  return <>
    <div className="@container"><table className="w-full table-fixed text-body @max-[779px]:block">
      <colgroup className="@max-[779px]:hidden"><col className="w-[92px]" /><col /><col className="w-[172px]" /><col className="w-[172px]" /><col className="w-[122px]" /><col className="w-[122px]" /><col className="w-10" /></colgroup>
      <thead className="@max-[779px]:hidden"><tr>{['Role', 'When agents use it', 'Model', 'Falls back to', 'Thinking', 'Context limit'].map((label) => <th key={label} scope="col" className={heading}>{label}</th>)}<th><span className="sr-only">More</span></th></tr></thead>
      <tbody className="@max-[779px]:block">{ids.map((role) => {
        const name = roleLabel(role), { model, thinking, back, backStandsIn, more, limit } = roleOf(profile, role), all = tries(profile, role), now = runsOn(profile, on, role), used = usesOf(profile, role, automations), custom = !isBuiltInRole(role);
        const lost = model !== null && aliasOf(model) === null && !allows(profile, model), stuck = now === null && all.length ? automations.filter((automation) => automation.role === role) : [], window = model === null ? null : catalog.model(aliasOf(model) === null ? model : all[0] ?? model).window;
        const note = lost ? `${selectorName(profile, model)} isn’t allowed any more. ${all[0] ? `It uses ${catalog.full(all[0])}.` : 'Choose another.'}`
          : role === 'default' && model === null && all[0] ? 'Not chosen, so agents take the first allowed model that is connected.'
          : stuck.length && all[0] ? `${automationNames(stuck)} can’t run: the team’s ${catalog.provider(providerOf(all[0])).name} isn’t connected now.`
          : model !== null && now !== null && all[0] !== undefined && now !== all[0] && read.accounts.some((account) => account.provider === providerOf(all[0] ?? '')) ? `Uses ${catalog.full(now)} for now` : null;
        const same = <span className="py-1 text-muted-foreground">{role === 'default' ? 'Not chosen' : 'Same as Main'}</span>;
        const first = [...(role === 'default' ? [] : custom ? [] : [{ value: '', label: 'Same as Main' }]), ...(model !== null && aliasOf(model) !== null ? [{ value: model, label: `Same as ${selectorName(profile, model)}` }] : [])];
        const choice = limitOf(window, limit), limits = limitChoices(window, choice);
        return <tr key={role} data-role={role} className="relative border-t border-border @max-[779px]:flex @max-[779px]:flex-col @max-[779px]:gap-1.5 @max-[779px]:py-3">
          <th scope="row" className="py-3 pr-3 text-left align-top font-semibold text-foreground @max-[779px]:p-0 @max-[779px]:pr-20"><span id={roleAnchor(role)} tabIndex={-1} className="scroll-mt-24 rounded outline-none [overflow-wrap:anywhere]">{name}</span></th>
          <td className="py-3 pr-4 align-top text-foreground @max-[779px]:p-0"><span className="flex flex-col gap-0.5"><span>{roleNote(profile, role) || <span className="text-muted-foreground">Not said yet</span>}</span>
            {used.length ? <span className="text-caption text-muted-foreground">Used by {listed(used)}</span> : null}
            {note ? <span className="text-caption"><Warned>{note}</Warned></span> : null}</span></td>
          <Setting label="Model"><ModelSelect label={`Model for ${name}`} value={model ?? ''} models={models} catalog={catalog} none={role === 'default' ? 'Choose a model…' : 'Same as Main'} first={first} short
            onChange={(next) => void proposeModel(desk, open, { text: next ? `${name} uses ${catalog.full(next)}` : `${name} uses Main’s model`, change: withRoleModel(role, next || null) }, ready, onFlow)} />{under(model)}</Setting>
          <Setting label="Falls back to">{model === null ? same : <><ModelSelect label={`What ${name} falls back to`} value={back ?? ''} models={models.filter(({ id }) => id !== model)} catalog={catalog} none="Nothing" first={backChoices(profile, role)} short
            onChange={(next) => save(`${name} falls back to ${next ? aliasOf(next) === null ? catalog.full(next) : selectorName(profile, next) : 'nothing'}`, withRoleBack(role, next || null))} />{under(back, backStandsIn)}{more ? <span className="pl-3 text-caption text-muted-foreground">then {more} more</span> : null}</>}</Setting>
          <Setting label="Thinking">{model === null ? same : <Choose size="compact" label={`Thinking for ${name}`} value={thinking ?? 'auto'} choices={THINKING} onChange={(next) => save(`Thinking for ${name} is ${THINKING.find(({ id }) => id === next)?.label.toLowerCase() ?? next}`, withRoleThinking(role, thinkingOf(next)))} />}</Setting>
          <Setting label="Context limit">{model === null ? same : <Choose size="compact" label={`Context limit for ${name}`} value={String(choice ?? '')} choices={limits.map((tokens) => ({ id: String(tokens ?? ''), label: limitLabel(window, tokens) }))}
            onChange={(next) => save(next ? `${name} reads up to ${Number(next).toLocaleString('en-US')} tokens at once` : `${name} reads all its model can`, withRoleLimit(role, next ? Number(next) : null))} />}</Setting>
          <td className="py-2 text-right align-top @max-[779px]:absolute @max-[779px]:right-0 @max-[779px]:top-2 @max-[779px]:p-0"><MoreMenu label={`More for ${name}`} actions={[
            { label: 'Edit…', run: () => onFlow({ kind: 'role', profileId: stored.id, mode: 'edit', role }) }, { label: 'Copy…', run: () => onFlow({ kind: 'role', profileId: stored.id, mode: 'copy', role }) },
            ...(custom ? [{ label: 'Rename…', run: () => onFlow({ kind: 'renameRole', profileId: stored.id, role }) }, { label: 'Delete…', run: () => onFlow({ kind: 'dropRole', profileId: stored.id, role }) }] : []),
          ]} /></td>
        </tr>;
      })}</tbody>
    </table></div>
    {shared ? <Note>{listed(shared[1].map(({ role }) => roleLabel(role)))} share {catalog.full(shared[0])}, so the lower context limit counts for both.</Note> : null}
  </>;
}

// ── Connections ──

/** What runs instead once an account of the team's is off or gone. */
function LosingAccount({ desk, open, account }: { desk: Desk; open: OpenProfile; account: Account }) {
  const { read } = useAutomations(desk.usedIn(open.stored.id));
  const after = afterLosing(open.profile, open.read.accounts, account, read?.automations ?? []);
  return <>
    {after.same ? <Hint>The team’s other {credentialName(open.profile.catalog.provider(account.provider), account.type)} is used instead.</Hint> : after.lost.length ? <LostList title="What happens next" lost={after.lost} /> : <Hint>Nothing runs on it now.</Hint>}
    {after.same ? null : <AutomationsNote read={read} nameOf={desk.nameOf} />}
  </>;
}

/** The accounts of a profile, and connecting more; what it connects goes on the profile's list by itself. */
export function useTeamConnections(desk: Desk, open: OpenProfile): Connections {
  const { stored, read, profile } = open;
  const store = useMemo(() => teamAccounts(stored.id), [stored.id]), refreshNeeds = useRefreshNeedsYou();
  return useConnections({
    store, catalog: profile.catalog, accounts: read.accounts, whose: 'team', where: stored.name, said: desk.said, failed: desk.failed,
    losing: (account) => <LosingAccount desk={desk} open={open} account={account} />,
    others: (provider) => desk.team.profiles.filter(({ id }) => id !== stored.id && desk.reads.reads.get(id)?.accounts.some((account) => account.provider === provider)).map(({ name }) => name),
    // Needs you says whose work waits for a connection.
    changed: async () => { void refreshNeeds(); await Promise.all([desk.reads.refresh(stored.id), desk.inference.refresh()]); },
  });
}
/** Whether a provider is a model server of the team's own: all it has is what the profile defined. */
export function ownServer(open: OpenProfile, id: string): boolean {
  const config = serverOf(open.stored, id), defined = Array.isArray(config?.models) ? config.models : [];
  return config !== null && open.profile.catalog.provider(id).models.every((model) => defined.some((entry: unknown) => entry !== null && typeof entry === 'object' && 'id' in entry && entry.id === model.id));
}

/** Whose connections pay in a profile, and the choice between people's own first and the team's only. A profile from
 * before there was one may let only some kinds of people's own pay; it keeps them until somebody chooses. */
export function WhoPays({ desk, open }: { desk: Desk; open: OpenProfile }) {
  const { profile, stored } = open, now = profile.own === null ? 'own' : profile.own.length ? 'some' : 'team';
  return <Rows label="Who pays"><Row title="People’s own connections" description={paysText(profile)}>
    <Choose className="w-64 max-md:w-full" label="People’s own connections" value={now} choices={[{ id: 'own', label: 'Used first' }, ...(now === 'some' ? [{ id: 'some', label: 'Only some are used' }] : []), { id: 'team', label: 'Not used' }]}
      onChange={(next) => { if (next !== now && next !== 'some') void desk.save(stored.id, next === 'own' ? `People’s own connections are used first in ${stored.name}.` : `Only the team’s connections are used in ${stored.name}.`, withOwnFirst(next === 'own')); }} />
  </Row></Rows>;
}

/** `onFlow` absent: only connecting, without the addresses of servers. */
export function ConnectionRows({ desk, open, connections, automations, onFlow }: { desk: Desk; open: OpenProfile; connections: Connections; automations: readonly RoleAutomation[]; onFlow?(flow: InferenceFlow): void }) {
  const { profile, read, stored } = open, { catalog } = profile;
  const groups = listedProviders(profile), others = read.accounts.filter((account) => !groups.some(({ provider }) => provider.id === account.provider));
  if (!groups.length && !others.length) return <Note>Nothing to connect until a model is allowed.</Note>;
  return <>
    <Rows label="Connections">{[
      ...groups.flatMap(({ provider: { id } }) => {
        const provider = catalog.provider(id), team = read.accounts.filter((account) => account.provider === id), fault = connectionFault(profile, read.accounts, id, automations), server = serverOf(stored, id), address = typeof server?.baseUrl === 'string' ? server.baseUrl : null;
        const edit = { label: ownServer(open, id) ? 'Edit its address and models…' : server ? 'Edit its address…' : 'Use another address…', run: () => onFlow?.({ kind: 'server', profileId: stored.id, provider: id }) };
        const addresses = !onFlow || provider.connect.credits ? [] : [edit, ...(server && !ownServer(open, id) ? [{ label: 'Back to its own address', run: () => void desk.save(stored.id, `Requests go to ${provider.name}’s own address.`, withServer(id, null)).then(() => desk.reads.refresh(stored.id)) }] : [])];
        const note = address ? <span className="font-mono [overflow-wrap:anywhere]">{address}</span> : null;
        if (team.length) return team.map((account, index) => connections.row(account, { note, warn: index === 0 ? fault?.stuck ?? null : null, more: [...(provider.connect.signIn && account.type === 'oauth' ? [{ label: 'Add another…', run: () => connections.connect(id) }] : []), ...addresses] }));
        const can = provider.connect.signIn || provider.connect.apiKey || provider.connect.credits;
        return [<Row key={id} title={provider.name} description={<span className="flex flex-col gap-0.5">
          {fault ? <Warned>{fault.stuck}</Warned> : <span>{provider.connect.credits ? 'Not turned on' : ownPays(profile, id) ? 'People connect their own' : 'Not connected'}</span>}{note}
        </span>}>
          {can ? <Button variant={fault ? 'primary' : 'tertiary'} size="compact" aria-label={`${provider.connect.credits ? 'Turn on' : 'Connect'} ${provider.name} for the team…`} onClick={() => connections.connect(id)}>{provider.connect.credits ? 'Turn on…' : 'Connect for the team…'}</Button> : null}
          {addresses.length ? <MoreMenu label={`More for ${provider.name}`} actions={addresses} /> : null}
        </Row>];
      }),
      ...others.map((account) => connections.row(account, { offList: true })),
    ]}</Rows>
    {connections.usageLine}
  </>;
}
