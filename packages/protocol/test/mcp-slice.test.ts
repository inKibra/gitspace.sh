import { describe, expect, it } from 'bun:test';
import { sliceCeiling, sliceRefusal } from '../src/mcp-slice.js';
import { DEFAULT_PROJECT_ROLES } from '../src/teams.js';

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
});
