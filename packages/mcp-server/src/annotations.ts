// Reviewed against each handler's behavior, not its RPC kind. Read-only means no caller-visible change;
// internal housekeeping (cache refresh, lease renewal, one-time migration) does not count. Anything that runs an
// agent turn or arbitrary code is destructive and open-world; reversible selections are not destructive. Open-world
// covers third parties (Git remotes, model and OAuth providers, external MCP, Composio), not GitSpace or Cloudflare.
export type ToolAnnotation =
  | { readOnlyHint: true; openWorldHint: boolean }
  | { readOnlyHint: false; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
export const reviewedAnnotations: Record<string, ToolAnnotation> = {
  "github.state": { readOnlyHint: true, openWorldHint: false },
  "github.projectAccess": { readOnlyHint: true, openWorldHint: true },
  "github.repositoryAccess": { readOnlyHint: true, openWorldHint: true },
  "github.remoteAccess": { readOnlyHint: true, openWorldHint: true },
  "slack.get": { readOnlyHint: true, openWorldHint: false },
  "slack.disconnect": { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  "slack.channels.set": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  "slack.channels.remove": { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  "slack.assistantView.set": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "slack.model.set": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "slack.links.get": { readOnlyHint: true, openWorldHint: false },
  "slack.link.remove": { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  // It calls a model provider and makes what changes its asker asks for.
  "assistant.ask": { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  "assistant.wait": { readOnlyHint: true, openWorldHint: false },
  "assistant.browse": { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  "ghost.ask": { readOnlyHint: true, openWorldHint: false },
  "runtime.snapshot": { readOnlyHint: true, openWorldHint: false },
  "runtime.answer": { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  "inspector.requirement.setAcceptance": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "github.request.cancel": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "github.installation.confirm": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "github.installation.uninstall": { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  "github.app.remove": { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  "github.uninstalled.dismiss": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "github.removed.clear": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "github.person.set": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "github.person.get": { readOnlyHint: true, openWorldHint: false },
  "github.person.email": { readOnlyHint: true, openWorldHint: true },
  "github.person.token.set": { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  "github.person.disconnect": { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  "storageIncidents.list": { readOnlyHint: true, openWorldHint: false },
  "storageIncidents.inspect": { readOnlyHint: true, openWorldHint: false },
  "storageIncidents.pause": { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  "storageIncidents.resume": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "runtime.watch": { readOnlyHint: true, openWorldHint: false },
  "runtime.draft": { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  "runtime.submit": { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  "runtime.cancel": { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  "runtime.session": { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  "runtime.services": { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  "runtime.sync": { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  "runtime.attachment.cache.request": { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  "runtime.attachment.detach": { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  "machines": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "machine.updateNotes": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "machine.updateAgentAttach": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "machine.createSandbox": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "machine.sleep": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "machine.resume": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "machine.destroy": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "machine.remove": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "machine.setOwner": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false },
  "machine.image.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "machine.image.set": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "machine.image.retry": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": true
  },
  "machine.image.cancel": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "machine.image.recover": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "machine.image.defaults.get": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "machine.image.defaults.set": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "machine.profiles.list": { "readOnlyHint": true, "openWorldHint": false },
  "machine.profiles.save": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
  "machine.profiles.remove": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "machine.profiles.propose": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false },
  "machine.profiles.approve": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "machine.profiles.decline": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "machine.profiles.approveForTeam": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false },
  "machine.profiles.machineDecision": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false },
  "scripts.list": { "readOnlyHint": true, "openWorldHint": false },
  "scripts.get": { "readOnlyHint": true, "openWorldHint": false },
  "scripts.approvers": { "readOnlyHint": true, "openWorldHint": false },
  "scripts.review": { "readOnlyHint": true, "openWorldHint": false },
  "scripts.standing": { "readOnlyHint": true, "openWorldHint": false },
  "scripts.asks": { "readOnlyHint": true, "openWorldHint": false },
  "scripts.openFile": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
  "scripts.ask": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false },
  "scripts.answer": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false },
  "scripts.approve": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "scripts.decline": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "scripts.requestChanges": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "scripts.forward": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false },
  "scripts.revoke": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "scripts.edit": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false },
  "devices.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "devices.revoke": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "people.list": { "readOnlyHint": true, "openWorldHint": false },
  "people.get": { "readOnlyHint": true, "openWorldHint": false },
  "people.setAccountRole": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false },
  "people.remove": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "people.presence": { "readOnlyHint": true, "openWorldHint": false },
  "people.connections": { "readOnlyHint": true, "openWorldHint": false },
  "people.revoke": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "people.notices": { "readOnlyHint": true, "openWorldHint": false },
  "people.stars": { "readOnlyHint": true, "openWorldHint": false },
  "people.setStar": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
  "bots.create": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false },
  "people.left.list": { "readOnlyHint": true, "openWorldHint": false },
  "people.left.leaveWorkspaces": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
  "people.left.leaveProject": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
  "people.left.deleteStored": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false },
  "people.signInLink": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "people.cutOff": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false },
  "people.disconnectApps": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": true },
  "people.news": { "readOnlyHint": true, "openWorldHint": false },
  "people.clearNews": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
  "bots.update": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false },
  "bots.reassign": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false },
  "bots.secretRequests.list": { "readOnlyHint": true, "openWorldHint": false },
  "bots.secretRequests.decide": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false },
  "board": { "readOnlyHint": true, "openWorldHint": false },
  "waitFor": { "readOnlyHint": true, "openWorldHint": false },
  "needsYou.list": { "readOnlyHint": true, "openWorldHint": false },
  "needsYou.clear": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
  "needsYou.workspaces": { "readOnlyHint": true, "openWorldHint": false },
  "needsYou.putOff": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
  "projects.members.list": { "readOnlyHint": true, "openWorldHint": false },
  "projects.members.add": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false },
  "projects.members.setRole": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false },
  "projects.members.remove": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "projects.members.join": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false },
  "projects.members.followGitHub": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": true },
  "projects.sites.get": { "readOnlyHint": true, "openWorldHint": false },
  "projects.sites.put": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
  "projects.sites.decide": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "projects.sites.remove": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false },
  "projects.sites.answer": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false },
  "projects.testPeople.get": { "readOnlyHint": true, "openWorldHint": false },
  "projects.testPeople.change": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "settings.sites.get": { "readOnlyHint": true, "openWorldHint": false },
  "settings.sites.change": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false },
  "projectRoles.list": { "readOnlyHint": true, "openWorldHint": false },
  "projectRoles.create": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false },
  "projectRoles.update": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false },
  "projectRoles.delete": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "team.name.set": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
  "team.domains.list": { "readOnlyHint": true, "openWorldHint": false },
  "team.domains.add": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false },
  "team.domains.remove": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "team.join.get": { "readOnlyHint": true, "openWorldHint": false },
  "team.join.preview": { "readOnlyHint": true, "openWorldHint": true },
  "team.join.set": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true },
  "team.join.keepPeople": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
  "team.join.waiting": { "readOnlyHint": true, "openWorldHint": false },
  "team.join.admit": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true },
  "team.join.letBack": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
  "team.join.settle": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true },
  "team.repositories.list": { "readOnlyHint": true, "openWorldHint": false },
  "team.repositories.confirm": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true },
  "team.repositories.preview": { "readOnlyHint": true, "openWorldHint": true },
  "team.repositories.decide": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": true },
  "invites.list": { "readOnlyHint": true, "openWorldHint": false },
  "invites.create": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false },
  "invites.resend": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": false },
  "invites.revoke": { "readOnlyHint": false, "destructiveHint": true, "idempotentHint": true, "openWorldHint": false },
  "audit.list": { "readOnlyHint": true, "openWorldHint": false },
  "audit.export": { "readOnlyHint": true, "openWorldHint": false },
  "deployment.status": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "deployment.launch": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "deployment.checkCanonical": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "deployment.discardLaunch": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "deployment.backToDefault": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "deployment.launchPublished": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": true
  },
  "deployment.launchRelease": { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  "incidents.record": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "settings.get": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "settings.git.get": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "settings.update": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "settings.agent.get": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "settings.agent.set": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "settings.reserveHandle": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "settings.runtime.get": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "settings.runtime.set": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "settings.state": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inference.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inference.create": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inference.update": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "inference.delete": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "inference.assign": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "inference.team": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inference.models": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inference.profile.create": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inference.profile.save": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "inference.profile.default": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "inference.profile.project": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "inference.role.change": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inference.assistant.set": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "speech.clip": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "providers.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "providers.logout": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "providers.account.disable": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "providers.account.enable": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "providers.account.remove": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "providers.keys.list": { readOnlyHint: true, openWorldHint: false },
  "providers.keys.replace": { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  "providers.keys.remove": { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  "providers.apiKey.set": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "providers.credits.enable": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "providers.usage": {
    "readOnlyHint": true,
    "openWorldHint": true
  },
  "providers.serviceUsage": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "providers.models": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "credits.view": {
    "readOnlyHint": true,
    "openWorldHint": true
  },
  "personal.providers.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "personal.providers.account.disable": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "personal.providers.account.enable": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "personal.providers.account.remove": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "personal.providers.apiKey.set": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "personal.providers.usage": {
    "readOnlyHint": true,
    "openWorldHint": true
  },
  "personal.models.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "personal.models.set": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "secrets.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "secrets.put": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "secrets.delete": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "secrets.account.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "secrets.account.put": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "secrets.account.delete": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "secrets.account.grant": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "secrets.account.revoke": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "secrets.rule.get": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "secrets.rule.set": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "secrets.uses": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "secrets.personal.asked": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "secrets.personal.decline": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "secrets.asks.people": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "secrets.asks.waiting": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "secrets.asks.answer": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "secrets.personal.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "secrets.personal.set": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "secrets.personal.delete": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "secrets.personal.rule.set": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "secrets.bot.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "secrets.bot.set": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "secrets.bot.delete": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "secrets.bot.rule.set": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "secrets.asks.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "secrets.asks.set": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "secrets.asks.delete": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "secrets.asks.rule.set": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "configuration.values.get": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "configuration.values.put": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "configuration.values.delete": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "environment.state": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "environment.get": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "environment.putBundle": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "environment.setProfile": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "environment.putValue": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "environment.deleteValue": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "environment.approve": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "environment.revokeApproval": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "environment.runChecks": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "environment.runPhase": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "environment.cancelRun": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "environment.runLog": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "environment.serviceTokens": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "environment.mintServiceToken": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "environment.rotateServiceTokenKey": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "environment.revokeServiceToken": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "environment.serviceShares": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "environment.createServiceShare": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "environment.revokeServiceShare": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "environment.revisions.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "environment.revisions.get": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "environment.revisions.save": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "environment.revisions.rollBack": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "environment.revisions.propose": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "environment.revisions.approve": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "environment.revisions.decline": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "environment.revisions.import": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "environment.revisions.reimport": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "mcp.connections.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "mcp.connections.create": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": true
  },
  "mcp.connections.update": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "mcp.connections.setEnabled": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "mcp.connections.delete": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "mcp.connections.status": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "mcp.connections.test": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "mcp.assistant.get": { "readOnlyHint": true, "openWorldHint": false },
  "mcp.assistant.set": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
  "mcp.composio.setup.get": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "mcp.composio.setup.put": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "mcp.composio.setup.delete": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "mcp.composio.catalog": {
    "readOnlyHint": true,
    "openWorldHint": true
  },
  "mcp.composio.refresh": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": true
  },
  "mcp.composio.tools": {
    "readOnlyHint": true,
    "openWorldHint": true
  },
  "mcp.composio.updateTools": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "mcp.composio.disconnect": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "mcp.grants.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "mcp.grants.own": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "mcp.grants.put": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "mcp.grants.delete": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "mcp.discover": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": true
  },
  "automations.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "automations.create": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "automations.update": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "automations.delete": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "automations.approve": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "automations.settlePaused": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false },
  "automations.runNow": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": true
  },
  "automations.cancelRun": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "automations.retryRun": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": true
  },
  "automations.runs": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "automations.test": {
    "readOnlyHint": true,
    "openWorldHint": true
  },
  "automations.events": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "automations.authors": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "automations.runOnEvent": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": true
  },
  "automations.link": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "automations.unlink": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "automations.updateSettings": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "automations.overview": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "automations.exceptions.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "automations.exceptions.set": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "automations.codemodeChannels": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "automations.codemodeReceipts": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "automations.resetCodemodeChannel": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "automations.fireCodemodeTimer": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "spaceApi.get": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "spaceApi.approve": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "spaceApi.decline": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "spaceApi.save": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "spaceApi.disable": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "spaceApi.test": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "spaceApi.resetChannel": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "spaceApi.mintOidcToken": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "spaceApi.rotateOidcKeys": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "chatter.watch": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "chatter.post": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "chatter.topics": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "chatter.topicAct": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "chatter.issues": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "chatter.fileIssue": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "chatter.volumes": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "chatter.setVolume": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "chatter.setProjectMute": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "chatter.hearings": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "chatter.digestPreview": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "skills.library": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "skills.read": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "skills.create": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "skills.edit": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "skills.configure": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "skills.assign": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "skills.delete": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "project.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "project.create": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": true
  },
  "project.ensureGitSpace": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "project.archive": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "project.restore": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "project.setBaseBranch": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "project.setRepository": { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  "project.repositoryChange": { readOnlyHint: true, openWorldHint: false },
  "project.withdrawRepositoryChange": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "project.uncommittedFiles": { readOnlyHint: true, openWorldHint: false },
  "project.updateBase": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  "project.resetBase": { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  "project.seed": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  "project.seedOperation": { readOnlyHint: true, openWorldHint: false },
  "project.remote.refresh": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  "project.remote.branches": { readOnlyHint: true, openWorldHint: true },
  "project.remote.checkInterval": { readOnlyHint: true, openWorldHint: false },
  "project.remote.setCheckInterval": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "project.remote.setFollowRewrites": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "project.remote.setAutoUpdateBase": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "project.delete": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "project.operation": { readOnlyHint: true, openWorldHint: false },
  "project.operations.retry": { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  "project.operations.dismiss": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "workspace.create": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": true
  },
  "workspace.retryCreate": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "workspace.archive": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "workspace.restore": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": true
  },
  "workspace.delete": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "workspace.setRelations": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "workspace.leaveStack": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "workspace.disbandStack": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "workspace.undoStackChange": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "workspace.pin": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "workspace.openWith": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "workspace.rename": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "workspace.stackStatus": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "workspace.search": { readOnlyHint: true, openWorldHint: false },
  "workspace.peek": { readOnlyHint: true, openWorldHint: true },
  "workspace.handle.read": { readOnlyHint: true, openWorldHint: false },
  "workspace.handle.claim": { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  "workspace.handle.release": { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  "workspace.handle.ask": { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  "workspace.handle.decide": { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  "workspace.handle.takeOver": { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  "workspace.handle.assign": { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  "workspace.saves.list": { readOnlyHint: true, openWorldHint: false },
  "workspace.saves.read": { readOnlyHint: true, openWorldHint: false },
  "workspace.notes.list": { readOnlyHint: true, openWorldHint: false },
  "workspace.notes.add": { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  "workspace.notes.edit": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "workspace.notes.delete": { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  "workspace.notes.reply": { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  "workspace.notes.dismiss": { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  "workspace.notes.include": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "workspace.notes.takeBack": { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  "workspace.data.list": { readOnlyHint: true, openWorldHint: false },
  "workspace.data.putBack": { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  "workspace.review.list": { readOnlyHint: true, openWorldHint: false },
  "workspace.review.get": { readOnlyHint: true, openWorldHint: false },
  "workspace.review.since": { readOnlyHint: true, openWorldHint: false },
  "workspace.review.owners": { readOnlyHint: true, openWorldHint: false },
  "workspace.review.ask": { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  "workspace.review.mark": { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  "terminals.events": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "terminals.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "terminals.create": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "terminals.read": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "terminals.send": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": true
  },
  "terminals.stop": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "inspector.artifacts.copyToProject": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "inspector.artifacts.delete": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.artifacts.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.artifacts.readPage": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.artifacts.file": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.artifacts.versions": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.artifacts.import": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": true
  },
  "inspector.artifacts.shares.create": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.artifacts.shares.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.artifacts.shares.revoke": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "inspector.artifacts.uploadAbort": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "inspector.artifacts.uploadBegin": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.artifacts.uploadChunk": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "inspector.artifacts.uploadCommit": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "inspector.artifacts.write": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.availability": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.goal.attachEvidence": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.goal.put": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.guide.markSectionRead": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.guide.put": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.guide.putSection": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.guide.removeSection": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.guide.moveSection": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.guide.diff": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.guide.revisions": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.guide.get": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.guide.shares.create": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.guide.shares.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.guide.shares.revoke": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "inspector.journal.append": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.journal.endPhase": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.journal.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.journal.startPhase": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.traces.bootstrap": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.traces.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.traces.get": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.traces.attach": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.overview": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.repository.diff": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.repository.file": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.repository.status": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.repository.treePage": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.resources.readPage": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.review.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.rubric.appendJudgment": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.rubric.put": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.transcriptContent": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.transcriptPage": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.workflow.put": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "inspector.workflow.waiveGate": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "space.view": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "inspector.view": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "mail.config": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "mail.contacts.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "mail.contacts.upsert": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "mail.contacts.remove": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "mail.addresses.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "mail.addresses.create": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  },
  "mail.addresses.close": {
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "mail.messages.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "mail.messages.read": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "mail.messages.send": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": true
  },
  "mail.messages.saveAttachment": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  },
  "mail.blocked.list": {
    "readOnlyHint": true,
    "openWorldHint": false
  },
  "mail.blocked.dismiss": {
    "readOnlyHint": false,
    "destructiveHint": false,
    "idempotentHint": true,
    "openWorldHint": false
  }
};
