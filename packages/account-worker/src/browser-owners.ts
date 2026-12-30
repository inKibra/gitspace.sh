// Whose a paired Chrome is and who may do what with it (TEAMS-DESIGN §4, §5, §7). A Chrome is the person's who paired it,
// or the team's when an Owner or Admin paired it as the team's. A person sees their own and the team's; Owners and
// Admins see every one. Its owner alone confirms, names and notes it, approves it for projects and gives it powers;
// a team Chrome's Owners and Admins manage it, and a project's Leads, Owners and Admins approve it there. Its owner and
// every Owner and Admin unpair it. A personal Chrome is used only in a turn that its owner alone wrote in, while they hold
// the workspace; automations and bots' turns use team Chromes only. A person makes one of their own Chromes their default;
// a project's default is a team Chrome. A call naming no Chrome uses the person's, then the project's (`defaultChrome`).
import type { RuntimeBrowserDefaultReason } from '@gitspace/protocol-runtime';
import { SYSTEM_ACTOR } from '@gitspace/protocol/audit';
import { PROCEDURE_POLICY, whyAccount, type AccountRole } from '@gitspace/protocol/teams';
import { accountObject } from './account-objects.js';
import { browserShareAccount } from './browser-share.js';
import { actingFor, workspaceHolders } from './acting-person.js';
import { projectRefusal } from './runtime-access.js';
import { needsYouChanged } from './needs-you/reader.js';
import { otherAuthors } from './turn-words.js';

/** What an Owner or Admin may do with team Chromes, and what Settings › Browsers' Team pairing takes: the account action
 * of `runtime.browserTrust`, the trust root a pairing is minted under. */
export const TEAM_BROWSER_ACTION = PROCEDURE_POLICY['runtime.browserTrust'].account;

/** A person or bot of the account as the relay names Chrome owners, with their account role. */
export interface BrowserPerson { principalId: string; name: string; bot: boolean; accountRole: AccountRole }

/** What the relay reads of the team, and tells it: its people; the one notice of the Chromes this release unpaired;
 * each Chrome unpaired, by `actor`, of `owner` (null: the team's), named `name`, audited and, when the actor is not
 * its owner, told to the owner; and that a Chrome waits for whoever manages it, or no longer does. */
export interface BrowserTeam {
  people(): Promise<readonly BrowserPerson[]>;
  chromesUnpaired(count: number): Promise<void>;
  chromeUnpaired(unpaired: { actor: string; owner: string | null; name: string; pairingId: string }): Promise<void>;
  chromeWaits(): Promise<void>;
}

/** A signed-in person acting on Chromes from GitSpace: their principal and account role. */
export interface BrowserViewer { principalId: string; accountRole: AccountRole }

/** Who a workspace's use of Chromes is for: `actor`, the person a turn acts as (null for an automation's or the
 * system's); the workspace's handle holders; `othersWrote`, whether another person wrote or answered in that turn; and
 * `noTurn`, asked for the Browser tab, what the holders' turns may use. */
export interface BrowserUse { actor: string | null; holders: readonly string[]; othersWrote?: boolean; noTurn?: boolean }

/** Whether `role` pairs and manages team Chromes (Owners and Admins). */
export function teamBrowserManager(role: AccountRole): boolean {
  return whyAccount(role, TEAM_BROWSER_ACTION) === null;
}

/** A Chrome as these rules read it: `owner` its owner's principal (null: the team's), `ownerName` their name, `name`
 * the Chrome's. */
export interface OwnedChrome { owner: string | null; ownerName: string; name: string }

/** Whose Chromes a conversation of workspace `workspaceId` may use now: the person it acts as (`actingFor`; null for an
 * automation's or the system's turn), the workspace's handle holders, and whether another person wrote in the turn. With
 * no conversation (the Browser tab), what its holders' turns may use. */
export async function workspaceBrowserUse(env: Env, storage: DurableObjectStorage, workspaceId: string, conversationId: string | null): Promise<BrowserUse> {
  const [holders, actor] = await Promise.all([workspaceHolders(env, workspaceId), conversationId === null ? null : actingFor(storage, conversationId)]);
  if (actor === null) return { actor: holders[0] ?? null, holders, noTurn: true };
  const othersWrote = actor.turnId !== null && otherAuthors(storage, actor.turnId).some(({ author, how }) => author !== SYSTEM_ACTOR && (how === 'wrote' || how === 'answered'));
  return { actor: actor.system ? null : actor.principalId, holders, othersWrote };
}

/** Whether `viewer` approves team Chromes in project `projectId`: an Owner or Admin, or one of its people whose project
 * role edits its settings (its Leads). */
export async function browserProjectManager(env: Env, viewer: BrowserViewer, projectId: string): Promise<boolean> {
  if (teamBrowserManager(viewer.accountRole)) return true;
  return projectRefusal(await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).projectAccess(viewer, projectId), 'project.settings') === null;
}

/** Whether `viewer` sees `chrome` in Settings › Browsers: the team's, their own, or any for an Owner or Admin. */
export function browserVisible(chrome: Pick<OwnedChrome, 'owner'>, viewer: BrowserViewer): boolean {
  return chrome.owner === null || chrome.owner === viewer.principalId || teamBrowserManager(viewer.accountRole);
}

/** Why `principalId` may not watch, take over, share or allow Everything on `chrome`; null when they may. A personal
 * Chrome's owner alone does; a team Chrome is left to the workspace's own rules (the handle, project roles). */
export function browserOwnerRefusal(chrome: OwnedChrome, principalId: string): string | null {
  return chrome.owner === null || chrome.owner === principalId ? null : `Only ${chrome.ownerName} does that on "${chrome.name}": it is their Chrome`;
}

/** Why `viewer` may not confirm, name or note `chrome`; null when they may: its owner, and for a team Chrome its Owners
 * and Admins. */
export function browserManageRefusal(chrome: OwnedChrome, viewer: BrowserViewer): string | null {
  if (chrome.owner === null) return teamBrowserManager(viewer.accountRole) ? null : `Owners and Admins manage the team’s Chrome "${chrome.name}"`;
  return browserOwnerRefusal(chrome, viewer.principalId);
}

/** Why `viewer` may not unpair `chrome`; null when they may: its owner, and every Owner and Admin (TEAMS-DESIGN §5). */
export function browserUnpairRefusal(chrome: OwnedChrome, viewer: BrowserViewer): string | null {
  if (chrome.owner === viewer.principalId || teamBrowserManager(viewer.accountRole)) return null;
  return chrome.owner === null ? `Owners and Admins unpair the team’s Chrome "${chrome.name}"` : `Only ${chrome.ownerName}, an Owner or an Admin unpairs "${chrome.name}"`;
}

/** Why `viewer` may not approve `chrome` for a project or change its powers there; null when they may. A personal
 * Chrome's owner alone decides; a team Chrome's are the project's Leads, Owners and Admins (`projectManager`). */
export function browserApproveRefusal(chrome: OwnedChrome, viewer: BrowserViewer, projectManager: boolean): string | null {
  if (chrome.owner === null) return projectManager ? null : `Approving the team’s Chrome "${chrome.name}" in a project takes one of its Leads, an Owner or an Admin`;
  return chrome.owner === viewer.principalId ? null : `Only ${chrome.ownerName} approves "${chrome.name}" for projects: it is their Chrome`;
}

/** Why `chrome` may not be a project's default; null when it may: a team Chrome only, since a person's Chrome is used
 * only in their own turns, in a workspace they hold. */
export function browserProjectDefaultRefusal(chrome: OwnedChrome): string | null {
  return chrome.owner === null ? null : `"${chrome.name}" is ${chrome.ownerName}’s Chrome, and a project’s default is a team Chrome: other people’s turns could not use it. ${chrome.ownerName} makes it their own default in Settings › You › Browsers`;
}

/** Why `viewer` may not make `chrome` their default Chrome; null when they may: it is their own. */
export function browserPersonDefaultRefusal(chrome: OwnedChrome, viewer: BrowserViewer): string | null {
  if (chrome.owner === viewer.principalId) return null;
  return chrome.owner === null ? `"${chrome.name}" is the team’s Chrome, and your default is one of your own Chromes. A project’s Leads, Owners and Admins make a team Chrome the project’s default`
    : `"${chrome.name}" is ${chrome.ownerName}’s Chrome, and your default is one of your own Chromes`;
}

/** The Chrome a call that names none uses, and why: among `usable` (the pairings approved for the project and available
 * to the turn), the default of the person the turn acts for (`personDefault`), else the project's (`projectDefault`),
 * else the only one; null when none of these picks one. */
export function defaultChrome(usable: readonly string[], personDefault: string | null, projectDefault: string | null): { pairingId: string; why: RuntimeBrowserDefaultReason } | null {
  if (personDefault !== null && usable.includes(personDefault)) return { pairingId: personDefault, why: 'person' };
  if (projectDefault !== null && usable.includes(projectDefault)) return { pairingId: projectDefault, why: 'project' };
  const [only, ...others] = usable;
  return only !== undefined && others.length === 0 ? { pairingId: only, why: 'only' } : null;
}

/** Why a workspace's agents may not use `chrome` for `use` now, null when they may: a team Chrome always; a personal one in
 * a turn that its owner alone wrote in, while they hold the workspace or nobody does. Several people can hold it, so
 * holding it alone lends nobody's Chrome to the others. `bot`: whether `use.actor` is a bot. */
export function browserUseRefusal(chrome: OwnedChrome, use: BrowserUse, bot: boolean): string | null {
  if (chrome.owner === null) return null;
  const only = `"${chrome.name}" is ${chrome.ownerName}’s Chrome, used only when ${chrome.ownerName} holds this workspace and asks for it`;
  const holds = use.holders.length === 0 || use.holders.includes(chrome.owner);
  if (use.noTurn) return holds ? null : only;
  if (use.actor === null) return `${only}; automations use team Chromes only`;
  if (bot) return `${only}; a bot’s turns use team Chromes only`;
  if (chrome.owner !== use.actor || !holds) return only;
  return use.othersWrote ? `${only}. Somebody else wrote in this turn too, so it takes a new message of ${chrome.ownerName}’s` : null;
}

/** The team as the relay reads it: its people from the vault, by display name, else email; the first Owner without
 * either by the account's name, as comments name them elsewhere; the notice to its Owners and Admins; and each unpair,
 * audited with its notice in the vault (`recordChromeUnpaired`). */
export function browserTeam(env: Env): BrowserTeam {
  const vault = () => accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  return {
    people: async () => {
      const people = await vault().teamPeople();
      const account = people.some(person => person.principalId === env.ACCOUNT_ID && !person.displayName && !person.email) ? await browserShareAccount(env).name() : null;
      return people.map((person) => ({ principalId: person.principalId, name: person.displayName ?? person.email ?? (person.principalId === env.ACCOUNT_ID && account ? account : person.principalId), bot: person.kind === 'bot', accountRole: person.accountRole }));
    },
    chromesUnpaired: async (count) => { await vault().leaveChromesUnpairedNotice(count); },
    chromeUnpaired: async (unpaired) => { await vault().recordChromeUnpaired(unpaired); },
    chromeWaits: () => needsYouChanged(env),
  };
}
