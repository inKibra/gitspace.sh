import { describe, expect, it } from 'bun:test';
import { ACCOUNT_RPC_AUTHORITY } from '../src/account-rpc.js';
import { gitspaceContract } from '../src/rpc-contract.js';
import { PROCEDURE_AUDIT, auditEntry, auditGroup, auditSentence, isAuditAction, recordedCall, type AuditAction, type AuditChange, type AuditNames } from '@gitspace/protocol/audit';

const names: AuditNames = {
  person: (id) => ({ maya: 'Maya Chen', theo: 'Theo Park', rina: 'Rina Ortiz' })[id] ?? id,
  project: (id) => ({ crumb: 'Crumb', ledger: 'Ledger' })[id] ?? id,
  projectRole: (id) => ({ lead: 'Lead', engineer: 'Engineer', contributor: 'Contributor' })[id] ?? id,
};

describe('PROCEDURE_AUDIT', () => {
  it('decides every public procedure', () => {
    expect(Object.keys(PROCEDURE_AUDIT).sort()).toEqual(Object.keys(ACCOUNT_RPC_AUTHORITY).sort());
  });

  it('gives every mutation a spec and every read none', () => {
    const specs: Readonly<Record<string, unknown>> = PROCEDURE_AUDIT;
    const wrong = [...gitspaceContract.procedures].filter(([path, procedure]) => (procedure._def.kind === 'mutation') !== (specs[path] !== null)).map(([path]) => path);
    expect(wrong).toEqual([]);
  });

  it('makes the RPC layer’s paths actions in their group, and leaves handler-written and unrecorded paths out', () => {
    expect(isAuditAction('machine.sleep')).toBe(true);
    expect(auditGroup('machine.sleep')).toBe('resource');
    expect(auditGroup('workspace.review.mark')).toBe('approval');
    expect(auditGroup('workspace.setRelations')).toBe('phase');
    for (const path of ['workspace.leaveStack', 'workspace.disbandStack', 'workspace.undoStackChange'] as const) expect(auditGroup(path), path).toBe('phase');
    expect(isAuditAction('people.setAccountRole')).toBe(false);
    expect(isAuditAction('runtime.draft')).toBe(false);
    expect(isAuditAction('machines')).toBe(false);
    expect(auditGroup('person.role')).toBe('team');
    expect(auditGroup('phase.move')).toBe('phase');
    expect(auditGroup('workspace.handle.claim')).toBe('handle');
    expect(auditGroup('workspace.handle.release')).toBe('handle');
    expect(isAuditAction('workspace.handle.read')).toBe(false);
  });
});

describe('auditSentence', () => {
  const cases: ReadonlyArray<readonly [string, AuditChange, { actor: string; text: string }]> = [
    ['an account role change', { actor: 'maya', action: 'person.role', subject: 'theo', detail: { from: 'member', to: 'admin' } },
      { actor: 'Maya Chen', text: 'Changed Theo Park’s team role: Member → Admin' }],
    ['a browser that joined by an invitation', { actor: 'theo', action: 'device.join', subject: 'theo', detail: { inviteId: 'i-1', label: 'New laptop' } },
      { actor: 'Theo Park', text: 'Connected New laptop' }],
    ['a browser that joined by a sign-in link, as the act of whoever made it', { actor: 'maya', action: 'device.join', subject: 'theo', detail: { inviteId: 'i-1', label: 'New laptop', signInLink: 'i-1' } },
      { actor: 'Maya Chen', text: 'Made the sign-in link that signed New laptop in as Theo Park' }],
    ['a project role change, naming the project', { actor: 'maya', action: 'project.member.role', subject: 'rina', detail: { projectId: 'ledger', from: 'engineer', to: 'lead' } },
      { actor: 'Maya Chen', text: 'Changed Rina Ortiz’s project role in Ledger: Engineer → Lead' }],
    ['an invitation with its projects', { actor: 'maya', action: 'invite.create', subject: 'p-jules', detail: { email: 'jules@crumbco.example', accountRole: 'member', projects: ['crumb:contributor'] }, confirmedWith: 'cred-1' },
      { actor: 'Maya Chen', text: 'Invited jules@crumbco.example with team role Member · Contributor in Crumb · confirmed with Maya Chen’s passkey' }],
    ['a prompt through an MCP client', { actor: 'maya', action: 'prompt.submit', subject: null, via: 'Claude Code', projectId: 'crumb', workspaceId: 'w-1', detail: { workspace: 'slot-holds', excerpt: 'Run the hold-expiry tests' } },
      { actor: 'Maya Chen via Claude Code', text: 'Prompted slot-holds: “Run the hold-expiry tests” in Crumb' }],
    ['a phase move by an automation', { actor: 'system', action: 'phase.move', subject: null, projectId: 'ledger', detail: { workspace: 'tax-rates-2027', to: 'ship' } },
      { actor: 'GitSpace', text: 'Moved tax-rates-2027 into Ship in Ledger' }],
    ['a review comment an agent answered on GitHub', { actor: 'maya', action: 'review-thread.answer', subject: null, projectId: 'crumb', detail: { workspace: 'receipts', pullRequest: 'crumb-co/storefront #7', did: 'replied-resolved' } },
      { actor: 'Maya Chen', text: 'Replied to and resolved a review comment on crumb-co/storefront #7 from receipts in Crumb' }],
    ['a secure-input fill', { actor: 'theo', action: 'site-credential.use', subject: null, projectId: 'crumb', detail: { event: 'filled', origin: 'https://accounts.example.com', requestId: 'r-1', credentialId: null } },
      { actor: 'Theo Park', text: 'Filled a value for https://accounts.example.com through secure input in Crumb' }],
    ['a failed MCP tool call', { actor: 'maya', action: 'mcp.call', subject: null, projectId: 'ledger', detail: { connectionId: 'orchard', connection: 'Orchard', tool: 'pick', outcome: 'failed' } },
      { actor: 'Maya Chen', text: 'Called pick on Orchard (failed) in Ledger' }],
    ['a recorded procedure', { actor: 'theo', action: 'machine.sleep', subject: null, via: 'release-ci', detail: {} },
      { actor: 'Theo Park via release-ci', text: 'Put a machine to sleep' }],
    ['a creator holding their workspace', { actor: 'maya', action: 'handle.claim', subject: 'maya', projectId: 'crumb', workspaceId: 'w-1', detail: { workspace: 'slot-holds', via: 'created' } },
      { actor: 'Maya Chen', text: 'Created slot-holds and holds its handle in Crumb' }],
    ['a claim through an MCP client', { actor: 'maya', action: 'workspace.handle.claim', subject: null, via: 'Claude Code', projectId: 'crumb', workspaceId: 'w-1', detail: {} },
      { actor: 'Maya Chen via Claude Code', text: 'Claimed the handle of a workspace in Crumb' }],
    ['a release', { actor: 'theo', action: 'workspace.handle.release', subject: null, projectId: 'crumb', workspaceId: 'w-1', detail: {} },
      { actor: 'Theo Park', text: 'Let go of the handle of a workspace in Crumb' }],
    ['a bot created with its sponsor and roles', { actor: 'theo', action: 'bot.create', subject: 'release-bot', detail: { sponsor: 'theo', projects: ['crumb:engineer', 'ledger:engineer'] }, confirmedWith: 'cred-1' },
      { actor: 'Theo Park', text: 'Created release-bot (sponsored by Theo Park) · Engineer in Crumb · Engineer in Ledger · confirmed with Theo Park’s passkey' }],
    ['a bot taken over while blocked', { actor: 'maya', action: 'bot.reassign', subject: 'release-bot', detail: { from: null, to: 'maya' } },
      { actor: 'Maya Chen', text: 'Took over release-bot as sponsor · its sign-ins work again' }],
    ['a bot taken over after its sign-ins expired', { actor: 'maya', action: 'bot.reassign', subject: 'release-bot', detail: { from: null, to: 'maya', signIns: 'expired' } },
      { actor: 'Maya Chen', text: 'Took over release-bot as sponsor · its sign-ins had expired' }],
    ['a bot reassigned to someone else', { actor: 'maya', action: 'bot.reassign', subject: 'release-bot', detail: { from: 'theo', to: 'rina' } },
      { actor: 'Maya Chen', text: 'Reassigned release-bot to Rina Ortiz as sponsor' }],
    ['a bot blocked when its sponsor lost Admin', { actor: 'system', action: 'bot.block', subject: 'release-bot', detail: { from: 'theo', reason: 'lost Admin' } },
      { actor: 'GitSpace', text: 'Blocked release-bot’s sign-ins: its sponsor Theo Park lost Admin' }],
    ['a bot blocked when its sponsor left', { actor: 'system', action: 'bot.block', subject: 'release-bot', detail: { from: 'theo', reason: 'left' } },
      { actor: 'GitSpace', text: 'Blocked release-bot’s sign-ins: its sponsor Theo Park left the team' }],
    ['a client secret', { actor: 'theo', action: 'bot.client-secret.create', subject: 'release-bot', detail: { label: 'release-ci' } },
      { actor: 'Theo Park', text: 'Created client secret release-ci for release-bot' }],
    ['a client secret narrowed', { actor: 'theo', action: 'bot.client-secret.slice', subject: 'release-bot', detail: { label: 'release-ci', change: 'narrow' } },
      { actor: 'Theo Park', text: 'Narrowed the access of release-bot’s client secret release-ci' }],
    ['a bot sign-in revoked', { actor: 'theo', action: 'bot.signin.revoke', subject: 'release-bot', detail: { label: 'Claude Code' } },
      { actor: 'Theo Park', text: 'Revoked release-bot’s sign-in Claude Code' }],
    ['a legacy API client revoked at the cutover', { actor: 'system', action: 'credential.revoke', subject: 'theo', detail: { kind: 'device', id: 'd-1', label: 'release-ci', reason: 'api-clients-ended' } },
      { actor: 'GitSpace', text: 'Revoked Theo Park’s API client release-ci: API clients ended 30 days after bots replaced them' }],
    ['a device revoked by an Admin', { actor: 'maya', action: 'credential.revoke', subject: 'theo', detail: { kind: 'device', id: 'd-1', label: 'Laptop' } },
      { actor: 'Maya Chen', text: 'Revoked Theo Park’s device Laptop' }],
    ['a sponsor approval', { actor: 'theo', action: 'secret.sponsor.approve', subject: 'release-bot', projectId: 'crumb', detail: { name: 'NPM_PUBLISH_TOKEN', workspace: 'release-2026-11' } },
      { actor: 'Theo Park', text: 'Approved release-bot’s use of NPM_PUBLISH_TOKEN in release-2026-11 in Crumb' }],
    ['a sponsor denial', { actor: 'theo', action: 'secret.sponsor.deny', subject: 'release-bot', projectId: 'crumb', detail: { name: 'NPM_PUBLISH_TOKEN', workspace: 'release-2026-11' } },
      { actor: 'Theo Park', text: 'Denied release-bot’s use of NPM_PUBLISH_TOKEN in release-2026-11 in Crumb' }],
    ['a bot’s change, naming its sponsor at the time', { actor: 'release-bot', action: 'machine.sleep', subject: null, via: 'Claude Code', sponsor: 'theo', detail: {} },
      { actor: 'release-bot (sponsored by Theo Park) via Claude Code', text: 'Put a machine to sleep' }],
    ['agent preferences saved, with the revision and length and never the text', { actor: 'maya', action: 'settings.agent.set', subject: null, detail: { revision: '3', bytes: '120' } },
      { actor: 'Maya Chen', text: 'Saved agent preferences, revision 3 (120 bytes)' }],
    ['a project script approved with a passkey, revoking the old version', { actor: 'theo', action: 'script.approve', subject: null, projectId: 'crumb', confirmedWith: 'cred-1', detail: { script: 'seed-staging-db', scriptId: 's-1', n: '2', scope: 'project', revokedOld: ['1'] } },
      { actor: 'Theo Park', text: 'Approved script seed-staging-db v2 for Crumb · revoked v1 · confirmed with Theo Park’s passkey' }],
    ['a script approved for a person only', { actor: 'maya', action: 'script.approve', subject: null, projectId: 'crumb', detail: { script: 'export-frames', scriptId: 's-2', n: '1', scope: 'personal', for: 'maya', revokedOld: [] } },
      { actor: 'Maya Chen', text: 'Approved script export-frames v1 for Maya Chen only in Crumb' }],
    ['a script forwarded', { actor: 'maya', action: 'script.forward', subject: null, projectId: 'crumb', detail: { script: 'seed-staging-db', scriptId: 's-1', n: '2', scope: 'team', to: ['theo', 'rina'] } },
      { actor: 'Maya Chen', text: 'Forwarded script seed-staging-db v2 to Theo Park, Rina Ortiz to approve for the team in Crumb' }],
    ['a script somebody is asked to check', { actor: 'maya', action: 'script.ask', subject: null, projectId: 'crumb', detail: { script: 'seed-staging-db', scriptId: 's-1', n: '2', kind: 'check', to: ['theo'], note: 'Is it safe?' } },
      { actor: 'Maya Chen', text: 'Asked Theo Park to check script seed-staging-db v2: “Is it safe?” in Crumb' }],
    ['a value nobody asked has', { actor: 'theo', action: 'script.ask', subject: null, projectId: 'crumb', detail: { script: 'rotate-key', scriptId: 's-3', n: '1', kind: 'value', about: 'VENDOR_CODE', to: ['maya'] } },
      { actor: 'Theo Park', text: 'Told Maya Chen they have no VENDOR_CODE for script rotate-key v1 in Crumb' }],
    ['a script declined', { actor: 'theo', action: 'script.decline', subject: null, projectId: 'crumb', detail: { script: 'seed-staging-db', scriptId: 's-1', n: '3', reason: 'Seeds production' } },
      { actor: 'Theo Park', text: 'Declined script seed-staging-db v3: Seeds production in Crumb' }],
    ['changes asked for', { actor: 'theo', action: 'script.changes', subject: null, detail: { script: 'seed-staging-db', scriptId: 's-1', n: '3', note: 'Pin the region' } },
      { actor: 'Theo Park', text: 'Asked for changes to script seed-staging-db v3: Pin the region' }],
    ['a script edited', { actor: 'theo', action: 'script.edit', subject: null, detail: { script: 'seed-staging-db', scriptId: 's-1', n: '4' } },
      { actor: 'Theo Park', text: 'Edited script seed-staging-db as v4' }],
    ['a whole script revoked with a passkey', { actor: 'theo', action: 'script.revoke', subject: null, confirmedWith: 'cred-1', detail: { script: 'seed-staging-db', scriptId: 's-1', revoked: ['2'], reason: 'Replaced' } },
      { actor: 'Theo Park', text: 'Revoked script seed-staging-db: Replaced · confirmed with Theo Park’s passkey' }],
    ['one script version revoked', { actor: 'theo', action: 'script.revoke', subject: null, detail: { script: 'seed-staging-db', scriptId: 's-1', revoked: ['1'], n: '1' } },
      { actor: 'Theo Park', text: 'Revoked script seed-staging-db v1' }],
    ['a script run with typed inputs', { actor: 'maya', action: 'script.run', subject: null, projectId: 'crumb', detail: { script: 'seed-staging-db', scriptId: 's-1', n: '2', runId: 'r-1', machine: 'studio', inputs: ['TARGET=staging'], exit: '0' } },
      { actor: 'Maya Chen', text: 'Ran script seed-staging-db v2 on studio with TARGET=staging · exit 0 in Crumb' }],
    ['a script run the machine refused', { actor: 'maya', action: 'script.run', subject: null, detail: { script: 'seed-staging-db', scriptId: 's-1', n: '2', runId: 'r-2', machine: 'studio', inputs: [], failed: 'The body changed' } },
      { actor: 'Maya Chen', text: 'Ran script seed-staging-db v2 on studio · failed: The body changed' }],
    ['a script prompt answered with a passkey', { actor: 'theo', action: 'script.prompt.answer', subject: null, confirmedWith: 'cred-1', detail: { script: 'deploy-preview', n: '1', runId: 'r-3', prompt: 'OTP', kind: 'code' } },
      { actor: 'Theo Park', text: 'Answered OTP for script deploy-preview v1 · answer not shown · confirmed with Theo Park’s passkey' }],
    ['a script prompt declined', { actor: 'theo', action: 'script.prompt.decline', subject: null, detail: { script: 'deploy-preview', n: '1', runId: 'r-3', prompt: 'TARGET', kind: 'choice' } },
      { actor: 'Theo Park', text: 'Declined TARGET for script deploy-preview v1' }],
    ['a machine attached', { actor: 'maya', action: 'runtime.attachment.cache.request', subject: null, projectId: 'crumb', workspaceId: 'w-1', detail: { machine: 'studio', workspace: 'slot-holds' } },
      { actor: 'Maya Chen', text: 'Attached studio to slot-holds in Crumb' }],
    ['a machine detached by an agent', { actor: 'maya', action: 'runtime.attachment.detach', subject: null, via: 'the agent', projectId: 'crumb', workspaceId: 'w-1', detail: { machine: 'studio', workspace: 'slot-holds' } },
      { actor: 'Maya Chen via the agent', text: 'Detached studio from slot-holds in Crumb' }],
    ['a service started', { actor: 'theo', action: 'runtime.services', subject: null, projectId: 'crumb', workspaceId: 'w-1', detail: { op: 'start', service: 'web', machine: 'studio', workspace: 'slot-holds' } },
      { actor: 'Theo Park', text: 'Started service web on studio for slot-holds in Crumb' }],
    ['every service stopped', { actor: 'theo', action: 'runtime.services', subject: null, projectId: 'crumb', workspaceId: 'w-1', detail: { op: 'stopAll', machine: 'studio', workspace: 'slot-holds' } },
      { actor: 'Theo Park', text: 'Stopped services on studio for slot-holds in Crumb' }],
  ];
  it('has words for every change a procedure records, never the procedure’s name', () => {
    const said = (action: AuditChange['action']) => auditSentence(auditEntry('test:1', 0, { actor: 'theo', action, subject: null, projectId: null, detail: {} }), names).text;
    const recorded = Object.keys(PROCEDURE_AUDIT).filter(isAuditAction);
    expect(recorded.length).toBeGreaterThan(100);
    expect(recorded.filter(action => said(action).includes(action))).toEqual([]);
    expect([said('workspace.create'), said('terminals.stop'), said('mcp.grants.put')]).toEqual(['Created a workspace', 'Stopped a terminal', 'Changed where a plugin is on']);
  });
  it.each(cases)('%s', (_name, change, expected) => {
    expect(auditSentence(auditEntry('test:1', 0, change), names)).toEqual(expected);
  });

  it('a row about a machine names it, and listing services or reading their logs writes none', () => {
    const service = (command: object) => recordedCall('runtime.services', { command });
    expect([service({ op: 'list' }), service({ op: 'logs', machineId: 'studio', name: 'web' })]).toEqual([null, null]);
    expect(service({ op: 'restart', machineId: 'studio', name: 'web' })).toEqual({ machineId: 'studio', detail: { op: 'restart', service: 'web' } });
    for (const path of ['runtime.attachment.cache.request', 'runtime.attachment.detach'] as const) expect(recordedCall(path, { machineId: 'studio' }), path).toEqual({ machineId: 'studio', detail: {} });
    expect(recordedCall('machine.sleep', { machineId: 'studio' })).toEqual({ machineId: null, detail: {} });
  });

  it('says which repository somebody confirmed for a project, and how they decided about one that waited', () => {
    const said = (action: 'team.repositories.confirm' | 'team.repositories.decide' | 'project.withdrawRepositoryChange', input: object) =>
      auditSentence(auditEntry('test:1', 0, { actor: 'theo', action, subject: null, projectId: 'crumb', detail: recordedCall(action, input)?.detail ?? {} }), names).text;
    expect(said('team.repositories.confirm', { projectId: 'crumb', repository: 'crumbco/storefront', number: 7003 })).toBe('Confirmed crumbco/storefront as the repository in Crumb');
    expect(said('team.repositories.decide', { projectId: 'crumb', changeId: 'c-1', accept: true, number: 7002 })).toBe('Accepted the repository that waited in Crumb');
    expect(said('team.repositories.decide', { projectId: 'crumb', changeId: 'c-1', accept: false, number: null })).toBe('Declined the repository that waited in Crumb');
    expect(said('project.withdrawRepositoryChange', { projectId: 'crumb', changeId: 'c-1' })).toBe('Put away a change of the repository in Crumb');
  });

  it('files bots’ changes and sponsor approvals under the bot kind', () => {
    const actions: readonly AuditAction[] = ['bot.create', 'bot.update', 'bot.reassign', 'bot.block', 'bot.client-secret.create', 'bot.client-secret.rotate', 'bot.client-secret.slice', 'bot.signin.revoke', 'secret.sponsor.approve', 'secret.sponsor.deny'];
    for (const action of actions) {
      expect(auditGroup(action)).toBe('bot');
    }
  });

  it('files every approved-script decision under approvals', () => {
    const actions: readonly AuditAction[] = ['script.submit', 'script.approve', 'script.decline', 'script.changes', 'script.forward', 'script.edit', 'script.revoke', 'script.ask', 'script.answer'];
    for (const action of actions) expect(auditGroup(action)).toBe('approval');
    for (const path of ['scripts.approve', 'scripts.decline', 'scripts.requestChanges', 'scripts.forward', 'scripts.revoke', 'scripts.edit', 'scripts.ask', 'scripts.answer'] as const) expect(PROCEDURE_AUDIT[path]).toEqual({ group: 'approval', writer: 'handler' });
  });

  it('takes the project from a team change’s detail', () => {
    expect(auditEntry('vault:3', 5, { actor: 'maya', action: 'project.member.remove', subject: 'rina', detail: { projectId: 'crumb' } })).toMatchObject({ uid: 'vault:3', at: 5, group: 'team', projectId: 'crumb', via: null });
  });
});
