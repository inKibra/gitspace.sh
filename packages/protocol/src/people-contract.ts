// What People & roles reads beyond the people themselves: what someone who left the team left behind, and joining with
// GitHub (docs/TEAMS-DESIGN.md, "Leaving" and "Joining with GitHub"). In an organization on GitHub that has the team's
// App, an Owner or Admin may let its members join without an invitation. Each gets the projects whose repositories, all
// of them, they can use on GitHub, and GitHub's changes follow. Pure shapes and rules: the worker decides with them and
// the web shows the same.
import { sha256 } from '@noble/hashes/sha2.js';
import type { InputOf } from 'result-rpc';
import { z } from 'zod';
import { wire } from './json-wire.js';

// ── What someone left ──

/** What ended when someone left, for the list of what they left: `what` a step (`LEFT_STEPS`; a worker on a later release
 * may name others, which a page leaves out), `names` the things it ended, where they have names. `kept-out`: asking GitHub
 * whose the login is that whoever removed them named, so that account can't join with GitHub again. */
export const LEFT_STEPS = ['signed-out', 'automations', 'agents', 'handles', 'shares', 'plugins', 'chromes', 'bots', 'github', 'kept-out'] as const;
export type LeftStep = (typeof LEFT_STEPS)[number];
export function isLeftStep(value: string): value is LeftStep {
  return LEFT_STEPS.some((step) => step === value);
}
const LeftStepDoneCodec = wire.object({ what: wire.string, names: wire.array(wire.string) });
/** Someone who left the team, and what is theirs still. `by`: who removed them; null when they left `organization` on
 * GitHub and GitSpace ended their access. `done`: what ended; `unfinished`: the steps GitSpace has not finished yet and
 * keeps trying (`LEFT_STEPS`). `machines`: their computers. `automations`: those they had turned on, paused when they
 * left, with what each runs. `workspaces`: those they were driving that nobody drives since. `withoutLead`: projects
 * whose only Lead they were. `stored`: the names of their own scripts, skills and secrets, and whether their own chat
 * with GitSpace has anything in it; nobody can use or read them. An Admin reads what is in the projects they are in. */
export const LeftBehindCodec = wire.object({
  principalId: wire.string,
  name: wire.string,
  email: wire.nullable(wire.string),
  leftAt: wire.string,
  by: wire.nullable(wire.object({ principalId: wire.string, name: wire.string })),
  organization: wire.nullable(wire.string),
  done: wire.array(LeftStepDoneCodec),
  unfinished: wire.array(wire.string),
  machines: wire.array(wire.object({ machineId: wire.string, label: wire.string, online: wire.boolean })),
  automations: wire.array(wire.object({ projectId: wire.string, project: wire.string, automationId: wire.string, revision: wire.integer({ min: 1 }), name: wire.string, when: wire.string, does: wire.string })),
  workspaces: wire.array(wire.object({ projectId: wire.string, project: wire.string, workspaceId: wire.string, name: wire.string })),
  withoutLead: wire.array(wire.object({ projectId: wire.string, project: wire.string })),
  stored: wire.object({ scripts: wire.array(wire.string), skills: wire.array(wire.string), secrets: wire.array(wire.string), chat: wire.optional(wire.boolean) }),
});
export type LeftBehind = InputOf<typeof LeftBehindCodec>;
const words = new Intl.ListFormat('en-GB', { type: 'conjunction' });
/** How many things somebody left to sort out: their workspaces are one. */
export function leftCount(left: LeftBehind): number {
  return left.machines.length + left.automations.length + (left.workspaces.length ? 1 : 0);
}
/** Those things in words: "2 computers and 1 paused automation". */
export function leftWords({ machines, automations, workspaces }: LeftBehind): string {
  const counted = ([[machines.length, 'computer', ''], [automations.length, 'paused automation', ''], [workspaces.length, 'workspace', ' nobody is driving']] as const).filter(([count]) => count > 0);
  return words.format(counted.map(([count, one, more]) => `${count} ${one}${count === 1 ? '' : 's'}${more}`));
}

/** What a lost device held, cut off in one step: signed-in browsers, passkeys, MCP clients, the person's computers and
 * their Chromes, by id. */
export const CutOffFields = {
  devices: wire.array(wire.string), passkeys: wire.array(wire.string), mcpClients: wire.array(wire.string),
  machines: wire.array(wire.string), chromes: wire.array(wire.string),
};
export const CUT_OFF_KINDS = ['devices', 'passkeys', 'mcpClients', 'machines', 'chromes'] as const;
export type CutOff = Readonly<Record<(typeof CUT_OFF_KINDS)[number], readonly string[]>>;
/** What the step-up of a cut-off names after the person: a digest of everything it cuts off, in any order. */
export function cutOffDigest(cut: CutOff): string {
  const bytes = sha256(new TextEncoder().encode(JSON.stringify(CUT_OFF_KINDS.map((kind) => [...new Set(cut[kind])].sort()))));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
/** A sign-in link lasts a day. */
export const SIGN_IN_LINK_TTL_MS = 24 * 60 * 60_000;
/** How long after somebody else ended a person's last passkey a sign-in link for them takes a second Owner or the recovery
 * key, and how long someone must have had their team role to be that second person. */
export const SIGN_IN_LINK_WAIT_MS = 3 * 24 * 60 * 60_000;

// ── Joining with GitHub ──

/** Somebody who joined with GitHub: from which organization (its name now) and as whom. */
export const GitHubJoinerCodec = wire.object({ organization: wire.string, login: wire.string, joinedAt: wire.string });
export type GitHubJoiner = InputOf<typeof GitHubJoinerCodec>;
/** Who decides the project role of somebody who joined with GitHub: GitHub (`follows`), or the person who set it (`by`),
 * whose choice stays until someone chooses GitHub's again. */
export const RoleSourceCodec = wire.object({ follows: wire.boolean, by: wire.nullable(wire.string) });

/** An organization with the team's App. `state`: `ready`; `approval`: it has not approved the App's Members permission,
 * so GitSpace can't see who is in it (`appAsks` false: the App itself does not ask for it yet); `no-projects`: no
 * project has a repository there; `single-sign-on`: it has its own sign-in (SAML), which GitSpace can't check, so nobody
 * joins from it; `uninstalled`: the App is gone from it, people joined from it, and nothing tells GitSpace who leaves
 * (`kept`: someone chose to leave it so). `on`: its members may join, only those who can write with `writers`.
 * `confirmed`: whoever turned it on so signed for it and is an Owner or Admin still; without that no browser lets anybody
 * in. `joined`: how many people on the team joined from it. */
export const JoinOrganizationCodec = wire.object({
  organizationId: wire.integer({ min: 1 }), login: wire.string, installationId: wire.nullable(wire.integer({ min: 1 })),
  state: wire.enum(['ready', 'approval', 'no-projects', 'single-sign-on', 'uninstalled']), appAsks: wire.boolean, kept: wire.boolean,
  on: wire.boolean, writers: wire.boolean, confirmed: wire.boolean, joined: wire.integer({ min: 0 }),
});
export type JoinOrganization = InputOf<typeof JoinOrganizationCodec>;
/** Somebody removed by hand, who can't join with GitHub again: their account there, by GitHub's number, with its login
 * then. `githubId` null: GitSpace has no number to keep them out by, since GitHub has not said whose login it is, or knows
 * nobody by it (`notFound`); until it has, or somebody settles it (`team.join.settle`), nobody new gets in. `by`: who
 * removed them. */
export const KeptOutCodec = wire.object({ principalId: wire.string, name: wire.string, login: wire.string, githubId: wire.nullable(wire.integer({ min: 1 })), notFound: wire.boolean, by: wire.string, at: wire.string });
export type KeptOut = InputOf<typeof KeptOutCodec>;
/** `app`: the team's App, null before it is created; `settingsUrl` is where its owner changes what it asks for.
 * `waiting`: who asked to join and is not in yet. */
export const JoinStateCodec = wire.object({
  app: wire.nullable(wire.object({ name: wire.string, settingsUrl: wire.string })),
  organizations: wire.array(JoinOrganizationCodec),
  waiting: wire.array(wire.object({ requestId: wire.string, login: wire.string, name: wire.string, organization: wire.string, since: wire.string })),
  keptOut: wire.array(KeptOutCodec),
});
export type JoinState = InputOf<typeof JoinStateCodec>;

const JoinPersonCodec = wire.object({ login: wire.string, name: wire.nullable(wire.string) });
/** Who would join an organization's projects under a rule, read from GitHub now. `people`: how many could join, those in
 * at least one project. A project's `people` are who would get it and as what (`roleId`, `role`); `short`: those who can
 * use some of its repositories and not all, with the ones they lack. `outside`: repositories of the project GitSpace
 * can't read access of, so nobody gets it. `elsewhere`: the projects an Admin who asks is not in, with how many would get
 * each. `onTeam`: members on the team already, whom joining changes nothing for. `shown`: the projects' repositories this
 * was read for, which `team.join.set` takes back: the caller accepts that people join by those, now or later. */
export const JoinPreviewCodec = wire.object({
  organizationId: wire.integer({ min: 1 }), writers: wire.boolean, people: wire.integer({ min: 0 }), everywhere: wire.integer({ min: 0 }),
  projects: wire.array(wire.object({
    projectId: wire.string, project: wire.string, repositories: wire.array(wire.string), outside: wire.array(wire.string),
    people: wire.array(wire.object({ login: wire.string, name: wire.nullable(wire.string), roleId: wire.string, role: wire.string })),
    short: wire.array(wire.object({ login: wire.string, name: wire.nullable(wire.string), lacks: wire.array(wire.string) })),
  })),
  elsewhere: wire.array(wire.object({ project: wire.string, people: wire.integer({ min: 0 }) })),
  onTeam: wire.array(JoinPersonCodec), shown: wire.array(wire.string),
});
export type JoinPreview = InputOf<typeof JoinPreviewCodec>;

/** A project's repository whose name another repository has on GitHub since `since` (`number` is that one's). Until an
 * Owner or Admin points the project at the right one or confirms this one, nobody joins by it or loses a place, and
 * GitSpace makes no token and no share by it for the project. */
export const ChangedRepositoryCodec = wire.object({ projectId: wire.string, project: wire.string, repository: wire.string, number: wire.integer({ min: 1 }), since: wire.string });
export type ChangedRepository = InputOf<typeof ChangedRepositoryCodec>;
/** Who is not on the team and could join a project with GitHub once its repository is another one, and can't as it is.
 * `known` false while GitHub does not say who, or GitSpace can't see that repository; then nobody is named. `number`:
 * GitHub's number of that repository, null where it was not asked or is not known. */
export const RepositoryChangePreviewCodec = wire.object({
  known: wire.boolean, number: wire.nullable(wire.integer({ min: 1 })),
  people: wire.array(wire.object({ login: wire.string, name: wire.nullable(wire.string), roleId: wire.string, role: wire.string })),
});
export type RepositoryChangePreview = InputOf<typeof RepositoryChangePreviewCodec>;
/** A project's repository that waits for an Owner or Admin, since it belongs to `organization`, whose members can join with
 * GitHub (null: GitHub did not say whose it is). `askedBy`, by name: they are no Owner or Admin and asked for this other
 * repository, and `people` who are not on the team could join by it then (null: GitHub did not say). `askedBy` null: the
 * project has the repository already, and it came into the organization; until somebody decides, nobody joins the project
 * by it or loses it. `declinedBy`: by name; a declined one stays for the project's settings until somebody there puts it
 * away. */
export const WaitingRepositoryChangeCodec = wire.object({
  changeId: wire.string, projectId: wire.string, project: wire.string, repository: wire.string, repositoryUrl: wire.string, people: wire.nullable(wire.integer({ min: 0 })),
  organization: wire.nullable(wire.string), askedBy: wire.nullable(wire.string), askedAt: wire.string, declinedBy: wire.nullable(wire.string),
});
export type WaitingRepositoryChange = InputOf<typeof WaitingRepositoryChangeCodec>;
/** Why a repository of a project waits for an Owner or Admin, for whoever asked for it and for whoever decides. */
export function joinsByRepository(project: string, { organization, people }: Pick<WaitingRepositoryChange, 'organization' | 'people'>): string {
  if (organization === null) return `GitHub didn’t say whose repository that is, so GitSpace can’t tell who could join ${project} by it.`;
  const now = !people ? '' : ` ${people === 1 ? '1 person who isn’t' : `${people} people who aren’t`} on the team could right now.`;
  return `That repository belongs to @${organization}, whose members can join with GitHub. Whoever can use it there, now or later, could join ${project}.${now}`;
}

/** What GitHub did to who is on the team, for the Owners and Admins until each says Got it (`people.clearNews`, by `id`).
 * `joined`: they joined from `organization` with `projects`. `left`: they left it and are off the team. `stays`: they
 * left it, and are an Owner, whom only an Owner removes. `lost` and `gained`: a project GitHub took from them or gave
 * them since. `login`: theirs on GitHub, where GitSpace knows it. */
export const TeamNewsCodec = wire.object({
  id: wire.integer({ min: 1 }), at: wire.string, kind: wire.enum(['joined', 'left', 'stays', 'lost', 'gained']),
  principalId: wire.string, name: wire.string, login: wire.nullable(wire.string), organization: wire.string,
  projects: wire.array(wire.object({ projectId: wire.string, project: wire.string, role: wire.string })),
});
export type TeamNews = InputOf<typeof TeamNewsCodec>;

/** What GitHub lets a person do in a repository, as joining reads it. */
export type RepositoryUse = 'write' | 'read' | null;
/** The project role a person gets by GitHub: every repository of the project has to be open to them, and the weakest
 * decides. Someone who can write to all of them is a Contributor; someone who can only read one is a Viewer, or, with
 * `writers`, doesn't get the project. A project with no repository on GitHub gives nobody a role. Never Lead. */
export function githubProjectRole(uses: readonly RepositoryUse[], writers: boolean): 'contributor' | 'viewer' | null {
  if (uses.length === 0 || uses.some((use) => use === null)) return null;
  if (uses.every((use) => use === 'write')) return 'contributor';
  return writers ? null : 'viewer';
}

/** Why somebody signed in with GitHub can't join, for the page they came to. `none`: they are in no organization that may
 * join; `no-project`: they are in `organization` and can use no project's repositories; `read-only`: they can only read,
 * and only people who can write join; `removed`: somebody removed them from this team; `member`: they are on the team
 * already; `single-sign-on`: `organization` has its own sign-in, which GitSpace can't check; `off`: joining is off;
 * `expired`: too long since they signed in with GitHub or asked, or in another browser; `cancelled`: they did not let
 * GitHub say who they are; `unreachable`: GitHub did not answer; `passkey`: the passkey they made is somebody's already. */
export const JOIN_REFUSALS = ['none', 'no-project', 'read-only', 'removed', 'member', 'single-sign-on', 'off', 'expired', 'cancelled', 'unreachable', 'passkey'] as const;
export type JoinRefusal = (typeof JOIN_REFUSALS)[number];

/** The routes the joining page uses, on the account's own origin. `GET` the first: whether anyone may join, and whether
 * this browser said who they are on GitHub already (`going`). `POST` to `start` answers where on GitHub to say it; to
 * `state`, what became of it; to `ask`, with the passkey this browser made, asks to be let in. */
export const JOIN_API_PATH = '/v1/github-join';
export const JoinOpenSchema = z.object({ open: z.boolean(), going: z.boolean(), team: z.string().nullable() });
export const JoinStartSchema = z.object({ url: z.url() });
/** The page GitHub's answer leads back to. */
export const JOIN_RETURN_PARAM = 'github-join';
/** What the browser's authenticator made for the challenge of `may` (WebAuthn, base64url), and how it is reached. */
export const JoinAskSchema = z.object({
  attestation: z.object({ attestationObject: z.string().min(1).max(16_384), clientDataJSON: z.string().min(1).max(4_096) }),
  transports: z.array(z.string().min(1).max(32)).max(8),
});
export type JoinAsk = z.infer<typeof JoinAskSchema>;
const JoinedProjectsSchema = z.array(z.object({ projectId: z.string(), project: z.string(), role: z.string(), allowed: z.array(z.string()) }));
/** What became of it. `may`: GitHub says they may join, with these projects; what the browser makes their passkey with.
 * `waiting`: they asked, and are in once a browser of an Owner or Admin signed for that passkey. `in`: they are on the
 * team, and their passkey signs them in. `refused`: why not; `owners`, whom to ask, is named only to somebody in one of
 * the organizations. */
export const JoinAnswerSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('may'), name: z.string(), login: z.string(), projects: JoinedProjectsSchema, passkey: z.object({ challenge: z.string(), rpId: z.string(), user: z.object({ id: z.string(), name: z.string(), displayName: z.string() }) }) }),
  z.object({ status: z.literal('waiting'), name: z.string(), login: z.string(), since: z.number() }),
  z.object({ status: z.literal('in'), name: z.string(), projects: JoinedProjectsSchema }),
  z.object({ status: z.literal('refused'), reason: z.enum(JOIN_REFUSALS), login: z.string().nullable(), organization: z.string().nullable(), owners: z.array(z.string()) }),
]);
export type JoinAnswer = z.infer<typeof JoinAnswerSchema>;

/** Somebody who asked to join, as a browser of an Owner or Admin reads them to let them in (`team.join.admit`): who GitHub
 * says they are, by which organization, and the passkey they made. */
export const JoinRequestCodec = wire.object({
  requestId: wire.string, githubId: wire.integer({ min: 1 }), login: wire.string, name: wire.string, organizationId: wire.integer({ min: 1 }), organization: wire.string, since: wire.string,
  passkey: wire.object({ credentialId: wire.string, publicKey: wire.string, algorithm: wire.integer(), backupEligible: wire.boolean, transports: wire.array(wire.string) }),
});
export type JoinRequest = InputOf<typeof JoinRequestCodec>;
