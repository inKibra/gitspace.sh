// What People & roles reads, and what its list, panels and dialogs share: who is looking and what they may change, and one
// way to make a change (`run`) that says how it went on the page's change line and reads the page again.
import type { DeviceView } from '@gitspace/protocol';
import type { AutomationView } from '@gitspace/protocol/automations-contract';
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import type { ChangedRepository, JoinState, LeftBehind, TeamNews, WaitingRepositoryChange } from '@gitspace/protocol/people-contract';
import type { AllowedDomain, PersonPresence, PersonView, ProjectMember, ProjectRoleView, TeamInvite } from '@gitspace/protocol/rpc-contract';
import { whyAccount, whyChangeMemberRole, whyMembers, whyProject, type AccountRole, type ProjectAction } from '@gitspace/protocol/teams';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useLiveChanges } from '../live-notices.js';
import { rpcClient, stepUpRpcClient } from '../rpc-client.js';
import { useAccountDirectorySnapshot } from '../SynchronizationProvider.js';
import { workspaceStatuses } from '../workspace-statuses.js';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import type { Answer } from './page-parts.js';
import { joined, LEAD, projectRole } from './people-words.js';
import type { SettingsMachineView } from './props.js';
import { firstName, personName, useConfirmedChange, type ConfirmedChange, type InviteProject } from './team-flows.js';
import { refusalOf } from './team-kit.js';

export interface PeopleViewer { principalId: string; accountRole: AccountRole }

/** The page as read. `people` holds everyone, those who left and those invited too. `members`: who is in each project the
 * viewer sees, by its id. What only Owners and Admins read is empty for anyone else, and `join` null. `paused`:
 * automations of the viewer's projects that wait for someone since the person who turned them on left. */
export interface PeopleData {
  people: readonly PersonView[];
  presence: ReadonlyMap<string, PersonPresence>;
  roles: readonly ProjectRoleView[];
  members: ReadonlyMap<string, readonly ProjectMember[]>;
  invites: readonly TeamInvite[];
  domains: readonly AllowedDomain[];
  left: readonly LeftBehind[];
  news: readonly TeamNews[];
  join: JoinState | null;
  /** What waits about the projects' repositories. */
  repositories: { changed: readonly ChangedRepository[]; waiting: readonly WaitingRepositoryChange[] };
  paused: readonly AutomationView[];
}
type Rosters = Pick<PeopleData, 'roles' | 'members' | 'invites' | 'domains' | 'left' | 'news' | 'join' | 'repositories'>;

/** Reads the page for `viewer`. `team`: the team's page, which only Owners and Admins open. `error`: why there is nothing to
 * show; `problems`: what else could not be read; `settled`: all of it was read once. */
export function usePeopleData({ viewer, projects, team }: { viewer: PeopleViewer; projects: readonly InviteProject[]; team: boolean }): { data: PeopleData | null; error: string | null; problems: readonly string[]; round: number; settled: boolean; reload(): void } {
  const [round, setRound] = useState(0);
  const [people, setPeople] = useState<Pick<PeopleData, 'people' | 'presence'> | null>(null);
  const [rosters, setRosters] = useState<Rosters | null>(null);
  const [paused, setPaused] = useState<readonly AutomationView[] | null>(null);
  const [peopleError, setPeopleError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<readonly string[]>([]);
  // Someone opened or closed a tab, or the people changed.
  const changes = useLiveChanges(accountLiveKey('people'));
  // Somebody asked to join with GitHub, or got in.
  const joins = useLiveChanges(team ? accountLiveKey('joins') : null);
  const projectKey = projects.map(({ id }) => id).join('|');
  useEffect(() => {
    let live = true;
    void Promise.all([rpcClient.people.list({}), rpcClient.people.presence({})]).then(([listed, seen]) => {
      if (!live) return;
      if (listed.status === 'error') { setPeopleError(refusalOf(listed.error, 'Read people')); return; }
      setPeopleError(null);
      setPeople({ people: listed.value, presence: new Map(seen.status === 'ok' ? seen.value.map((entry) => [entry.principalId, entry]) : []) });
    });
    return () => { live = false; };
  }, [round, changes, joins]);
  useEffect(() => {
    let live = true;
    const missing: string[] = [];
    const optional = async <T,>(call: Promise<Answer<T>>, what: string, none: T): Promise<T> => {
      const answer = await call;
      if (answer.status === 'ok') return answer.value;
      missing.push(refusalOf(answer.error, what));
      return none;
    };
    void (async () => {
      const [roles, lists, invites, domains, left, news, join, repositories] = await Promise.all([
        rpcClient.projectRoles.list({}),
        Promise.all(projects.map(async ({ id, name }): Promise<[string, readonly ProjectMember[]]> => [id, await optional(rpcClient.projects.members.list({ projectId: id }), `Read who is in ${name}`, [])])),
        team ? optional(rpcClient.invites.list({}), 'Read the invites', []) : [],
        team ? optional(rpcClient.team.domains.list({}), 'Read the allowed email domains', []) : [],
        team ? optional(rpcClient.people.left.list({}), 'Read what people left', []) : [],
        team ? optional(rpcClient.people.news({}), 'Read what is new', []) : [],
        team ? optional<JoinState | null>(rpcClient.team.join.get({}), 'Read who may join with GitHub', null) : null,
        team ? optional(rpcClient.team.repositories.list({}), 'Read what waits about repositories', { changed: [], waiting: [] }) : { changed: [], waiting: [] },
      ]);
      if (!live) return;
      if (roles.status === 'error') { setError(refusalOf(roles.error, 'Read project roles')); return; }
      const members = new Map(lists);
      setError(null);
      setProblems(missing);
      setRosters({ roles: roles.value, members, invites, domains, left, news, join, repositories });
      const enables = projects.filter(({ id, name }) => {
        const mine = members.get(id)?.find(({ principalId }) => principalId === viewer.principalId);
        const role = roles.value.find(({ roleId }) => roleId === mine?.roleId);
        return role !== undefined && whyProject(projectRole(role), name, 'automations.enable') === null;
      });
      const automations = await Promise.all(enables.map(({ id }) => rpcClient.automations.list({ projectId: id })));
      if (live) setPaused(automations.flatMap((answer) => answer.status === 'ok' ? answer.value.automations.filter(({ pausedFor }) => pausedFor !== undefined) : []));
    })();
    return () => { live = false; };
  }, [round, projectKey, team, viewer.principalId, viewer.accountRole, joins]);
  return { data: people && rosters ? { ...people, ...rosters, paused: paused ?? [] } : null, error: peopleError ?? error, problems, round, settled: people !== null && rosters !== null && paused !== null, reload: () => setRound((now) => now + 1) };
}

/** A workspace someone is driving. */
export interface DrivenWorkspace { id: string; name: string; projectId: string }

/** What the parts of the page share. `picked`: the project picked at the top. */
export interface PeopleScene {
  viewer: PeopleViewer;
  /** This browser's device, which signs links. */
  view: DeviceView | undefined;
  projects: readonly InviteProject[];
  picked: string | null;
  data: PeopleData;
  /** Grows when the page reads again, for a part that reads something of its own. */
  round: number;
  machines: readonly SettingsMachineView[];
  reload(): void;
  said(text: string, undo?: () => Promise<void>): void;
  failed(text: string): void;
  /** Whether a change to `key` runs. */
  busy(key: string): boolean;
  /** Makes one change to `key` and says what it did (`done`), with its Undo; answers its refusal, which the page's line
   * says too, or null. */
  run<T>(key: string, operation: string, call: () => Promise<Answer<T>>, done: (value: T) => Told): Promise<string | null>;
  openItem(id: string): void;
  driven(principalId: string): readonly DrivenWorkspace[];
}
/** What a change did, in the page's words. `undo` rejects with its refusal. */
export interface Told { text: string; undo?(): Promise<void> }

/** The rest of the scene over what the page read: its changes and what each person drives. */
export function usePeopleScene(page: Pick<PeopleScene, 'viewer' | 'view' | 'projects' | 'picked' | 'round' | 'machines' | 'reload' | 'said' | 'failed' | 'openItem'>): Omit<PeopleScene, 'data'> {
  const directory = useAccountDirectorySnapshot().value;
  useSyncExternalStore(workspaceStatuses.subscribe, workspaceStatuses.revision, workspaceStatuses.revision);
  const running = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const { failed, said, reload } = page;
  return {
    ...page,
    busy: (key) => pending.has(key),
    run: async (key, operation, call, done) => {
      if (running.current.has(key)) return 'Something else is still running here. Try again when that is done.';
      running.current.add(key);
      setPending(new Set(running.current));
      const answer = await call().finally(() => {
        running.current.delete(key);
        setPending(new Set(running.current));
      });
      if (answer.status === 'error') {
        const refusal = refusalOf(answer.error, operation);
        failed(refusal);
        return refusal;
      }
      const { text, undo } = done(answer.value);
      said(text, undo);
      reload();
      return null;
    },
    driven: (principalId) => (directory?.workspaces ?? []).filter((workspace) => workspace.archivedAt === null && workspaceStatuses.get(workspace.id)?.holders?.includes(principalId)),
  };
}

/** A dialog's change, with the viewer's passkey when `action` names one: `call` makes it through the client it is given,
 * and `done` closes the dialog and says what it did. A refusal shows in the dialog and on the page's line. */
export function useSceneChange<T>(scene: Pick<PeopleScene, 'run'>, { action, operation, call, done }: { action: StepUpAction | null; operation: string; call(client: typeof rpcClient): Promise<Answer<T>>; done(value: T): Told }): ConfirmedChange {
  return useConfirmedChange(action, (proof) => scene.run(operation, operation, () => call(proof ? stepUpRpcClient(proof) : rpcClient), done));
}

// ── Who somebody is, and what the viewer may change ──

export function personOf(scene: PeopleScene, principalId: string): PersonView | undefined {
  return scene.data.people.find((person) => person.principalId === principalId);
}
/** What a sentence calls someone: "you", or their first name. */
export function callOf(scene: PeopleScene, principalId: string): string {
  const person = personOf(scene, principalId);
  return principalId === scene.viewer.principalId ? 'you' : person ? firstName(person) : 'someone';
}
export function projectName(scene: PeopleScene, projectId: string): string {
  return scene.projects.find(({ id }) => id === projectId)?.name ?? projectId;
}
export function roleView(scene: PeopleScene, roleId: string): ProjectRoleView | undefined {
  return scene.data.roles.find((role) => role.roleId === roleId);
}
export function memberIn(scene: PeopleScene, principalId: string, projectId: string): ProjectMember | undefined {
  return scene.data.members.get(projectId)?.find((member) => member.principalId === principalId);
}
export const isManager = (role: AccountRole): boolean => whyAccount(role, 'account.team') === null;
/** The active people of the team, Owners first. */
export function activePeople(scene: PeopleScene): PersonView[] {
  return scene.data.people.filter((person) => person.kind === 'person' && person.status === 'active');
}
/** A project's own Leads; its Owners lead it without being one of them. */
export function leadsOf(scene: PeopleScene, projectId: string): ProjectMember[] {
  return (scene.data.members.get(projectId) ?? []).filter((member) => member.roleId === LEAD && member.joinedVia !== 'owner');
}
/** Whether someone is the only Lead a project has. */
export function leadsAlone(scene: PeopleScene, principalId: string, projectId: string): boolean {
  const leads = leadsOf(scene, projectId);
  return leads.length === 1 && leads[0]?.principalId === principalId;
}
/** Why the viewer can't do `action` in a project; null when they can. */
export function whyInProject(scene: PeopleScene, projectId: string, action: ProjectAction): string | null {
  const role = roleView(scene, memberIn(scene, scene.viewer.principalId, projectId)?.roleId ?? '');
  return whyProject(role ? projectRole(role) : null, projectName(scene, projectId), action);
}
/** Whether the viewer changes who is in a project: its Leads, and Owners and Admins who are in it. */
export function managesMembers(scene: PeopleScene, projectId: string): boolean {
  const role = roleView(scene, memberIn(scene, scene.viewer.principalId, projectId)?.roleId ?? '');
  return whyMembers({ accountRole: scene.viewer.accountRole, projectRole: role ? projectRole(role) : null }, projectName(scene, projectId)) === null;
}
/** Whether the viewer changes someone's role in a project: never their own, an Owner's, or one above them. */
export function changesRole(scene: PeopleScene, person: PersonView, projectId: string): boolean {
  return person.principalId !== scene.viewer.principalId && person.status === 'active' && person.accountRole !== 'owner' && managesMembers(scene, projectId)
    && whyChangeMemberRole({ actor: scene.viewer.accountRole, target: person.accountRole, targetName: personName(person) }) === null;
}
function namesToAsk(scene: PeopleScene, ids: readonly string[], none: string): string {
  return joined([...new Set(ids)].filter((id) => id !== scene.viewer.principalId).map((id) => callOf(scene, id)), 'or') || none;
}
const ownersOf = (scene: PeopleScene): string[] => activePeople(scene).filter(({ accountRole }) => accountRole === 'owner').map(({ principalId }) => principalId);
/** The Owners, by name, "you" among them. */
export function ownersText(scene: PeopleScene): string {
  return joined(ownersOf(scene).map((id) => callOf(scene, id)), 'or') || 'an Owner';
}
/** Whom to ask what only an Owner does, what the team pages do, and what a project's Leads do. */
export const askOwner = (scene: PeopleScene): string => namesToAsk(scene, ownersOf(scene), 'another Owner');
export const askTeam = (scene: PeopleScene): string => namesToAsk(scene, activePeople(scene).filter(({ accountRole }) => isManager(accountRole)).map(({ principalId }) => principalId), 'another Owner');
export const askLead = (scene: PeopleScene, projectId: string): string => namesToAsk(scene, [...leadsOf(scene, projectId).map(({ principalId }) => principalId), ...ownersOf(scene)], 'another Lead');
