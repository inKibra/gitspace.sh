import { describe, expect, it } from 'bun:test';
import type { StepUpAction } from '../src/device-grant.js';
import { ACCOUNT_RPC_AUTHORITY } from '../src/account-rpc.js';
import {
  ACCOUNT_ROLES,
  DEFAULT_PROJECT_ROLES,
  HANDLE_SEED_WINDOW_MS,
  PROCEDURE_POLICY,
  PROCEDURE_STEP_UP,
  BOT_MANAGED_PROCEDURES,
  isBotManagedProcedure,
  isGitSpaceProcedurePath,
  procedureStepUp,
  SECRET_RULE_POLICY,
  isProjectAction,
  driveRefusal,
  handleSeed,
  isAccountRole,
  lastOwnerRefusal,
  letsGoOf,
  machinesRefusal,
  projectActionsFor,
  procedurePolicyFor,
  whyAccount,
  whyChangeMemberRole,
  whyPhaseMove,
  whyShip,
  whyHandle,
  whyInstructions,
  whyMembers,
  whyProject,
  teamReaches,
  type HandleAttempt,
  type HandleChange,
  type HandleHolder,
  type AccountAction,
  type AccountRole,
  type ProjectAction,
} from '@gitspace/protocol/teams';

describe('account roles', () => {
  const cases: ReadonlyArray<readonly [AccountRole, AccountAction, boolean]> = [
    ['owner', 'account.owners', true],
    ['owner', 'account.billing', true],
    ['owner', 'account.source', true],
    ['admin', 'account.team', true],
    ['admin', 'account.inference', true],
    ['admin', 'account.resources', true],
    ['admin', 'account.owners', false],
    ['admin', 'account.source', false],
    ['admin', 'account.billing', false],
    ['member', 'account.view', true],
    ['member', 'account.team', false],
    ['member', 'account.inference', false],
  ];
  it.each(cases)('%s may %s: %p', (role, action, allowed) => {
    expect(whyAccount(role, action) === null).toBe(allowed);
  });

  it('names the level and the role when refusing', () => {
    expect(whyAccount('member', 'account.inference')).toBe("Your team role (Member) can't edit inference profiles");
    expect(whyAccount('admin', 'account.owners', 'Sam')).toBe("Sam’s team role (Admin) can't change Owners");
    expect(whyAccount(null, 'account.view')).toBe('Not on this team');
  });

  it('parses stored role values', () => {
    expect(ACCOUNT_ROLES.filter(isAccountRole)).toEqual(['owner', 'admin', 'member']);
    expect(isAccountRole('lead')).toBe(false);
    expect(isAccountRole(null)).toBe(false);
  });
});

describe('project roles', () => {
  const cases: ReadonlyArray<readonly [keyof typeof DEFAULT_PROJECT_ROLES, ProjectAction, boolean]> = [
    ['lead', 'members.manage', true],
    ['lead', 'phase.ship', true],
    ['engineer', 'phase.code', true],
    ['engineer', 'phase.ship', false],
    ['engineer', 'members.manage', false],
    ['designer', 'phase.review', true],
    ['designer', 'phase.code', false],
    ['designer', 'phase.ship', false],
    ['contributor', 'phase.code', true],
    ['contributor', 'secrets.view', false],
    ['viewer', 'chatter.post', true],
    ['viewer', 'workspace.claim', false],
    ['viewer', 'workspace.create', false],
  ];
  it.each(cases)('%s may %s: %p', (role, action, allowed) => {
    expect(whyProject(DEFAULT_PROJECT_ROLES[role], 'Crumb', action) === null).toBe(allowed);
  });

  it('names the project, level and role when refusing', () => {
    expect(whyProject(DEFAULT_PROJECT_ROLES.designer, 'Crumb', 'phase.code')).toBe("Your project role in Crumb (Designer) can't move into Work");
    expect(whyProject(DEFAULT_PROJECT_ROLES.contributor, 'Ledger', 'phase.review', 'Deps bot')).toBe("Deps bot’s project role in Ledger (Contributor) can't move into Review");
    expect(whyProject(null, 'Crumb', 'chatter.post')).toBe('You’re not a member of Crumb');
  });

  it('gates Ship moves to Leads, Owners and Admins while refusing Engineers and lower roles', () => {
    expect(whyShip({ accountRole: 'owner', projectRole: DEFAULT_PROJECT_ROLES.lead }, 'Crumb')).toBeNull();
    expect(whyShip({ accountRole: 'admin', projectRole: DEFAULT_PROJECT_ROLES.engineer }, 'Crumb')).toBeNull();
    expect(whyShip({ accountRole: 'member', projectRole: DEFAULT_PROJECT_ROLES.lead }, 'Crumb')).toBeNull();
    expect(whyShip({ accountRole: 'member', projectRole: DEFAULT_PROJECT_ROLES.engineer }, 'Crumb')).toBe("Your project role in Crumb (Engineer) can't move into Ship");
    expect(whyPhaseMove({ accountRole: 'admin', projectRole: DEFAULT_PROJECT_ROLES.engineer }, 'Crumb', 'ship')).toBeNull();
    expect(whyPhaseMove({ accountRole: 'member', projectRole: DEFAULT_PROJECT_ROLES.engineer }, 'Crumb', 'ship')).toBe("Your project role in Crumb (Engineer) can't move into Ship");
    expect(whyPhaseMove({ accountRole: 'member', projectRole: DEFAULT_PROJECT_ROLES.engineer }, 'Crumb', 'review')).toBeNull();
  });

  it('only Leads edit secret rules; no default role lists it', () => {
    expect(whyProject(DEFAULT_PROJECT_ROLES.lead, 'Crumb', 'secrets.rules')).toBeNull();
    for (const role of ['engineer', 'designer', 'contributor', 'viewer'] as const) expect(DEFAULT_PROJECT_ROLES[role].allowed.has('secrets.rules')).toBe(false);
    expect(whyProject(DEFAULT_PROJECT_ROLES.engineer, 'Crumb', 'secrets.rules')).toBe("Your project role in Crumb (Engineer) can't edit secret rules");
    expect(isProjectAction('secrets.rules')).toBe(true);
  });

  it('a secret rule is set by its scope’s policy, and only Owners and Admins forbid shells', () => {
    expect(whyAccount('admin', SECRET_RULE_POLICY.team.set.account)).toBeNull();
    expect(whyAccount('owner', SECRET_RULE_POLICY.shellForbidden.account)).toBeNull();
    expect(whyAccount('member', SECRET_RULE_POLICY.team.set.account)).toBe("Your team role (Member) can't manage team secrets");
    expect(whyAccount('member', SECRET_RULE_POLICY.shellForbidden.account)).toBe("Your team role (Member) can't manage team secrets");
    expect(whyProject(DEFAULT_PROJECT_ROLES.lead, 'Crumb', SECRET_RULE_POLICY.project.set.project)).toBeNull();
    expect(whyProject(DEFAULT_PROJECT_ROLES.engineer, 'Crumb', SECRET_RULE_POLICY.project.set.project)).not.toBeNull();
    expect(whyProject(DEFAULT_PROJECT_ROLES.designer, 'Crumb', SECRET_RULE_POLICY.project.get.project)).toBeNull();
    expect(SECRET_RULE_POLICY.personal.set).toEqual({});
  });

  it('the secrets.rule procedures take their policy from the input’s scope, and forbidding a shell from shellForbidden', () => {
    const project = { scope: 'project', projectId: 'crumb', name: 'DEPLOY_KEY' };
    expect(procedurePolicyFor('secrets.rule.get', { scope: 'team', name: 'SHARED' })).toEqual(SECRET_RULE_POLICY.team.get);
    expect(procedurePolicyFor('secrets.rule.get', project)).toEqual(SECRET_RULE_POLICY.project.get);
    expect(procedurePolicyFor('secrets.rule.set', { scope: 'team', name: 'SHARED', change: { kind: 'rule' } })).toEqual({ account: 'account.credentials' });
    expect(projectActionsFor('secrets.rule.set', { ...project, change: { kind: 'rule' } })).toEqual(['secrets.rules']);
    expect(procedurePolicyFor('secrets.rule.set', { ...project, change: { kind: 'shellForbidden', forbidden: true } })).toEqual({ account: 'account.credentials' });
    expect(projectActionsFor('secrets.rule.set', { ...project, change: { kind: 'shellForbidden', forbidden: true } })).toEqual([]);
    expect(procedurePolicyFor('secrets.list', { projectId: 'crumb' })).toBe(PROCEDURE_POLICY['secrets.list']);
  });

  it('a script decision, revoke or edit takes its input scope’s policy: Owners and Admins for the team, a project’s Leads and every project’s Owners and Admins, anyone for a personal library', () => {
    for (const path of ['scripts.approve', 'scripts.decline', 'scripts.requestChanges', 'scripts.revoke', 'scripts.edit'] as const) {
      expect(procedurePolicyFor(path, { scriptId: 's', scope: 'team' }), path).toEqual({ account: 'account.credentials' });
      expect(procedurePolicyFor(path, { scriptId: 's', scope: 'project', projectId: 'crumb' }), path).toEqual({ project: 'project.settings', team: 'account.instructions' });
      expect(procedurePolicyFor(path, { scriptId: 's', scope: 'personal' }), path).toEqual({});
      // An input naming no scope gets the strictest.
      expect(procedurePolicyFor(path, {}), path).toEqual({ account: 'account.credentials' });
    }
    const project = { scriptId: 's', scope: 'project', projectId: 'crumb' };
    expect(projectActionsFor('scripts.approve', project)).toEqual(['project.settings']);
    // An Engineer approves environment requests, never project scripts; an Admin outside the project reaches it.
    expect(whyProject(DEFAULT_PROJECT_ROLES.engineer, 'Crumb', 'project.settings')).not.toBeNull();
    expect([teamReaches('scripts.approve', project, 'admin'), teamReaches('scripts.approve', project, 'member')]).toEqual([true, false]);
    for (const path of ['scripts.list', 'scripts.get', 'scripts.approvers', 'scripts.forward', 'scripts.standing', 'scripts.openFile', 'scripts.asks', 'scripts.ask', 'scripts.answer'] as const) expect(PROCEDURE_POLICY[path]).toEqual({});
  });

  it('a change to a team plugin is Owners’ and Admins’, to one’s own plugin anyone’s, and turning one on is the project’s', () => {
    const team = { scope: 'team', connectionId: 'ledger', expectedRevision: 1 };
    for (const path of ['mcp.connections.create', 'mcp.connections.update', 'mcp.connections.setEnabled', 'mcp.connections.delete', 'mcp.connections.signIn', 'mcp.composio.authorize', 'mcp.composio.reconnect', 'mcp.composio.refresh', 'mcp.composio.updateTools', 'mcp.composio.disconnect'] as const) {
      expect(procedurePolicyFor(path, team), path).toEqual({ account: 'account.connections' });
      expect(procedurePolicyFor(path, { ...team, scope: 'personal' }), path).toEqual({});
    }
    expect(procedurePolicyFor('mcp.connections.list', {})).toEqual({});
    expect(procedurePolicyFor('mcp.connections.status', team)).toEqual({});
    expect(procedurePolicyFor('mcp.grants.put', { projectId: 'crumb', connectionId: 'ledger' })).toEqual({ project: 'connections.edit' });
    expect(procedurePolicyFor('mcp.grants.put', { projectId: 'crumb', connectionId: 'ledger', scope: 'team' })).toEqual({ project: 'connections.edit' });
    // One's own takes only being in the project.
    expect(procedurePolicyFor('mcp.grants.put', { projectId: 'crumb', connectionId: 'ledger', scope: 'personal' })).toEqual({ project: 'visible' });
  });

  it('the team’s skills are read by anyone, written by Owners and Admins, and turned on in a project by who may there; one’s own are one’s own', () => {
    for (const path of ['skills.update', 'skills.create', 'skills.edit', 'skills.configure', 'skills.delete'] as const) {
      expect(procedurePolicyFor(path, { scope: 'team' }), path).toEqual({ account: 'account.connections' });
      expect(procedurePolicyFor(path, { scope: 'personal' }), path).toEqual({});
    }
    for (const path of ['skills.list', 'skills.library', 'skills.read'] as const) expect(procedurePolicyFor(path, { scope: 'team' }), path).toEqual({ account: 'account.view' });
    expect(projectActionsFor('skills.assign', { projectId: 'crumb', id: 'pricing' })).toEqual(['connections.edit']);
  });

  it('changing what machines do in a workspace takes its handle, and reading it only the project', () => {
    const place = { projectId: 'crumb', workspaceId: 'w-1' };
    const machines = { project: 'workspace.claim', drive: 'machines' } as const, visible = { project: 'visible' } as const;
    const service = (op: string) => procedurePolicyFor('runtime.services', { ...place, command: { op } });
    const sync = (method: string) => procedurePolicyFor('runtime.sync', { ...place, args: { method } });
    for (const op of ['start', 'stop', 'restart', 'startAll', 'stopAll', 'one added later']) expect(service(op), op).toEqual(machines);
    for (const op of ['list', 'logs']) expect(service(op), op).toEqual(visible);
    for (const method of ['discard', 'restore', 'resolve', 'one added later']) expect(sync(method), method).toEqual(machines);
    for (const method of ['status', 'diff', 'backups', 'now']) expect(sync(method), method).toEqual(visible);
    for (const path of ['runtime.attachment.cache.request', 'runtime.attachment.detach'] as const) expect(procedurePolicyFor(path, { ...place, machineId: 'studio' }), path).toEqual(machines);
  });

  it('names the computer a call lets go of a workspace on: a detach, or a stop of its services there', () => {
    const service = (command: object) => letsGoOf('runtime.services', { projectId: 'crumb', workspaceId: 'w-1', command });
    expect(letsGoOf('runtime.attachment.detach', { machineId: 'mina-laptop' })).toBe('mina-laptop');
    expect(letsGoOf('runtime.attachment.cache.request', { machineId: 'mina-laptop' })).toBeNull();
    expect([service({ op: 'stop', machineId: 'mina-laptop', name: 'web' }), service({ op: 'stopAll', machineId: 'mina-laptop' })]).toEqual(['mina-laptop', 'mina-laptop']);
    for (const op of ['start', 'startAll', 'restart', 'list']) expect(service({ op, machineId: 'mina-laptop' }), op).toBeNull();
  });
});

describe('members', () => {
  it('lets Leads, and Owners and Admins in the project, manage members', () => {
    expect(whyMembers({ accountRole: 'member', projectRole: DEFAULT_PROJECT_ROLES.lead }, 'Crumb')).toBeNull();
    expect(whyMembers({ accountRole: 'admin', projectRole: DEFAULT_PROJECT_ROLES.viewer }, 'Crumb')).toBeNull();
    expect(whyMembers({ accountRole: 'owner', projectRole: DEFAULT_PROJECT_ROLES.lead }, 'Crumb')).toBeNull();
  });
  it('sends an Admin outside the project to join it first', () => {
    expect(whyMembers({ accountRole: 'admin', projectRole: null }, 'Crumb')).toBe('You’re not a member of Crumb: join it first');
  });
  it('refuses a Member without Manage members, naming their project role', () => {
    expect(whyMembers({ accountRole: 'member', projectRole: DEFAULT_PROJECT_ROLES.engineer }, 'Crumb')).toBe("Your project role in Crumb (Engineer) can't manage members");
  });

  const changes: ReadonlyArray<readonly [AccountRole, AccountRole, boolean]> = [
    ['member', 'member', true],
    ['member', 'admin', false],
    ['member', 'owner', false],
    ['admin', 'admin', true],
    ['admin', 'owner', false],
    ['owner', 'owner', true],
    ['owner', 'admin', true],
  ];
  it.each(changes)("a %s may change a %s's project role: %p", (actor, target, allowed) => {
    expect(whyChangeMemberRole({ actor, target, targetName: 'Sam' }) === null).toBe(allowed);
  });
  it('says why a Lead cannot change an Admin', () => {
    expect(whyChangeMemberRole({ actor: 'member', target: 'admin', targetName: 'Sam' })).toBe("Sam is an Admin: a Lead can't change an Admin’s project role");
  });
});

describe('a project’s Instructions', () => {
  it('lets Owners and Admins edit them in every project, member or not, and Members by their project role', () => {
    expect(whyInstructions({ accountRole: 'admin', projectRole: null }, 'Crumb')).toBeNull();
    expect(whyInstructions({ accountRole: 'owner', projectRole: null }, 'Crumb')).toBeNull();
    expect(whyInstructions({ accountRole: 'member', projectRole: DEFAULT_PROJECT_ROLES.lead }, 'Crumb')).toBeNull();
    expect(whyInstructions({ accountRole: 'member', projectRole: DEFAULT_PROJECT_ROLES.engineer }, 'Crumb')).toBe("Your project role in Crumb (Engineer) can't edit project settings");
    expect(whyInstructions({ accountRole: 'member', projectRole: null }, 'Crumb')).toBe('You’re not a member of Crumb');
  });
  it('passes an Admin’s Environment revision writes and reads in every project, and nothing else', () => {
    const project = { projectId: 'crumb' };
    const instructions = ['environment.revisions.list', 'environment.revisions.get', 'environment.revisions.save', 'environment.revisions.rollBack', 'environment.revisions.approve', 'environment.revisions.decline', 'environment.revisions.import', 'environment.revisions.reimport'];
    const reached = (role: AccountRole) => Object.keys(PROCEDURE_POLICY).filter((path) => isGitSpaceProcedurePath(path) && teamReaches(path, project, role));
    expect(reached('admin')).toEqual(instructions);
    expect(reached('owner')).toEqual(instructions);
    expect(reached('member')).toEqual([]);
    expect(projectActionsFor('environment.revisions.save', project)).toEqual(['project.settings']);
    expect(teamReaches('workspace.handle.claim', { workspaceId: 'w' }, 'admin')).toBe(false);
    expect(teamReaches('project.remote.setCheckInterval', project, 'admin')).toBe(false);
  });
});

describe('last owner', () => {
  it('refuses demoting or removing the last active Owner', () => {
    expect(lastOwnerRefusal({ activeOwners: 1, current: 'owner', next: 'admin' })).toBe('The last Owner can’t be demoted');
    expect(lastOwnerRefusal({ activeOwners: 1, current: 'owner', next: 'removed' })).toBe('The last Owner can’t be removed');
  });
  it('allows it when another Owner remains, and for non-Owners', () => {
    expect(lastOwnerRefusal({ activeOwners: 2, current: 'owner', next: 'member' })).toBeNull();
    expect(lastOwnerRefusal({ activeOwners: 1, current: 'owner', next: 'owner' })).toBeNull();
    expect(lastOwnerRefusal({ activeOwners: 1, current: 'admin', next: 'removed' })).toBeNull();
  });
});

describe('procedure policy', () => {
  it('has exactly one entry per public procedure', () => {
    expect(Object.keys(PROCEDURE_POLICY).sort()).toEqual(Object.keys(ACCOUNT_RPC_AUTHORITY).sort());
  });

  it('gates account and project procedures by role', () => {
    expect(whyAccount('member', PROCEDURE_POLICY['inference.create'].account)).toBe("Your team role (Member) can't edit inference profiles");
    expect(whyAccount('admin', PROCEDURE_POLICY['deployment.launch'].account)).not.toBeNull();
    expect(whyAccount('member', PROCEDURE_POLICY['machines'].account)).toBeNull();
    expect(whyProject(DEFAULT_PROJECT_ROLES.viewer, 'Crumb', PROCEDURE_POLICY['runtime.submit'].project)).toBe("Your project role in Crumb (Viewer) can't claim workspaces");
  });

  it('refines topic and create actions by input', () => {
    expect(projectActionsFor('chatter.topicAct', { projectId: 'p', key: 'k', action: { kind: 'state', state: 'resolved', fixedIn: null } })).toEqual(['chatter.close']);
    expect(projectActionsFor('chatter.topicAct', { projectId: 'p', key: 'k', action: { kind: 'mark' } })).toEqual(['chatter.pin']);
    expect(projectActionsFor('workspace.create', { projectId: 'p', phase: 'code' })).toEqual(['workspace.create', 'phase.code']);
    expect(projectActionsFor('workspace.create', { projectId: 'p' })).toEqual(['workspace.create']);
    expect(projectActionsFor('space.view', {})).toEqual([]);
    expect(projectActionsFor('secrets.put', {})).toEqual(['secrets.edit']);
  });

  it('names the step-up a base branch, archive, delete, secret rule, ask rule or new bot call spends, its project and the change in words, and none for any other call', () => {
    const project = { projectId: 'crumb', expectedRevision: 3 };
    const cases: ReadonlyArray<readonly [string, unknown, StepUpAction, string | null, string]> = [
      ['project.setBaseBranch', { ...project, baseBranch: 'develop' }, { purpose: 'project.base-branch.set', targets: ['crumb', 'develop'] }, 'crumb', 'Switch Crumb\'s base branch to develop'],
      ['project.archive', project, { purpose: 'project.archive', targets: ['crumb'] }, 'crumb', 'Archive project Crumb'],
      ['project.delete', project, { purpose: 'project.delete', targets: ['crumb'] }, 'crumb', 'Delete project Crumb and its workspaces'],
      // A base reset names the direction and the copy's head the person saw, so a proof for another head confirms nothing.
      ['project.resetBase', { projectId: 'crumb', to: 'origin', expected: 'a'.repeat(40) }, { purpose: 'project.base.reset', targets: ['crumb', 'origin', 'a'.repeat(40)] }, 'crumb', 'Reset Crumb\'s base branch from aaaaaaa to origin\'s rewritten history'],
      ['project.resetBase', { projectId: 'crumb', to: 'previous', expected: 'b'.repeat(40) }, { purpose: 'project.base.reset', targets: ['crumb', 'previous', 'b'.repeat(40)] }, 'crumb', 'Restore Crumb\'s base branch to the head its last reset replaced'],
      ['secrets.rule.set', { scope: 'project', projectId: 'crumb', name: 'DEPLOY_KEY', change: { kind: 'rule', rule: {} } }, { purpose: 'secret.rule.set', targets: ['project', 'crumb', 'DEPLOY_KEY'] }, 'crumb', 'Change the rule for Crumb\'s secret DEPLOY_KEY'],
      ['secrets.rule.set', { scope: 'team', projectId: 'crumb', name: 'SHARED', change: { kind: 'shellForbidden', forbidden: true } }, { purpose: 'secret.rule.set', targets: ['team', 'SHARED'] }, null, 'Forbid the cleared shell for team secret SHARED'],
      // An ask's rule names `ask`, so a proof for a project secret of the same name confirms nothing.
      ['secrets.asks.rule.set', { projectId: 'crumb', name: 'GITHUB_TOKEN', rule: {} }, { purpose: 'secret.rule.set', targets: ['ask', 'crumb', 'GITHUB_TOKEN'] }, 'crumb', 'Change the rule for Crumb\'s ask GITHUB_TOKEN'],
      // A new bot's proof names its handle and its sponsor.
      ['bots.create', { name: 'Release bot', handle: 'release-bot', description: '', sponsorId: 'theo', projects: [] }, { purpose: 'bot.create', targets: ['release-bot', 'theo'] }, null, 'Create the bot release-bot'],
      // A script approval's proof names the script, version, version hash and scope; a project one names its project.
      ['scripts.approve', { scriptId: 's-1', n: 2, versionHash: 'sha256:ab', scope: 'project', projectId: 'crumb', revokeOld: true }, { purpose: 'script.approve', targets: ['s-1', '2', 'sha256:ab', 'project'] }, 'crumb', 'Approve version 2 of approved script s-1 for Crumb'],
      ['scripts.approve', { scriptId: 's-1', n: 2, versionHash: 'sha256:ab', scope: 'team', projectId: 'crumb', revokeOld: false }, { purpose: 'script.approve', targets: ['s-1', '2', 'sha256:ab', 'team'] }, null, 'Approve version 2 of approved script s-1 for the team'],
      ['scripts.revoke', { scriptId: 's-1', scope: 'team' }, { purpose: 'script.revoke', targets: ['s-1', 'all'] }, null, 'Revoke approved script s-1'],
      ['scripts.revoke', { scriptId: 's-1', scope: 'project', projectId: 'crumb', n: 1 }, { purpose: 'script.revoke', targets: ['s-1', '1'] }, 'crumb', 'Revoke version 1 of approved script s-1'],
      ['machine.profiles.save', { name: 'Web', hash: 'sha256:cd' }, { purpose: 'machine-profile.approve', targets: ['profile', 'new:Web', 'sha256:cd'] }, null, 'Save machine profile Web and approve it for team machines'],
      ['machine.profiles.save', { id: 'web', name: 'Web', hash: 'sha256:cd' }, { purpose: 'machine-profile.approve', targets: ['profile', 'web', 'sha256:cd'] }, null, 'Save machine profile Web and approve it for team machines'],
      ['machine.profiles.approve', { proposalId: 'p-1', hash: 'sha256:cd', against: 2 }, { purpose: 'machine-profile.approve', targets: ['proposal', 'p-1', 'sha256:cd'] }, null, 'Approve machine profile proposal p-1 for team machines'],
      ['machine.profiles.approveForTeam', { id: 'web', hash: 'sha256:cd' }, { purpose: 'machine-profile.approve', targets: ['profile', 'web', 'sha256:cd'] }, null, 'Approve machine profile web for team machines'],
      // An approval on one machine names the machine, the profile and the version.
      ['machine.profiles.machineDecision', { machineId: 'ada-mac', profileId: 'web', hash: 'sha256:cd', decision: 'approved' }, { purpose: 'machine-profile.machine', targets: ['ada-mac', 'web', 'sha256:cd'] }, null, 'Approve machine profile web on machine ada-mac'],
      // Letting a project use a login names the computer, the project and the login.
      ['machine.setLogin', { machineId: 'mayas-laptop', projectId: 'crumb', login: 'aws', allowed: true }, { purpose: 'machine-login.allow', targets: ['mayas-laptop', 'crumb', 'aws'] }, 'crumb', 'Let Crumb use the AWS login of machine mayas-laptop. Everything agents and commands in this project run on this computer can use this login, with all its rights, and could send it elsewhere.'],
      // The statement that its logins are one's own is confirmed with it.
      ['machine.setLogin', { machineId: 'mayas-laptop', projectId: 'crumb', login: 'aws', allowed: true, mine: true }, { purpose: 'machine-login.allow', targets: ['mayas-laptop', 'crumb', 'aws', 'mine'] }, 'crumb', 'Let Crumb use the AWS login of machine mayas-laptop. Everything agents and commands in this project run on this computer can use this login, with all its rights, and could send it elsewhere. GitSpace doesn’t know who connected it. I set it up, and the logins on it are mine.'],
      // A sponsor's approval of one use names the request.
      ['bots.secretRequests.decide', { requestId: 'r-1', decision: 'approved' }, { purpose: 'secret.sponsor.approve', targets: ['r-1'] }, null, 'Approve one use of a bot’s secret (request r-1)'],
      // Team role changes, Owner removals, device/passkey revocations, and team invitations.
      ['people.setAccountRole', { principalId: 'p-1', accountRole: 'admin' }, { purpose: 'team.account-role.set', targets: ['p-1', 'admin'] }, null, 'Change p-1’s account role to admin'],
      ['people.remove', { principalId: 'p-1' }, { purpose: 'team.person.remove', targets: ['p-1'] }, null, 'Remove p-1 from the account'],
      ['people.revoke', { principalId: 'p-1', kind: 'device', id: 'd-1' }, { purpose: 'team.credential.revoke', targets: ['p-1', 'device', 'd-1'] }, null, 'Revoke device d-1 for p-1'],
      ['people.revoke', { principalId: 'p-1', kind: 'passkey', id: 'pk-1' }, { purpose: 'team.credential.revoke', targets: ['p-1', 'passkey', 'pk-1'] }, null, 'Revoke passkey pk-1 for p-1'],
      ['invites.create', { email: 'eliot@example.com', accountRole: 'member', projects: [] }, { purpose: 'team.invite.create', targets: [] }, null, 'Invite eliot@example.com as member'],
      ['invites.resend', { inviteId: 'inv-1' }, { purpose: 'team.invite.create', targets: [] }, null, 'Resend invitation inv-1'],
    ];
    for (const [path, input, action, projectId, change] of cases) {
      const stepUp = procedureStepUp(path, input);
      expect([stepUp?.action, stepUp?.projectId, stepUp?.change('Crumb')]).toEqual([action, projectId, change]);
    }
    expect(Object.keys(PROCEDURE_STEP_UP).sort()).toEqual([
      'bots.create', 'bots.secretRequests.decide', 'invites.create', 'invites.resend', 'machine.profiles.approve', 'machine.profiles.approveForTeam', 'machine.profiles.machineDecision', 'machine.profiles.save', 'machine.setLogin', 'people.cutOff', 'people.remove', 'people.revoke', 'people.setAccountRole', 'people.signInLink', 'project.archive', 'project.delete', 'project.resetBase', 'project.setBaseBranch', 'scripts.approve', 'scripts.revoke', 'secrets.asks.rule.set', 'secrets.rule.set',
    ]);
    // What is cut off of a lost device is part of what the passkey signs.
    const cut = { principalId: 'p-1', devices: ['d-1'], passkeys: [], mcpClients: [], machines: [], chromes: [] };
    expect(procedureStepUp('people.cutOff', cut)?.action).not.toEqual(procedureStepUp('people.cutOff', { ...cut, passkeys: ['key-1'] })?.action);
    // Revoking an MCP client or plugin sign-in takes no passkey.
    expect(procedureStepUp('people.revoke', { principalId: 'p-1', kind: 'mcp-client', id: 'm-1' })).toBeNull();
    expect(procedureStepUp('people.revoke', { principalId: 'p-1', kind: 'plugin', id: 'pl-1' })).toBeNull();
    expect(procedureStepUp('scripts.decline', { scriptId: 's-1', n: 1, scope: 'team', reason: 'no' })).toBeNull();
    expect(procedureStepUp('machine.profiles.decline', { proposalId: 'p-1', reason: 'no' })).toBeNull();
    // A project-scope approval naming no project takes no passkey: its handler refuses it, naming the project.
    expect(procedureStepUp('scripts.approve', { scriptId: 's-1', n: 2, versionHash: 'sha256:ab', scope: 'project', revokeOld: true })).toBeNull();
    // A decline on a machine takes no passkey.
    expect(procedureStepUp('machine.profiles.machineDecision', { machineId: 'ada-mac', profileId: 'web', hash: 'sha256:cd', decision: 'declined', reason: 'not on my Mac' })).toBeNull();
    // Neither does taking a login back.
    expect(procedureStepUp('machine.setLogin', { machineId: 'mayas-laptop', projectId: 'crumb', login: 'aws', allowed: false })).toBeNull();
    // A sponsor's denial takes no passkey.
    expect(procedureStepUp('bots.secretRequests.decide', { requestId: 'r-1', decision: 'denied', reason: 'no' })).toBeNull();
    expect(procedureStepUp('machine.profiles.propose', { profileId: null, base: null, name: 'Web' })).toBeNull();
    expect(procedureStepUp('secrets.asks.rule.set', { name: 'GITHUB_TOKEN', rule: {} })?.action).toEqual({ purpose: 'secret.rule.set', targets: [] });
    // A call the procedure would refuse still needs a step-up, and no proof names it.
    expect(procedureStepUp('secrets.rule.set', { scope: 'project', name: 'DEPLOY_KEY', change: { kind: 'rule' } })?.action).toEqual({ purpose: 'secret.rule.set', targets: [] });
    expect(procedureStepUp('project.restore', project)).toBeNull();
    expect(procedureStepUp('secrets.rule.get', { scope: 'team', name: 'SHARED' })).toBeNull();
  });

  it('lets a manager call only a bot’s own personal procedures for it, none of which spends a passkey', () => {
    for (const path of Object.keys(BOT_MANAGED_PROCEDURES)) {
      expect(isGitSpaceProcedurePath(path)).toBe(true);
      if (!isGitSpaceProcedurePath(path)) continue;
      expect(PROCEDURE_POLICY[path]).toEqual({});
      expect(procedureStepUp(path, {})).toBeNull();
    }
    expect(isBotManagedProcedure('settings.update')).toBe(true);
    // A sponsor edits a bot's agent preferences from "Settings for"; they are personal, so no account action gates them.
    expect(isBotManagedProcedure('settings.agent.get')).toBe(true);
    expect(isBotManagedProcedure('settings.agent.set')).toBe(true);
    expect([PROCEDURE_POLICY['settings.agent.get'], PROCEDURE_POLICY['settings.agent.set']]).toEqual([{}, {}]);
    expect(isBotManagedProcedure('github.person.token.set')).toBe(true);
    for (const never of ['github.person.signIn', 'github.person.connect', 'personal.providers.login.start', 'devices.revoke', 'people.revoke', 'secrets.rule.set', 'mcp.grants.put']) {
      expect(isBotManagedProcedure(never)).toBe(false);
    }
  });
});

describe('the handle', () => {
  const rina = { principalId: 'rina', name: 'Rina' };
  const theo = { principalId: 'theo', name: 'Theo' };
  const maya = { principalId: 'maya', name: 'Maya' };
  type Role = keyof typeof DEFAULT_PROJECT_ROLES | null;
  const attempt = (change: HandleChange, role: Role, holders: readonly HandleHolder[], target?: { who: HandleHolder; role: Role }): HandleAttempt => ({
    change, actor: { principalId: 'maya', role: role === null ? null : DEFAULT_PROJECT_ROLES[role] }, project: 'Crumb', workspace: 'slot-holds', holders,
    ...(target === undefined ? {} : { target: { ...target.who, role: target.role === null ? null : DEFAULT_PROJECT_ROLES[target.role] } }),
  });
  const cases: ReadonlyArray<readonly [string, HandleAttempt, string | null]> = [
    ['claims a free workspace', attempt('claim', 'contributor', []), null],
    ['refuses a claim naming the holder', attempt('claim', 'engineer', [rina]), 'Rina holds slot-holds: ask for the handle'],
    ['refuses a claim naming every holder', attempt('claim', 'lead', [rina, theo]), 'Rina and Theo hold slot-holds: ask for the handle'],
    ['refuses a claim to a role that may not hold', attempt('claim', 'viewer', []), "Your project role in Crumb (Viewer) can't claim workspaces"],
    ['refuses a claim by someone outside the project', attempt('claim', null, []), 'You’re not a member of Crumb'],
    ['refuses a claim by a holder', attempt('claim', 'lead', [maya]), 'You already hold slot-holds'],
    ['lets a holder go, whatever their role', attempt('release', 'viewer', [maya, rina]), null],
    ['refuses letting go of a handle not held', attempt('release', 'lead', [rina]), 'You don’t hold slot-holds'],
    ['refuses letting go to someone outside the project', attempt('release', null, []), 'You’re not a member of Crumb'],
    ['lets someone who may assign release another holder', attempt('release', 'lead', [rina], { who: rina, role: 'engineer' }), null],
    ['refuses releasing another holder without assign', attempt('release', 'engineer', [rina], { who: rina, role: 'engineer' }), "Your project role in Crumb (Engineer) can't assign holders"],
    ['refuses releasing someone who does not hold it', attempt('release', 'lead', [rina], { who: theo, role: 'engineer' }), 'Theo doesn’t hold slot-holds'],
    ['takes over a held workspace', attempt('takeover', 'lead', [rina]), null],
    ['refuses a takeover without the action', attempt('takeover', 'engineer', [rina]), "Your project role in Crumb (Engineer) can't take over a held workspace"],
    ['sends a takeover of a free workspace to claim', attempt('takeover', 'lead', []), 'slot-holds is free: claim it'],
    ['asks a holder', attempt('ask', 'viewer', [rina]), null],
    ['sends an ask of a free workspace to claim', attempt('ask', 'viewer', []), 'slot-holds is free: claim it'],
    ['refuses an ask by a holder', attempt('ask', 'viewer', [maya, rina]), 'You already hold slot-holds'],
    ['assigns a member who may hold', attempt('assign', 'lead', [rina], { who: theo, role: 'designer' }), null],
    ['refuses assigning without the action', attempt('assign', 'contributor', [], { who: theo, role: 'designer' }), "Your project role in Crumb (Contributor) can't assign holders"],
    ['refuses assigning a role that may not hold', attempt('assign', 'lead', [], { who: theo, role: 'viewer' }), "Theo’s project role in Crumb (Viewer) can't claim workspaces"],
    ['refuses assigning someone outside the project', attempt('assign', 'lead', [], { who: theo, role: null }), 'Theo isn’t a member of Crumb'],
    ['refuses assigning a holder', attempt('assign', 'lead', [rina], { who: rina, role: 'engineer' }), 'Rina already holds slot-holds'],
  ];
  it.each(cases)('%s', (_name, input, refusal) => {
    expect(whyHandle(input)).toBe(refusal);
  });

  const drives: ReadonlyArray<readonly [Role, readonly HandleHolder[], string | null]> = [
    ['contributor', [maya], null],
    ['lead', [rina, maya], null],
    ['lead', [], 'slot-holds is free: claim it to prompt'],
    ['engineer', [rina, theo, { principalId: 'jules', name: 'Jules' }], 'Rina, Theo and Jules hold slot-holds: ask for the handle'],
    ['viewer', [maya], "Your project role in Crumb (Viewer) can't claim workspaces"],
  ];
  it.each(drives)('a %s drives with holders %j: %p', (role, holders, refusal) => {
    expect(driveRefusal({ actor: { principalId: 'maya', role: role === null ? null : DEFAULT_PROJECT_ROLES[role] }, project: 'Crumb', workspace: 'slot-holds', holders })).toBe(refusal);
  });

  const machineDrives: ReadonlyArray<readonly [Role, readonly HandleHolder[], boolean, string | null]> = [
    ['engineer', [maya], false, null],
    ['lead', [rina], false, 'Rina holds slot-holds: ask for the handle'],
    ['lead', [], false, 'slot-holds is free: claim it first'],
    ['viewer', [], false, "Your project role in Crumb (Viewer) can't claim workspaces"],
    // A project's own space, while nobody holds it, is for whoever edits the project's settings.
    ['lead', [], true, null],
    ['engineer', [], true, 'slot-holds is free: claim it first'],
    ['lead', [rina], true, 'Rina holds slot-holds: ask for the handle'],
  ];
  it.each(machineDrives)('a %s changes what machines do with holders %j, in the project’s own space %p: %p', (role, holders, base, refusal) => {
    expect(machinesRefusal({ actor: { principalId: 'maya', role: role === null ? null : DEFAULT_PROJECT_ROLES[role] }, project: 'Crumb', workspace: 'slot-holds', holders, base })).toBe(refusal);
  });

  const now = Date.parse('2026-12-01T12:00:00Z');
  const day = 24 * 60 * 60_000;
  type Seeding = { activePeople: number; seeded: boolean; prompts: readonly { principalId: string; at: number }[]; now: number };
  const seeds: ReadonlyArray<readonly [string, Seeding, string | null]> = [
    ['seeds the last prompter of the week', { activePeople: 2, seeded: false, prompts: [{ principalId: 'rina', at: now - 3 * day }, { principalId: 'theo', at: now - day }], now }, 'theo'],
    ['seeds no one in a solo account', { activePeople: 1, seeded: false, prompts: [{ principalId: 'rina', at: now - day }], now }, null],
    ['seeds once', { activePeople: 3, seeded: true, prompts: [{ principalId: 'rina', at: now - day }], now }, null],
    ['ignores prompts older than seven days', { activePeople: 2, seeded: false, prompts: [{ principalId: 'rina', at: now - 8 * day }], now }, null],
    ['keeps a prompt exactly seven days old', { activePeople: 2, seeded: false, prompts: [{ principalId: 'rina', at: now - HANDLE_SEED_WINDOW_MS }], now }, 'rina'],
  ];
  it.each(seeds)('%s', (_name, input, seed) => {
    expect(handleSeed(input)).toBe(seed);
  });
});
