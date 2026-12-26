import { projectRepositories, type DeviceBinding } from '@gitspace/protocol';
import { githubRepositoryOf } from '@gitspace/protocol/github';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { githubProjectRole, JoinAnswerSchema, type JoinAnswer, type JoinOrganization, type JoinPreview, type JoinRefusal, type JoinStart, type JoinState, type RepositoryUse } from '@gitspace/protocol/people-contract';
import { z } from 'zod';
import { accountObject, principalObject } from './account-objects.js';
import type { TeamActor } from './application.js';
import { base64url } from './github-api.js';
import { isMember, memberNames, organizationMembers, personNumbered, repositoryUse, repositoryUses, type GitHubPerson, type GitHubRead } from './github-access.js';
import type { GitHubIdentity, Joiner, JoinRule, NewsProject } from './github-joiners.js';
import { leaveProject, leaveTeam } from './leaving.js';
import { acrossRelease } from './release-worker.js';

/**
 * Joining with GitHub, the GitHub App object's half (docs/TEAMS-DESIGN.md, "Joining with GitHub"): somebody's visit from
 * the joining page to GitHub and back, what GitHub lets them do, and keeping people who joined in step with it. The vault
 * keeps who may join and who did (`github-joiners.ts`).
 *
 * An event from GitHub only says when to look; what is done follows from what GitHub answers then. Everyone who joined is
 * looked at again when GitHub says something about their organization changed, when they sign in, and a day after the last
 * time (`github_join_checks`, whose deadline the object's alarm keeps while anyone is in who joined). When GitHub does not
 * answer, nobody new gets in, nobody who is in loses anything, and the look is repeated, later each time.
 */
export const GITHUB_JOINING_TABLES = `
  CREATE TABLE IF NOT EXISTS github_join_visits (
    state TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, device_key TEXT NOT NULL, invite_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
    identity_json TEXT, cancelled INTEGER NOT NULL DEFAULT 0, admitted_json TEXT
  );
  CREATE TABLE IF NOT EXISTS github_join_checks (organization_id INTEGER PRIMARY KEY, due_at INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0);
`;

const VISIT_MS = 10 * 60_000;
const VISITS_PER_MINUTE = 10;
const DAY_MS = 24 * 60 * 60_000;
/** The first repeat after GitHub did not answer; each later one waits twice as long, up to a day. */
const RETRY_MS = 5 * 60_000;
/** GitHub reports one change in several events: they are looked at together. */
const EVENTS_SETTLE_MS = 5_000;
/** Signing in waits this long for GitHub, then goes on: the person is on the team, and the next look decides. */
const SIGN_IN_WAIT_MS = 8_000;
const PENDING_RETRY_MS = 30_000;
/** What a visit's answer is tied to the browser with. */
export const JOIN_COOKIE = '__Host-gitspace-join';
/** A visit started, with the cookie's value; or why not: joining is off, or this client started too many. */
export type JoinStarted = { status: 'ok'; start: JoinStart; cookie: string } | { status: 'refused'; reason: 'off' | 'busy' };

const IdentitySchema = z.object({ id: z.number().int().positive(), login: z.string().min(1), name: z.string().nullable() });
interface VisitRow extends Record<string, SqlStorageValue> { state: string; device_key: string; invite_id: string; expires_at: number; identity_json: string | null; cancelled: number; admitted_json: string | null }
/** How a visit ended for the browser it admitted, kept until the visit expires: asked again after a lost answer, it is the same. */
const AdmittedSchema = z.object({ deviceId: z.string(), answer: JoinAnswerSchema });

/** An organization the App is installed on, as GitHub describes it now. `members`: it approved the Members permission. */
export interface InstalledOrganization { installationId: number; id: number; login: string; members: boolean }
/** What the App's object lends this module. */
export interface GitHubJoiningHost {
  env: Env;
  sql: SqlStorage;
  /** The organizations with a kept installation, as last recorded. */
  organizations(): Promise<InstalledOrganization[]>;
  /** One installation read from GitHub now; null when it is gone. A renamed organization is recorded. */
  refresh(installationId: number): Promise<InstalledOrganization | null>;
  /** Reads with an installation's own token; `members`: with its Members permission. */
  read(installationId: number, members: boolean): Promise<GitHubRead>;
  /** The installation covering a repository, and its name now when GitHub renamed or moved it, asked with `installationId`'s
   * token; null for one GitSpace can't see. */
  locate(repository: string, installationId: number): Promise<{ installationId: number; repository: string } | null>;
  app(): { clientId: string; name: string; settingsUrl: string } | null;
  /** Whether the App itself asks for the Members permission. */
  asksForMembers(): Promise<boolean>;
  /** The people who gave `login` as theirs in Settings. */
  peopleCalled(login: string): string[];
  savePersonLogin(principalId: string, login: string): void;
  armAlarm(): Promise<void>;
}

interface JoinProject { id: string; name: string; repositories: (string | null)[] }
type Place = { projectId: string; roleId: 'contributor' | 'viewer' | null };
/** What GitHub gives one person: their login now, the organization they are here by, null when they are in none that
 * counts, and their place in each project GitSpace can see every repository of. */
interface Standing { login: string; organization: { id: number; login: string } | null; places: Place[] }

/** One look at GitHub: each thing asked once. `lists`: whole lists, for a look at everybody; otherwise single people. */
class Look {
  private readonly installed = new Map<number, Promise<InstalledOrganization | null>>();
  private readonly located = new Map<string, Promise<{ installationId: number; repository: string } | null>>();
  private readonly people = new Map<number, Promise<Map<number, GitHubPerson>>>();
  private readonly uses = new Map<string, Promise<Map<number, RepositoryUse>>>();
  constructor(private readonly host: GitHubJoiningHost, readonly projects: readonly JoinProject[], private readonly lists: boolean) {}

  /** The organization numbered `id` as it is now, when GitSpace can see who is in it. */
  organization(id: number): Promise<InstalledOrganization | null> {
    return remembered(this.installed, id, async () => {
      const known = (await this.host.organizations()).find((candidate) => candidate.id === id);
      const now = known ? await this.host.refresh(known.installationId) : null;
      if (now !== null && now.id !== id) throw new Error('GitHub answered for another organization');
      return now?.members ? now : null;
    });
  }

  async members(organization: InstalledOrganization): Promise<Map<number, GitHubPerson>> {
    return remembered(this.people, organization.id, async () => organizationMembers(await this.host.read(organization.installationId, true), organization.login));
  }

  async includes(organization: InstalledOrganization, person: GitHubPerson): Promise<boolean> {
    if (this.lists && (await this.members(organization)).has(person.id)) return true;
    // Somebody missing from the list is asked about by name before anything ends for them.
    return isMember(await this.host.read(organization.installationId, true), organization, person);
  }

  /** Somebody by their number, with their login now; null when GitHub has no such account any more. */
  async person(organization: InstalledOrganization, id: number): Promise<GitHubPerson | null> {
    return (this.lists ? (await this.members(organization)).get(id) : undefined) ?? personNumbered(await this.host.read(organization.installationId, true), id);
  }

  locate(repository: string, organization: InstalledOrganization): Promise<{ installationId: number; repository: string } | null> {
    return remembered(this.located, `${organization.installationId}:${repository.toLowerCase()}`, () => this.host.locate(repository, organization.installationId));
  }

  async everyUse(place: { installationId: number; repository: string }): Promise<Map<number, RepositoryUse>> {
    return remembered(this.uses, place.repository.toLowerCase(), async () => repositoryUses(await this.host.read(place.installationId, false), place.repository));
  }

  async use(place: { installationId: number; repository: string }, person: GitHubPerson): Promise<RepositoryUse> {
    if (this.lists) return (await this.everyUse(place)).get(person.id) ?? null;
    return repositoryUse(await this.host.read(place.installationId, false), place.repository, person);
  }

  /** Every repository of `project`, where GitSpace sees it; null when it can't see one. */
  async repositoriesOf(project: JoinProject, organization: InstalledOrganization): Promise<{ installationId: number; repository: string }[] | null> {
    const places = await Promise.all(project.repositories.map((repository) => repository === null ? null : this.locate(repository, organization)));
    return places.length === 0 || places.some((place) => place === null) ? null : places.flatMap((place) => place ?? []);
  }

  /** Whether `project` has a repository in `organization`. */
  async touches(project: JoinProject, organization: InstalledOrganization): Promise<boolean> {
    for (const repository of project.repositories) if (repository !== null && (await this.locate(repository, organization))?.installationId === organization.installationId) return true;
    return false;
  }
}

function remembered<K, V>(known: Map<K, Promise<V>>, key: K, read: () => Promise<V>): Promise<V> {
  const found = known.get(key);
  if (found) return found;
  const reading = read();
  known.set(key, reading);
  return reading;
}

const STRENGTH = { contributor: 2, viewer: 1 } as const;
function stronger(left: Place['roleId'], right: Place['roleId']): Place['roleId'] {
  return (left === null ? 0 : STRENGTH[left]) >= (right === null ? 0 : STRENGTH[right]) ? left : right;
}

async function secretHash(secret: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))));
}

export class GitHubJoining {
  /** Visits started per client in the current minute; memory only. */
  private readonly starts = new Map<string, { since: number; count: number }>();
  /** The look at one organization in flight, joined by whoever else asks. */
  private readonly looking = new Map<number, Promise<void>>();
  /** When a person whose projects could not be applied is tried again. */
  private readonly pendingTried = new Map<string, number>();
  constructor(private readonly host: GitHubJoiningHost) {}

  private get vault() {
    return accountObject(this.host.env.CREDENTIALS, this.host.env.ACCOUNT_ID);
  }
  private get index() {
    return accountObject(this.host.env.USER_PROJECTS, this.host.env.ACCOUNT_ID);
  }

  private async projects(): Promise<JoinProject[]> {
    return (await this.index.list('active')).map((project) => ({ id: project.id, name: project.name, repositories: projectRepositories(project).map((entry) => entry.url === null ? null : githubRepositoryOf(entry.url)) }));
  }

  // ── The visit: the joining page, GitHub, and back ──

  /** Whether the page offers GitHub. */
  async open(): Promise<boolean> {
    return this.host.app() !== null && (await acrossRelease(() => this.vault.githubJoinRules())).some((rule) => rule.on);
  }

  /** Starts a visit for the browser holding `deviceKey`. `cookie` ties GitHub's answer to that browser: only it can go
   * on, so an answer that reaches any other browser is worth nothing there. */
  async start(input: { deviceKey: string; client: string }): Promise<JoinStarted> {
    const app = this.host.app();
    if (!app || !await this.open()) return { status: 'refused', reason: 'off' };
    const now = Date.now();
    for (const [client, window] of this.starts) if (window.since + 60_000 <= now) this.starts.delete(client);
    const window = this.starts.get(input.client) ?? { since: now, count: 0 };
    if (window.count >= VISITS_PER_MINUTE) return { status: 'refused', reason: 'busy' };
    this.starts.set(input.client, { since: window.since, count: window.count + 1 });
    const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const secret = base64url(crypto.getRandomValues(new Uint8Array(32)));
    const inviteId = crypto.randomUUID();
    const hash = await secretHash(secret);
    this.host.sql.exec('DELETE FROM github_join_visits WHERE expires_at <= ?', now);
    this.host.sql.exec('INSERT INTO github_join_visits(state, secret_hash, device_key, invite_id, expires_at) VALUES (?, ?, ?, ?, ?)', state, hash, input.deviceKey, inviteId, now + VISIT_MS);
    const url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', app.clientId);
    url.searchParams.set('redirect_uri', this.callback());
    url.searchParams.set('state', state);
    // GitHub asks which account, so somebody with two picks, and nobody goes through without seeing it.
    url.searchParams.set('prompt', 'select_account');
    return { status: 'ok', cookie: `${state}.${secret}`, start: { url: url.href, inviteId, userId: this.host.env.ACCOUNT_ID, enrollUrl: new URL('/v1/devices/enroll', this.host.env.ACCOUNT_URL).href } };
  }

  private callback(): string {
    return new URL('/github/callback', this.host.env.ACCOUNT_URL).href;
  }

  private async visit(cookie: string | null): Promise<VisitRow | null> {
    const [state = '', secret = ''] = (cookie ?? '').split('.');
    if (!state || !secret) return null;
    return this.host.sql.exec<VisitRow>('SELECT state, device_key, invite_id, expires_at, identity_json, cancelled, admitted_json FROM github_join_visits WHERE state = ? AND secret_hash = ? AND expires_at > ?', state, await secretHash(secret), Date.now()).toArray()[0] ?? null;
  }

  /** GitHub's answer to a visit; false when `state` is none of them. Its code is exchanged only for the browser that
   * started the visit, for the account's number, login and name; the token is dropped. */
  async receive(state: string, code: string, cookie: string | null): Promise<boolean> {
    if (this.host.sql.exec('SELECT 1 FROM github_join_visits WHERE state = ?', state).toArray().length === 0) return false;
    const visit = await this.visit(cookie);
    const app = this.host.app();
    if (visit?.state !== state || visit.identity_json !== null || !app) return true;
    if (code === '') { this.host.sql.exec('UPDATE github_join_visits SET cancelled = 1 WHERE state = ?', state); return true; }
    try {
      const identity = await acrossRelease(() => this.vault.githubIdentity(app.clientId, code, this.callback()));
      this.host.sql.exec('UPDATE github_join_visits SET identity_json = ? WHERE state = ? AND identity_json IS NULL', JSON.stringify(identity), state);
    } catch (error) { console.error(JSON.stringify({ event: 'github_join_sign_in_failed', message: error instanceof Error ? error.message : String(error) })); }
    return true;
  }

  /** Ends the visit the browser is on: it is signed in as a new person with their projects, or told why not. When GitHub
   * does not answer, the visit stays open to try again once it said who they are (`login`). */
  async finish(cookie: string | null, binding: DeviceBinding): Promise<JoinAnswer> {
    const visit = await this.visit(cookie);
    if (!visit) return refusal('expired');
    const end = () => this.host.sql.exec('DELETE FROM github_join_visits WHERE state = ?', visit.state);
    if (visit.admitted_json !== null) {
      const admitted = AdmittedSchema.parse(JSON.parse(visit.admitted_json));
      return admitted.deviceId === binding.deviceId ? admitted.answer : refusal('expired');
    }
    if (visit.identity_json === null) { end(); return refusal(visit.cancelled === 1 ? 'cancelled' : 'unreachable'); }
    const identity = IdentitySchema.parse(JSON.parse(visit.identity_json));
    if (binding.inviteId !== visit.invite_id || binding.signingPublicKey !== visit.device_key) { end(); return refusal('expired', identity.login); }
    let answer: JoinAnswer;
    try { answer = await this.join(identity, visit, binding); }
    catch (error) {
      console.error(JSON.stringify({ event: 'github_join_unread', message: error instanceof Error ? error.message : String(error) }));
      return refusal('unreachable', identity.login);
    }
    if (answer.status === 'in') this.host.sql.exec('UPDATE github_join_visits SET admitted_json = ? WHERE state = ?', JSON.stringify({ deviceId: binding.deviceId, answer }), visit.state);
    else end();
    return answer;
  }

  private async join(identity: GitHubIdentity, visit: VisitRow, binding: DeviceBinding): Promise<JoinAnswer> {
    const principalIds = this.host.peopleCalled(identity.login);
    const [rules, standing] = await Promise.all([this.vault.githubJoinRules(), this.vault.githubJoinStanding(identity, principalIds)]);
    if (standing.status === 'member') {
      // This visit's own browser, let in by a finish whose answer was lost: it is in.
      const here = await this.vault.githubJoinerOn(binding.deviceId);
      if (here === null || !(await this.vault.githubJoiners()).some((joiner) => joiner.principalId === here && joiner.githubId === identity.id)) return refusal('member', identity.login);
      return { status: 'in', name: identity.name?.trim() || identity.login, projects: await this.held(here) };
    }
    const open = rules.filter((rule) => rule.on);
    if (open.length === 0) return refusal('off', identity.login);
    const look = new Look(this.host, await this.projects(), false);
    let inside: string | null = null;
    let reads = false;
    for (const rule of open) {
      const organization = await look.organization(rule.organizationId);
      if (organization === null || !await look.includes(organization, identity)) continue;
      inside ??= organization.login;
      // Told only to somebody in one of the organizations: to anyone else this team says nothing about its people.
      if (standing.status === 'removed') return refusal('removed', identity.login, organization.login, await this.owners());
      const places = await this.places(look, organization, identity, rule.writers, new Set());
      if (!places.some((place) => place.roleId !== null)) {
        reads ||= rule.writers && (await this.places(look, organization, identity, false, new Set())).some((place) => place.roleId !== null);
        continue;
      }
      const admitted = await this.vault.admitGitHubJoiner({ identity, principalIds, organizationId: rule.organizationId, writers: rule.writers, inviteId: visit.invite_id, deviceKey: visit.device_key, binding });
      if (admitted.status === 'error') return refusal(admitted.error.code === 'JOIN_MEMBER' ? 'member' : admitted.error.code === 'JOIN_REMOVED' ? 'removed' : admitted.error.code === 'JOIN_OFF' ? 'off' : 'expired', identity.login);
      const { principalId } = admitted.value;
      // Their places in every organization they are in; if this stops short, their next request or the next look finishes it.
      const all = await this.standing(look, { principalId, githubId: identity.id, login: identity.login, organizationId: rule.organizationId }, rules).catch(() => null);
      const projects = await this.apply(principalId, identity, all?.places ?? places).catch(async (error: unknown) => {
        console.error(JSON.stringify({ event: 'github_join_unapplied', principalId, message: error instanceof Error ? error.message : String(error) }));
        await this.schedule(rule.organizationId, Date.now() + RETRY_MS);
        return [];
      });
      return { status: 'in', name: identity.name?.trim() || identity.login, projects };
    }
    if (inside === null) return refusal('none', identity.login);
    return refusal(reads ? 'read-only' : 'no-project', identity.login, inside, await this.owners());
  }

  private async owners(): Promise<string[]> {
    return (await this.vault.teamPeople()).filter((person) => person.kind === 'person' && person.status === 'active' && person.accountRole === 'owner').flatMap((person) => person.displayName?.trim() || []);
  }

  /** Puts somebody new in their projects, names their profile and Git author, and marks the joining done, which audits it
   * and tells the Owners and Admins. Every step can run again. */
  private async apply(principalId: string, identity: Pick<GitHubIdentity, 'login' | 'name'>, places: readonly Place[]): Promise<Extract<JoinAnswer, { status: 'in' }>['projects']> {
    await this.index.forgetMemberships(principalId);
    await this.index.followGitHub({ principalId, roles: places });
    const settings = principalObject(this.host.env.USER_SETTINGS, principalId);
    const current = await settings.get('github-join');
    if (!current.onboardingComplete) {
      const name = identity.name?.trim() || identity.login;
      const written = await settings.update('github-join', { expectedRevision: current.revision, onboardingComplete: true, profile: { ...current.profile, displayName: name }, git: current.git, defaults: current.defaults });
      if (written.status !== 'ok') throw new Error('Their settings changed while they joined');
    }
    await settings.beginFirstSteps();
    this.host.savePersonLogin(principalId, identity.login);
    await this.vault.githubJoinApplied(principalId, (await this.index.principalProjects(principalId)).map((project) => ({ projectId: project.projectId, roleId: project.roleId })));
    const joiner = (await this.vault.githubJoiners()).find((candidate) => candidate.principalId === principalId);
    if (joiner) await this.schedule(joiner.organizationId, Date.now() + DAY_MS);
    return this.held(principalId);
  }

  /** The projects somebody is in, as the joining page shows them. */
  private async held(principalId: string): Promise<Extract<JoinAnswer, { status: 'in' }>['projects']> {
    const [held, roles] = await Promise.all([this.index.principalProjects(principalId), this.index.projectRoles()]);
    return held.map((project) => ({ projectId: project.projectId, project: project.project, role: project.role, allowed: [...roles.find((role) => role.roleId === project.roleId)?.allowed ?? []] }));
  }

  /** Finishes the joining of somebody whose projects were not applied (the Worker or GitHub stopped short), asked by their
   * next request. */
  async resume(principalId: string): Promise<void> {
    if ((this.pendingTried.get(principalId) ?? 0) > Date.now()) return;
    this.pendingTried.set(principalId, Date.now() + PENDING_RETRY_MS);
    const [joiners, rules] = await Promise.all([this.vault.githubJoiners(), this.vault.githubJoinRules()]);
    const joiner = joiners.find((candidate) => candidate.principalId === principalId && candidate.pending);
    if (!joiner) return;
    const standing = await this.standing(new Look(this.host, await this.projects(), false), joiner, rules);
    if (standing.organization === null) { await this.end(joiner); return; }
    const name = (await this.vault.teamPeople()).find((person) => person.principalId === principalId)?.displayName ?? null;
    await this.apply(principalId, { login: standing.login, name }, standing.places);
  }

  // ── What GitHub gives somebody ──

  /** `person`'s place in each project with a repository in `organization`, and in `also`, whose every repository GitSpace
   * sees. One it can't see all of is left out: nobody gets it, and nobody who has it loses it. */
  private async places(look: Look, organization: InstalledOrganization, person: GitHubPerson, writers: boolean, also: ReadonlySet<string>): Promise<Place[]> {
    const places: Place[] = [];
    for (const project of look.projects) {
      if (!also.has(project.id) && !await look.touches(project, organization)) continue;
      const repositories = await look.repositoriesOf(project, organization);
      if (repositories === null) continue;
      const uses = await Promise.all(repositories.map((repository) => look.use(repository, person)));
      places.push({ projectId: project.id, roleId: githubProjectRole(uses, writers) });
    }
    return places;
  }

  /** Where somebody who joined stands: by the organization they joined from, whether joining is still on there or not, and
   * by any other that lets people join now, which they stay by when they left the first. */
  private async standing(look: Look, joiner: Pick<Joiner, 'principalId' | 'githubId' | 'login' | 'organizationId'>, rules: readonly JoinRule[]): Promise<Standing> {
    const own = await look.organization(joiner.organizationId);
    if (own === null) throw new Error('GitSpace can’t see who is in the organization');
    const listed = await look.person(own, joiner.githubId);
    if (listed === null) return { login: joiner.login, organization: null, places: [] };
    const held = new Set((await this.index.principalProjects(joiner.principalId)).filter((project) => project.source.follows).map((project) => project.projectId));
    const roles = new Map<string, Place['roleId']>();
    let by: InstalledOrganization | null = null;
    const considered = [joiner.organizationId, ...rules.filter((rule) => rule.on && rule.organizationId !== joiner.organizationId).map((rule) => rule.organizationId)];
    for (const id of considered) {
      const organization = id === joiner.organizationId ? own : await look.organization(id);
      if (organization === null || !await look.includes(organization, listed)) continue;
      const places = await this.places(look, organization, listed, rules.find((rule) => rule.organizationId === id)?.writers ?? false, held);
      // Another organization keeps somebody only by what it would let them join with.
      if (id !== joiner.organizationId && by === null && !places.some((place) => place.roleId !== null)) continue;
      by ??= organization;
      for (const place of places) roles.set(place.projectId, stronger(place.roleId, roles.get(place.projectId) ?? null));
    }
    return { login: listed.login, organization: by === null ? null : { id: by.id, login: by.login }, places: [...roles].map(([projectId, roleId]) => ({ projectId, roleId })) };
  }

  /** Does what `standing` says for somebody on the team. */
  private async follow(joiner: Joiner, standing: Standing): Promise<void> {
    if (standing.organization === null) { await this.end(joiner); return; }
    await this.vault.githubJoinerFollowed(joiner.principalId, { login: standing.login, organizationId: standing.organization.id, organization: standing.organization.login });
    await this.schedule(standing.organization.id, Date.now() + DAY_MS);
    // An Owner leads every project and has no place of their own in any.
    if (joiner.accountRole === 'owner') return;
    const changes = await this.index.followGitHub({ principalId: joiner.principalId, roles: standing.places });
    const lost: NewsProject[] = [];
    const gained: NewsProject[] = [];
    for (const change of changes) {
      if (change.to === null) await leaveProject(this.host.env, { projectId: change.projectId, principalId: joiner.principalId, actor: null });
      await this.vault.recordGitHubRole(joiner.principalId, { projectId: change.projectId, from: change.from, to: change.to }, SYSTEM_ACTOR);
      if (change.to === null) lost.push({ projectId: change.projectId, roleId: change.from ?? '' });
      else if (change.from === null) gained.push({ projectId: change.projectId, roleId: change.to });
    }
    for (const [kind, projects] of [['lost', lost], ['gained', gained]] as const) {
      if (projects.length > 0) await this.vault.tellTeam({ kind, principalId: joiner.principalId, organization: standing.organization.login, projects });
    }
  }

  /** Ends the access of somebody who left their organization. Only an Owner removes an Owner: the others are told. */
  private async end(joiner: Joiner): Promise<void> {
    const news = { principalId: joiner.principalId, organization: joiner.organization, projects: [] };
    if (joiner.accountRole === 'owner') { await this.vault.tellTeam({ kind: 'stays', ...news }); return; }
    const left = await leaveTeam(this.host.env, { principalId: joiner.principalId, actor: null, organization: joiner.organization, stopAgents: true, handBotsTo: {} });
    if (left.status === 'error') throw new Error(left.error.message);
    await this.vault.tellTeam({ kind: 'left', ...news });
  }

  // ── Keeping up ──

  /** Looks at one person as they sign in; answers whether they are still on the team. */
  async signingIn(principalId: string): Promise<boolean> {
    const joiner = (await this.vault.githubJoiners()).find((candidate) => candidate.principalId === principalId);
    if (!joiner) return true;
    const looked = (async () => {
      const rules = await this.vault.githubJoinRules();
      const standing = await this.standing(new Look(this.host, await this.projects(), false), joiner, rules);
      await this.follow(joiner, standing);
      return standing.organization !== null || joiner.accountRole === 'owner';
    })().catch((error: unknown) => {
      console.error(JSON.stringify({ event: 'github_join_sign_in_unchecked', principalId, message: error instanceof Error ? error.message : String(error) }));
      return true;
    });
    const waited = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => waited.resolve(true), SIGN_IN_WAIT_MS);
    try { return await Promise.race([looked, waited.promise]); } finally { clearTimeout(timer); }
  }

  /** GitHub says something changed in the organization `login` names, or in one of its repositories: it is looked at in a
   * moment. */
  async changed(installationId: number): Promise<void> {
    const organization = (await this.host.organizations()).find((candidate) => candidate.installationId === installationId);
    if (organization) await this.soon(organization.id);
  }

  /** A project's repositories changed here, so who gets it did. */
  async projectsChanged(): Promise<void> {
    for (const { organization_id: id } of this.host.sql.exec<{ organization_id: number }>('SELECT organization_id FROM github_join_checks').toArray()) await this.soon(id);
  }

  private async soon(organizationId: number): Promise<void> {
    if (this.host.sql.exec('SELECT 1 FROM github_join_checks WHERE organization_id = ?', organizationId).toArray().length > 0) await this.schedule(organizationId, Date.now() + EVENTS_SETTLE_MS);
  }

  /** Looks at an organization by `dueAt` at the latest. */
  private async schedule(organizationId: number, dueAt: number): Promise<void> {
    this.host.sql.exec('INSERT INTO github_join_checks(organization_id, due_at, failures) VALUES (?, ?, 0) ON CONFLICT(organization_id) DO UPDATE SET due_at = MIN(due_at, excluded.due_at)', organizationId, dueAt);
    await this.host.armAlarm();
  }

  nextCheck(): number | null {
    return this.host.sql.exec<{ due: number | null }>('SELECT MIN(due_at) AS due FROM github_join_checks').one().due;
  }

  /** The looks that are due, for the object's alarm. */
  async runDue(): Promise<void> {
    for (const { organization_id: id, failures } of this.host.sql.exec<{ organization_id: number; failures: number }>('SELECT organization_id, failures FROM github_join_checks WHERE due_at <= ?', Date.now()).toArray()) {
      // An event that arrives while GitHub is read brings the next look forward again.
      this.host.sql.exec('UPDATE github_join_checks SET due_at = ? WHERE organization_id = ?', Date.now() + DAY_MS, id);
      try {
        await this.lookAt(id);
        this.host.sql.exec('UPDATE github_join_checks SET failures = 0 WHERE organization_id = ?', id);
      } catch (error) {
        console.error(JSON.stringify({ event: 'github_join_unchecked', organizationId: id, failures: failures + 1, message: error instanceof Error ? error.message : String(error) }));
        this.host.sql.exec('UPDATE github_join_checks SET failures = ?, due_at = MIN(due_at, ?) WHERE organization_id = ?', failures + 1, Date.now() + Math.min(DAY_MS, RETRY_MS * 2 ** failures), id);
      }
    }
  }

  /** Looks at everybody who joined from an organization. With nobody left, or the App gone from it, nothing is looked at
   * any more: installing it again, or somebody joining, starts it again. */
  private lookAt(organizationId: number): Promise<void> {
    return this.looking.get(organizationId) ?? remembered(this.looking, organizationId, async () => {
      try {
        const [joiners, rules, organizations] = await Promise.all([this.vault.githubJoiners(), this.vault.githubJoinRules(), this.host.organizations()]);
        const theirs = joiners.filter((joiner) => joiner.organizationId === organizationId);
        if (theirs.length === 0 || !organizations.some((organization) => organization.id === organizationId)) {
          this.host.sql.exec('DELETE FROM github_join_checks WHERE organization_id = ?', organizationId);
          return;
        }
        const look = new Look(this.host, await this.projects(), true);
        // What fails for one person is tried again later, and keeps nobody else from being looked at.
        const failed: unknown[] = [];
        for (const joiner of theirs) {
          try {
            if (joiner.pending) await this.resume(joiner.principalId);
            else await this.follow(joiner, await this.standing(look, joiner, rules));
          } catch (error) { failed.push(error); }
        }
        if (failed.length > 0) throw failed[0];
      } finally { this.looking.delete(organizationId); }
    });
  }

  /** The App is back on an organization, or approved anew: people who joined from it are looked at again. */
  async installed(organizationId: number): Promise<void> {
    if ((await this.vault.githubJoiners()).some((joiner) => joiner.organizationId === organizationId)) await this.schedule(organizationId, Date.now() + EVENTS_SETTLE_MS);
  }

  // ── Settings › People & roles › Who can join ──

  async state(): Promise<JoinState> {
    const app = this.host.app();
    const [organizations, rules, joiners, projects] = await Promise.all([app ? this.host.organizations() : [], this.vault.githubJoinRules(), this.vault.githubJoiners(), this.projects()]);
    const appAsks = app === null || organizations.every((organization) => organization.members) || await this.host.asksForMembers();
    const joined = (id: number) => joiners.filter((joiner) => joiner.organizationId === id).length;
    const look = new Look(this.host, projects, false);
    const shown = await Promise.all(organizations.map(async (organization): Promise<JoinOrganization> => {
      const rule = rules.find((candidate) => candidate.organizationId === organization.id);
      const touched = organization.members && await this.touched(look, organization);
      return {
        organizationId: organization.id, login: organization.login, installationId: organization.installationId, state: !organization.members ? 'approval' : touched ? 'ready' : 'no-projects',
        appAsks, kept: false, on: rule?.on ?? false, writers: rule?.writers ?? false, joined: joined(organization.id),
      };
    }));
    const gone = new Map(joiners.filter((joiner) => !organizations.some((organization) => organization.id === joiner.organizationId)).map((joiner) => [joiner.organizationId, joiner.organization]));
    return {
      app: app === null ? null : { name: app.name, settingsUrl: app.settingsUrl },
      organizations: [...shown, ...[...gone].map(([id, login]): JoinOrganization => {
        const rule = rules.find((candidate) => candidate.organizationId === id);
        return { organizationId: id, login, installationId: null, state: 'uninstalled', appAsks, kept: rule?.kept ?? false, on: rule?.on ?? false, writers: rule?.writers ?? false, joined: joined(id) };
      })],
    };
  }

  /** The organizations people joined from that GitSpace can't see any more, since its App is gone from there, with how
   * many stay; not those somebody left as they are. */
  async unseen(): Promise<{ organizationId: number; login: string; people: string[] }[]> {
    const [rules, joiners] = await Promise.all([this.vault.githubJoinRules(), this.vault.githubJoiners()]);
    if (joiners.length === 0) return [];
    const installed = this.host.app() === null ? [] : await this.host.organizations();
    const gone = joiners.filter(({ organizationId }) => !installed.some(({ id }) => id === organizationId) && !rules.some((rule) => rule.organizationId === organizationId && rule.kept));
    return [...new Map(gone.map((joiner) => [joiner.organizationId, joiner.organization]))].map(([organizationId, login]) => ({ organizationId, login, people: gone.filter((joiner) => joiner.organizationId === organizationId).map(({ principalId }) => principalId) }));
  }

  /** Whether any project has a repository in `organization`. */
  private async touched(look: Look, organization: InstalledOrganization): Promise<boolean> {
    for (const project of look.projects) if (await look.touches(project, organization)) return true;
    return false;
  }

  async preview(input: { organizationId: number; writers: boolean }): Promise<JoinPreview> {
    const look = new Look(this.host, await this.projects(), true);
    const organization = await look.organization(input.organizationId);
    if (organization === null) throw new Error('This organization has not approved GitSpace’s Members permission, so GitSpace can’t see who is in it');
    const members = [...(await look.members(organization)).values()];
    const [standings, names, roles] = await Promise.all([
      this.vault.githubJoinStandings(members.map((member) => ({ ...member, principalIds: this.host.peopleCalled(member.login) }))),
      memberNames(await this.host.read(organization.installationId, true), organization.login), this.index.projectRoles(),
    ]);
    const shown = (person: GitHubPerson) => ({ login: person.login, name: names.get(person.id) ?? null });
    const free = members.filter((_, position) => standings[position] === 'free').sort((left, right) => (names.get(left.id) ?? left.login).localeCompare(names.get(right.id) ?? right.login));
    const gets = new Map<number, number>();
    const projects: Array<JoinPreview['projects'][number]> = [];
    for (const project of look.projects) {
      if (!await look.touches(project, organization)) continue;
      const places = await Promise.all(project.repositories.map(async (repository) => ({ repository, place: repository === null ? null : await look.locate(repository, organization) })));
      const outside = places.flatMap(({ repository, place }) => place === null ? [repository ?? 'A repository that is not on GitHub'] : []);
      const seen = await Promise.all(places.flatMap(({ place }) => place ?? []).map(async (place) => ({ repository: place.repository, uses: await look.everyUse(place) })));
      const people: Array<JoinPreview['projects'][number]['people'][number]> = [];
      const short: Array<JoinPreview['projects'][number]['short'][number]> = [];
      for (const person of free) {
        const uses = seen.map((entry) => entry.uses.get(person.id) ?? null);
        const roleId = outside.length > 0 ? null : githubProjectRole(uses, input.writers);
        if (roleId !== null) {
          people.push({ ...shown(person), roleId, role: roles.find((role) => role.roleId === roleId)?.name ?? roleId });
          gets.set(person.id, (gets.get(person.id) ?? 0) + 1);
        } else {
          const lacks = seen.filter((_, position) => input.writers ? uses[position] !== 'write' : uses[position] === null).map((entry) => entry.repository);
          if (lacks.length > 0 && lacks.length < seen.length) short.push({ ...shown(person), lacks });
        }
      }
      projects.push({ projectId: project.id, project: project.name, repositories: project.repositories.flatMap((repository) => repository ?? []), outside, people: people.sort((left, right) => Number(left.roleId !== 'contributor') - Number(right.roleId !== 'contributor')), short });
    }
    return {
      organizationId: organization.id, writers: input.writers, people: gets.size, everywhere: [...gets.values()].filter((count) => count === projects.length).length, projects,
      elsewhere: [], onTeam: members.filter((_, position) => standings[position] === 'member').map(shown),
    };
  }

  /** Turns joining on or off, or changes who may, as `actor`. An organization is let in only while GitSpace can see who is
   * in it. */
  async set(input: { organizationId: number; on: boolean; writers: boolean; key: string | null }, actor: TeamActor): Promise<JoinState> {
    const rules = await this.vault.githubJoinRules();
    let login = rules.find((rule) => rule.organizationId === input.organizationId)?.organization ?? null;
    if (input.on) {
      const organization = await new Look(this.host, [], false).organization(input.organizationId);
      if (organization === null) throw new Error('This organization has not approved GitSpace’s Members permission, so nobody can join from it yet');
      login = organization.login;
    }
    if (login === null) throw new Error('Nobody can join from this organization now');
    const set = await this.vault.setGitHubJoin({ ...input, organization: login, actor });
    if (set.status === 'error') throw new Error(set.error.message);
    return this.state();
  }

  /** Nobody is asked again about the people who joined from an organization the App is gone from. */
  async keep(organizationId: number, by: string): Promise<JoinState> {
    const joiner = (await this.vault.githubJoiners()).find((candidate) => candidate.organizationId === organizationId);
    if (joiner) await this.vault.keepGitHubJoiners(organizationId, joiner.organization, by);
    return this.state();
  }

  /** What GitHub gives somebody in one project now, given back to GitHub after a person set it (`actor`). Answers their role
   * there, null when they are out of it. */
  async again(input: { principalId: string; projectId: string; actor: string }): Promise<string | null> {
    const [joiners, rules] = await Promise.all([this.vault.githubJoiners(), this.vault.githubJoinRules()]);
    const joiner = joiners.find((candidate) => candidate.principalId === input.principalId);
    if (!joiner) throw new Error('They did not join with GitHub');
    const standing = await this.standing(new Look(this.host, await this.projects(), false), joiner, rules);
    if (standing.organization === null) throw new Error(`They are not in @${joiner.organization} any more`);
    const held = (await this.index.principalProjects(input.principalId)).find((project) => project.projectId === input.projectId)?.roleId ?? null;
    const place = standing.places.find((candidate) => candidate.projectId === input.projectId);
    if (!place) throw new Error('GitSpace can’t see who can use this project’s repositories on GitHub, so it can’t decide');
    await this.index.forgetHandSetRole(input.projectId, input.principalId);
    const [change] = await this.index.followGitHub({ principalId: input.principalId, roles: [place] });
    if (change?.to === null) await leaveProject(this.host.env, { projectId: input.projectId, principalId: input.principalId, actor: null });
    if (held !== place.roleId) await this.vault.recordGitHubRole(input.principalId, { projectId: input.projectId, from: held, to: place.roleId }, input.actor);
    return place.roleId;
  }
}

function refusal(reason: JoinRefusal, login: string | null = null, organization: string | null = null, owners: string[] = []): JoinAnswer {
  return { status: 'refused', reason, login, organization, owners };
}
