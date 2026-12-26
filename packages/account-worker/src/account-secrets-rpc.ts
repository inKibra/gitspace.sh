// Who a project's asks wait for, what somebody without a value says and is told, and what uses each secret
// (`secrets.asks.people|waiting|answer`, `secrets.personal.asked|decline`, `secrets.uses`). An ask waits for the active
// people in its project whose roles its rule names; bots have secrets of their own. A reply goes to whoever asked while
// they still manage the project's secrets (`secrets.rules`), else to every Lead there. No call here reads a value.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext } from '@gitspace/protocol';
import { parseEnvironmentBundleJson } from '@gitspace/protocol-environment';
import {
  answerSecretAskContract, askedPersonalSecretsContract, declinePersonalSecretContract, secretAskPeopleContract, secretAsksWaitingContract, secretUsesContract,
  type PersonalSecretAsked, type PersonView, type SecretAskPeople, type SecretAskTold,
} from '@gitspace/protocol/rpc-contract';
import { ruleAdmits } from '@gitspace/protocol/secret-rules';
import { DEFAULT_PROJECT_ROLES, type ProjectAction } from '@gitspace/protocol/teams';
import { accountObject, principalObject } from './account-objects.js';
import { scriptPrincipals } from './account-scripts-rpc.js';
import { needsYouChanged } from './needs-you/reader.js';
import type { ProjectViewer } from './project-authority.js';
import type { SecretAskRecord } from './project-secrets.js';
import { acrossRelease } from './release-worker.js';
import { boundSecrets, type NamedUse } from './secret-uses.js';

/** The team as asks read it: its active people, and each one's role in the projects read. */
interface Team {
  nameOf(principalId: string): string;
  /** Whether `principalId` is a person `ask` waits for or has a value from. */
  asks(ask: SecretAskRecord, principalId: string): boolean;
  askedPeople(ask: SecretAskRecord): readonly PersonView[];
  /** Whether `principalId`'s role allows `action` in `projectId`. */
  may(principalId: string, projectId: string, action: ProjectAction): boolean;
}

/** What the asks of the viewer's projects wait for: what they are asked for themselves (`askedOf`), and who told them
 * they have none (`toldTo`). A fixed number of calls, however many projects. */
export function secretAskReads(env: Env, userId: string, viewer: ProjectViewer) {
  const { principalId } = viewer;
  const index = accountObject(env.USER_PROJECTS, userId);
  const teamOf = async (projectIds: readonly string[]): Promise<Team> => {
    const [people, roles, members] = await Promise.all([accountObject(env.CREDENTIALS, userId).teamPeople(), index.projectRoles(), index.rolesInProjects(projectIds)]);
    const roleIn = (person: PersonView, projectId: string): string | null => person.accountRole === 'owner' ? DEFAULT_PROJECT_ROLES.lead.id : members.find((row) => row.projectId === projectId && row.principalId === person.principalId)?.roleId ?? null;
    const askedPeople = (ask: SecretAskRecord) => people.filter((person) => {
      if (person.kind !== 'person' || person.status !== 'active') return false;
      const projectRole = roleIn(person, ask.projectId);
      return projectRole !== null && ruleAdmits(ask.rule, ask.projectId, { accountRole: person.accountRole, projectRole });
    });
    return {
      nameOf: (id) => { const person = people.find((entry) => entry.principalId === id); return person?.displayName ?? person?.email ?? id; },
      askedPeople, asks: (ask, id) => askedPeople(ask).some((person) => person.principalId === id),
      may: (id, projectId, action) => {
        const person = people.find((entry) => entry.principalId === id && entry.status === 'active');
        const role = person === undefined ? null : roleIn(person, projectId);
        return roles.find((entry) => entry.roleId === role)?.allowed.includes(action) ?? false;
      },
    };
  };
  const askedBy = (team: Team, ask: SecretAskRecord) => team.may(ask.askedBy, ask.projectId, 'secrets.rules') ? { principalId: ask.askedBy, name: team.nameOf(ask.askedBy) } : null;
  const askedOf = (team: Team, ask: SecretAskRecord): PersonalSecretAsked => {
    const reply = ask.replies.find((entry) => entry.principalId === principalId);
    const answer = reply?.answer ?? null;
    return {
      projectId: ask.projectId, name: ask.name, wanted: team.asks(ask, principalId) && answer?.kind !== 'excused', askedBy: askedBy(team, ask),
      told: reply === undefined ? null : { note: reply.note, at: reply.toldAt, answer: answer === null ? null : { text: answer.text, by: team.nameOf(answer.by) } },
    };
  };
  const toldTo = (team: Team, asks: readonly SecretAskRecord[]): SecretAskTold[] => asks.filter((ask) => team.may(principalId, ask.projectId, 'secrets.rules') && (askedBy(team, ask)?.principalId ?? principalId) === principalId)
    .flatMap((ask) => ask.replies.filter((reply) => reply.answer === null && team.asks(ask, reply.principalId)).map((reply): SecretAskTold => ({
      projectId: ask.projectId, name: ask.name, description: ask.description, person: { principalId: reply.principalId, name: team.nameOf(reply.principalId) }, note: reply.note, at: reply.toldAt,
    }))).sort((left, right) => left.at.localeCompare(right.at));
  /** The asks the viewer sees, with the team they are read against; null when there are none. */
  const read = async (): Promise<{ team: Team; asks: SecretAskRecord[] } | null> => {
    const visible = (await index.visibleProjects(viewer, 'active')).map((project) => project.id);
    const asks = await acrossRelease(() => accountObject(env.PROJECT_SECRETS, userId).askRecords(visible));
    return asks.length === 0 ? null : { team: await teamOf([...new Set(asks.map((ask) => ask.projectId))]), asks };
  };
  return { teamOf, askedBy, askedOf, toldTo, read };
}

export function secretPeopleProcedures(env: Env, userId: string, viewer: ProjectViewer) {
  const { principalId } = viewer;
  const server = serverRpc.context<GitSpaceRpcContext>();
  const index = accountObject(env.USER_PROJECTS, userId);
  const secrets = accountObject(env.PROJECT_SECRETS, userId);
  const vault = accountObject(env.CREDENTIALS, userId);
  const { teamOf, askedBy, askedOf, toldTo, read: readAsks } = secretAskReads(env, userId, viewer);
  const peopleOf = (team: Team, ask: SecretAskRecord): SecretAskPeople => ({
    name: ask.name, askedBy: askedBy(team, ask),
    people: team.askedPeople(ask).map((person) => {
      const reply = ask.replies.find((entry) => entry.principalId === person.principalId);
      return {
        principalId: person.principalId, name: team.nameOf(person.principalId), note: reply?.note ?? '', answer: reply?.answer?.text ?? '',
        state: ask.set.includes(person.principalId) ? 'set' : reply === undefined ? 'waiting' : reply.answer === null ? 'told' : reply.answer.kind === 'excused' ? 'excused' : 'answered',
      };
    }),
  });
  const theAsk = async (projectId: string, name: string): Promise<{ team: Team; ask: SecretAskRecord }> => {
    const [team, asks] = await Promise.all([teamOf([projectId]), acrossRelease(() => secrets.askRecords([projectId]))]);
    const ask = asks.find((entry) => entry.name === name);
    if (ask === undefined) throw new Error(`The project doesn’t ask for ${name}`);
    return { team, ask };
  };
  const inProject = async (projectId: string): Promise<void> => {
    const access = await index.projectAccess(viewer, projectId);
    if (access.status === 'refused') throw new Error(access.reason);
  };
  const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

  const people = server.implement(secretAskPeopleContract).handler(async ({ input, errors }) => {
    try {
      await inProject(input.projectId);
      const [team, asks] = await Promise.all([teamOf([input.projectId]), acrossRelease(() => secrets.askRecords([input.projectId]))]);
      return ok(asks.map((ask) => peopleOf(team, ask)));
    } catch (error) { return err(errors.OperationFailed({ operation: 'read who added theirs', message: message(error) })); }
  });
  const waiting = server.implement(secretAsksWaitingContract).handler(async ({ errors }) => {
    try {
      const all = await readAsks();
      return ok(all === null ? [] : toldTo(all.team, all.asks));
    } catch (error) { return err(errors.OperationFailed({ operation: 'read who has no value to add', message: message(error) })); }
  });
  const answer = server.implement(answerSecretAskContract).handler(async ({ input, errors }) => {
    try {
      await inProject(input.projectId);
      await acrossRelease(() => secrets.answerAsk({ ...input, by: principalId }));
      const { team, ask } = await theAsk(input.projectId, input.name);
      await needsYouChanged(env);
      return ok(peopleOf(team, ask));
    } catch (error) { return err(errors.OperationFailed({ operation: 'answer them', message: message(error) })); }
  });
  const asked = server.implement(askedPersonalSecretsContract).handler(async ({ errors }) => {
    try {
      const all = await readAsks();
      return ok(all === null ? [] : all.asks.map((ask) => askedOf(all.team, ask)));
    } catch (error) { return err(errors.OperationFailed({ operation: 'read what your projects ask you for', message: message(error) })); }
  });
  const decline = server.implement(declinePersonalSecretContract).handler(async ({ input, errors }) => {
    try {
      await inProject(input.projectId);
      const before = await theAsk(input.projectId, input.name);
      if (!askedOf(before.team, before.ask).wanted) throw new Error(`Nobody asks you for ${input.name}`);
      await acrossRelease(() => secrets.declineAsk({ ...input, owner: principalId }));
      const { team, ask } = await theAsk(input.projectId, input.name);
      await needsYouChanged(env);
      return ok(askedOf(team, ask));
    } catch (error) { return err(errors.OperationFailed({ operation: 'tell who asked', message: message(error) })); }
  });

  /** What names a secret in `projectId` beside its scripts: the caller's and the team's connections on there, webhooks,
   * and, until a revision of its Environment is saved, its repository's setup. */
  const usesIn = async (projectId: string, project: string): Promise<{ grants: ReadonlySet<string>; others: NamedUse[] }> => {
    const authority = accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`);
    const [grants, webhooks, current] = await Promise.all([
      authority.listMcpGrants(), acrossRelease(() => accountObject(env.PROJECT_AUTOMATIONS, `${userId}:${projectId}`).webhookSecrets(projectId)), acrossRelease(() => authority.currentEnvironment()),
    ]);
    const others = webhooks.map(({ id, name, secretName }): NamedUse => ({ view: { kind: 'automation', id, name, projectId, owner: null, ranAt: null }, names: [secretName], projects: [projectId], webhook: true }));
    // The project agent's space has the project's id, and holds what its repository declares.
    const stored = current === null ? await accountObject(env.SPACE_AUTHORITY, `${userId}:${projectId}`).getLifecycleState({ projectId, workspaceId: projectId }) : null;
    if (stored !== null && stored.bundleJson !== null) {
      const names = Object.values(parseEnvironmentBundleJson(stored.bundleJson).profiles).flatMap((profile) => profile.secrets);
      others.push({ view: { kind: 'environment', id: projectId, name: project, projectId, owner: null, ranAt: null }, names, projects: [projectId] });
    }
    return { grants: new Set(grants.filter((grant) => grant.enabled && (grant.projectSpaceEnabled || grant.workspacesEnabled)).map((grant) => grant.connectionId)), others };
  };
  const uses = server.implement(secretUsesContract).handler(async ({ errors }) => {
    try {
      const [listed, team, own, shared] = await Promise.all([
        index.visibleProjects(viewer, 'active'), vault.teamPeople(), principalObject(env.USER_MCP_CONNECTIONS, principalId).list(principalId, 'personal'), accountObject(env.USER_MCP_CONNECTIONS, userId).list(userId, 'team'),
      ]);
      // Only projects whose secrets the caller sees: a Viewer sees none, so hears of no use there.
      const access = await Promise.all(listed.map((project) => index.projectAccess(viewer, project.id)));
      const projects = listed.filter((_, at) => { const role = access[at]; return role?.status === 'member' && role.role.allowed.includes('secrets.view'); });
      const read = await Promise.all(projects.map(async ({ id, name }) => ({ id, ...await usesIn(id, name) })));
      const nameOf = (id: string): string => { const person = team.find((entry) => entry.principalId === id); return person?.displayName ?? person?.email ?? id; };
      const connections = [...own, ...shared].filter((connection) => connection.enabled).map((connection): NamedUse => ({
        view: { kind: 'plugin', id: connection.id, name: connection.label, projectId: null, owner: connection.scope === 'personal' ? { principalId, name: nameOf(principalId) } : null, ranAt: null },
        names: boundSecrets(connection.transport), projects: read.filter(({ grants }) => grants.has(connection.id)).map(({ id }) => id),
      }));
      return ok(await acrossRelease(() => secrets.secretUses({
        projects: projects.map(({ id }) => id), principals: Object.fromEntries(scriptPrincipals(viewer, team).map((id) => [id, nameOf(id)])), others: [...connections, ...read.flatMap(({ others }) => others)],
      })));
    } catch (error) { return err(errors.OperationFailed({ operation: 'read what uses each secret', message: message(error) })); }
  });
  return { asks: { people, waiting, answer }, personal: { asked, decline }, uses };
}
