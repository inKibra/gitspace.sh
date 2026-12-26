// What Secrets & values reads: the team's secrets and values, those of each project whose secrets the viewer sees, what
// their projects ask people for, who still owes one, what uses each secret, and what the viewer is asked for. No call
// here returns a secret's value. It reads again after each change, and when somebody answers or says they have none.
import type { InputOf } from 'result-rpc';
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import type {
  listProjectRolesContract, ListedAccountSecret, ListedProjectSecret, PersonalSecret, PersonalSecretAsked, SecretAsk, SecretAskPeople, SecretAskTold, SecretUses, SecretUseView,
} from '@gitspace/protocol/rpc-contract';
import { SecretRuleSchema, type SecretRule } from '@gitspace/protocol/secret-rules';
import { whyAccount, type AccountRole, type ProjectAction } from '@gitspace/protocol/teams';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLiveChanges } from '../live-notices.js';
import { rpcClient } from '../rpc-client.js';
import { useAccountDirectorySnapshot, useViewer } from '../SynchronizationProvider.js';
import type { ListItem } from './list.js';
import { placeOf, type Place } from './on-in.js';
import type { NamedRole } from './secret-rules.js';
import { refusalOf } from './team-kit.js';

export interface NamedProject { id: string; name: string }
/** What the viewer may do here. An Owner leads every project. */
export interface SecretAccess {
  viewerId: string;
  accountRole: AccountRole;
  /** They manage the team's secrets: Owners and Admins, who also see the Team pages. */
  team: boolean;
  /** Their role in a project; null outside it, and until the directory says. */
  roleIn(projectId: string): string | null;
  may(projectId: string, action: ProjectAction): boolean;
}
/** Null until the viewer is known. */
export function useSecretAccess(): SecretAccess | null {
  const viewer = useViewer();
  const projects = useAccountDirectorySnapshot().value?.projects;
  if (viewer === null) return null;
  const { principalId, accountRole } = viewer;
  const owner = accountRole === 'owner';
  return {
    viewerId: principalId, accountRole, team: whyAccount(accountRole, 'account.credentials') === null,
    roleIn: (id) => owner ? 'lead' : projects?.find((project) => project.id === id)?.viewerRole?.id ?? null,
    may: (id, action) => owner || (projects?.find((project) => project.id === id)?.viewerRole?.allowed.includes(action) ?? false),
  };
}

interface ItemBase extends ListItem { projectId: string | null }
/** A stored secret: the team's (`projectId` null), on in the projects `on` names, or a project's. */
export interface SecretItem extends ItemBase { kind: 'secret'; rule: SecretRule; on: ReadonlyMap<string, Place>; revision: number; updatedAt: string; uses: readonly SecretUseView[] | null }
/** A plain value anyone in its projects can read. */
export interface ValueItem extends ItemBase { kind: 'value'; value: string }
/** Something a project asks each person for. */
export interface AskItem extends ItemBase { kind: 'ask'; projectId: string; rule: SecretRule; description: string; filled: number; who: SecretAskPeople | null; uses: readonly SecretUseView[] | null }
export type Item = SecretItem | ValueItem | AskItem;
/** A row's id, which its panel's address names. A name has no colon. */
export function itemId(kind: Item['kind'], projectId: string | null, name: string): string {
  return projectId === null ? `${kind}:${name}` : `${kind}:${projectId}:${name}`;
}

/** What uses the item; null while that isn't known. */
export function usesOf(uses: readonly SecretUses[] | null, kind: 'secret' | 'ask', projectId: string | null, name: string): readonly SecretUseView[] | null {
  const scope = kind === 'ask' ? 'ask' : projectId === null ? 'team' : 'project';
  return uses === null ? null : uses.find((entry) => entry.scope === scope && entry.projectId === projectId && entry.name === name)?.uses ?? [];
}

type Answer<T> = Promise<{ status: 'ok'; value: T } | { status: 'error'; error: Error }>;
/** A call's value, or its refusal thrown. */
export async function answered<T>(call: Answer<T>): Promise<T> {
  const answer = await call;
  if (answer.status === 'error') throw answer.error;
  return answer.value;
}

interface Values { team: Readonly<Record<string, string>>; projects: Readonly<Record<string, Readonly<Record<string, string>>>> }
interface Read {
  roles: readonly NamedRole[];
  team: readonly ListedAccountSecret[];
  projects: readonly ListedProjectSecret[];
  values: Values;
  asks: readonly SecretAsk[];
  people: Readonly<Record<string, readonly SecretAskPeople[]>>;
  uses: readonly SecretUses[] | null;
  mine: readonly PersonalSecret[];
  asked: readonly PersonalSecretAsked[];
  told: readonly SecretAskTold[];
}
const NOTHING: Read = { roles: [], team: [], projects: [], values: { team: {}, projects: {} }, asks: [], people: {}, uses: null, mine: [], asked: [], told: [] };

/** `shared`: read the team's and the projects'; `own`: what the viewer is asked for. A part that can't be read keeps what
 * was read before, and says so in `failures`. */
async function readAll(before: Read, projects: readonly NamedProject[], access: SecretAccess, { shared, own }: { shared: boolean; own: boolean }): Promise<{ read: Read; failures: string[] }> {
  const failures: string[] = [];
  const part = async <T,>(what: string, wanted: boolean, call: () => Promise<T>, old: T): Promise<T> => {
    if (!wanted) return old;
    try { return await call(); }
    catch (error) { failures.push(refusalOf(error, `Read ${what}`)); return old; }
  };
  const seen = projects.filter(({ id }) => access.may(id, 'secrets.view')), led = projects.filter(({ id }) => access.may(id, 'secrets.rules'));
  const [roles, team, listed, values, asks, people, uses, mine, asked, told] = await Promise.all([
    part<readonly NamedRole[]>('the project roles', true, () => answered<InputOf<typeof listProjectRolesContract['_def']['output']>>(rpcClient.projectRoles.list({})), before.roles),
    part('the team’s secrets', shared, () => answered(rpcClient.secrets.account.list({})), before.team),
    part('the projects’ secrets', shared, async () => (await Promise.all(seen.map(({ id }) => answered(rpcClient.secrets.list({ projectId: id }))))).flat(), before.projects),
    part('the values', shared, async (): Promise<Values> => {
      const [global, ...own] = await Promise.all([answered(rpcClient.configuration.values.get({})), ...projects.map(({ id }) => answered(rpcClient.configuration.values.get({ projectId: id })))]);
      return { team: global.global, projects: Object.fromEntries(projects.map(({ id }, at) => [id, own[at]?.project ?? {}])) };
    }, before.values),
    part('what projects ask for', shared, async () => (await Promise.all(led.map(({ id }) => answered(rpcClient.secrets.asks.list({ projectId: id }))))).flat(), before.asks),
    part('who added theirs', shared, async () => Object.fromEntries(await Promise.all(led.map(async ({ id }) => [id, await answered(rpcClient.secrets.asks.people({ projectId: id }))] as const))), before.people),
    part('what uses each secret', shared, () => answered(rpcClient.secrets.uses({})), before.uses),
    part('your secrets', own, () => answered(rpcClient.secrets.personal.list({})), before.mine),
    part('what you are asked for', own, () => answered(rpcClient.secrets.personal.asked({})), before.asked),
    part('who has none to add', shared, () => answered(rpcClient.secrets.asks.waiting({})), before.told),
  ]);
  return { read: { roles, team, projects: listed, values, asks, people, uses, mine, asked, told }, failures };
}

function itemsOf(read: Read): Item[] {
  return [
    ...read.team.map((secret): SecretItem => ({
      id: itemId('secret', null, secret.name), name: secret.name, kind: 'secret', projectId: null, rule: SecretRuleSchema.parse(secret.rule.rule), revision: secret.revision, updatedAt: secret.updatedAt,
      on: new Map(secret.grants.map((grant) => [grant.projectId, placeOf(grant)])), uses: usesOf(read.uses, 'secret', null, secret.name),
    })),
    ...read.projects.map((secret): SecretItem => ({
      id: itemId('secret', secret.projectId, secret.name), name: secret.name, kind: 'secret', projectId: secret.projectId, rule: SecretRuleSchema.parse(secret.rule.rule), revision: secret.revision, updatedAt: secret.updatedAt,
      on: new Map([[secret.projectId, 'all']]), uses: usesOf(read.uses, 'secret', secret.projectId, secret.name),
    })),
    ...Object.entries(read.values.team).map(([name, value]): ValueItem => ({ id: itemId('value', null, name), name, kind: 'value', projectId: null, value })),
    ...Object.entries(read.values.projects).flatMap(([projectId, values]) => Object.entries(values).map(([name, value]): ValueItem => ({ id: itemId('value', projectId, name), name, kind: 'value', projectId, value }))),
    ...read.asks.map((ask): AskItem => ({
      id: itemId('ask', ask.projectId, ask.name), name: ask.name, kind: 'ask', projectId: ask.projectId, rule: SecretRuleSchema.parse(ask.rule), description: ask.description, filled: ask.filled,
      who: read.people[ask.projectId]?.find((entry) => entry.name === ask.name) ?? null, uses: usesOf(read.uses, 'ask', ask.projectId, ask.name),
    })),
  ].sort((left, right) => left.name.localeCompare(right.name));
}

export interface SecretsData {
  items: readonly Item[];
  roles: readonly NamedRole[];
  mine: readonly PersonalSecret[];
  asked: readonly PersonalSecretAsked[];
  told: readonly SecretAskTold[];
  loading: boolean;
  failures: readonly string[];
  refresh(): Promise<void>;
}
export function useSecrets(projects: readonly NamedProject[], access: SecretAccess | null, parts: { shared: boolean; own: boolean }): SecretsData {
  const [state, setState] = useState<{ read: Read; failures: readonly string[]; loading: boolean }>({ read: NOTHING, failures: [], loading: true });
  const latest = useRef({ projects, access, parts, read: state.read });
  latest.current = { projects, access, parts, read: state.read };
  const turn = useRef(0);
  const refresh = useCallback(async () => {
    const now = latest.current;
    if (now.access === null) return;
    const mine = ++turn.current;
    const { read, failures } = await readAll(now.read, now.projects, now.access, now.parts);
    // A later read has the later answers.
    if (mine === turn.current) setState({ read, failures, loading: false });
  }, []);
  const changes = useLiveChanges(accountLiveKey('needs-you'));
  // What the viewer may see in each project, which decides what is read.
  const reach = access === null ? null : JSON.stringify([access.viewerId, projects.map(({ id }) => [id, access.may(id, 'secrets.view'), access.may(id, 'secrets.rules')])]);
  useEffect(() => {
    if (reach !== null) void refresh();
    return () => { turn.current += 1; };
  }, [reach, changes, refresh]);
  const { read, failures, loading } = state;
  return { items: itemsOf(read), roles: read.roles, mine: read.mine, asked: read.asked, told: read.told, loading, failures, refresh };
}
