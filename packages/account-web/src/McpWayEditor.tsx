// How an app connected over MCP works with GitSpace, as the connect page and Settings both edit it: through the person's
// personal agent, or straight to the tools, by group and plugin (`mcp-way.ts`); then where, and for how long. The
// permissions that take no passkey follow from what is chosen (`wayCapabilities`). Those that take one are switches of
// their own. What the person's roles refuse stays visible, off, with the reason.
import type { DeviceCapability, DeviceScope } from '@gitspace/protocol/device-grant';
import type { McpConnectionView } from '@gitspace/protocol/mcp-access';
import { MCP_STEP_UP_CAPABILITIES } from '@gitspace/protocol/mcp-authorization';
import type { SliceCeiling } from '@gitspace/protocol/mcp-slice';
import { MCP_REACHES, MCP_TOOL_GROUPS, wayCapabilities, type McpReach, type McpToolGroup, type McpWay } from '@gitspace/protocol/mcp-way';
import { Button, Select, SelectContent, SelectItem, SelectTrigger, Switch } from '@gitspace/ui';
import { Stars01, Tool01 } from '@untitledui/icons';
import { useEffect, useState, type ReactNode } from 'react';
import { CLIENT_CAPABILITIES, sliceCapabilityRefusals } from './client-options.js';
import { rpcClient } from './rpc-client.js';
import { Fold, valueOf } from './settings/page-parts.js';
import { ChipPicker, ChoiceCards, Hint, Row, Rows } from './settings/team-kit.js';

/** A plugin of the person's own, or the team's. `usable`: an app can have it. One that is turned off, runs on a computer
 * or is kept from the personal agent gives an app nothing, so it is not offered. */
export interface McpPlugin { id: string; name: string; own: boolean; usable: boolean }
/** `list` is null until they are read; `failed`: they could not be. */
export interface McpPlugins { list: readonly McpPlugin[] | null; failed: boolean }

/** The plugins the signed-in person can give an app, read once `wanted`. */
export function useMcpPlugins(wanted: boolean): McpPlugins {
  const [plugins, setPlugins] = useState<McpPlugins>({ list: null, failed: false });
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void Promise.all([valueOf(rpcClient.mcp.connections.list({})), valueOf(rpcClient.mcp.assistant.get({}))]).then(([connections, { kept }]) => {
      if (!live) return;
      const own = connections.filter(({ scope }) => scope === 'personal');
      // A choice names a plugin by its id alone: of two with one id, the person's own is the one it means.
      const team = connections.filter(({ scope, id }) => scope !== 'personal' && !own.some((mine) => mine.id === id));
      setPlugins({ failed: false, list: [...own, ...team].map(({ id, label, scope, enabled, target, transport }) => ({
        id, name: label, own: scope === 'personal', usable: enabled && target.kind !== 'machine' && transport.type !== 'stdio' && !(scope === 'personal' && kept.includes(id)),
      })) });
    }, () => { if (live) setPlugins({ list: null, failed: true }); });
    return () => { live = false; };
  }, [wanted]);
  return plugins;
}

type Refusals = ReadonlyMap<DeviceCapability, string>;
/** What is chosen, for both ways: switching the way keeps what was chosen for the other. `others`: what it gets of a
 * plugin that `named` leaves out. `strong`: the permissions that take a passkey. `lacks`: what `kind` uses and an existing
 * connection was never allowed, which it gets only when the person says so. */
export interface McpChoice {
  kind: McpWay['kind'];
  changes: boolean;
  plugins: boolean;
  groups: Readonly<Record<McpToolGroup, McpReach>>;
  named: Readonly<Record<string, McpReach>>;
  others: McpReach;
  strong: readonly DeviceCapability[];
  lacks: { kind: McpWay['kind']; capabilities: readonly DeviceCapability[] } | null;
}

/** What can be had of a group. The cloud browser's one tool changes something, so there is nothing of it to only look at. */
const reachesOf = (group: McpToolGroup): readonly McpReach[] => group === 'browser' ? ['off', 'change'] : MCP_REACHES;
const REACH_LABEL: Readonly<Record<McpReach, string>> = { off: 'Off', look: 'Look only', change: 'Look and change' };
/** What is had of a group or a plugin, in words. */
export function reachSaid(reach: McpReach, group: McpToolGroup | null): string {
  return group === 'browser' && reach === 'change' ? 'On' : REACH_LABEL[reach];
}
/** `reach`, where changing is `refused` only looking, and off where there is nothing to look at. */
export function upTo(reach: McpReach, refused: boolean, group: McpToolGroup | null = null): McpReach {
  const most = refused && reach === 'change' ? 'look' : reach;
  return group === null || reachesOf(group).includes(most) ? most : 'off';
}
const allAt = (reach: McpReach): Record<McpToolGroup, McpReach> => ({ work: reach, review: reach, browser: upTo(reach, false, 'browser'), automations: reach, environment: reach, machines: reach, mail: reach, people: reach, settings: reach });
/** What a new connection starts with; `strong`: the permissions with a passkey the app asked for. */
export function startChoice(kind: McpWay['kind'], strong: readonly DeviceCapability[] = []): McpChoice {
  return { kind, changes: true, plugins: true, groups: { ...allAt('change'), people: 'look', settings: 'look' }, named: {}, others: 'change', strong: strong.filter((id) => MCP_STEP_UP_CAPABILITIES[id]), lacks: null };
}
/** What a connection has now. One from before there was a choice has every tool its permissions let, and no plugin. */
export function choiceOf({ way, capabilities }: Pick<McpConnectionView, 'way' | 'capabilities'>): McpChoice {
  const start = startChoice(way?.kind ?? 'tools', capabilities);
  const now: McpChoice = way === null ? { ...start, groups: allAt('change'), others: 'off' }
    : way.kind === 'agent' ? { ...start, changes: capabilities.includes('rpc.write'), plugins: way.plugins }
    : { ...start, groups: { ...allAt('off'), ...way.groups, browser: upTo(way.groups.browser ?? 'off', false, 'browser') }, named: way.plugins, others: 'off' };
  const uses = wayCapabilities(way ?? { kind: 'tools', groups: now.groups, plugins: {} }, now.changes);
  return { ...now, lacks: { kind: now.kind, capabilities: uses.filter((id) => !capabilities.includes(id)) } };
}

/** Why nothing can be changed in a group, and the permission that is refused; null when it can. */
function groupRefusal(group: McpToolGroup, refusals: Refusals): { capability: DeviceCapability; reason: string } | null {
  for (const capability of wayCapabilities({ kind: 'tools', groups: { [group]: 'change' }, plugins: {} }, true)) {
    const reason = refusals.get(capability);
    if (reason !== undefined) return { capability, reason };
  }
  return null;
}

/** What `choice` gives: the way and the permissions, without what `refusals` holds. A plugin that is gone is left out.
 * `plugins`: null for a bot, which has none of a person's. `ready`: it gives something, and is all read. */
export function chosenAccess(choice: McpChoice, refusals: Refusals, plugins: McpPlugins | null): { way: McpWay; granted: DeviceCapability[]; ready: boolean } {
  const reaches = plugins === null ? [] : plugins.list === null ? Object.entries(choice.named)
    : plugins.list.map(({ id, usable }) => [id, choice.named[id] ?? (usable ? choice.others : 'off')] as const);
  const way: McpWay = choice.kind === 'agent' ? { kind: 'agent', plugins: plugins !== null && choice.plugins } : {
    kind: 'tools',
    groups: Object.fromEntries(MCP_TOOL_GROUPS.map(({ id }) => [id, upTo(choice.groups[id], groupRefusal(id, refusals) !== null, id)] as const).filter(([, reach]) => reach !== 'off')),
    plugins: Object.fromEntries(reaches.map(([id, reach]) => [id, upTo(reach, refusals.has('rpc.write'))] as const).filter(([, reach]) => reach !== 'off')),
  };
  const lacks = choice.lacks?.kind === choice.kind ? choice.lacks.capabilities : [];
  const wanted = [...wayCapabilities(way, choice.changes).filter((id) => !lacks.includes(id)), ...choice.strong];
  const granted = CLIENT_CAPABILITIES.map(({ id }) => id).filter((id) => wanted.includes(id) && !refusals.has(id));
  const ready = way.kind === 'agent' ? granted.includes('session.prompt')
    : granted.length > 0 && Object.keys(way.groups).length + Object.keys(way.plugins).length > 0 && (plugins === null || plugins.list !== null || plugins.failed);
  return { way, granted, ready };
}

const CODING_TOOL = /\b(claude code|codex|cursor|vs ?code|visual studio code|copilot|zed|windsurf|cline|roo code|kilo code|open ?code|gemini cli|qwen code|kiro)\b/iu;
/** The way an app works best with, by its name: a coding tool finds its way among many tools. */
export function suitedWay(name: string): McpWay['kind'] { return CODING_TOOL.test(name) ? 'tools' : 'agent'; }

export function joined(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;
}
/** What a connection may do, in one line. */
export function waySaid({ way, capabilities }: Pick<McpConnectionView, 'way' | 'capabilities'>): string {
  if (way === null) return 'Every tool it may use';
  if (way.kind === 'agent') return `Through your personal agent, ${capabilities.includes('rpc.write') ? 'makes changes' : 'only looks things up'}${way.plugins ? ', uses your plugins' : ''}`;
  const groups = MCP_TOOL_GROUPS.filter(({ id }) => upTo(way.groups[id] ?? 'off', false, id) !== 'off').map(({ name }) => name);
  return `Straight to the tools: ${groups.length ? groups.join(', ') : 'only plugins'}`;
}

export function Pick<Id extends string>({ label, value, options, disabled = false, onPick, className = 'w-44' }: { label: string; value: Id; options: readonly { id: Id; label: string }[]; disabled?: boolean; onPick(id: Id): void; className?: string }) {
  return <Select value={value} disabled={disabled} onValueChange={(next) => { const found = options.find(({ id }) => id === next); if (found) onPick(found.id); }}>
    <SelectTrigger aria-label={label} className={`max-w-full ${className}`} />
    <SelectContent>{options.map((option, index) => <SelectItem key={option.id} value={option.id} index={index}>{option.label}</SelectItem>)}</SelectContent>
  </Select>;
}
function Part({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return <section aria-label={title} className="flex flex-col gap-2.5"><div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-body font-semibold text-foreground">{title}</h2>{actions}</div>{children}</section>;
}
function Refused({ capability, children }: { capability: DeviceCapability; children: ReactNode }) {
  return <p className="text-caption text-muted-foreground [text-wrap:pretty]" data-capability-refusal={capability}>{children}</p>;
}
/** A switch's row. Not a component: a card group draws its lines between its direct children. */
function toggle({ id, title, about, on, refusal = null, onToggle }: { id: DeviceCapability | 'plugins'; title: string; about: string; on: boolean; refusal?: string | null; onToggle(): void }) {
  return <Row key={id} title={title} description={refusal === null ? about : undefined} extra={refusal !== null && id !== 'plugins' ? <Refused capability={id}>{refusal}</Refused> : null}>
    <Switch label={title} className="max-md:-ml-2.5 md:-mr-2.5 [&>span:last-child]:sr-only" data-capability={id} checked={on && refusal === null} disabled={refusal !== null} onToggle={onToggle} />
  </Row>;
}

/** `group`: null for a plugin. */
interface ToolRow { id: string; group: McpToolGroup | null; name: string; about: string; reach: McpReach; refused: boolean; refusal: { capability: DeviceCapability; reason: string } | null }
function ToolRows({ label, rows, onPick }: { label: string; rows: readonly ToolRow[]; onPick(id: string, reach: McpReach): void }) {
  return <Rows label={label}>{rows.map(({ id, group, name, about, reach, refused, refusal }, index) => <Row key={id} index={index} title={<span className={reach === 'off' ? 'text-muted-foreground' : undefined}>{name}</span>} description={about}
    extra={refusal ? <Refused capability={refusal.capability}>{refusal.reason}</Refused> : null}>
    <Pick label={name} value={reach} options={(group === null ? MCP_REACHES : reachesOf(group)).filter((option) => !refused || option !== 'change').map((option) => ({ id: option, label: reachSaid(option, group) }))} onPick={(next) => onPick(id, next)} />
  </Row>)}</Rows>;
}

/** The person's plugins by name, as the switch that gives them all says it. */
function pluginsSaid({ list }: McpPlugins): string {
  if (list === null) return 'Those you connected, with your logins, and the team’s.';
  const usable = list.filter((plugin) => plugin.usable), own = usable.filter((plugin) => plugin.own).map(({ name }) => name), team = usable.filter((plugin) => !plugin.own).map(({ name }) => name);
  const short = (names: readonly string[]) => joined(names.length > 5 ? [...names.slice(0, 4), `${names.length - 4} more`] : names);
  if (!usable.length) return 'You have none yet. It can use the ones you add later.';
  return `${own.length ? `${short(own)}, with your logins` : ''}${own.length && team.length ? '. ' : ''}${team.length ? `The team’s ${short(team)}` : ''}.`;
}

/** Which way, and what of it. `app`: its name, empty while it has none. `suited`: the way it works best with, said on its
 * card; null for a client with a token, which could be anything. `bot`: the bot it acts as, which has a personal agent of
 * its own and no plugins of a person. */
export function McpWayEditor({ app, suited, bot = null, choice, change, refusals, plugins }: {
  app: string; suited: McpWay['kind'] | null; bot?: string | null; choice: McpChoice; change(next: Partial<McpChoice>): void; refusals: Refusals; plugins: McpPlugins | null;
}) {
  const best = suited === null ? '' : ` Best for ${app}.`;
  const noWrite = refusals.get('rpc.write') ?? null, noPrompt = refusals.get('session.prompt') ?? null;
  const strong = CLIENT_CAPABILITIES.filter(({ id }) => MCP_STEP_UP_CAPABILITIES[id]);
  const uses = wayCapabilities(chosenAccess(choice, refusals, plugins).way, choice.changes);
  const lacking = choice.lacks?.kind === choice.kind ? choice.lacks.capabilities.filter((id) => uses.includes(id) && !refusals.has(id)) : [];
  const setAll = (reach: McpReach) => change({ groups: allAt(reach), named: {}, others: reach });
  const usable = plugins?.list?.filter((plugin) => plugin.usable) ?? [];
  return <>
    <Part title={`How does ${app || 'it'} work with GitSpace?`}>
      <ChoiceCards label="How it works with GitSpace" value={choice.kind} onChange={(kind) => change({ kind: kind === 'tools' ? 'tools' : 'agent' })} choices={[
        { id: 'agent', icon: Stars01, title: bot === null ? 'Through your personal agent' : `Through ${bot}’s personal agent`, disabled: noPrompt,
          detail: `It says what you want, and ${bot === null ? 'the agent you know from Slack and ⌘K' : `an agent that works as ${bot}`} does it. ${app || 'It'} sees 2 tools.${suited === 'agent' ? best : ''}` },
        { id: 'tools', icon: Tool01, title: 'Straight to the tools', detail: `It picks and calls each tool itself. For apps that can search through many tools.${suited === 'tools' ? best : ''}` },
      ]} />
      {choice.kind === 'agent' && noPrompt !== null ? <Refused capability="session.prompt">Choose “Straight to the tools”: {noPrompt}.</Refused> : null}
    </Part>
    <Part title={choice.kind === 'agent' ? 'What may it do?' : 'Which tools does it get?'} actions={choice.kind === 'agent' ? null : <div className="-mr-2 flex flex-wrap items-center gap-1">
      <Button type="button" variant="ghost" size="compact" onClick={() => setAll('off')}>All off</Button><Button type="button" variant="ghost" size="compact" onClick={() => setAll('look')}>Look only</Button>
      {noWrite === null ? <Button type="button" variant="ghost" size="compact" onClick={() => setAll('change')}>Everything</Button> : null}
    </div>}>
      {choice.kind === 'agent' ? <Rows>
        {toggle({ id: 'rpc.write', title: 'Make changes', about: 'Start workspaces, message agents, make issues. Off: it only looks things up and answers.', on: choice.changes, refusal: noWrite, onToggle: () => change({ changes: !choice.changes }) })}
        {plugins ? toggle({ id: 'plugins', title: 'Use your plugins', about: pluginsSaid(plugins), on: choice.plugins, onToggle: () => change({ plugins: !choice.plugins }) }) : null}
      </Rows> : <>
        {noWrite !== null ? <Refused capability="rpc.write">It can only look: {noWrite}.</Refused> : null}
        <ToolRows label="Tools" rows={MCP_TOOL_GROUPS.map(({ id, name, about }) => {
          const refusal = groupRefusal(id, refusals);
          return { id, group: id, name, about, reach: upTo(choice.groups[id], refusal !== null, id), refused: refusal !== null, refusal: noWrite === null ? refusal : null };
        })} onPick={(id, reach) => change({ groups: { ...choice.groups, [id]: reach } })} />
        {plugins && (usable.length || plugins.list === null) ? <>
          <h3 className="mt-2 text-caption font-medium text-muted-foreground">Your plugins</h3>
          {plugins.failed ? <Hint>Your plugins can’t be read right now, so you can’t choose them here. You can later, in Settings › MCP clients.</Hint> : plugins.list === null ? <Hint>Loading your plugins…</Hint>
            : <ToolRows label="Your plugins" rows={usable.map(({ id, name, own }) => ({ id, group: null, name, about: own ? 'Your own connection.' : 'The team’s connection.', reach: upTo(choice.named[id] ?? choice.others, noWrite !== null), refused: noWrite !== null, refusal: null }))}
              onPick={(id, reach) => change({ named: { ...choice.named, [id]: reach } })} />}
        </> : null}
      </>}
      {lacking.length ? <div role="note" className="flex flex-wrap items-center justify-between gap-2" data-lacking=""><Hint>Not allowed so far: {joined(CLIENT_CAPABILITIES.filter(({ id }) => lacking.includes(id)).map(({ label }) => label))}. That stays so.</Hint>
        <Button type="button" variant="tertiary" size="compact" onClick={() => change({ lacks: null })}>Allow it too</Button></div> : null}
      <Fold label="More, each with your passkey" open={choice.strong.some((id) => !refusals.has(id))}><Rows label="With your passkey">{strong.map(({ id, label, description }) => toggle({
        id, title: label, about: `${description} Needs your passkey.`, on: choice.strong.includes(id), refusal: refusals.get(id) ?? null,
        onToggle: () => change({ strong: choice.strong.includes(id) ? choice.strong.filter((held) => held !== id) : [...choice.strong, id] }),
      }))}</Rows></Fold>
    </Part>
  </>;
}

/** Where a connection reaches, and the id of the lifetime chosen. */
export interface McpWhere { everywhere: boolean; projects: ReadonlySet<string>; until: string }
/** Why permissions can't be given over `where`. Without a ceiling (a server that sends none) nothing is refused here. */
export function whereRefusals(ceiling: SliceCeiling | null, { everywhere, projects }: McpWhere): Refusals {
  return ceiling ? sliceCapabilityRefusals(ceiling, everywhere ? null : [...projects]) : new Map();
}
export function scopeFor(everywhere: boolean, projectIds: readonly string[]): DeviceScope {
  const [only] = projectIds;
  return everywhere ? { kind: 'user' } : only !== undefined && projectIds.length === 1 ? { kind: 'project', projectId: only } : { kind: 'projects', projectIds: [...projectIds] };
}

/** Where, and how long. `projects`: null while they load. `actor`: a first row that chooses who the app acts as. `more`:
 * what else can be chosen beside the projects. */
export function McpWhereEditor({ where, change, projects, ceiling, lifetimes, actor, more, none }: {
  where: McpWhere; change(next: Partial<McpWhere>): void; projects: ReadonlyArray<{ id: string; name: string }> | null; ceiling: SliceCeiling | null;
  lifetimes: ReadonlyArray<{ value: string; label: string }>; actor?: ReactNode; more?: ReactNode; /** Said when there is no project to choose. */ none: string;
}) {
  const options = ceiling ? ceiling.projects.map(({ id, name, roleName }) => ({ id, label: `${name}, as ${roleName}` })) : projects?.map(({ id, name }) => ({ id, label: name })) ?? null;
  const refused = ceiling?.wholeAccount ?? null;
  return <Part title="Where, and how long?">
    <Rows>
      {actor}
      <Row title="Projects" extra={<>
        {refused !== null ? <p className="text-caption text-muted-foreground [text-wrap:pretty]" data-whole-account-refusal>{refused}</p> : null}
        {where.everywhere ? null : <div className="mt-2 flex flex-col gap-3">
          {options === null ? <p role="status" className="text-caption text-muted-foreground">Loading projects…</p> : options.length ? <ChipPicker label="Projects to allow" options={options} picked={where.projects} onChange={(picked) => change({ projects: picked })} /> : <Hint>{none}</Hint>}
          {more}
        </div>}
      </>}>
        {refused === null ? <Pick label="Projects" value={where.everywhere ? 'all' : 'some'} options={[{ id: 'all', label: 'The whole team' }, { id: 'some', label: 'Only some' }]} onPick={(id) => change({ everywhere: id === 'all' })} className="w-48" /> : null}
      </Row>
      <Row title="It stops after"><Pick label="It stops after" value={where.until} options={lifetimes.map(({ value, label }) => ({ id: value, label }))} onPick={(until) => change({ until })} className="w-48" /></Row>
    </Rows>
    <Hint>It can never do more than {ceiling?.holder ?? 'you'} can in a project.</Hint>
  </Part>;
}
