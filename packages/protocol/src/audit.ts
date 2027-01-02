// The account audit log's taxonomy (TEAMS-DESIGN §4, §9): every row has a group (the log's kind filter) and an action.
// Actions are either written directly by the code that makes the change (team changes, prompts, phase moves, handle
// changes) or are the path of a procedure the RPC layer records after it succeeds (`PROCEDURE_AUDIT`). Pure data and
// functions: the worker stores and filters with them and the web renders with `auditSentence`.
import { z } from 'zod';
import { PHASE_LABEL, WorkspacePhaseSchema } from '@gitspace/protocol-workspace';
import type { GitSpaceProcedurePath } from './account-rpc.js';
import { accountRoleName, allowedEntryLabel, isAccountRole } from './teams.js';
import { botActorLabel } from './bots.js';
import { lengthText } from './secret-rules.js';

/** The log's kinds. `agent` (per-person MCP grants) has no actions yet (TEAMS-DESIGN step 9); `bot` holds bots' own
 * changes and their sponsors' approvals (step 10). */
export const AUDIT_GROUPS = ['team', 'prompt', 'comment', 'handle', 'phase', 'approval', 'resource', 'setting', 'agent', 'bot'] as const;
export type AuditGroup = typeof AUDIT_GROUPS[number];
const AUDIT_GROUP_SET: ReadonlySet<string> = new Set(AUDIT_GROUPS);
export function isAuditGroup(value: string): value is AuditGroup {
  return AUDIT_GROUP_SET.has(value);
}

/** The actions their own code writes, each in one group. */
const DIRECT_ACTIONS = {
  'person.role': 'team',
  'person.remove': 'team',
  'credential.revoke': 'team',
  /** A plugin of the team's, with everybody's (`people.disconnectApps`). */
  'plugin.disconnect': 'team',
  'domain.add': 'team',
  'domain.remove': 'team',
  /** The team named, or its name taken away: `name` and `before`, each null for none. */
  'team.name': 'team',
  'team.onboarding': 'team',
  'invite.create': 'team',
  'invite.resend': 'team',
  'invite.revoke': 'team',
  /** Someone's stored scripts, skills and secrets deleted after they left: `count`. */
  'person.stored-delete': 'team',
  /** An Owner made a sign-in link for `subject`, who had no passkey left. */
  'sign-in-link.create': 'team',
  /** What a lost device of `subject`'s held was cut off: `count`; each thing has its own row too. */
  'device.lost': 'team',
  /** Joining with GitHub. `github-join.set`: who in an `organization` may join (`who`: `everyone`, `writers`, `nobody`).
   * `github.join`: someone joined from `organization` as `login`, with `projects`; the browser of `signedBy` signed for
   * them. `github.let-back`: an Owner lets somebody who was removed join again, as `login`. `github.kept-out`: whom a
   * removal keeps out, which GitHub had no number for by `login`: `correct` theirs, empty when nobody could say.
   * `github.leave`: GitSpace ended the access of someone who left it. `github.role`: GitHub gave, changed or took a
   * project role (`to` empty: they are out). */
  'github-join.set': 'team',
  'github.join': 'team',
  'github.let-back': 'team',
  'github.kept-out': 'team',
  'github.leave': 'team',
  'github.role': 'team',
  /** An automation paused because the person who turned it on left: `automation` its name. */
  'automation.pause': 'setting',
  'project.member.add': 'team',
  'project.member.role': 'team',
  'project.member.remove': 'team',
  'project.member.join': 'team',
  'project-role.create': 'team',
  'project-role.update': 'team',
  'project-role.delete': 'team',
  'passkey.enroll': 'team',
  'passkey.revoke': 'team',
  /** A browser joined by an invitation, as the person themself; by a sign-in link (`signInLink`: its id) it is the act of
   * the Owner who made the link, and `subject` the person it signs in. */
  'device.join': 'team',
  'device.revoke': 'team',
  'mcp-token.create': 'team',
  'mcp-oauth.grant': 'team',
  'mcp-client.slice': 'team',
  'browser-invite.create': 'team',
  /** A paired Chrome unpaired: `subject` its owner (null for a team Chrome), `name` and `pairingId` the Chrome's. */
  'chrome.unpair': 'team',
  /** A refused passkey step-up. With `machine.refused`, the only refused attempts the log keeps (TEAMS-DESIGN step 4, Q-A7). */
  'step-up.failed': 'team',
  'prompt.submit': 'prompt',
  'prompt.steer': 'prompt',
  'prompt.cancel': 'prompt',
  'prompt.answer': 'prompt',
  'comment.stage': 'comment',
  'comment.browser': 'comment',
  /** An agent replied in a review thread on GitHub, resolved it, or both (`did`): `pullRequest` as `owner/name #12`. */
  'review-thread.answer': 'comment',
  'note.delete': 'comment',
  'note.dismiss': 'comment',
  'handle.claim': 'handle',
  'handle.release': 'handle',
  'handle.ask': 'handle',
  'handle.accept': 'handle',
  'handle.decline': 'handle',
  'handle.takeover': 'handle',
  'handle.assign': 'handle',
  'phase.move': 'phase',
  'approval.lifecycle': 'approval',
  'approval.plan': 'approval',
  'approval.guide': 'approval',
  'approval.space_api': 'approval',
  'approval.codemode_automation': 'approval',
  'site-credential.use': 'resource',
  'mcp.call': 'resource',
  'secret.create': 'resource',
  'secret.rotate': 'resource',
  'secret.delete': 'resource',
  /** A rule change; its row keeps `confirmedWith` (TEAMS-DESIGN step 7, Q-S10). */
  'secret.rule.set': 'resource',
  /** A value delivered through `channel` (`script` or `connection`): its name and scope, never the value. */
  'secret.use': 'resource',
  'secret.shell.open': 'resource',
  'secret.shell.drop': 'resource',
  'secret.autofill': 'resource',
  /** A project's Environment revisions: `n` the revision, `summary` its summary, `from` the revision rolled back to,
   * `proposed` the proposal's number when approving renumbered it, `reason` a decline's, `commit` the commit an import
   * read. */
  'environment.revision.save': 'setting',
  'environment.revision.rollback': 'setting',
  'environment.revision.propose': 'setting',
  'environment.revision.approve': 'setting',
  'environment.revision.decline': 'setting',
  'environment.revision.import': 'setting',
  /** Machine profiles (TEAMS-DESIGN §14): `profile` its name, `n` the version, `proposal` the proposal's id, `machine`
   * the machine's name, `reason` a decline's. A personal machine owner's own decisions are not recorded. */
  'machine-profile.propose': 'setting',
  'machine-profile.approve': 'setting',
  'machine-profile.decline': 'setting',
  'machine-profile.team-approve': 'setting',
  'machine-profile.machine-approve': 'setting',
  'machine-profile.machine-decline': 'setting',
  /** Approved scripts (TEAMS-DESIGN §14): `script` its name, `scriptId`, `n` the version, `scope` (`team`, `project`,
   * `personal`) with `for` the principal of a personal library, `revokedOld` the versions an approval revoked, `to`
   * the principals a version was forwarded to, `reason` a decline's or revoke's, `note` a request for changes. A request
   * about a version (`script.ask`) names its `kind` and `to`, `about` the value it is for and its `note`; its answer
   * (`script.answer`) `yes` or `no`, `from` who asked, and the `note`. A run (`script.run`) names its `runId`,
   * `machine`, typed `inputs` as `NAME=value` (never a secret) and its `exit` code, or `failed` with why. */
  'script.ask': 'approval',
  'script.answer': 'approval',
  'script.submit': 'approval',
  'script.approve': 'approval',
  'script.decline': 'approval',
  'script.changes': 'approval',
  'script.forward': 'approval',
  'script.edit': 'approval',
  'script.revoke': 'approval',
  'script.run': 'approval',
  /** A person answered (`script.prompt.answer`) or declined (`script.prompt.decline`) a run's prompt
   * (ENVIRONMENT-DESIGN §5): `script`, `n`, `runId`, `prompt` its name and `kind`; never the answer. */
  'script.prompt.answer': 'approval',
  'script.prompt.decline': 'approval',
  /** A person sent a program in a workspace the answer of a page it opened (`sign-in.send`), or declined
   * (`sign-in.decline`): `site` and `program`; never the address, which holds a code. */
  'sign-in.send': 'approval',
  'sign-in.decline': 'approval',
  /** A bot created, its profile edited, its sponsor changed (reassigned or taken over), or its sign-ins blocked when its
   * sponsor left or lost Admin. */
  'bot.create': 'bot',
  'bot.update': 'bot',
  'bot.reassign': 'bot',
  'bot.block': 'bot',
  /** A bot's client secret made, its secret replaced, or its slice widened or narrowed. */
  'bot.client-secret.create': 'bot',
  'bot.client-secret.rotate': 'bot',
  'bot.client-secret.slice': 'bot',
  /** One of a bot's sign-ins (a client secret or a client connected as it) revoked by someone who manages it. */
  'bot.signin.revoke': 'bot',
  /** A sponsor's answer to their bot's request to use its own secret for one use: `name` the secret, `workspace`, `use`
   * the use in words (`sponsorUseLine`), `requestId`; a denial's `reason`. Never the value. */
  'secret.sponsor.approve': 'bot',
  'secret.sponsor.deny': 'bot',
  /** A request a machine made with its own key and was refused, at most once a day for each `operation` and project:
   * `machine` its name, `machineId`, `why` in the words the machine was answered. */
  'machine.refused': 'resource',
  /** A person linked a Slack user to themselves, or unlinked one: `slackUserId`, its `name` and the Slack `team`. */
  'slack.link': 'resource',
  'slack.unlink': 'resource',
  /** Personal agent preferences saved: `revision` and `bytes` (UTF-8 length), never the text. */
  'settings.agent.set': 'setting',
} as const satisfies Readonly<Record<string, AuditGroup>>;
export type DirectAuditAction = keyof typeof DIRECT_ACTIONS;

/**
 * How a procedure is audited. `rpc`: the RPC layer appends one row, with the path as its action, after a successful
 * call. `handler`: its handler appends its own rows (with direct actions), inside or right after the change it makes.
 * `unrecorded`: a mutation that changes nothing anyone else sees or answers for, with the reason.
 */
export type AuditSpec =
  | { readonly group: AuditGroup; readonly writer: 'rpc' | 'handler' }
  | { readonly unrecorded: string };

const rpc = <G extends AuditGroup>(group: G) => ({ group, writer: 'rpc' }) as const;
const handler = <G extends AuditGroup>(group: G) => ({ group, writer: 'handler' }) as const;
const unrecorded = (reason: string): AuditSpec => ({ unrecorded: reason });
const resource = rpc('resource');
const setting = rpc('setting');
const approval = rpc('approval');
const team = handler('team');
const own = unrecorded('The caller’s own working state, seen by no one else');

/** Every public procedure's audit: null for a read (query or subscription), else its spec. Adding a contract requires
 * a decision here. */
export const PROCEDURE_AUDIT = {
  'runtime.snapshot': null,
  'runtime.draft': own,
  // Prompts carry their turn and excerpt from the workspace object (Q-A3); the session's prompt command too. An answer
  // that approves a lifecycle run or decides a plan writes `approval.lifecycle` or `approval.plan`, naming its approver.
  'runtime.submit': handler('prompt'),
  'runtime.cancel': handler('prompt'),
  'runtime.answer': handler('prompt'),
  'runtime.browserTrust': null,
  'runtime.watch': null,
  'runtime.session': handler('prompt'),
  // Listing services and reading their logs write no row (`recordedCall`).
  'runtime.services': resource,
  'runtime.sync': unrecorded('Copies the workspace between its caches; the agent’s work is recorded where it happens'),
  'runtime.attachment.cache.request': resource,
  'runtime.attachment.detach': resource,
  'machines': null,
  'machine.updateNotes': resource,
  'machine.updateAgentAttach': resource,
  'machine.createSandbox': resource,
  'machine.sleep': resource,
  'machine.resume': resource,
  'machine.destroy': resource,
  'machine.remove': resource,
  'machine.setOwner': resource,
  'machine.image.list': null,
  'machine.image.set': resource,
  'machine.image.retry': resource,
  'machine.image.cancel': resource,
  'machine.image.recover': resource,
  'machine.image.defaults.get': null,
  'machine.image.defaults.set': resource,
  // Machine profiles: a save, a proposal and each decision write their own `machine-profile.*` row, naming the profile
  // and the passkey that confirmed an approval; removing one is the RPC layer's row. A personal machine's owner's own
  // decision on it writes none.
  'machine.profiles.list': null,
  'machine.profiles.save': handler('setting'),
  'machine.profiles.remove': resource,
  'machine.profiles.propose': handler('setting'),
  'machine.profiles.approve': handler('setting'),
  'machine.profiles.decline': handler('setting'),
  'machine.profiles.approveForTeam': handler('setting'),
  'machine.profiles.machineDecision': handler('setting'),
  // Approved scripts: each decision writes its own `script.*` row, naming the script and the passkey that confirmed it.
  'scripts.list': null,
  'scripts.get': null,
  'scripts.approvers': null,
  'scripts.review': null,
  'scripts.approve': handler('approval'),
  'scripts.decline': handler('approval'),
  'scripts.requestChanges': handler('approval'),
  'scripts.forward': handler('approval'),
  'scripts.revoke': handler('approval'),
  'scripts.edit': handler('approval'),
  // A request about a version and its answer write their own `script.*` rows; opening a file is the reader's own.
  'scripts.standing': null,
  'scripts.asks': null,
  'scripts.openFile': unrecorded('Which files a person has read of a script waiting for approval'),
  'scripts.ask': handler('approval'),
  'scripts.answer': handler('approval'),
  'settings.get': null,
  'settings.git.get': null,
  'settings.update': unrecorded('A person’s own preferences'),
  'settings.reserveHandle': rpc('team'),
  'settings.runtime.get': null,
  'settings.runtime.set': resource,
  'settings.state': null,
  'settings.agent.get': null,
  'settings.agent.set': handler('setting'),
  'settings.steps.get': null,
  'settings.steps.set': own,
  'settings.square.get': null,
  'settings.square.set': own,
  'settings.joining.get': null,
  'settings.joining.set': own,
  'settings.sites.get': null,
  'settings.sites.change': approval,
  'inference.list': null,
  'inference.create': resource,
  'inference.update': resource,
  'inference.delete': resource,
  'inference.assign': resource,
  'inference.team': null,
  'inference.models': null,
  'inference.profile.create': resource,
  'inference.profile.save': resource,
  'inference.profile.default': resource,
  'inference.profile.project': resource,
  'inference.role.change': resource,
  'inference.assistant.set': resource,
  'speech.clip': own,
  'providers.list': null,
  'providers.login.start': resource,
  'providers.login.events': null,
  'providers.login.respond': resource,
  'providers.login.cancel': resource,
  'providers.logout': resource,
  'providers.account.disable': resource,
  'providers.account.enable': resource,
  'providers.account.remove': resource,
  'providers.apiKey.set': resource,
  'providers.keys.list': null,
  'providers.keys.replace': resource,
  'providers.keys.remove': resource,
  'providers.credits.enable': resource,
  'providers.usage': null,
  'providers.serviceUsage': null,
  'providers.models': null,
  'credits.view': null,
  'personal.providers.list': null,
  'personal.providers.login.start': resource,
  'personal.providers.login.events': null,
  'personal.providers.login.respond': resource,
  'personal.providers.login.cancel': resource,
  'personal.providers.account.disable': resource,
  'personal.providers.account.enable': resource,
  'personal.providers.account.remove': resource,
  'personal.providers.apiKey.set': resource,
  'personal.providers.usage': null,
  'personal.models.list': null,
  'personal.models.set': own,
  'devices.list': null,
  'devices.revoke': team,
  'people.list': null,
  'people.get': null,
  'people.setAccountRole': team,
  'people.remove': team,
  'people.presence': null,
  'people.connections': null,
  'people.revoke': team,
  'people.notices': null,
  'people.stars': null,
  'people.setStar': resource,
  'people.left.list': null,
  'people.left.leaveWorkspaces': unrecorded('The workspaces stay as they are, free to take'),
  'people.left.leaveProject': unrecorded('The project stays as it is, run by the Owners'),
  'people.left.deleteStored': team,
  'people.signInLink': team,
  'people.cutOff': team,
  'people.disconnectApps': team,
  'people.news': null,
  'people.clearNews': own,
  'bots.create': handler('bot'),
  'bots.update': handler('bot'),
  'bots.reassign': handler('bot'),
  // A sponsor's decision writes its own `secret.sponsor.approve|deny` row, naming the passkey that confirmed an approval.
  'bots.secretRequests.list': null,
  'bots.secretRequests.decide': handler('bot'),
  'board': null,
  'waitFor': null,
  'needsYou.list': null,
  'needsYou.clear': own,
  'needsYou.workspaces': null,
  'needsYou.putOff': own,
  'projects.members.list': null,
  'projects.members.add': team,
  'projects.members.setRole': team,
  'projects.members.remove': team,
  'projects.members.join': team,
  'projects.members.followGitHub': team,
  'projects.sites.get': null,
  'projects.sites.put': approval,
  'projects.sites.decide': approval,
  'projects.sites.remove': approval,
  'projects.sites.answer': approval,
  'projects.testPeople.get': null,
  'projects.testPeople.change': setting,
  'projectRoles.list': null,
  'projectRoles.create': team,
  'projectRoles.update': team,
  'projectRoles.delete': team,
  'team.onboarding.get': null,
  'team.onboarding.set': team,
  'team.onboarding.people': null,
  'team.onboarding.remind': unrecorded('It leaves a notice and changes nothing'),
  'team.name.set': team,
  'team.domains.list': null,
  'team.domains.add': team,
  'team.domains.remove': team,
  'team.join.get': null,
  'team.join.preview': null,
  'team.join.set': team,
  'team.join.keepPeople': unrecorded('The people stay as they are; only the reminder goes'),
  'team.join.waiting': null,
  'team.join.admit': team,
  'team.join.letBack': team,
  'team.join.settle': team,
  'team.repositories.list': null,
  'team.repositories.confirm': setting,
  'team.repositories.preview': null,
  'team.repositories.decide': setting,
  'invites.list': null,
  'invites.create': team,
  'invites.resend': team,
  'invites.revoke': team,
  'audit.list': null,
  'audit.export': null,
  'deployment.status': null,
  'deployment.launch': resource,
  'deployment.checkCanonical': unrecorded('Compares the release with the published one and changes nothing'),
  'deployment.discardLaunch': resource,
  'deployment.backToDefault': resource,
  'deployment.launchPublished': resource,
  'deployment.launchRelease': resource,
  'secrets.list': null,
  'secrets.put': resource,
  'secrets.delete': resource,
  'secrets.account.list': null,
  'secrets.account.put': resource,
  'secrets.account.delete': resource,
  'secrets.account.grant': resource,
  'secrets.account.revoke': resource,
  'secrets.rule.get': null,
  // `secret.rule.set`, with the step-up that confirmed it.
  'secrets.rule.set': handler('resource'),
  'secrets.personal.list': null,
  'secrets.personal.set': resource,
  'secrets.personal.delete': resource,
  'secrets.personal.rule.set': resource,
  'secrets.personal.asked': null,
  'secrets.personal.decline': resource,
  'secrets.bot.list': null,
  'secrets.bot.set': resource,
  'secrets.bot.delete': resource,
  'secrets.bot.rule.set': resource,
  'secrets.asks.list': null,
  'secrets.asks.set': resource,
  'secrets.asks.delete': resource,
  // `secret.rule.set` with scope `ask`, with the step-up that confirmed it.
  'secrets.asks.rule.set': handler('resource'),
  'secrets.asks.people': null,
  'secrets.asks.waiting': null,
  'secrets.asks.answer': resource,
  'secrets.uses': null,
  'configuration.values.get': null,
  'configuration.values.put': setting,
  'configuration.values.delete': setting,
  'environment.state': null,
  'environment.get': null,
  'environment.putBundle': setting,
  'environment.setProfile': setting,
  'environment.putValue': setting,
  'environment.deleteValue': setting,
  'environment.approve': approval,
  'environment.revokeApproval': approval,
  'environment.runChecks': resource,
  'environment.runPhase': resource,
  'environment.cancelRun': resource,
  'environment.runLog': null,
  'environment.serviceTokens': null,
  'environment.mintServiceToken': resource,
  'environment.rotateServiceTokenKey': resource,
  'environment.revokeServiceToken': resource,
  'environment.serviceShares': null,
  'environment.createServiceShare': resource,
  'environment.revokeServiceShare': resource,
  'environment.revisions.list': null,
  'environment.revisions.get': null,
  'environment.revisions.save': handler('setting'),
  'environment.revisions.rollBack': handler('setting'),
  'environment.revisions.propose': handler('setting'),
  'environment.revisions.approve': handler('setting'),
  'environment.revisions.decline': handler('setting'),
  'environment.revisions.import': handler('setting'),
  'environment.revisions.reimport': handler('setting'),
  'mcp.connections.list': null,
  'mcp.connections.create': resource,
  'mcp.connections.update': resource,
  'mcp.connections.setEnabled': resource,
  'mcp.connections.delete': resource,
  'mcp.connections.status': null,
  'mcp.connections.signIn': resource,
  'mcp.connections.test': resource,
  'mcp.assistant.get': null,
  'mcp.assistant.set': resource,
  'mcp.tools.list': null,
  'mcp.tools.call': unrecorded('Each use of a plugin is recorded where it is made (runtime-mcp.ts)'),
  'mcp.composio.setup.get': null,
  'mcp.composio.setup.put': resource,
  'mcp.composio.setup.delete': resource,
  'mcp.composio.catalog': null,
  'mcp.composio.authorize': resource,
  'mcp.composio.reconnect': resource,
  'mcp.composio.refresh': unrecorded('Reloads a plugin’s tool list from its provider'),
  'mcp.composio.tools': null,
  'mcp.composio.updateTools': resource,
  'mcp.composio.disconnect': resource,
  'storageIncidents.list': null,
  'storageIncidents.resume': resource,
  'storageIncidents.pause': resource,
  'storageIncidents.inspect': null,
  'github.state': null,
  'github.app.start': resource,
  'github.app.rotateKey': resource,
  'github.app.remove': resource,
  'github.install.start': resource,
  'github.request.cancel': resource,
  'github.request.record': resource,
  'github.installation.confirm': resource,
  'github.installation.uninstall': resource,
  'github.uninstalled.dismiss': resource,
  'github.removed.clear': resource,
  'github.person.set': resource,
  'github.person.get': null,
  'github.person.email': null,
  'github.person.signIn': unrecorded('Starts a sign-in on GitHub; github.person.connect, which completes it, is recorded'),
  'github.person.connect': resource,
  'github.person.token.set': resource,
  'github.person.disconnect': resource,
  'github.projectAccess': null,
  'github.repositoryAccess': null,
  'github.remoteAccess': null,
  'slack.get': null,
  'slack.credentials.set': resource,
  'slack.install': resource,
  'slack.disconnect': resource,
  'slack.channels.set': resource,
  'slack.channels.remove': resource,
  'slack.assistantView.set': resource,
  'slack.model.set': resource,
  'slack.links.get': null,
  'slack.link.preview': null,
  'slack.link.confirm': handler('resource'),
  'slack.link.remove': handler('resource'),
  'assistant.ask': unrecorded('The asker’s own assistant thread; each change it makes is a call of its own, recorded as theirs'),
  'assistant.wait': null,
  'assistant.browse': unrecorded('A cloud browser with nobody’s logins'),
  // A person's own chat is theirs alone, so nothing says when they asked or deleted.
  'assistant.chat.read': null,
  'assistant.chat.search': null,
  'assistant.chat.ask': unrecorded('The asker’s own chat; a change its answer makes is recorded as its own call'),
  'assistant.chat.follow': null,
  'assistant.chat.started': unrecorded('A note in the asker’s own chat; workspace.create is recorded'),
  'assistant.chat.delete': unrecorded('The asker’s own chat'),
  'assistant.chat.clear': unrecorded('The asker’s own chat'),
  'mcp.grants.list': null,
  'mcp.grants.own': null,
  'mcp.grants.put': setting,
  'mcp.grants.delete': setting,
  'mcp.discover': unrecorded('Probes a server address before anything is connected'),
  'automations.list': null,
  'automations.create': setting,
  'automations.update': setting,
  'automations.delete': setting,
  'automations.approve': approval,
  'automations.settlePaused': approval,
  'automations.runNow': setting,
  'automations.cancelRun': setting,
  'automations.retryRun': setting,
  'automations.runs': null,
  'automations.test': null,
  'automations.events': null,
  'automations.authors': null,
  'automations.runOnEvent': setting,
  'automations.link': setting,
  'automations.unlink': setting,
  'automations.updateSettings': setting,
  'automations.overview': null,
  'automations.exceptions.list': null,
  'automations.exceptions.set': setting,
  'automations.codemodeChannels': null,
  'automations.codemodeReceipts': null,
  'automations.resetCodemodeChannel': setting,
  'automations.fireCodemodeTimer': setting,
  'spaceApi.get': null,
  'spaceApi.approve': approval,
  'spaceApi.decline': approval,
  'spaceApi.save': setting,
  'spaceApi.disable': setting,
  'spaceApi.test': null,
  'spaceApi.call': unrecorded('A value keeps who wrote it, and the API the runs of its script'),
  'spaceApi.act': unrecorded('The call it makes is recorded as any other of the person’s'),
  'spaceApi.resetChannel': setting,
  'spaceApi.mintOidcToken': setting,
  'spaceApi.rotateOidcKeys': setting,
  'chatter.watch': null,
  // Chatter keeps its own posts; the log does not copy them (Q-A4).
  'chatter.post': unrecorded('Chatter keeps its posts'),
  'chatter.topics': null,
  'chatter.topicAct': rpc('comment'),
  'chatter.issues': null,
  'chatter.fileIssue': rpc('comment'),
  'chatter.volumes': null,
  'chatter.setVolume': unrecorded('A person’s own listening level'),
  'chatter.setProjectMute': unrecorded('A person’s own listening level'),
  'chatter.hearings': null,
  'chatter.digestPreview': null,
  'skills.list': null,
  'skills.update': setting,
  'skills.library': null,
  'skills.read': null,
  'skills.create': setting,
  'skills.edit': setting,
  'skills.configure': setting,
  'skills.assign': setting,
  'skills.delete': setting,
  'inspector.view': null,
  'inspector.transcript': null,
  'inspector.transcriptPage': null,
  'inspector.transcriptContent': null,
  'inspector.availability': null,
  'inspector.overview': null,
  'inspector.goal.put': setting,
  'inspector.goal.attachEvidence': setting,
  'inspector.requirement.setAcceptance': approval,
  'inspector.workflow.put': setting,
  'inspector.workflow.waiveGate': approval,
  'inspector.rubric.put': setting,
  'inspector.rubric.appendJudgment': approval,
  'inspector.journal.list': null,
  'inspector.journal.startPhase': setting,
  'inspector.journal.endPhase': setting,
  'inspector.journal.append': setting,
  'ghost.ask': null,
  'inspector.traces.bootstrap': resource,
  'inspector.traces.list': null,
  'inspector.traces.get': null,
  'inspector.traces.attach': setting,
  'inspector.guide.put': setting,
  'inspector.guide.putSection': setting,
  'inspector.guide.removeSection': setting,
  'inspector.guide.moveSection': setting,
  'inspector.guide.markSectionRead': own,
  'inspector.guide.diff': null,
  'inspector.guide.revisions': null,
  'inspector.guide.get': null,
  'inspector.guide.shares.list': null,
  'inspector.guide.shares.create': resource,
  'inspector.guide.shares.revoke': resource,
  'inspector.review.list': null,
  'inspector.repository.tree': null,
  'inspector.repository.treePage': null,
  'inspector.repository.status': null,
  'inspector.repository.file': null,
  'inspector.repository.diff': null,
  'inspector.resources.read': null,
  'inspector.resources.readPage': null,
  'inspector.artifacts.read': null,
  'inspector.artifacts.write': resource,
  'inspector.artifacts.import': resource,
  'inspector.artifacts.uploadBegin': unrecorded('An upload is recorded once, when it commits'),
  'inspector.artifacts.uploadChunk': unrecorded('An upload is recorded once, when it commits'),
  'inspector.artifacts.uploadCommit': resource,
  'inspector.artifacts.uploadAbort': unrecorded('An aborted upload leaves nothing'),
  'inspector.artifacts.readPage': null,
  'inspector.artifacts.file': null,
  'inspector.artifacts.versions': null,
  'inspector.artifacts.list': null,
  'inspector.artifacts.copyToProject': resource,
  'inspector.artifacts.delete': resource,
  'inspector.artifacts.shares.list': null,
  'inspector.artifacts.shares.create': resource,
  'inspector.artifacts.shares.revoke': resource,
  'project.list': null,
  'project.create': setting,
  'project.ensureGitSpace': unrecorded('Creates the team’s own GitSpace project when it is missing'),
  'project.archive': setting,
  'project.restore': setting,
  'project.setBaseBranch': setting,
  'project.setRepository': setting,
  'project.repositoryChange': null,
  'project.withdrawRepositoryChange': setting,
  'project.uncommittedFiles': null,
  'project.updateBase': setting,
  'project.resetBase': setting,
  'project.seed': setting,
  'project.seedOperation': null,
  'project.remote.refresh': unrecorded('Fetches the repository’s branches'),
  'project.remote.branches': null,
  'project.remote.checkInterval': null,
  'project.remote.setCheckInterval': setting,
  'project.remote.setFollowRewrites': setting,
  'project.remote.setAutoUpdateBase': setting,
  'project.delete': setting,
  'project.operation': null,
  'project.operations.retry': setting,
  'project.operations.dismiss': setting,
  'space.view': null,
  'workspace.create': setting,
  'workspace.retryCreate': setting,
  'workspace.archive': setting,
  'workspace.restore': setting,
  'workspace.delete': setting,
  'workspace.setRelations': rpc('phase'),
  'workspace.leaveStack': rpc('phase'),
  'workspace.disbandStack': rpc('phase'),
  'workspace.undoStackChange': rpc('phase'),
  'workspace.rename': setting,
  'workspace.openWith': setting,
  'workspace.pin': setting,
  'workspace.stackStatus': null,
  'workspace.search': null,
  'workspace.peek': null,
  'workspace.handle.read': null,
  'workspace.handle.claim': rpc('handle'),
  'workspace.handle.release': rpc('handle'),
  'workspace.handle.ask': rpc('handle'),
  'workspace.handle.decide': rpc('handle'),
  'workspace.handle.takeOver': rpc('handle'),
  'workspace.handle.assign': rpc('handle'),
  'workspace.saves.list': null,
  'workspace.saves.read': null,
  'workspace.notes.list': null,
  'workspace.notes.add': unrecorded('A note names its writer; the log keeps deletions of someone else’s and dismissals (Q-A4)'),
  'workspace.notes.edit': unrecorded('The writer’s own open note, which names them'),
  // A holder or a Lead deleting someone else's note is `note.delete`; a writer deleting their own open note leaves no trace.
  'workspace.notes.delete': handler('comment'),
  'workspace.notes.reply': unrecorded('A reply names its writer and stays under its note'),
  'workspace.notes.dismiss': handler('comment'),
  'workspace.notes.include': unrecorded('The note keeps who included it; the message that carries it is recorded as the holder’s prompt'),
  'workspace.notes.takeBack': unrecorded('The note is open again, as before it was included'),
  'workspace.data.list': null,
  'workspace.data.putBack': setting,
  'workspace.review.list': null,
  'workspace.review.get': null,
  'workspace.review.since': null,
  'workspace.review.owners': null,
  'workspace.review.ask': rpc('phase'),
  'workspace.review.mark': approval,
  'workspace.review.github': unrecorded('GitHub keeps the review, under the person’s own login'),
  'terminals.events': null,
  'terminals.live': null,
  'terminals.list': null,
  'terminals.create': resource,
  'terminals.read': null,
  'terminals.send': unrecorded('Keystrokes; the terminal’s opening and closing are recorded'),
  'terminals.stop': resource,
  'incidents.record': unrecorded('Reports a failure the caller saw'),
  'mail.config': null,
  'mail.contacts.list': null,
  'mail.contacts.upsert': setting,
  'mail.contacts.remove': setting,
  'mail.addresses.list': null,
  'mail.addresses.create': resource,
  'mail.addresses.close': resource,
  'mail.messages.list': null,
  'mail.messages.read': null,
  'mail.messages.send': resource,
  'mail.messages.saveAttachment': resource,
  'mail.blocked.list': null,
  'mail.blocked.dismiss': unrecorded('Dismissing a blocked-sender entry in one workspace mailbox'),
} as const satisfies Readonly<Record<GitSpaceProcedurePath, AuditSpec | null>>;

const AttachmentCall = z.object({ machineId: z.string().min(1) });
const ServicesCall = z.object({ command: z.object({ op: z.string(), machineId: z.string().optional(), name: z.string().optional() }) });
const ConfirmCall = z.object({ repository: z.string() });
const DecideCall = z.object({ accept: z.boolean() });
/** What the RPC layer's row says of a call beyond who, where and which procedure: the machine it names and `detail`, such as
 * how it decided; null when the call only reads. */
export function recordedCall(path: string, input: unknown): { machineId: string | null; detail: Readonly<Record<string, string>> } | null {
  if (path === 'runtime.attachment.cache.request' || path === 'runtime.attachment.detach') return { machineId: AttachmentCall.safeParse(input).data?.machineId ?? null, detail: {} };
  if (path === 'team.repositories.confirm') return { machineId: null, detail: { repository: ConfirmCall.safeParse(input).data?.repository ?? '' } };
  if (path === 'team.repositories.decide') return { machineId: null, detail: { decision: DecideCall.safeParse(input).data?.accept ? 'accepted' : 'declined' } };
  const command = path === 'runtime.services' ? ServicesCall.safeParse(input).data?.command : undefined;
  if (command === undefined) return { machineId: null, detail: {} };
  if (command.op === 'list' || command.op === 'logs') return null;
  return { machineId: command.machineId ?? null, detail: { op: command.op, ...(command.name === undefined ? {} : { service: command.name }) } };
}

/** The log keeps a row a year (Q-A2): the teams mock's “Kept for a year”. */
export const AUDIT_RETENTION_MS = 365 * 24 * 60 * 60_000;
/** An export holds at most this many rows (Q-A15). */
export const AUDIT_EXPORT_MAX_ROWS = 100_000;

type ProcedureAudit = typeof PROCEDURE_AUDIT;
/** The procedures the RPC layer records, each its own action. */
export type RecordedProcedurePath = { [P in keyof ProcedureAudit]: ProcedureAudit[P] extends { writer: 'rpc' } ? P : never }[keyof ProcedureAudit];
export type AuditAction = DirectAuditAction | RecordedProcedurePath;

const DIRECT_GROUPS: Readonly<Record<string, AuditGroup>> = DIRECT_ACTIONS;
const PROCEDURE_SPECS: Readonly<Record<string, AuditSpec | null>> = PROCEDURE_AUDIT;
/** The group `action` belongs to, or null when it is no action. */
function groupOf(action: string): AuditGroup | null {
  if (Object.hasOwn(DIRECT_GROUPS, action)) return DIRECT_GROUPS[action] ?? null;
  const spec = Object.hasOwn(PROCEDURE_SPECS, action) ? PROCEDURE_SPECS[action] : null;
  return spec && 'writer' in spec && spec.writer === 'rpc' ? spec.group : null;
}
export function isAuditAction(value: string): value is AuditAction {
  return groupOf(value) !== null;
}
export function auditGroup(action: AuditAction): AuditGroup {
  const group = groupOf(action);
  if (group === null) throw new Error(`Unknown audit action ${action}`);
  return group;
}

/** What a row says about its action: ids, names and short values, never a secret. */
export type AuditDetail = Readonly<Record<string, string | readonly string[] | null>>;
export const AuditDetailSchema = z.record(z.string(), z.union([z.string(), z.array(z.string()), z.null()]));

/** A change as its writer records it. `actor`: a principal id, or `system` for automations and the project agent.
 * `via`: the MCP client's label when a person acted through one; `viaDevice` its device. `subject`: the principal the
 * change concerns. `confirmedWith`: how the step-up the change took was satisfied: the passkey's credential id, `root`
 * (the recovery key) or `bootstrap` (no passkey yet, so none was due). `sponsor`: when the actor is a bot, its sponsor
 * at the time of the change. */
export interface AuditChange {
  readonly actor: string;
  readonly action: AuditAction;
  readonly subject: string | null;
  readonly detail: AuditDetail;
  readonly via?: string | null;
  readonly viaDevice?: string | null;
  readonly projectId?: string | null;
  readonly workspaceId?: string | null;
  readonly confirmedWith?: string | null;
  readonly sponsor?: string | null;
}
/** One row of the log. `uid`: the writer's idempotency key; appending a `uid` twice keeps the first. `at`: epoch ms. */
export interface AuditEntry {
  readonly uid: string;
  readonly at: number;
  readonly actor: string;
  readonly via: string | null;
  readonly viaDevice: string | null;
  readonly group: AuditGroup;
  readonly action: AuditAction;
  readonly projectId: string | null;
  readonly workspaceId: string | null;
  readonly subject: string | null;
  readonly confirmedWith: string | null;
  readonly sponsor: string | null;
  readonly detail: AuditDetail;
}
/** The actor of system work: automations, the project agent and machine-initiated turns. */
export const SYSTEM_ACTOR = 'system';

/** The row `change` makes at `at` under `uid`. */
export function auditEntry(uid: string, at: number, change: AuditChange): AuditEntry {
  const projectId = change.projectId ?? (typeof change.detail.projectId === 'string' ? change.detail.projectId : null);
  return {
    uid, at, actor: change.actor, via: change.via ?? null, viaDevice: change.viaDevice ?? null, group: auditGroup(change.action), action: change.action,
    projectId, workspaceId: change.workspaceId ?? null, subject: change.subject, confirmedWith: change.confirmedWith ?? null, sponsor: change.sponsor ?? null, detail: change.detail,
  };
}

/** Names for ids, as the reader resolves them: people (kept after removal), projects and project roles. */
export interface AuditNames {
  person(principalId: string): string;
  project(projectId: string): string;
  projectRole(roleId: string): string;
}
/** A row as the log reads it: who (with their MCP client) and what (naming the project). */
export interface AuditSentence {
  readonly actor: string;
  readonly text: string;
}

/** A person's name, possessive: “Theo’s”. */
function possessive(name: string): string {
  return `${name}’s`;
}
function text(detail: AuditDetail, key: string): string {
  const value = detail[key];
  return typeof value === 'string' ? value : '';
}
function accountRoleLabel(value: string): string {
  return isAccountRole(value) ? accountRoleName(value) : value;
}
/** “team secret STRIPE_KEY”, “project secret DATABASE_URL”, “their own secret STAGING_LOGIN”, from a secret row's
 * `scope` and `name`; “the ask GITHUB_PASSWORD” for the rule a project sets on a value it asks each holder for. */
function secretLabel(detail: AuditDetail): string {
  const scope = text(detail, 'scope');
  if (scope === 'ask') return `the ask ${text(detail, 'name')}`;
  if (scope === 'script') return `their login ${text(detail, 'name')}`;
  return `${scope === 'personal' ? 'their own' : scope} secret ${text(detail, 'name')}`;
}

/** What a change did that its procedure recorded, where the row says no more than that. Every such procedure has a line. */
const SAID: Readonly<Record<string, string>> = {
  'machine.updateNotes': 'Changed a machine’s notes',
  'machine.updateAgentAttach': 'Changed whether agents may attach a machine',
  'machine.createSandbox': 'Created a cloud machine',
  'machine.sleep': 'Put a machine to sleep',
  'machine.resume': 'Woke a machine up',
  'machine.destroy': 'Destroyed a machine',
  'machine.remove': 'Removed a machine',
  'machine.setOwner': 'Changed whose machine it is',
  'machine.image.set': 'Changed a cloud machine’s image',
  'machine.image.retry': 'Tried a cloud machine’s image change again',
  'machine.image.cancel': 'Canceled a cloud machine’s image change',
  'machine.image.recover': 'Recovered a cloud machine with another image',
  'machine.image.defaults.set': 'Changed the image of new cloud machines',
  'machine.profiles.remove': 'Removed a machine profile',
  'settings.reserveHandle': 'Reserved the team handle',
  'settings.runtime.set': 'Changed the runtime settings',
  'inference.create': 'Created an inference profile',
  'inference.update': 'Changed an inference profile',
  'inference.delete': 'Deleted an inference profile',
  'inference.assign': 'Gave a project an inference profile',
  'inference.profile.create': 'Created an inference profile',
  'inference.profile.save': 'Changed an inference profile',
  'inference.profile.default': 'Made an inference profile the team’s default',
  'inference.profile.project': 'Gave a project an inference profile',
  'inference.role.change': 'Renamed or deleted a model role',
  'inference.assistant.set': 'Changed what personal agents answer with',
  'providers.login.start': 'Started connecting a model provider for the team',
  'providers.login.respond': 'Answered a model provider’s sign-in for the team',
  'providers.login.cancel': 'Canceled connecting a model provider for the team',
  'providers.logout': 'Signed the team out of a model provider',
  'providers.account.disable': 'Turned off a model provider account of the team’s',
  'providers.account.enable': 'Turned on a model provider account of the team’s',
  'providers.account.remove': 'Removed a model provider account of the team’s',
  'providers.apiKey.set': 'Set an API key of the team’s for a model provider',
  'providers.keys.replace': 'Replaced a key of the team’s for a model provider everywhere',
  'providers.keys.remove': 'Deleted a key or sign-in of the team’s for a model provider everywhere',
  'providers.credits.enable': 'Turned on GitSpace credits',
  'personal.providers.login.start': 'Started connecting a model provider of their own',
  'personal.providers.login.respond': 'Answered a model provider’s sign-in of their own',
  'personal.providers.login.cancel': 'Canceled connecting a model provider of their own',
  'personal.providers.account.disable': 'Turned off a model provider account of their own',
  'personal.providers.account.enable': 'Turned on a model provider account of their own',
  'personal.providers.account.remove': 'Removed a model provider account of their own',
  'personal.providers.apiKey.set': 'Set an API key of their own for a model provider',
  'people.setStar': 'Changed a star',
  'deployment.launch': 'Launched a release',
  'deployment.discardLaunch': 'Discarded a launch',
  'deployment.backToDefault': 'Went back to the default release',
  'deployment.launchPublished': 'Launched a published release',
  'deployment.launchRelease': 'Launched a release',
  'secrets.put': 'Saved a project secret',
  'secrets.delete': 'Deleted a project secret',
  'secrets.account.put': 'Saved a team secret',
  'secrets.account.delete': 'Deleted a team secret',
  'secrets.account.grant': 'Turned a team secret on in a project',
  'secrets.account.revoke': 'Turned a team secret off in a project',
  'secrets.personal.set': 'Saved a secret of their own',
  'secrets.personal.delete': 'Deleted a secret of their own',
  'secrets.personal.rule.set': 'Limited a secret of their own',
  'secrets.personal.decline': 'Said they have no value for a secret',
  'secrets.bot.set': 'Saved a bot’s secret',
  'secrets.bot.delete': 'Deleted a bot’s secret',
  'secrets.bot.rule.set': 'Changed how a bot’s secret is used',
  'secrets.asks.set': 'Asked each person for a secret of their own',
  'secrets.asks.delete': 'Stopped asking each person for a secret',
  'secrets.asks.answer': 'Answered somebody who has no value for a secret',
  'configuration.values.put': 'Saved a value',
  'configuration.values.delete': 'Deleted a value',
  'environment.putBundle': 'Changed the environment',
  'environment.setProfile': 'Changed the environment’s profile',
  'environment.putValue': 'Saved an environment value',
  'environment.deleteValue': 'Deleted an environment value',
  'environment.approve': 'Approved an environment command or address',
  'projects.sites.put': 'Allowed or proposed a site for a project’s agents',
  'projects.sites.decide': 'Decided a proposed site',
  'projects.sites.remove': 'Took a site off a project’s list',
  'projects.sites.answer': 'Answered an agent that needed a site in Chrome',
  'projects.testPeople.change': 'Changed a project’s test people or its pretend sign-ins',
  'settings.sites.change': 'Changed which sites agents open in their Chrome',
  'environment.revokeApproval': 'Revoked an environment approval',
  'environment.runChecks': 'Ran the environment’s checks',
  'environment.runPhase': 'Ran a step of the environment',
  'environment.cancelRun': 'Canceled a run of the environment',
  'environment.mintServiceToken': 'Made an app token for a service',
  'environment.rotateServiceTokenKey': 'Changed the key that signs app tokens',
  'environment.revokeServiceToken': 'Revoked an app token',
  'environment.createServiceShare': 'Shared a service',
  'environment.revokeServiceShare': 'Stopped sharing a service',
  'mcp.connections.create': 'Added a plugin',
  'mcp.connections.update': 'Changed a plugin',
  'mcp.connections.setEnabled': 'Turned a plugin on or off',
  'mcp.connections.delete': 'Removed a plugin',
  'mcp.connections.signIn': 'Started signing in to a plugin',
  'mcp.connections.test': 'Tested a plugin',
  'mcp.assistant.set': 'Changed which plugins their personal agent uses',
  'mcp.composio.setup.put': 'Saved the Composio key',
  'mcp.composio.setup.delete': 'Deleted the Composio key',
  'mcp.composio.authorize': 'Started connecting a Composio plugin',
  'mcp.composio.reconnect': 'Reconnected a Composio plugin',
  'mcp.composio.updateTools': 'Changed what agents may do with a plugin',
  'mcp.composio.disconnect': 'Disconnected a Composio plugin',
  'mcp.grants.put': 'Changed where a plugin is on',
  'mcp.grants.delete': 'Removed a plugin’s setting in a project',
  'storageIncidents.resume': 'Resumed paused storage or dismissed its alert',
  'storageIncidents.pause': 'Paused the storage of a workspace or project',
  'github.app.start': 'Started making the GitHub App',
  'github.app.rotateKey': 'Changed the GitHub App’s key',
  'github.app.remove': 'Removed the GitHub App',
  'github.install.start': 'Started installing the GitHub App',
  'github.request.cancel': 'Canceled a GitHub request',
  'github.request.record': 'Recorded a GitHub request',
  'github.installation.confirm': 'Confirmed a GitHub installation',
  'github.installation.uninstall': 'Uninstalled the GitHub App from an account',
  'github.uninstalled.dismiss': 'Dismissed a GitHub installation that was uninstalled',
  'github.removed.clear': 'Cleared the list of removed GitHub installations',
  'github.person.set': 'Changed their GitHub login',
  'github.person.connect': 'Connected their GitHub account',
  'github.person.token.set': 'Saved their GitHub token',
  'github.person.disconnect': 'Disconnected their GitHub account',
  'slack.credentials.set': 'Saved the Slack app’s credentials',
  'slack.install': 'Installed the Slack app',
  'slack.disconnect': 'Disconnected the Slack app',
  'slack.channels.set': 'Changed a Slack channel',
  'slack.channels.remove': 'Removed a Slack channel',
  'slack.assistantView.set': 'Changed Slack’s assistant panel',
  'slack.model.set': 'Changed the model @GitSpace answers with in Slack',
  'automations.create': 'Created an automation',
  'automations.update': 'Changed an automation',
  'automations.delete': 'Deleted an automation',
  'automations.approve': 'Approved an automation',
  'automations.settlePaused': 'Decided about a paused automation',
  'automations.runNow': 'Ran an automation',
  'automations.cancelRun': 'Canceled an automation’s run',
  'automations.retryRun': 'Tried an automation’s run again',
  'automations.runOnEvent': 'Ran an automation on an event',
  'automations.link': 'Linked a pull request, issue or branch to a workspace',
  'automations.unlink': 'Unlinked a pull request, issue or branch from a workspace',
  'automations.updateSettings': 'Changed the automation settings',
  'automations.exceptions.set': 'Changed an automation for one workspace',
  'automations.resetCodemodeChannel': 'Reset an automation’s channel',
  'automations.fireCodemodeTimer': 'Ran an automation’s timer',
  'spaceApi.approve': 'Approved a space API',
  'spaceApi.decline': 'Declined a space API',
  'spaceApi.save': 'Saved a space API',
  'spaceApi.disable': 'Turned off a space API',
  'spaceApi.resetChannel': 'Reset a space API’s channel',
  'spaceApi.mintOidcToken': 'Made a sign-in token for a space API',
  'spaceApi.rotateOidcKeys': 'Changed the keys that sign a space API’s tokens',
  'chatter.topicAct': 'Changed a Chatter topic',
  'chatter.fileIssue': 'Filed an issue from Chatter',
  'skills.update': 'Changed a skill',
  'skills.create': 'Created a skill',
  'skills.edit': 'Edited a skill',
  'skills.configure': 'Changed where a skill is on',
  'skills.assign': 'Changed where a skill is on',
  'skills.delete': 'Deleted a skill',
  'inspector.goal.put': 'Saved a goal',
  'inspector.goal.attachEvidence': 'Added evidence to a goal',
  'inspector.requirement.setAcceptance': 'Accepted a requirement or took that back',
  'inspector.workflow.put': 'Saved a workflow',
  'inspector.workflow.waiveGate': 'Waived a workflow’s gate',
  'inspector.rubric.put': 'Saved a rubric',
  'inspector.rubric.appendJudgment': 'Added a judgment to a rubric',
  'inspector.journal.startPhase': 'Started a phase in the journal',
  'inspector.journal.endPhase': 'Ended a phase in the journal',
  'inspector.journal.append': 'Added to the journal',
  'inspector.traces.bootstrap': 'Made a token for trace sync',
  'inspector.traces.attach': 'Attached a trace',
  'inspector.guide.put': 'Saved a change guide',
  'inspector.guide.putSection': 'Changed a section of a change guide',
  'inspector.guide.removeSection': 'Removed a section of a change guide',
  'inspector.guide.moveSection': 'Moved a section of a change guide',
  'inspector.guide.shares.create': 'Shared a change guide',
  'inspector.guide.shares.revoke': 'Stopped sharing a change guide',
  'inspector.artifacts.write': 'Saved an artifact',
  'inspector.artifacts.import': 'Imported an artifact',
  'inspector.artifacts.uploadCommit': 'Uploaded an artifact',
  'inspector.artifacts.copyToProject': 'Copied an artifact to the project',
  'inspector.artifacts.delete': 'Deleted an artifact',
  'inspector.artifacts.shares.create': 'Shared an artifact',
  'inspector.artifacts.shares.revoke': 'Stopped sharing an artifact',
  'project.create': 'Created a project',
  'project.archive': 'Archived a project',
  'project.restore': 'Restored a project',
  'project.setBaseBranch': 'Changed the project’s base branch',
  'project.setRepository': 'Changed the project’s repository',
  'project.updateBase': 'Updated the project’s base',
  'project.resetBase': 'Reset the project’s base',
  'project.seed': 'Copied a repository into the project',
  'project.remote.setCheckInterval': 'Changed how often the repository is checked',
  'project.remote.setFollowRewrites': 'Changed whether the project follows rewritten history',
  'project.remote.setAutoUpdateBase': 'Changed whether the project’s base updates by itself',
  'project.delete': 'Deleted a project',
  'project.operations.retry': 'Tried a project operation again',
  'project.operations.dismiss': 'Dismissed a project operation',
  'workspace.create': 'Created a workspace',
  'workspace.retryCreate': 'Tried again to create a workspace',
  'workspace.archive': 'Archived a workspace',
  'workspace.restore': 'Restored a workspace',
  'workspace.delete': 'Deleted a workspace',
  'workspace.setRelations': 'Changed a workspace’s stack or labels',
  'workspace.leaveStack': 'Took a workspace out of its stack',
  'workspace.disbandStack': 'Disbanded a stack',
  'workspace.undoStackChange': 'Undid a change to a stack',
  'workspace.rename': 'Renamed a workspace',
  'workspace.openWith': 'Changed what a workspace opens with',
  'workspace.pin': 'Pinned a workspace beside the project agent, or put it back in its phase',
  'workspace.data.putBack': 'Put back a value a workspace keeps',
  'terminals.create': 'Opened a terminal',
  'terminals.stop': 'Stopped a terminal',
  'mail.contacts.upsert': 'Saved a mail contact',
  'mail.contacts.remove': 'Removed a mail contact',
  'mail.addresses.create': 'Created a mail address',
  'mail.addresses.close': 'Closed a mail address',
  'mail.messages.send': 'Sent a mail',
  'mail.messages.saveAttachment': 'Saved a mail’s attachment',
};
/** The sentence for one row, in the words of the teams mock's audit page. */
export function auditSentence(entry: AuditEntry, names: AuditNames): AuditSentence {
  const actorName = entry.actor === SYSTEM_ACTOR ? 'GitSpace' : botActorLabel(names.person(entry.actor), entry.sponsor === null ? null : names.person(entry.sponsor));
  const actor = entry.via ? `${actorName} via ${entry.via}` : actorName;
  const subject = entry.subject === null ? '' : names.person(entry.subject);
  const project = entry.projectId === null ? null : names.project(entry.projectId);
  const { detail } = entry;
  const role = (key: string) => names.projectRole(text(detail, key));
  const projectsOf = (value: string | readonly string[] | null | undefined): string[] => (Array.isArray(value) ? value : []).map((pair: string) => {
    const [projectId = '', roleId = ''] = pair.split(':');
    return `${names.projectRole(roleId)} in ${names.project(projectId)}`;
  });
  const inProject = project === null ? '' : ` in ${project}`;
  let said: string;
  let namesProject = false;
  switch (entry.action) {
    case 'person.role': said = `Changed ${possessive(subject)} team role: ${accountRoleLabel(text(detail, 'from'))} → ${accountRoleLabel(text(detail, 'to'))}`; break;
    case 'person.remove': said = `Removed ${subject} from the team. History keeps the name.`; break;
    case 'credential.revoke': said = text(detail, 'reason') === 'api-clients-ended'
      ? `Revoked ${possessive(subject)} API client ${text(detail, 'label')}: API clients ended 30 days after bots replaced them`
      : `Revoked ${possessive(subject)} ${text(detail, 'kind').replace('-', ' ')} ${text(detail, 'label')}`; break;
    case 'plugin.disconnect': said = `Disconnected the team’s plugin ${text(detail, 'label')}`; break;
    case 'domain.add': said = `Allowed invitations to ${allowedEntryLabel(text(detail, 'domain'))}`; break;
    case 'domain.remove': said = `Stopped allowing invitations to ${allowedEntryLabel(text(detail, 'domain'))}`; break;
    case 'team.onboarding': said = `Changed what new people do${text(detail, 'title') ? `: ${text(detail, 'title')}` : ''}`; break;
    case 'team.name': {
      const name = text(detail, 'name'), before = text(detail, 'before');
      said = name ? `Named the team ${name}${before ? `, before that ${before}` : ''}` : `Took the team’s name ${before} away`;
      break;
    }
    case 'invite.create': {
      const projects = projectsOf(detail.projects);
      said = `Invited ${text(detail, 'email')} with team role ${accountRoleLabel(text(detail, 'accountRole'))}${projects.map((entry) => ` · ${entry}`).join('')}`;
      namesProject = projects.length > 0;
      break;
    }
    case 'invite.resend': said = `Resent ${possessive(subject)} invitation`; break;
    case 'invite.revoke': said = `Revoked ${possessive(subject)} invitation`; break;
    case 'person.stored-delete': said = `Deleted what ${subject} had stored: ${text(detail, 'count')} ${text(detail, 'count') === '1' ? 'thing' : 'things'}`; break;
    case 'sign-in-link.create': said = `Made a sign-in link for ${subject}`; break;
    case 'device.lost': said = entry.subject === entry.actor ? 'Cut off a device they lost' : `Cut off a device ${subject} lost`; break;
    case 'github-join.set': {
      const who = text(detail, 'who');
      said = who === 'nobody' ? `Stopped people in @${text(detail, 'organization')} joining with GitHub` : `Let ${who === 'writers' ? 'people who can write' : 'people'} in @${text(detail, 'organization')} join with GitHub`;
      break;
    }
    case 'github.join': said = `Joined with GitHub as ${text(detail, 'login')}, from @${text(detail, 'organization')}${projectsOf(detail.projects).map((entry) => ` · ${entry}`).join('')}${text(detail, 'signedBy') ? `. ${possessive(names.person(text(detail, 'signedBy')))} browser signed for them` : ''}`; namesProject = true; break;
    case 'github.let-back': said = `Let ${subject} join with GitHub again, as ${text(detail, 'login')}`; break;
    case 'github.kept-out': said = text(detail, 'correct') ? `Said that ${subject}, removed as ${text(detail, 'login')}, is ${text(detail, 'correct')} on GitHub` : `Stopped keeping out ${text(detail, 'login')}, whom ${subject} was removed as: GitHub never said whose login it is`; break;
    case 'github.leave': said = `Removed ${subject} from the team, who left @${text(detail, 'organization')} on GitHub`; break;
    case 'github.role': said = text(detail, 'to') === '' ? `Took ${subject} out of ${project ?? ''}, as on GitHub`
      : text(detail, 'from') === '' ? `Added ${subject} to ${project ?? ''} as ${role('to')}, as on GitHub`
      : `Changed ${possessive(subject)} project role in ${project ?? ''}: ${role('from')} → ${role('to')}, as on GitHub`; namesProject = true; break;
    case 'team.repositories.confirm': said = `Confirmed ${text(detail, 'repository') || 'a repository'} as the repository`; break;
    case 'team.repositories.decide': said = `${text(detail, 'decision') === 'accepted' ? 'Accepted' : 'Declined'} the repository that waited`; break;
    case 'project.withdrawRepositoryChange': said = 'Put away a change of the repository'; break;
    case 'automation.pause': said = `Paused the automation ${text(detail, 'automation')}: ${subject}, who turned it on, left`; break;
    case 'project.member.add': said = `Added ${subject} to ${project ?? ''} as ${role('roleId')}${text(detail, 'inviteId') ? ' (invitation accepted)' : ''}`; namesProject = true; break;
    case 'project.member.role': said = `Changed ${possessive(subject)} project role in ${project ?? ''}: ${role('from')} → ${role('to')}`; namesProject = true; break;
    case 'project.member.remove': said = `Removed ${subject} from ${project ?? ''}`; namesProject = true; break;
    case 'project.member.join': said = `Joined ${project ?? ''} as ${role('roleId')}`; namesProject = true; break;
    case 'project-role.create': said = `Created project role ${text(detail, 'name')}`; break;
    case 'project-role.update': said = `Changed project role ${text(detail, 'name')}`; break;
    case 'project-role.delete': said = `Deleted project role ${role('roleId')}`; break;
    case 'passkey.enroll': said = `Added a passkey${text(detail, 'label') ? ` (${text(detail, 'label')})` : ''}`; break;
    case 'passkey.revoke': said = `Removed a passkey${text(detail, 'label') ? ` (${text(detail, 'label')})` : ''}`; break;
    case 'device.join': said = text(detail, 'signInLink') ? `Made the sign-in link that signed ${text(detail, 'label') || 'a browser'} in as ${subject}` : `Connected ${text(detail, 'label') || 'a device'}`; break;
    case 'device.revoke': said = `Signed out ${text(detail, 'label') || 'a device'}`; break;
    case 'mcp-token.create': said = `Created an MCP token${text(detail, 'label') ? ` for ${text(detail, 'label')}` : ''}`; break;
    case 'mcp-oauth.grant': said = `Connected ${text(detail, 'label') || 'an MCP client'}`; break;
    case 'mcp-client.slice': said = `${text(detail, 'change') === 'widen' ? 'Widened' : 'Narrowed'} the access of ${text(detail, 'label') || 'an MCP client'}`; break;
    case 'browser-invite.create': said = 'Created a browser invitation'; break;
    case 'chrome.unpair': said = entry.subject === null ? `Unpaired the team Chrome ${text(detail, 'name')}` : entry.subject === entry.actor ? `Unpaired their Chrome ${text(detail, 'name')}` : `Unpaired ${possessive(subject)} Chrome ${text(detail, 'name')}`; break;
    case 'step-up.failed': said = `A passkey confirmation failed for ${text(detail, 'purpose')}`; break;
    case 'machine.refused':
      said = `Refused ${text(detail, 'machine')} (${text(detail, 'operation')})${inProject}${typeof detail.workspace === 'string' ? `, workspace ${detail.workspace}` : ''}: ${text(detail, 'why')}${detail.last === undefined ? '' : ' Its further refusals of this operation today are not listed.'}`;
      namesProject = true;
      break;
    case 'prompt.submit': said = `Prompted ${text(detail, 'workspace') || 'a workspace'}: “${text(detail, 'excerpt')}”`; break;
    case 'prompt.steer': said = `Steered ${text(detail, 'workspace') || 'a workspace'}: “${text(detail, 'excerpt')}”`; break;
    case 'prompt.cancel': said = `Stopped the turn in ${text(detail, 'workspace') || 'a workspace'}`; break;
    case 'prompt.answer': said = `Answered the agent in ${text(detail, 'workspace') || 'a workspace'}`; break;
    case 'site-credential.use': said = `${text(detail, 'event') === 'saved' ? 'Saved a value' : 'Filled a value'} for ${text(detail, 'origin')} through secure input`; break;
    case 'mcp.call': said = `Called ${text(detail, 'tool')} on ${text(detail, 'connection') || 'an MCP connection'}${text(detail, 'outcome') === 'succeeded' ? '' : ` (${text(detail, 'outcome')})`}`; break;
    case 'secret.create': said = `Added ${secretLabel(detail)}`; break;
    case 'secret.rotate': said = `Rotated ${secretLabel(detail)}`; break;
    case 'secret.delete': said = `Deleted ${secretLabel(detail)}`; break;
    case 'secret.rule.set': said = `Changed the rule for ${secretLabel(detail)}: ${text(detail, 'rule')}`; break;
    case 'secret.use': said = text(detail, 'channel') === 'autofill' ? `Filled ${secretLabel(detail)} on ${text(detail, 'autofill')} · value not shown`
      : text(detail, 'channel') === 'shell' ? `Delivered ${secretLabel(detail)}, unlocked with ${text(detail, 'scope') === 'script' ? 'a script' : 'a passkey'}, to a command`
      : `Delivered ${secretLabel(detail)} to ${text(detail, 'channel') === 'connection' ? `the MCP connection ${text(detail, 'connection')}` : `the script ${text(detail, 'script')}`}`; break;
    case 'secret.shell.open': said = `Unlocked ${secretLabel(detail)} for ${lengthText(Number(text(detail, 'minutes')))}${text(detail, 'scope') === 'script' ? ` with the script ${text(detail, 'script')}` : ''}`; break;
    case 'secret.shell.drop': said = `Ended the unlock of ${secretLabel(detail)}`; break;
    case 'secret.autofill': said = `Filled ${secretLabel(detail)} on ${text(detail, 'origin')} · value not shown`; break;
    case 'environment.revision.save': said = `Saved Environment revision ${text(detail, 'n')}: “${text(detail, 'summary')}”`; break;
    case 'environment.revision.rollback': said = `Rolled the Environment back to revision ${text(detail, 'from')} as revision ${text(detail, 'n')}`; break;
    case 'environment.revision.propose': said = `Proposed Environment revision ${text(detail, 'n')}: “${text(detail, 'summary')}”`; break;
    case 'environment.revision.approve': said = `Approved proposed Environment revision ${text(detail, 'proposed') || text(detail, 'n')}${text(detail, 'proposed') ? ` as revision ${text(detail, 'n')}` : ''}`; break;
    case 'environment.revision.decline': said = `Declined proposed Environment revision ${text(detail, 'n')}: ${text(detail, 'reason')}`; break;
    case 'environment.revision.import': said = `Imported the repository at ${text(detail, 'commit').slice(0, 7)} as proposed Environment revision ${text(detail, 'n')}`; break;
    case 'machine-profile.propose': said = `Proposed machine profile ${text(detail, 'profile')}`; break;
    case 'machine-profile.approve': said = `Approved the proposed machine profile ${text(detail, 'profile')} as version ${text(detail, 'n')} for team machines`; break;
    case 'machine-profile.decline': said = `Declined the proposed machine profile ${text(detail, 'profile')}: ${text(detail, 'reason')}`; break;
    case 'machine-profile.team-approve': said = `Approved machine profile ${text(detail, 'profile')} version ${text(detail, 'n')} for team machines`; break;
    case 'machine-profile.machine-approve': said = `Approved machine profile ${text(detail, 'profile')} on ${text(detail, 'machine')}`; break;
    case 'machine-profile.machine-decline': said = `Declined machine profile ${text(detail, 'profile')} on ${text(detail, 'machine')}: ${text(detail, 'reason')}`; break;
    case 'script.submit': case 'script.approve': case 'script.forward': {
      const scope = text(detail, 'scope');
      const phrase = scope === 'team' ? 'for the team' : scope === 'personal' ? `for ${names.person(text(detail, 'for'))} only` : `for ${project ?? ''}`;
      const versions = Array.isArray(detail.revokedOld) ? detail.revokedOld : [];
      const to = (Array.isArray(detail.to) ? detail.to : []).map((principalId: string) => names.person(principalId));
      const named = `script ${text(detail, 'script')} v${text(detail, 'n')}`;
      said = entry.action === 'script.submit' ? `Asked to approve ${named} ${phrase}`
        : entry.action === 'script.forward' ? `Forwarded ${named} to ${to.join(', ')} to approve ${phrase}`
          : `Approved ${named} ${phrase}${versions.length > 0 ? ` · revoked ${versions.map((n: string) => `v${n}`).join(', ')}` : ''}`;
      namesProject = scope === 'project';
      break;
    }
    case 'script.ask': {
      const to = (Array.isArray(detail.to) ? detail.to : []).map((principalId: string) => names.person(principalId)).join(', ');
      const named = `script ${text(detail, 'script')} v${text(detail, 'n')}`;
      const kind = text(detail, 'kind');
      said = `${kind === 'check' ? `Asked ${to} to check ${named}` : kind === 'help' ? `Asked ${to} for help with ${named}` : `Told ${to} they have no ${text(detail, 'about')} for ${named}`}${text(detail, 'note') ? `: “${text(detail, 'note')}”` : ''}`;
      break;
    }
    case 'script.answer': said = `Answered ${names.person(text(detail, 'from'))} about script ${text(detail, 'script')} v${text(detail, 'n')}: ${text(detail, 'answer')}${text(detail, 'note') ? `, “${text(detail, 'note')}”` : ''}`; break;
    case 'script.decline': said = `Declined script ${text(detail, 'script')} v${text(detail, 'n')}: ${text(detail, 'reason')}`; break;
    case 'script.changes': said = `Asked for changes to script ${text(detail, 'script')} v${text(detail, 'n')}: ${text(detail, 'note')}`; break;
    case 'script.edit': said = `Edited script ${text(detail, 'script')} as v${text(detail, 'n')}`; break;
    case 'script.revoke': said = `Revoked script ${text(detail, 'script')}${text(detail, 'n') ? ` v${text(detail, 'n')}` : ''}${text(detail, 'reason') ? `: ${text(detail, 'reason')}` : ''}`; break;
    case 'script.prompt.answer': said = `Answered ${text(detail, 'prompt')} for script ${text(detail, 'script')} v${text(detail, 'n')} · answer not shown`; break;
    case 'script.prompt.decline': said = `Declined ${text(detail, 'prompt')} for script ${text(detail, 'script')} v${text(detail, 'n')}`; break;
    case 'sign-in.send': said = `Signed in at ${text(detail, 'site')} for ${text(detail, 'program')}`; break;
    case 'sign-in.decline': said = `Declined to sign in at ${text(detail, 'site')} for ${text(detail, 'program')}`; break;
    case 'script.run': {
      const inputs = Array.isArray(detail.inputs) ? detail.inputs : [];
      said = `Ran script ${text(detail, 'script')} v${text(detail, 'n')} on ${text(detail, 'machine')}${inputs.length > 0 ? ` with ${inputs.join(', ')}` : ''}`
        + (text(detail, 'exit') ? ` · exit ${text(detail, 'exit')}` : ` · failed: ${text(detail, 'failed')}`);
      break;
    }
    case 'bot.create': {
      const projects = projectsOf(detail.projects);
      said = `Created ${subject} (sponsored by ${names.person(text(detail, 'sponsor'))})${projects.map((entry) => ` · ${entry}`).join('')}`;
      namesProject = projects.length > 0;
      break;
    }
    case 'bot.update': said = `Edited ${subject}`; break;
    case 'bot.reassign': {
      const to = text(detail, 'to');
      said = `${to === entry.actor ? `Took over ${subject} as sponsor` : `Reassigned ${subject} to ${names.person(to)} as sponsor`}${text(detail, 'from') ? '' : text(detail, 'signIns') === 'expired' ? ' · its sign-ins had expired' : ' · its sign-ins work again'}`;
      break;
    }
    case 'bot.block': said = `Blocked ${possessive(subject)} sign-ins: its sponsor ${names.person(text(detail, 'from'))} ${text(detail, 'reason') === 'left' ? 'left the team' : 'lost Admin'}`; break;
    case 'bot.client-secret.create': said = `Created client secret ${text(detail, 'label')} for ${subject}`; break;
    case 'bot.client-secret.rotate': said = `Rotated ${possessive(subject)} client secret ${text(detail, 'label')}`; break;
    case 'bot.client-secret.slice': said = `${text(detail, 'change') === 'widen' ? 'Widened' : 'Narrowed'} the access of ${possessive(subject)} client secret ${text(detail, 'label')}`; break;
    case 'bot.signin.revoke': said = `Revoked ${possessive(subject)} sign-in ${text(detail, 'label')}`; break;
    case 'secret.sponsor.approve': said = `Approved ${possessive(subject)} use of ${text(detail, 'name')} in ${text(detail, 'workspace') || 'a workspace'}${text(detail, 'use') ? ` for ${text(detail, 'use')}` : ''}`; break;
    case 'secret.sponsor.deny': said = `Denied ${possessive(subject)} use of ${text(detail, 'name')} in ${text(detail, 'workspace') || 'a workspace'}${text(detail, 'use') ? ` for ${text(detail, 'use')}` : ''}${text(detail, 'reason') ? `: ${text(detail, 'reason')}` : ''}`; break;
    case 'slack.link': said = `Linked Slack user @${text(detail, 'name')} in ${text(detail, 'team')} to themselves`; break;
    case 'slack.unlink': said = `Unlinked Slack user @${text(detail, 'name')} in ${text(detail, 'team')}`; break;
    case 'settings.agent.set': said = `Saved agent preferences, revision ${text(detail, 'revision')} (${text(detail, 'bytes')} bytes)`; break;
    case 'handle.claim': said = text(detail, 'via') === 'created' ? `Created ${text(detail, 'workspace') || 'a workspace'} and holds its handle` : `Claimed the handle of ${text(detail, 'workspace') || 'a workspace'}`; break;
    case 'workspace.handle.claim': said = 'Claimed the handle of a workspace'; break;
    case 'handle.release': said = `Let go of ${possessive(subject)} handle of ${text(detail, 'workspace') || 'a workspace'}: removed from ${text(detail, 'removedFrom') === 'account' ? 'the team' : 'its project'}`; break;
    case 'workspace.handle.release': said = subject === '' ? 'Let go of the handle of a workspace' : `Let go of ${possessive(subject)} handle of a workspace`; break;
    case 'workspace.handle.ask': said = 'Asked for the handle of a workspace'; break;
    case 'workspace.handle.decide': said = 'Answered a request for the handle of a workspace'; break;
    case 'workspace.handle.takeOver': said = 'Took over the handle of a workspace'; break;
    case 'workspace.handle.assign': said = `Gave ${subject || 'someone'} the handle of a workspace`; break;
    case 'workspace.review.ask': said = 'Asked for a review of a workspace'; break;
    case 'workspace.review.mark': said = 'Said what they think of a workspace under review'; break;
    case 'review-thread.answer': said = `${text(detail, 'did') === 'resolved' ? 'Resolved a review comment' : text(detail, 'did') === 'replied' ? 'Replied to a review comment' : 'Replied to and resolved a review comment'} on ${text(detail, 'pullRequest')} from ${text(detail, 'workspace') || 'a workspace'}`; break;
    case 'note.delete': said = `Deleted ${possessive(subject)} note in ${text(detail, 'workspace') || 'a workspace'} as ${text(detail, 'as') === 'holder' ? 'a holder' : 'Lead'}: “${text(detail, 'excerpt')}”`; break;
    case 'note.dismiss': said = `Dismissed ${possessive(subject)} note in ${text(detail, 'workspace') || 'a workspace'}: “${text(detail, 'excerpt')}”`; break;
    case 'runtime.attachment.cache.request': said = `Attached ${text(detail, 'machine') || 'a machine'} to ${text(detail, 'workspace') || 'a workspace'}`; break;
    case 'runtime.attachment.detach': said = `Detached ${text(detail, 'machine') || 'a machine'} from ${text(detail, 'workspace') || 'a workspace'}`; break;
    case 'runtime.services': {
      const op = text(detail, 'op');
      const verb = op.startsWith('start') ? 'Started' : op.startsWith('stop') ? 'Stopped' : op === 'restart' ? 'Restarted' : 'Changed';
      said = `${verb} ${text(detail, 'service') ? `service ${text(detail, 'service')}` : 'services'} on ${text(detail, 'machine') || 'a machine'} for ${text(detail, 'workspace') || 'a workspace'}`;
      break;
    }
    case 'phase.move': {
      const phase = WorkspacePhaseSchema.safeParse(detail.to);
      said = `Moved ${text(detail, 'workspace') || 'a workspace'} into ${phase.success ? PHASE_LABEL[phase.data] : text(detail, 'to')}`;
      break;
    }
    default: said = `${(Object.hasOwn(SAID, entry.action) ? SAID[entry.action] : undefined) ?? entry.action}${text(detail, 'workspace') ? ` on ${text(detail, 'workspace')}` : ''}`;
  }
  const confirmed = entry.confirmedWith === null || entry.confirmedWith === 'bootstrap' ? ''
    : entry.confirmedWith === 'root' ? ' · confirmed with the recovery key' : ` · confirmed with ${possessive(actorName)} passkey`;
  return { actor, text: `${said}${namesProject ? '' : inProject}${confirmed}` };
}
