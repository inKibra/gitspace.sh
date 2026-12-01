import { describe, expect, it } from 'bun:test';
import { ACCOUNT_RPC_AUTHORITY } from '../src/account-rpc.js';
import { gitspaceContract } from '../src/rpc-contract.js';
import { PROCEDURE_AUDIT, auditEntry, auditGroup, auditSentence, isAuditAction, type AuditChange, type AuditNames } from '@gitspace/protocol/audit';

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
    expect(auditGroup('inspector.guide.setApproval')).toBe('approval');
    expect(auditGroup('workspace.setRelations')).toBe('phase');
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
      { actor: 'Maya Chen', text: 'Changed Theo Park’s account role: Member → Admin' }],
    ['a project role change, naming the project', { actor: 'maya', action: 'project.member.role', subject: 'rina', detail: { projectId: 'ledger', from: 'engineer', to: 'lead' } },
      { actor: 'Maya Chen', text: 'Changed Rina Ortiz’s project role in Ledger: Engineer → Lead' }],
    ['an invitation with its projects', { actor: 'maya', action: 'invite.create', subject: 'p-jules', detail: { email: 'jules@crumbco.example', accountRole: 'member', projects: ['crumb:contributor'] }, confirmedWith: 'cred-1' },
      { actor: 'Maya Chen', text: 'Invited jules@crumbco.example with account role Member · Contributor in Crumb · confirmed with Maya Chen’s passkey' }],
    ['a prompt through an MCP client', { actor: 'maya', action: 'prompt.submit', subject: null, via: 'Claude Code', projectId: 'crumb', workspaceId: 'w-1', detail: { workspace: 'slot-holds', excerpt: 'Run the hold-expiry tests' } },
      { actor: 'Maya Chen via Claude Code', text: 'Prompted slot-holds: “Run the hold-expiry tests” in Crumb' }],
    ['a phase move by an automation', { actor: 'system', action: 'phase.move', subject: null, projectId: 'ledger', detail: { workspace: 'tax-rates-2027', to: 'ship' } },
      { actor: 'GitSpace', text: 'Moved tax-rates-2027 into Ship in Ledger' }],
    ['a secure-input fill', { actor: 'theo', action: 'site-credential.use', subject: null, projectId: 'crumb', detail: { event: 'filled', origin: 'https://accounts.example.com', requestId: 'r-1', credentialId: null } },
      { actor: 'Theo Park', text: 'Filled a value for https://accounts.example.com through secure input in Crumb' }],
    ['a failed MCP tool call', { actor: 'maya', action: 'mcp.call', subject: null, projectId: 'ledger', detail: { connectionId: 'orchard', connection: 'Orchard', tool: 'pick', outcome: 'failed' } },
      { actor: 'Maya Chen', text: 'Called pick on Orchard (failed) in Ledger' }],
    ['a recorded procedure', { actor: 'theo', action: 'machine.sleep', subject: null, via: 'release-ci', detail: {} },
      { actor: 'Theo Park via release-ci', text: 'machine.sleep' }],
    ['a creator holding their workspace', { actor: 'maya', action: 'handle.claim', subject: 'maya', projectId: 'crumb', workspaceId: 'w-1', detail: { workspace: 'slot-holds', via: 'created' } },
      { actor: 'Maya Chen', text: 'Created slot-holds and holds its handle in Crumb' }],
    ['a claim through an MCP client', { actor: 'maya', action: 'workspace.handle.claim', subject: null, via: 'Claude Code', projectId: 'crumb', workspaceId: 'w-1', detail: {} },
      { actor: 'Maya Chen via Claude Code', text: 'Claimed the handle of a workspace in Crumb' }],
    ['a release', { actor: 'theo', action: 'workspace.handle.release', subject: null, projectId: 'crumb', workspaceId: 'w-1', detail: {} },
      { actor: 'Theo Park', text: 'Let go of the handle of a workspace in Crumb' }],
  ];
  it.each(cases)('%s', (_name, change, expected) => {
    expect(auditSentence(auditEntry('test:1', 0, change), names)).toEqual(expected);
  });

  it('takes the project from a team change’s detail', () => {
    expect(auditEntry('vault:3', 5, { actor: 'maya', action: 'project.member.remove', subject: 'rina', detail: { projectId: 'crumb' } })).toMatchObject({ uid: 'vault:3', at: 5, group: 'team', projectId: 'crumb', via: null });
  });
});
