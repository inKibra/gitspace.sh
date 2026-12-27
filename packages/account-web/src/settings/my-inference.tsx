// You › Inference: the viewer's own connections, a row for each provider their projects' profiles list, and the models they
// use for each role, everywhere or in the project picked at the top. Only they see their accounts, Owners included. A
// bot's Inference page has the same connections over `botRpcClient`, with API keys only: a bot signs in to no subscription.
import { SAME_AS_PROJECT, roleLabel, type PersonModel, type TeamInference } from '@gitspace/protocol/inference-profiles';
import { whyAccount } from '@gitspace/protocol/teams';
import { Button } from '@gitspace/ui';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { EmptyState } from '../GitSpaceShell.js';
import { useRefreshNeedsYou } from '../inbox/data.js';
import { useInference } from '../InferenceContext.js';
import { rpcClient } from '../rpc-client.js';
import type { SettingsPageProps } from './props.js';
import { useViewer } from '../SynchronizationProvider.js';
import { SettingsCanvas, useChangeLine, useSettingsProject, type SettingsHeading } from './frame.js';
import { ownAccounts, useProfileReads, type ProfileRead } from './inference-accounts.js';
import { useConnections } from './inference-connect.js';
import { usePersonModels } from './inference-desk.js';
import { LostList, ModelSelect, ModelText, Warned } from './inference-kit.js';
import {
  accountState, accountsIn, allowedModels, allows, catalogOf, connectedBy, credentialName, held, listed, listedProviders, ownPays, places, profileOfProject, providerOf, roleIds, tries, triesFor, untilText,
  type Account, type Connected, type Held, type Lost,
} from '@gitspace/protocol/inference-model';
import { useNeedAction } from './needs.js';
import { Callout, FlowError, Hint, Note, refusalOf, Row, Rows, Section } from './team-kit.js';

/** A project as this page works with it: its profile, and what the team connected there. */
interface MyProject { id: string; name: string; profileId: string; profile: Held; accounts: readonly Account[]; team: Connected }

/** The projects whose profiles are read. */
function myProjects(team: TeamInference, reads: ReadonlyMap<string, ProfileRead>, projects: readonly { id: string; name: string }[]): MyProject[] {
  return projects.flatMap(({ id, name }) => {
    const stored = profileOfProject(team, id), read = stored && reads.get(stored.id);
    return stored && read ? [{ id, name, profileId: stored.id, profile: held(stored.name, stored, read.catalog), accounts: read.accounts, team: connectedBy(read.accounts) }] : [];
  });
}

/** Where people's own accounts of a provider pay nothing, among the projects `at` that list it. */
function notYours(provider: string, at: readonly MyProject[], whose: 'your' | 'its'): string {
  const without = at.filter(({ profile }) => !ownPays(profile, provider));
  return !without.length ? '' : without.length === at.length ? ` · ${whose} own isn’t used` : ` · ${whose} own isn’t used in ${places(without.map(({ name }) => name))}`;
}
/** Who connected a provider for the projects `at`, among `of` shown: the team, in which, or nobody. */
function teamSays(provider: string, credits: boolean, at: readonly MyProject[], of: number): string {
  const has = at.filter(({ team }) => team(provider)), broken = at.flatMap(({ accounts }) => accounts).find((account) => account.provider === provider && accountState(account).kind !== 'ok');
  const state = broken && accountState(broken);
  const said = has.length === at.length ? credits ? 'The team turned it on' : 'The team connected it'
    : has.length ? `The team connected it in ${places(has.map(({ name }) => name))}`
    : state?.kind === 'refused' ? broken?.type === 'oauth' ? 'The team is signed out of it' : 'The team’s key was refused'
    : state?.kind === 'paused' ? `The team’s is out until ${untilText(state.until)}` : state?.kind === 'off' ? 'The team’s is turned off'
    : credits ? 'The team hasn’t turned it on' : 'The team hasn’t connected it';
  return `${said}${at.length < of ? ` · only in ${places(at.map(({ name }) => name))}` : ''}`;
}

/** What runs instead once one of the person's own accounts is off or gone, role by role and project by project. */
function afterOwn(projects: readonly MyProject[], choices: readonly PersonModel[], accounts: readonly Account[], account: Account): Lost[] {
  const now = connectedBy(accounts), left = connectedBy(accounts, account.id);
  return projects.flatMap(({ id, name, profile, team }) => roleIds(profile).filter((role) => role === 'default' || profile.roles[role] !== undefined).flatMap((role): Lost[] => {
    const uses = (own: Connected) => (model: string) => own(providerOf(model)) && ownPays(profile, providerOf(model)) || team(providerOf(model));
    const all = triesFor(profile, choices, id, role), first = all.find(uses(now));
    if (first === undefined || providerOf(first) !== account.provider || !ownPays(profile, account.provider, account.type)) return [];
    const next = all.find(uses(left));
    return [{ who: `${roleLabel(role)} in ${name}`, then: next === undefined ? 'stops' : next === first ? 'uses the team’s' : `uses ${profile.catalog.full(next)}`, stops: next === undefined }];
  }));
}

const uniqueBy = <T,>(values: readonly T[], key: (value: T) => string): T[] => [...new Map(values.map((value) => [key(value), value])).values()];

/** The own connections of whom `client` acts as. `bot`: its name, for a bot's page. */
function OwnConnections({ client, bot, projects, picked, choices, accounts, refresh, said, failed }: {
  client: typeof rpcClient; bot: string | null; projects: readonly MyProject[]; picked: string | null; choices: readonly PersonModel[]; accounts: readonly Account[]; refresh(): Promise<void>; said(text: string, undo?: () => Promise<void>): void; failed(text: string): void;
}) {
  const store = useMemo(() => ownAccounts(client), [client]);
  // Every provider any of the projects lists, by one catalog.
  const catalog = useMemo(() => catalogOf(uniqueBy(projects.flatMap(({ profile }) => profile.catalog.providers), ({ id }) => id)), [projects]);
  const losing = (account: Account): ReactNode => {
    if (accountState(account).kind === 'ok' && connectedBy(accounts, account.id)(account.provider)) return <Hint>{bot === null ? 'Your' : 'Its'} other {credentialName(catalog.provider(account.provider), account.type)} is used instead.</Hint>;
    const lost = accountState(account).kind === 'ok' ? afterOwn(projects, choices, accounts, account) : [];
    return lost.length ? <LostList title="What happens next" lost={lost} /> : <Hint>Nothing runs on it now.</Hint>;
  };
  const connections = useConnections({ store, catalog, accounts, whose: bot === null ? 'you' : 'bot', losing, said, failed, changed: refresh });
  useNeedAction((does) => {
    const [what, id = ''] = [does.slice(0, does.indexOf(':')), does.slice(does.indexOf(':') + 1)];
    if (bot !== null || (what !== 'account' && what !== 'connect')) return false;
    if (what === 'connect') { connections.connect(id); return true; }
    const account = accounts.find((entry) => entry.id === id);
    if (account && accountState(account).kind === 'refused') connections.fix(account);
    return true;
  });
  const shown = picked === null ? projects : projects.filter(({ id }) => id === picked);
  const providers = uniqueBy(shown.flatMap(({ profile }) => listedProviders(profile).map(({ provider }) => provider)), ({ id }) => id).sort((left, right) => catalog.providers.findIndex(({ id }) => id === left.id) - catalog.providers.findIndex(({ id }) => id === right.id));
  // A bot takes keys only: a provider somebody can only sign in to is no use to it.
  const rows = providers.filter(({ id, connect }) => bot === null || connect.apiKey || accounts.some((account) => account.provider === id));
  const spare = accounts.filter((account) => !providers.some(({ id }) => id === account.provider));
  return <>
    <Section title="Connections" description={shown.length > 0 && shown.every(({ profile }) => profile.own?.length === 0) ? `Only the team’s connections are used in ${places(shown.map(({ name }) => name))}. An Owner or Admin can change that in the inference profile.` : bot === null ? 'Your own connection is used first for your work, then the team’s. Automations use only the team’s.' : `${bot}’s own key is used first for work it starts, then the team’s. A bot can’t sign in to a subscription.`}>
      {rows.length ? <Rows label="Connections">{rows.flatMap((provider) => {
        const own = accounts.filter((account) => account.provider === provider.id), credits = provider.connect.credits, at = shown.filter(({ profile }) => listedProviders(profile).some((entry) => entry.provider.id === provider.id)), note = `${teamSays(provider.id, credits, at, shown.length)}${credits ? '' : notYours(provider.id, at, bot === null ? 'your' : 'its')}`;
        if (own.length) return own.map((account, index) => connections.row(account, { note: index === 0 ? note : undefined, more: provider.connect.signIn && bot === null ? [{ label: 'Add another…', run: () => connections.connect(provider.id) }] : [] }));
        return [<Row key={provider.id} title={provider.name} description={note}>{credits || !(provider.connect.apiKey || provider.connect.signIn && bot === null) || !at.some(({ profile }) => ownPays(profile, provider.id)) ? null
          : <Button variant="tertiary" size="compact" aria-label={`Connect ${bot === null ? 'your' : 'its'} own ${provider.name}…`} onClick={() => connections.connect(provider.id)}>Connect…</Button>}</Row>];
      })}</Rows> : <Note>{projects.length ? 'No model is allowed yet.' : bot === null ? 'You’re in no project yet. Your connections show here once you are.' : `${bot} is in no project yet.`}</Note>}
      {connections.usageLine}
    </Section>
    {spare.length ? <Section title={picked === null ? 'Not on any project’s list' : `Not on ${shown[0]?.name ?? 'this project'}’s list`}><Rows label="Other connections">{spare.map((account) => connections.row(account))}</Rows></Section> : null}
    {connections.dialogs}
  </>;
}

/** The viewer's models, role by role: the project's, their own choice, and in one project what runs now. */
function YourModels({ projects, picked, choices, mine, manager, onKeep, said, failed }: {
  projects: readonly MyProject[]; picked: string | null; choices: readonly PersonModel[]; mine: Connected; manager: boolean; onKeep(choices: readonly PersonModel[]): void; said(text: string, undo?: () => Promise<void>): void; failed(text: string): void;
}) {
  const [busy, setBusy] = useState(false);
  const shown = picked === null ? projects : projects.filter(({ id }) => id === picked), one = shown.length === 1 && (picked !== null || projects.length === 1) ? shown[0] : undefined;
  const open = shown.filter(({ profile }) => profile.ownModels), shut = shown.filter(({ profile }) => !profile.ownModels);
  const roles = [...new Set(shown.flatMap(({ profile }) => roleIds(profile)))], models = uniqueBy(open.flatMap(({ profile }) => allowedModels(profile)), ({ id }) => id);
  const catalog = catalogOf(uniqueBy(shown.flatMap(({ profile }) => profile.catalog.providers), ({ id }) => id));
  const can = (provider: string) => mine(provider) && open.some(({ profile }) => ownPays(profile, provider)) || open.some(({ team }) => team(provider));
  const at = (projectId: string | null, role: string) => choices.find((choice) => choice.projectId === projectId && choice.role === role)?.model ?? null;
  const inPlace = one && picked !== null ? ` in ${one.name}` : '';
  const put = async (entries: readonly { role: string; model: string | null }[]): Promise<void> => {
    for (const { role, model } of entries) {
      const kept = await rpcClient.personal.models.set({ projectId: picked, role, model });
      if (kept.status === 'error') throw kept.error;
      onKeep(kept.value.choices);
    }
  };
  const change = async (entries: readonly { role: string; model: string | null }[], text: string) => {
    const back = entries.map(({ role }) => ({ role, model: at(picked, role) }));
    setBusy(true);
    try { await put(entries); said(text, () => put(back)); }
    catch (cause) { failed(refusalOf(cause, 'Choose your model')); }
    finally { setBusy(false); }
  };
  /** What each project uses for a role, the projects that use the same together. */
  const theirs = (role: string): ReactNode => {
    const by = new Map<string, string[]>();
    for (const { name, profile } of shown) {
      if (!roleIds(profile).includes(role)) continue;
      const first = role === 'default' || profile.roles[role] !== undefined ? tries(profile, role)[0] : null;
      const text = role === 'default' && profile.roles.default === undefined ? 'Not chosen' : first === null ? 'Same as Main' : first === undefined ? 'Nothing allowed' : profile.catalog.full(first);
      by.set(text, [...(by.get(text) ?? []), name]);
    }
    return <span className="flex flex-col gap-1">{[...by].map(([text, names]) => <span key={text} className="flex flex-col"><span className="text-foreground">{text}</span>{by.size > 1 ? <span className="text-caption text-muted-foreground">{places(names)}</span> : null}</span>)}</span>;
  };
  const chosen = roles.filter((role) => at(picked, role) !== null);
  const profiles = [...new Set(shown.map(({ profile }) => profile.name))];
  const cell = 'py-3 pr-4 align-top @max-[779px]:grid @max-[779px]:grid-cols-[112px_minmax(0,1fr)] @max-[779px]:gap-2 @max-[779px]:p-0', label = 'hidden text-caption text-muted-foreground @max-[779px]:block';
  const heading = 'py-1.5 pr-4 text-left text-caption font-semibold text-foreground';
  return <Section title={`Your models${inPlace}`} description="For work you start. In the message box you can still pick another for one conversation."
    actions={chosen.length ? <Button variant="ghost" size="compact" disabled={busy} onClick={() => void change(chosen.map((role) => ({ role, model: null })), `You use the project’s models again${inPlace}.`)}>Reset all</Button> : undefined}>
    {open.length ? null : <Callout title="You can’t change these."><span>{listed(profiles)} {profiles.length > 1 ? 'don’t' : 'doesn’t'} let people choose their own. {manager ? 'You can change that in the profile.' : 'Ask an Owner or Admin if you need another.'}</span></Callout>}
    <div className="@container"><table className="w-full table-fixed text-body @max-[779px]:block">
      <colgroup className="@max-[779px]:hidden"><col className="w-[150px]" /><col /><col className="w-[320px]" />{one ? <col className="w-[170px]" /> : null}<col className="w-[76px]" /></colgroup>
      <thead className="@max-[779px]:hidden"><tr><th scope="col" className={heading}>Role</th><th scope="col" className={heading}>{one ? 'The project’s' : 'Each project’s'}</th><th scope="col" className={heading}>Yours</th>{one ? <th scope="col" className={heading}>Runs now</th> : null}<th><span className="sr-only">Reset</span></th></tr></thead>
      <tbody className="@max-[779px]:block">{roles.map((role) => {
        const pick = at(picked, role), has = shown.filter(({ profile }) => roleIds(profile).includes(role)), wide = picked === null ? null : at(null, role), wideOk = wide !== null && wide !== SAME_AS_PROJECT && one !== undefined && allows(one.profile, wide);
        const none = wideOk && wide ? `Everywhere: ${catalog.full(wide)}` : 'Same as the project', now = one ? triesFor(one.profile, choices, one.id, role).find((model) => mine(providerOf(model)) && ownPays(one.profile, providerOf(model)) || one.team(providerOf(model))) : undefined;
        const elsewhere = picked === null && pick !== null ? has.filter(({ id }) => at(id, role) !== null) : [], refused = picked === null && pick !== null ? open.filter(({ id, profile }) => has.some((entry) => entry.id === id) && !elsewhere.some((entry) => entry.id === id) && !allows(profile, pick)) : [];
        return <tr key={role} data-role={role} className="relative border-t border-border @max-[779px]:flex @max-[779px]:flex-col @max-[779px]:gap-2 @max-[779px]:py-3">
          <th scope="row" className="py-3 pr-4 text-left align-top @max-[779px]:p-0 @max-[779px]:pr-20"><span className="font-semibold text-foreground [overflow-wrap:anywhere]">{roleLabel(role)}</span>{has.length < shown.length ? <span className="block text-caption font-normal text-muted-foreground">Only in {places(has.map(({ name }) => name))}</span> : null}</th>
          <td className={cell}><span className={label}>{one ? 'The project’s' : 'Each project’s'}</span>{theirs(role)}</td>
          <td className={cell}><span className={label}>Yours</span><span className="flex min-w-0 flex-col gap-1">
            {has.some(({ profile }) => profile.ownModels) ? <ModelSelect label={`Your model for ${roleLabel(role)}`} disabled={busy} value={pick ?? ''} models={models} catalog={catalog} none={none} can={can} first={[{ value: '', label: none }, ...(wideOk ? [{ value: SAME_AS_PROJECT, label: 'Same as the project' }] : [])]}
              onChange={(value) => void change([{ role, model: value || null }], value && value !== SAME_AS_PROJECT ? `${roleLabel(role)} is ${catalog.full(value)} for you${inPlace}.` : `${roleLabel(role)} is ${value === '' && wideOk ? 'what you chose everywhere' : 'the project’s'} for you again${inPlace}.`)} /> : <span className="text-muted-foreground">Same as the project</span>}
            {elsewhere.length ? <Hint>Not in {places(elsewhere.map(({ name }) => name))}, where you chose another.</Hint> : null}
            {refused.length ? <Hint>Not in {places(refused.map(({ name }) => name))}, which {refused.length > 1 ? 'don’t' : 'doesn’t'} allow it.</Hint> : null}
          </span></td>
          {one ? <td className={cell}><span className={label}>Runs now</span>{now ? <ModelText catalog={catalog} model={now} /> : <Warned>Nothing: not connected</Warned>}</td> : null}
          <td className="py-2 text-right align-top @max-[779px]:absolute @max-[779px]:right-0 @max-[779px]:top-2 @max-[779px]:p-0">{pick !== null ? <Button variant="ghost" size="compact" disabled={busy} aria-label={`Reset ${roleLabel(role)}`} onClick={() => void change([{ role, model: null }], `${roleLabel(role)} is ${wideOk ? 'what you chose everywhere' : 'the project’s'} for you again${inPlace}.`)}>Reset</Button> : null}</td>
        </tr>;
      })}</tbody>
    </table></div>
    {open.length && shut.length ? <Note>Not in {places(shut.map(({ name }) => name))}, where people can’t choose their own.</Note> : null}
  </Section>;
}

/** What each of these reads: the accounts of whom `client` acts as, and the profiles of `projects`. */
export function useOwn(client: typeof rpcClient, projects: readonly { id: string; name: string }[] | null) {
  const inference = useInference(), team = inference?.state ?? null;
  const used = team && projects ? [...new Set(projects.flatMap(({ id }) => profileOfProject(team, id)?.id ?? []))] : [];
  const { reads, error } = useProfileReads(used);
  const [accounts, setAccounts] = useState<readonly Account[] | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try { setAccounts(accountsIn(await ownAccounts(client).list())); setRefusal(null); }
    catch (cause) { setRefusal(refusalOf(cause, 'Read the connections')); }
  }, [client]);
  useEffect(() => { void refresh(); }, [refresh]);
  const known = useMemo(() => team && projects ? myProjects(team, reads, projects) : [], [team, reads, projects]);
  return { projects: known, accounts, refresh, error: inference?.error ?? refusal ?? error, loading: !team || projects === null || accounts === null || used.some((id) => !reads.has(id)) };
}
function Loading({ error, retry }: { error: string | null; retry(): void }) {
  return error ? <div className="flex flex-wrap items-center gap-2"><FlowError>{error}</FlowError><Button variant="ghost" size="compact" onClick={retry}>Try again</Button></div> : <EmptyState title="Loading connections and models…" />;
}

/** You › Inference. */
export function MyInferencePage({ heading, projects }: Pick<SettingsPageProps, 'projects'> & { heading: SettingsHeading }) {
  const { project, picker } = useSettingsProject(projects);
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const own = useOwn(rpcClient, projects), { choices, error, keep } = usePersonModels(rpcClient), viewer = useViewer(), refreshNeeds = useRefreshNeedsYou();
  const refresh = async () => { await own.refresh(); void refreshNeeds(); };
  return <SettingsCanvas {...heading} picker={picker} line={line}>
    {own.loading || own.accounts === null ? <Loading error={own.error} retry={() => void own.refresh()} /> : <div className="flex flex-col gap-9">
      <OwnConnections client={rpcClient} bot={null} projects={own.projects} picked={project} choices={choices} accounts={own.accounts} refresh={refresh} said={said} failed={failed} />
      {error ? <FlowError>{error}</FlowError> : null}
      {own.projects.some(({ id, profile }) => (project === null || id === project) && listedProviders(profile).length) ? <YourModels projects={own.projects} picked={project} choices={choices} mine={connectedBy(own.accounts)} manager={viewer !== null && whyAccount(viewer.accountRole, 'account.inference') === null} onKeep={keep} said={said} failed={failed} /> : null}
    </div>}
  </SettingsCanvas>;
}

/** A bot's Inference page: its own keys. */
export function BotInferencePage({ heading, client, bot }: { heading: SettingsHeading; client: typeof rpcClient; bot: { id: string; name: string } }) {
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const [projects, setProjects] = useState<readonly { id: string; name: string }[] | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void rpcClient.people.get({ principalId: bot.id }).then((read) => {
      if (!live) return;
      if (read.status === 'ok') setProjects(read.value.projects.map(({ projectId, project }) => ({ id: projectId, name: project })));
      else setRefusal(refusalOf(read.error, 'Read its projects'));
    });
    return () => { live = false; };
  }, [bot.id]);
  const own = useOwn(client, projects);
  return <SettingsCanvas {...heading} line={line}><div data-bot-page="my-inference" className="flex flex-col gap-9">
    {own.loading || own.accounts === null ? <Loading error={refusal ?? own.error} retry={() => void own.refresh()} />
      : <OwnConnections client={client} bot={bot.name} projects={own.projects} picked={null} choices={[]} accounts={own.accounts} refresh={own.refresh} said={said} failed={failed} />}
  </div></SettingsCanvas>;
}
