import { describe, expect, it } from 'bun:test';
import { MCP_GRANT_TTL, mcpGrantRefusal, sliceCeiling, sliceCeilingSchema, sliceRefusal, sliceWidens } from '../src/mcp-slice.js';
import { DEFAULT_PROJECT_ROLES } from '../src/teams.js';
import type { DeviceCapability, DeviceScope } from '../src/device-grant.js';

const crumb = { projectId: 'crumb', projectName: 'Crumb', role: DEFAULT_PROJECT_ROLES.designer };
const loaf = { projectId: 'loaf', projectName: 'Loaf', role: DEFAULT_PROJECT_ROLES.engineer };

describe('MCP slice ceiling', () => {
  it('lets an Owner grant the whole account and every capability', () => {
    const ceiling = sliceCeiling({ accountRole: 'owner', memberships: [{ ...crumb, role: DEFAULT_PROJECT_ROLES.lead }] });
    expect(sliceRefusal({ projectIds: null, capabilities: ['account.admin', 'devices.manage', 'lifecycle.control', 'operator.decide', 'rpc.write'] }, ceiling)).toBeNull();
  });

  it('lets an Admin grant the whole account and account capabilities, but project ones only where a role allows them', () => {
    const ceiling = sliceCeiling({ accountRole: 'admin', memberships: [crumb] });
    expect(sliceRefusal({ projectIds: null, capabilities: ['account.admin', 'deployment.control'] }, ceiling)).toBeNull();
    expect(sliceRefusal({ projectIds: null, capabilities: ['lifecycle.control'] }, ceiling)).toBe("Your project role in Crumb (Designer) can't approve environment requests");
  });

  it('keeps a Member to projects and away from account capabilities', () => {
    const ceiling = sliceCeiling({ accountRole: 'member', memberships: [crumb, loaf] });
    expect(sliceRefusal({ projectIds: null, capabilities: ['rpc.read'] }, ceiling)).toBe("Your account role (Member) can't grant the whole account: pick projects");
    expect(sliceRefusal({ projectIds: ['crumb'], capabilities: ['devices.manage'] }, ceiling)).toBe("Your account role (Member) can't grant devices.manage: only Owners and Admins can");
    expect(sliceRefusal({ projectIds: ['crumb', 'loaf'], capabilities: ['rpc.read', 'rpc.write', 'operator.decide', 'lifecycle.control'] }, ceiling)).toBeNull();
  });

  it('refuses lifecycle.control to a Designer', () => {
    const ceiling = sliceCeiling({ accountRole: 'member', memberships: [crumb] });
    expect(ceiling.capabilities.find((entry) => entry.id === 'lifecycle.control')?.byProject.crumb).toBe("Your project role in Crumb (Designer) can't approve environment requests");
    expect(sliceRefusal({ projectIds: ['crumb'], capabilities: ['rpc.read', 'lifecycle.control'] }, ceiling)).toBe("Your project role in Crumb (Designer) can't approve environment requests");
  });

  it('refuses a project the person does not reach, naming their role', () => {
    const ceiling = sliceCeiling({ accountRole: 'member', memberships: [crumb] });
    expect(sliceRefusal({ projectIds: ['crumb', 'rye'], capabilities: ['rpc.read'] }, ceiling)).toBe('Your account role (Member) can\'t reach rye: you’re not a member of it');
  });

  it('lists the reachable projects with the role name there', () => {
    expect(sliceCeiling({ accountRole: 'member', memberships: [crumb, loaf] }).projects).toEqual([
      { id: 'crumb', name: 'Crumb', roleName: 'Designer' },
      { id: 'loaf', name: 'Loaf', roleName: 'Engineer' },
    ]);
  });

  it('lets an Owner in no project yet grant the whole account with project capabilities', () => {
    expect(sliceRefusal({ projectIds: null, capabilities: ['rpc.write', 'operator.decide'] }, sliceCeiling({ accountRole: 'owner', memberships: [] }))).toBeNull();
  });

  it('names a bot whose ceiling it is in every refusal, and keeps the name over the wire', () => {
    const ceiling = sliceCeiling({ accountRole: 'member', memberships: [crumb], holder: 'Release bot' });
    expect(sliceRefusal({ projectIds: null, capabilities: ['rpc.read'] }, ceiling)).toBe("Release bot’s account role (Member) can't grant the whole account: pick projects");
    expect(sliceRefusal({ projectIds: ['ledger'], capabilities: ['rpc.read'] }, ceiling)).toBe("Release bot’s account role (Member) can't reach ledger: Release bot isn’t a member of it");
    expect(sliceRefusal({ projectIds: null, capabilities: ['fleet.control'] }, { ...ceiling, wholeAccount: null })).toBe("Release bot’s account role (Member) can't grant fleet.control: only Owners and Admins can");
    expect(sliceCeilingSchema.parse(JSON.parse(JSON.stringify(ceiling)))).toEqual(ceiling);
  });

  it('refuses a grant without an expiry within a year, or for one workspace, and survives the wire', () => {
    const ceiling = sliceCeiling({ accountRole: 'member', memberships: [crumb] });
    const scope: DeviceScope = { kind: 'project', projectId: 'crumb' };
    const capabilities: DeviceCapability[] = ['rpc.read'];
    const grant = { scope, capabilities, grantTtlMs: MCP_GRANT_TTL.defaultMs };
    expect(mcpGrantRefusal(grant, ceiling)).toBeNull();
    expect(mcpGrantRefusal({ ...grant, grantTtlMs: null }, ceiling)).toBe('An MCP client grant needs an expiry, at most 1 year away');
    expect(mcpGrantRefusal({ ...grant, grantTtlMs: MCP_GRANT_TTL.maxMs + 1 }, ceiling)).toBe('An MCP client grant needs an expiry, at most 1 year away');
    expect(mcpGrantRefusal({ ...grant, scope: { kind: 'workspace', workspaceId: 'crumb-1' } }, ceiling)).toBe('An MCP client grant covers the account or its projects, not one workspace');
    expect(mcpGrantRefusal({ ...grant, scope: { kind: 'user' } }, ceiling)).toBe("Your account role (Member) can't grant the whole account: pick projects");
    expect(sliceCeilingSchema.parse(JSON.parse(JSON.stringify(ceiling)))).toEqual(ceiling);
  });
});

describe('sliceWidens', () => {
  const current = { scope: { kind: 'projects', projectIds: ['crumb', 'loaf'] } satisfies DeviceScope, capabilities: ['rpc.read', 'rpc.write'] satisfies DeviceCapability[], expiresAt: 1_000 };
  it('narrows to fewer projects, fewer capabilities or a sooner expiry', () => {
    expect(sliceWidens(current, { scope: { kind: 'project', projectId: 'crumb' }, capabilities: ['rpc.read'], expiresAt: 500 })).toBe(false);
    expect(sliceWidens(current, current)).toBe(false);
  });
  it('widens with a project, a capability or a later expiry it lacked, and with no expiry', () => {
    expect(sliceWidens(current, { ...current, scope: { kind: 'user' } })).toBe(true);
    expect(sliceWidens(current, { ...current, capabilities: ['rpc.read', 'session.prompt'] })).toBe(true);
    expect(sliceWidens(current, { ...current, expiresAt: 1_001 })).toBe(true);
    expect(sliceWidens(current, { ...current, expiresAt: null })).toBe(true);
    expect(sliceWidens({ ...current, expiresAt: null }, { ...current, expiresAt: 5 })).toBe(false);
  });
});
