import { projectRepositories, type CloudProjectSummary } from '@gitspace/protocol';
import { githubRepositoryOf } from '@gitspace/protocol/github';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { githubProjectRole, type JoinAnswer, type JoinAsk, type JoinOrganization, type JoinPreview, type JoinRefusal, type JoinState, type RepositoryChangePreview, type RepositoryUse } from '@gitspace/protocol/people-contract';
import { z } from 'zod';
import { accountObject, principalObject } from './account-objects.js';
import type { TeamActor } from './application.js';
import { base64url } from './github-api.js';
import { hasSingleSignOn, isMember, memberNames, organizationMembers, personNumbered, repositoryUse, repositoryUses, typedLogin, type GitHubPerson, type GitHubRead } from './github-access.js';
import { JOIN_WAIT_MS, type GitHubIdentity, type Joiner, type JoinRule, type JoinStanding, type NewsProject } from './github-joiners.js';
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
  -- challenge: what the passkey of whoever signs in is made for. organization_id: by which they may join.
  CREATE TABLE IF NOT EXISTS github_join_sign_ins (
    state TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, challenge TEXT NOT NULL, expires_at INTEGER NOT NULL,
    identity_json TEXT, cancelled INTEGER NOT NULL DEFAULT 0, organization_id INTEGER, request_id TEXT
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
/** What GitHub says of somebody who may want to join holds for this long, for the pages that ask about them. */
const SAID_KEPT_MS = 60_000;
/** What a visit's answer is tied to the browser with. */
export const JOIN_COOKIE = '__Host-gitspace-join';
/** A visit started, with the cookie's value and where on GitHub to go; or why not: joining is off, or this client started
 * too many. */
export type JoinStarted = { status: 'ok'; url: string; cookie: string } | { status: 'refused'; reason: 'off' | 'busy' };

const IdentitySchema = z.object({ id: z.number().int().positive(), login: z.string().min(1), name: z.string().nullable() });
/** `request_id`: what they asked for (`GitHubJoinVault.ask`); the visit then lasts as long as they wait. */
interface VisitRow extends Record<string, SqlStorageValue> { state: string; challenge: string; identity_json: string | null; cancelled: number; organization_id: number | null; request_id: string | null }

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
  /** The installation covering the repository a project calls `name`, and its name now when GitHub renamed or moved it,
   * asked with `installationId`'s token. Null for one GitSpace can't see, whose number it does not know yet, or whose name
   * answers with another repository now, which is kept for the Owners and Admins (`changedRepositories`). */
  locate(projectId: string, repository: NumberedRepository, installationId: number): Promise<RepositoryPlace | null>;
  /** The repository GitHub answers `name` with now: its number, null when GitSpace can't see it; where GitSpace reads it, null
   * when no installation covers it; and whose it is. */
  find(name: string): Promise<{ number: number | null; place: RepositoryPlace | null; owner: string }>;
  /** The number of the account called `login`; null when nobody on GitHub is. Throws when GitHub does not answer. */
  accountNumber(login: string): Promise<number | null>;
  /** Whether an Owner or Admin accepted that people join a project by the repository numbered so; accepting it for the
   * repositories projects have now; and that one nobody accepted belongs to an organization that is let in, or that the
   * organization is let in no more (`RepositoryChanges`). */
  accepted(projectId: string, number: number): boolean;
  accept(projectIds: readonly string[], by: string): Promise<void>;
  entered(projectId: string, url: string, organization: string): void;
  stopped(organization: string): void;
  /** `owner`: whose own account on GitHub the App is, null for an organization's. */
  app(): { clientId: string; name: string; settingsUrl: string; owner: string | null } | null;
  /** Whether the App itself asks for the Members permission. */
  asksForMembers(): Promise<boolean>;
  savePersonLogin(principalId: string, login: string): void;
  armAlarm(): Promise<void>;
}

/** A repository as a project knows it: its name on GitHub, and GitHub's number for it, null until GitSpace asked. */
export interface NumberedRepository { name: string; number: number | null }
/** Where GitSpace reads a repository: its installation there, its name now and its number. */
export interface RepositoryPlace { installationId: number; repository: string; number: number }
/** `url`: where its first repository is, as the project keeps it. `repositories`: null for one that is not on GitHub. */
interface JoinProject { id: string; name: string; url: string | null; repositories: (NumberedRepository | null)[] }
type Place = { projectId: string; roleId: 'contributor' | 'viewer' | null };
/** What GitHub gives one person: their login now, the organization they are here by, null when they are in none that
 * counts, and their place in each project GitSpace can see every repository of. */
interface Standing { login: string; organization: { id: number; login: string } | null; places: Place[] }
type Refused = Extract<JoinAnswer, { status: 'refused' }>;
type JoinedProjects = Extract<JoinAnswer, { status: 'in' }>['projects'];
/** Somebody may join by `rule`, with `places`; `names`: the projects' names. */
interface May { status: 'may'; rule: JoinRule; rules: readonly JoinRule[]; look: Look; places: Place[]; names: ReadonlyMap<string, string> }
/** What the team knows of somebody who may want to join, who may now, and which projects there are. */
interface Known { rules: readonly JoinRule[]; standing: JoinStanding; projects: readonly JoinProject[] }

/** One look at GitHub: each thing asked once. `lists`: whole lists, for a look at everybody; otherwise single people. */
class Look {
  private readonly installed = new Map<number, Promise<InstalledOrganization | null>>();
  private readonly ownSignIns = new Map<number, Promise<boolean>>();
  private readonly located = new Map<string, Promise<RepositoryPlace | null>>();
  private readonly people = new Map<number, Promise<Map<number, GitHubPerson>>>();
  private readonly uses = new Map<number, Promise<Map<number, RepositoryUse>>>();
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

  /** Whether an organization has its own sign-in, which GitHub asks of people and GitSpace can't check. */
  singleSignOn(organization: InstalledOrganization): Promise<boolean> {
    return remembered(this.ownSignIns, organization.id, async () => hasSingleSignOn(await this.host.read(organization.installationId, true), organization.login));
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

  locate(project: JoinProject, repository: NumberedRepository, organization: InstalledOrganization): Promise<RepositoryPlace | null> {
    return remembered(this.located, `${organization.installationId}:${project.id}:${repository.name.toLowerCase()}`, () => this.host.locate(project.id, repository, organization.installationId));
  }

  async everyUse(place: RepositoryPlace): Promise<Map<number, RepositoryUse>> {
    return remembered(this.uses, place.number, async () => repositoryUses(await this.host.read(place.installationId, false), place.number));
  }

  async use(place: RepositoryPlace, person: GitHubPerson): Promise<RepositoryUse> {
    if (this.lists) return (await this.everyUse(place)).get(person.id) ?? null;
    return repositoryUse(await this.host.read(place.installationId, false), place.number, person);
  }

  /** Every repository of `project`, where GitSpace sees it; null when it can't see one. With `letIn`, whether `organization`'s
   * members can join, also null while one of them there waits for an Owner or Admin to accept it, which they are told. */
  async repositoriesOf(project: JoinProject, organization: InstalledOrganization, letIn: boolean): Promise<RepositoryPlace[] | null> {
    const places = await Promise.all(project.repositories.map((repository) => repository === null ? null : this.locate(project, repository, organization)));
    const seen = places.flatMap((place) => place ?? []);
    if (seen.length === 0 || seen.length < places.length) return null;
    if (!letIn || seen.every((place) => place.installationId !== organization.installationId || this.host.accepted(project.id, place.number))) return seen;
    this.host.entered(project.id, project.url ?? '', organization.login);
    return null;
  }

  /** `project`'s repositories in `organization`, each with the project and GitHub's number of it, as a preview names them for
   * whoever then turns joining on. */
  async repositoriesIn(project: JoinProject, organization: InstalledOrganization): Promise<string[]> {
    const places = await Promise.all(project.repositories.map((repository) => repository === null ? null : this.locate(project, repository, organization)));
    return places.flatMap((place) => place?.installationId === organization.installationId ? [`${project.id}:${place.number}`] : []);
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

/** Why the vault did not let somebody join, for their page; null for what is no answer to them. */
function refusalOf(code: string): JoinRefusal | null {
  if (code === 'JOIN_MEMBER') return 'member';
  if (code === 'JOIN_REMOVED') return 'removed';
  if (code === 'PASSKEY_EXISTS') return 'passkey';
  return code === 'JOIN_OFF' ? 'off' : null;
}

function randomToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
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
  /** What GitHub said of somebody who may want to join, by their number there; memory only. */
  private readonly said = new Map<number, { until: number; by: string; answer: Promise<May | Refused> }>();
  constructor(private readonly host: GitHubJoiningHost) {}

  private get vault() {
    return accountObject(this.host.env.CREDENTIALS, this.host.env.ACCOUNT_ID);
  }
  private get index() {
    return accountObject(this.host.env.USER_PROJECTS, this.host.env.ACCOUNT_ID);
  }

  private async projects(): Promise<JoinProject[]> {
    const [projects, numbers] = await Promise.all([this.index.list('active'), this.index.repositoryNumbers()]);
    return projects.map((project) => ({ id: project.id, name: project.name, url: project.repositoryReference, repositories: projectRepositories(project).map((entry) => {
      const name = entry.url === null ? null : githubRepositoryOf(entry.url);
      return name === null ? null : { name, number: numbers.find((kept) => kept.projectId === project.id && kept.repository === name.toLowerCase())?.number ?? null };
    }) }));
  }

  // ── The visit: the joining page, GitHub, and back ──

  /** Whether the page offers GitHub. */
  async open(): Promise<boolean> {
    return this.host.app() !== null && (await acrossRelease(() => this.vault.githubJoinRules())).some((rule) => rule.on);
  }

  /** Starts a visit. `cookie` ties GitHub's answer to the browser that started it: only it can go on, so an answer that
   * reaches any other browser is worth nothing there. */
  async start(client: string): Promise<JoinStarted> {
    const app = this.host.app();
    if (!app || !await this.open()) return { status: 'refused', reason: 'off' };
    const now = Date.now();
    for (const [known, window] of this.starts) if (window.since + 60_000 <= now) this.starts.delete(known);
    const window = this.starts.get(client) ?? { since: now, count: 0 };
    if (window.count >= VISITS_PER_MINUTE) return { status: 'refused', reason: 'busy' };
    this.starts.set(client, { since: window.since, count: window.count + 1 });
    const [state, secret, challenge] = [randomToken(), randomToken(), randomToken()];
    const hash = await secretHash(secret);
    this.host.sql.exec('DELETE FROM github_join_sign_ins WHERE expires_at <= ?', now);
    this.host.sql.exec('INSERT INTO github_join_sign_ins(state, secret_hash, challenge, expires_at) VALUES (?, ?, ?, ?)', state, hash, challenge, now + VISIT_MS);
    const url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', app.clientId);
    url.searchParams.set('redirect_uri', this.callback());
    url.searchParams.set('state', state);
    // GitHub asks which account, so somebody with two picks, and nobody goes through without seeing it.
    url.searchParams.set('prompt', 'select_account');
    return { status: 'ok', cookie: `${state}.${secret}`, url: url.href };
  }

  private callback(): string {
    return new URL('/github/callback', this.host.env.ACCOUNT_URL).href;
  }

  private async visit(cookie: string | null): Promise<VisitRow | null> {
    const [state = '', secret = ''] = (cookie ?? '').split('.');
    if (!state || !secret) return null;
    return this.host.sql.exec<VisitRow>('SELECT state, challenge, identity_json, cancelled, organization_id, request_id FROM github_join_sign_ins WHERE state = ? AND secret_hash = ? AND expires_at > ?', state, await secretHash(secret), Date.now()).toArray()[0] ?? null;
  }

  /** GitHub's answer to a visit; false when `state` is none of them. Its code is exchanged only for the browser that
   * started the visit, for the account's number, login and name; the token is dropped. */
  async receive(state: string, code: string, cookie: string | null): Promise<boolean> {
    if (this.host.sql.exec('SELECT 1 FROM github_join_sign_ins WHERE state = ?', state).toArray().length === 0) return false;
    const visit = await this.visit(cookie);
    const app = this.host.app();
    if (visit?.state !== state || visit.identity_json !== null || !app) return true;
    if (code === '') { this.host.sql.exec('UPDATE github_join_sign_ins SET cancelled = 1 WHERE state = ?', state); return true; }
    try {
      const identity = await acrossRelease(() => this.vault.githubIdentity(app.clientId, code, this.callback()));
      this.host.sql.exec('UPDATE github_join_sign_ins SET identity_json = ? WHERE state = ? AND identity_json IS NULL', JSON.stringify(identity), state);
    } catch (error) { console.error(JSON.stringify({ event: 'github_join_sign_in_failed', message: error instanceof Error ? error.message : String(error) })); }
    return true;
  }

  /** Whether the browser said who they are on GitHub already, so the page goes on where they were. */
  async going(cookie: string | null): Promise<boolean> {
    return (await this.visit(cookie))?.identity_json != null;
  }

  /** What became of the visit the browser is on: whether they may join, and what to make their passkey with; once they
   * asked, what became of that. When GitHub does not answer, the visit stays open to try again once it said who they are
   * (`login`). */
  async became(cookie: string | null): Promise<JoinAnswer> {
    const visit = await this.visit(cookie);
    if (!visit) return refusal('expired');
    const end = () => this.host.sql.exec('DELETE FROM github_join_sign_ins WHERE state = ?', visit.state);
    if (visit.request_id !== null) {
      const asked = await this.vault.githubJoinAsked(visit.request_id);
      if (asked?.state === 'waiting') return { status: 'waiting', name: asked.identity.name ?? asked.identity.login, login: asked.identity.login, since: asked.since };
      if (asked?.state === 'in') return { status: 'in', name: asked.name, projects: await this.held(asked.principalId) };
      end();
      return asked?.answer ?? refusal('expired');
    }
    if (visit.identity_json === null) { end(); return refusal(visit.cancelled === 1 ? 'cancelled' : 'unreachable'); }
    const identity = IdentitySchema.parse(JSON.parse(visit.identity_json));
    let may: May | Refused;
    try { may = await this.recently(identity); }
    catch (error) {
      console.error(JSON.stringify({ event: 'github_join_unread', message: error instanceof Error ? error.message : String(error) }));
      return refusal('unreachable', identity.login);
    }
    if (may.status === 'refused') { end(); return may; }
    this.host.sql.exec('UPDATE github_join_sign_ins SET organization_id = ? WHERE state = ?', may.rule.organizationId, visit.state);
    const roles = await this.index.projectRoles();
    const url = new URL(this.host.env.ACCOUNT_URL);
    const user = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${this.host.env.ACCOUNT_ID}:${identity.id}`))));
    return {
      status: 'may', name: identity.name?.trim() || identity.login, login: identity.login,
      projects: may.places.flatMap((place) => {
        const role = roles.find((candidate) => candidate.roleId === place.roleId);
        return role ? [{ projectId: place.projectId, project: may.names.get(place.projectId) ?? place.projectId, role: role.name, allowed: [...role.allowed] }] : [];
      }),
      passkey: { challenge: visit.challenge, rpId: url.hostname, user: { id: user, name: identity.login, displayName: `GitSpace (${url.hostname})` } },
    };
  }

  /** Asks to join with the passkey the browser made: they are in once a browser of an Owner or Admin signed for it. */
  async ask(cookie: string | null, ask: JoinAsk): Promise<JoinAnswer> {
    const visit = await this.visit(cookie);
    if (!visit || visit.identity_json === null) return refusal('expired');
    if (visit.request_id !== null) return this.became(cookie);
    const identity = IdentitySchema.parse(JSON.parse(visit.identity_json));
    if (visit.organization_id === null) return refusal('expired', identity.login);
    const asked = await this.vault.askGitHubJoin({ identity, organizationId: visit.organization_id, challenge: visit.challenge, ask });
    if (asked.status === 'error') {
      if (asked.error.code === 'INVALID_PASSKEY') throw new Error(asked.error.message);
      this.host.sql.exec('DELETE FROM github_join_sign_ins WHERE state = ?', visit.state);
      return refusal(refusalOf(asked.error.code) ?? 'off', identity.login);
    }
    this.host.sql.exec('UPDATE github_join_sign_ins SET request_id = ?, expires_at = ? WHERE state = ?', asked.value.requestId, Date.now() + JOIN_WAIT_MS, visit.state);
    return this.became(cookie);
  }

  /** Lets in somebody who asked, once GitHub says again that they may join, with what the browser of `actor` signed.
   * Throws, and they go on waiting, when GitHub does not answer, or an Owner or Admin has something to settle first. */
  async letIn(input: { requestId: string; signed: string }, actor: TeamActor): Promise<'in' | 'refused'> {
    const asked = await this.vault.githubJoinAsked(input.requestId);
    if (asked?.state !== 'waiting') return asked?.state === 'in' ? 'in' : 'refused';
    const { identity } = asked;
    const may = await this.may(identity, await this.known(identity));
    if (may.status === 'refused') { await this.vault.endGitHubJoin(input.requestId, may); return 'refused'; }
    const { rule } = may;
    const admitted = await this.vault.admitGitHubJoiner({ ...input, organizationId: rule.organizationId, writers: rule.writers, actor });
    if (admitted.status === 'error') {
      const reason = refusalOf(admitted.error.code);
      if (reason === null || reason === 'off') throw new Error(admitted.error.message);
      await this.vault.endGitHubJoin(input.requestId, refusal(reason, identity.login));
      return 'refused';
    }
    const { principalId } = admitted.value;
    // Their places in every organization they are in; if this stops short, their next request or the next look finishes it.
    const all = await this.standing(may.look, { principalId, githubId: identity.id, login: identity.login, organizationId: rule.organizationId }, may.rules).catch(() => null);
    await this.apply(principalId, identity, all?.places ?? may.places).catch(async (error: unknown) => {
      console.error(JSON.stringify({ event: 'github_join_unapplied', principalId, message: error instanceof Error ? error.message : String(error) }));
      await this.schedule(rule.organizationId, Date.now() + RETRY_MS);
    });
    return 'in';
  }

  /** What the team knows of somebody who may want to join: on it, kept out, or new; the rules and the projects now. */
  private async known(identity: GitHubIdentity): Promise<Known> {
    const [rules, [standing = 'free'], projects] = await Promise.all([this.vault.githubJoinRules(), this.vault.githubJoinStandings([identity]), this.projects()]);
    return { rules, standing, projects };
  }

  /** `may`, as GitHub answered in the last minute while the team knew the same of them: a page reads what became of its
   * visit as often as it likes. */
  private async recently(identity: GitHubIdentity): Promise<May | Refused> {
    const known = await this.known(identity);
    const by = JSON.stringify([identity.login, known]);
    const now = Date.now();
    for (const [id, kept] of this.said) if (kept.until <= now) this.said.delete(id);
    const said = this.said.get(identity.id);
    if (said?.by === by) return said.answer;
    const asked = { until: now + SAID_KEPT_MS, by, answer: this.may(identity, known) };
    this.said.set(identity.id, asked);
    asked.answer.catch(() => { if (this.said.get(identity.id) === asked) this.said.delete(identity.id); });
    return asked.answer;
  }

  /** Whether GitHub and this team let `identity` join now, and by which rule. */
  private async may(identity: GitHubIdentity, { rules, standing, projects }: Known): Promise<May | Refused> {
    if (standing === 'member' || this.host.app()?.owner?.toLowerCase() === identity.login.toLowerCase()) return refusal('member', identity.login);
    const open = rules.filter((rule) => rule.on);
    if (open.length === 0) return refusal('off', identity.login);
    const look = new Look(this.host, projects, false);
    let inside: string | null = null;
    let reads = false;
    let ownSignIn: string | null = null;
    for (const rule of open) {
      const organization = await look.organization(rule.organizationId);
      const person = organization === null ? null : await look.person(organization, identity.id);
      if (organization === null || person === null || !await look.includes(organization, person)) continue;
      // Told only to somebody in one of the organizations: to anyone else this team says nothing about its people.
      if (standing === 'removed') return refusal('removed', identity.login, organization.login, await this.owners());
      if (await look.singleSignOn(organization)) { ownSignIn ??= organization.login; continue; }
      inside ??= organization.login;
      const places = await this.places(look, organization, person, rule, new Set());
      if (places.some((place) => place.roleId !== null)) return { status: 'may', rule, rules, look, places, names: new Map(look.projects.map((project) => [project.id, project.name])) };
      reads ||= rule.writers && (await this.places(look, organization, person, { on: true, writers: false }, new Set())).some((place) => place.roleId !== null);
    }
    if (inside === null) return ownSignIn === null ? refusal('none', identity.login) : refusal('single-sign-on', identity.login, ownSignIn, await this.owners());
    return refusal(reads ? 'read-only' : 'no-project', identity.login, inside, await this.owners());
  }

  private async owners(): Promise<string[]> {
    return (await this.vault.teamPeople()).filter((person) => person.kind === 'person' && person.status === 'active' && person.accountRole === 'owner').flatMap((person) => person.displayName?.trim() || []);
  }

  /** Puts somebody new in their projects, names their profile and Git author, and marks the joining done, which audits it
   * and tells the Owners and Admins. Every step can run again. */
  private async apply(principalId: string, identity: Pick<GitHubIdentity, 'login' | 'name'>, places: readonly Place[]): Promise<void> {
    await this.index.followGitHub({ principalId, roles: places });
    const settings = principalObject(this.host.env.USER_SETTINGS, principalId);
    const current = await settings.get('github-join');
    if (!current.onboardingComplete) {
      const name = identity.name?.trim() || identity.login;
      const written = await settings.update('github-join', { expectedRevision: current.revision, onboardingComplete: true, profile: { ...current.profile, displayName: name }, git: current.git, defaults: current.defaults });
      if (written.status !== 'ok') throw new Error('Their settings changed while they joined');
    }
    await settings.beginJoining(null);
    this.host.savePersonLogin(principalId, identity.login);
    await this.vault.githubJoinApplied(principalId, (await this.index.principalProjects(principalId)).map((project) => ({ projectId: project.projectId, roleId: project.roleId })));
    const joiner = (await this.vault.githubJoiners()).find((candidate) => candidate.principalId === principalId);
    if (joiner) await this.schedule(joiner.organizationId, Date.now() + DAY_MS);
  }

  /** The projects somebody is in, as the joining page shows them. */
  private async held(principalId: string): Promise<JoinedProjects> {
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
   * sees and somebody accepted, by `rule` (none: joining was never on there). One it can't see all of, or that waits for an
   * Owner or Admin, is left out: nobody gets it, and nobody who has it loses it. */
  private async places(look: Look, organization: InstalledOrganization, person: GitHubPerson, rule: Pick<JoinRule, 'on' | 'writers'> | undefined, also: ReadonlySet<string>): Promise<Place[]> {
    const places: Place[] = [];
    for (const project of look.projects) {
      if (!also.has(project.id) && (await look.repositoriesIn(project, organization)).length === 0) continue;
      const repositories = await look.repositoriesOf(project, organization, rule?.on ?? false);
      if (repositories === null) continue;
      const uses = await Promise.all(repositories.map((repository) => look.use(repository, person)));
      places.push({ projectId: project.id, roleId: githubProjectRole(uses, rule?.writers ?? false) });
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
      const places = await this.places(look, organization, listed, rules.find((rule) => rule.organizationId === id), held);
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
    this.said.clear();
    const organization = (await this.host.organizations()).find((candidate) => candidate.installationId === installationId);
    if (organization) await this.soon(organization.id);
  }

  /** A project's repositories changed here, so who gets it did. */
  async projectsChanged(): Promise<void> {
    this.said.clear();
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
      const ownSignIn = organization.members && await look.singleSignOn(organization).catch(() => false);
      return {
        organizationId: organization.id, login: organization.login, installationId: organization.installationId, state: !organization.members ? 'approval' : ownSignIn ? 'single-sign-on' : touched ? 'ready' : 'no-projects',
        appAsks, kept: false, on: rule?.on ?? false, writers: rule?.writers ?? false, confirmed: rule?.confirmed ?? false, joined: joined(organization.id),
      };
    }));
    const gone = new Map(joiners.filter((joiner) => !organizations.some((organization) => organization.id === joiner.organizationId)).map((joiner) => [joiner.organizationId, joiner.organization]));
    return {
      app: app === null ? null : { name: app.name, settingsUrl: app.settingsUrl },
      organizations: [...shown, ...[...gone].map(([id, login]): JoinOrganization => {
        const rule = rules.find((candidate) => candidate.organizationId === id);
        return { organizationId: id, login, installationId: null, state: 'uninstalled', appAsks, kept: rule?.kept ?? false, on: rule?.on ?? false, writers: rule?.writers ?? false, confirmed: rule?.confirmed ?? false, joined: joined(id) };
      })],
      ...await this.vault.githubJoinShown(),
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
    for (const project of look.projects) if ((await look.repositoriesIn(project, organization)).length > 0) return true;
    return false;
  }

  async preview(input: { organizationId: number; writers: boolean }): Promise<JoinPreview> {
    const look = new Look(this.host, await this.projects(), true);
    const organization = await look.organization(input.organizationId);
    if (organization === null) throw new Error('This organization has not approved GitSpace’s Members permission, so GitSpace can’t see who is in it');
    const members = [...(await look.members(organization)).values()];
    const [standings, names, roles] = await Promise.all([
      this.vault.githubJoinStandings(members),
      memberNames(await this.host.read(organization.installationId, true), organization.login), this.index.projectRoles(),
    ]);
    const shown = (person: GitHubPerson) => ({ login: person.login, name: names.get(person.id) ?? null });
    const free = members.filter((_, position) => standings[position] === 'free').sort((left, right) => (names.get(left.id) ?? left.login).localeCompare(names.get(right.id) ?? right.login));
    const gets = new Map<number, number>();
    const projects: Array<JoinPreview['projects'][number]> = [];
    const all: string[] = [];
    for (const project of look.projects) {
      const there = await look.repositoriesIn(project, organization);
      if (there.length === 0) continue;
      all.push(...there);
      const places = await Promise.all(project.repositories.map(async (repository) => ({ repository, place: repository === null ? null : await look.locate(project, repository, organization) })));
      const outside = places.flatMap(({ repository, place }) => place === null ? [repository?.name ?? 'A repository that is not on GitHub'] : []);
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
      projects.push({ projectId: project.id, project: project.name, repositories: project.repositories.flatMap((repository) => repository?.name ?? []), outside, people: people.sort((left, right) => Number(left.roleId !== 'contributor') - Number(right.roleId !== 'contributor')), short });
    }
    return {
      organizationId: organization.id, writers: input.writers, people: gets.size, everywhere: [...gets.values()].filter((count) => count === projects.length).length, projects,
      elsewhere: [], onTeam: members.filter((_, position) => standings[position] === 'member').map(shown), shown: all,
    };
  }

  /** Who is not on the team and could join `project` with its (first) repository at `repositoryUrl`, and can't as it is: by
   * the repositories it has, or at all while it is archived; and GitHub's number of that repository, null where nobody can
   * join. Throws while GitHub doesn't say, and where GitSpace can't see a repository of an organization that is let in. */
  async couldJoin(project: CloudProjectSummary, repositoryUrl: string | null): Promise<{ number: number | null; people: RepositoryChangePreview['people'] }> {
    const rules = this.host.app() === null ? [] : (await this.vault.githubJoinRules()).filter((rule) => rule.on);
    if (rules.length === 0) return { number: null, people: [] };
    const names = projectRepositories(project).map((entry, position) => position === 0 ? repositoryUrl : entry.url).map((url) => url === null ? null : githubRepositoryOf(url));
    const [found, projects, roles] = await Promise.all([Promise.all(names.map((name) => name === null ? null : this.host.find(name))), this.projects(), this.index.projectRoles()]);
    const current = projects.find((candidate) => candidate.id === project.id);
    const look = new Look(this.host, [], true);
    const could = new Map<number, RepositoryChangePreview['people'][number]>();
    const can = new Set<number>();
    for (const rule of rules) {
      const organization = await look.organization(rule.organizationId);
      if (organization === null || await look.singleSignOn(organization)) continue;
      if (found.some((entry) => entry !== null && entry.place === null && entry.owner.toLowerCase() === organization.login.toLowerCase())) throw new Error(`GitSpace can’t see a repository in @${organization.login}`);
      const seen = found.flatMap((entry) => entry?.place ?? []);
      const after = seen.length === found.length && seen.some((place) => place.installationId === organization.installationId) ? seen : null;
      const before = current && (await look.repositoriesIn(current, organization)).length > 0 ? await look.repositoriesOf(current, organization, true) : null;
      const members = [...(await look.members(organization)).values()];
      const standings = await this.vault.githubJoinStandings(members);
      const called = await memberNames(await this.host.read(organization.installationId, true), organization.login);
      const roleBy = async (places: readonly RepositoryPlace[] | null, person: GitHubPerson) => places === null ? null : githubProjectRole(await Promise.all(places.map((place) => look.use(place, person))), rule.writers);
      for (const [position, person] of members.entries()) {
        if (standings[position] !== 'free') continue;
        if (await roleBy(before, person) !== null) can.add(person.id);
        const roleId = await roleBy(after, person);
        if (roleId !== null) could.set(person.id, { login: person.login, name: called.get(person.id) ?? null, roleId, role: roles.find((role) => role.roleId === roleId)?.name ?? roleId });
      }
    }
    const people = [...could].filter(([id]) => !can.has(id)).map(([, person]) => person);
    return { number: found[0]?.number ?? null, people: people.sort((left, right) => (left.name ?? left.login).localeCompare(right.name ?? right.login)) };
  }

  /** The organization that is let in and has one of `project`'s repositories, with its first at `repositoryUrl`; null when none
   * has. Whoever could join by it now does not matter here. Throws while GitHub doesn't say. */
  async letInBy(project: CloudProjectSummary, repositoryUrl: string | null): Promise<string | null> {
    const rules = this.host.app() === null ? [] : (await this.vault.githubJoinRules()).filter((rule) => rule.on);
    if (rules.length === 0) return null;
    const names = projectRepositories(project).map((entry, position) => position === 0 ? repositoryUrl : entry.url).flatMap((url) => (url === null ? null : githubRepositoryOf(url)) ?? []);
    const [found, organizations] = await Promise.all([Promise.all(names.map((name) => this.host.find(name))), this.host.organizations()]);
    for (const rule of rules) {
      const installed = organizations.find((organization) => organization.id === rule.organizationId);
      const login = installed?.login ?? rule.organization;
      if (found.some(({ place, owner }) => owner.toLowerCase() === login.toLowerCase() || (place !== null && place.installationId === installed?.installationId))) return login;
    }
    return null;
  }

  /** Turns joining on or off, or changes who may, as `actor`. An organization is let in only while GitSpace can see who is
   * in it, and never one with its own sign-in, which GitSpace can't check. The projects with a repository there that
   * `actor` was `shown`, with who gets them, let people in by it from then on (`RepositoryChanges.accept`). One that has
   * another repository since then waits to be decided. */
  async set(input: { organizationId: number; on: boolean; writers: boolean; signed: string | null; shown: readonly string[] }, actor: TeamActor): Promise<JoinState> {
    const rules = await this.vault.githubJoinRules();
    let login = rules.find((rule) => rule.organizationId === input.organizationId)?.organization ?? null;
    const accepted: string[] = [];
    const others: JoinProject[] = [];
    if (input.on) {
      const look = new Look(this.host, await this.projects(), false);
      const organization = await look.organization(input.organizationId);
      if (organization === null) throw new Error('This organization has not approved GitSpace’s Members permission, so nobody can join from it yet');
      if (await look.singleSignOn(organization)) throw new Error(`@${organization.login} has its own sign-in (SAML). GitSpace can’t check it, so nobody can join from there. Invite people instead.`);
      login = organization.login;
      for (const project of look.projects) {
        const there = await look.repositoriesIn(project, organization);
        if (there.length === 0) continue;
        if (there.every((repository) => input.shown.includes(repository))) accepted.push(project.id);
        else others.push(project);
      }
    }
    if (login === null) throw new Error('Nobody can join from this organization now');
    const set = await this.vault.setGitHubJoin({ ...input, organization: login, actor });
    if (set.status === 'error') throw new Error(set.error.message);
    if (input.on) {
      await this.host.accept(accepted, actor.principalId);
      for (const project of others) this.host.entered(project.id, project.url ?? '', login);
    } else this.host.stopped(login);
    this.said.clear();
    return this.state();
  }

  /** An Owner lets somebody who was removed join again. */
  async letBack(input: { principalId: string; login: string }, actor: TeamActor): Promise<JoinState> {
    const back = await this.vault.letGitHubBack({ ...input, actor });
    if (back.status === 'error') throw new Error(back.error.message);
    return this.state();
  }

  /** An Owner or Admin says who somebody they can't be kept out by number is on GitHub (`correct`), or that nobody can. */
  async settle(input: { principalId: string; login: string; correct: string | null }, actor: TeamActor): Promise<JoinState> {
    const login = input.correct === null ? null : typedLogin(input.correct);
    const id = login === null ? null : await this.host.accountNumber(login);
    if (login !== null && id === null) throw new Error(`Nobody on GitHub is called ${login}. Check their login.`);
    const settled = await this.vault.settleGitHubKeptOut({ principalId: input.principalId, login: input.login, correct: login === null || id === null ? null : { id, login }, actor });
    if (settled.status === 'error') throw new Error(settled.error.message);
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

function refusal(reason: JoinRefusal, login: string | null = null, organization: string | null = null, owners: string[] = []): Refused {
  return { status: 'refused', reason, login, organization, owners };
}
