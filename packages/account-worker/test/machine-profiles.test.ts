import { env, SELF } from 'cloudflare:test';
import { signRpcRequest, STEP_UP_HEADER } from '@gitspace/protocol';
import { MachineProfilesViewSchema, deriveProfileExecutions, machineProfileHash, profileProposalStale, type MachineProfilesView } from '@gitspace/protocol-environment';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { parse, stringify } from 'devalue';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { actAs } from './principals.js';
import { auditOutbox, browser, recoveryProof, type TestBrowser } from './fixtures/passkeys.js';
import { askMachineProfileDecisions } from '../src/machine-profiles.js';

type Caller = TestBrowser & { principalId: string };
async function caller(accountRole: 'owner' | 'admin' | 'member' = 'member'): Promise<Caller> {
  const from = await browser();
  if (accountRole === 'owner') return { ...from, principalId: env.ACCOUNT_ID };
  const principalId = `p-${accountRole}-${crypto.randomUUID()}`;
  await actAs(from.deviceId, principalId, accountRole);
  return { ...from, principalId };
}
const Answer = z.object({ status: z.string(), value: z.unknown().optional() });
async function call(from: TestBrowser, path: string, input: unknown, stepUp: string | null = null): Promise<string> {
  const body = stringify({ v: 1, path, input });
  const headers = new Headers({
    'content-type': 'application/result-rpc+devalue; sv=1', 'x-gitspace-user': env.ACCOUNT_ID,
    'x-gitspace-device': signRpcRequest({ deviceId: from.deviceId, signingPrivateKey: from.key, method: 'POST', path: '/rpc', body: new TextEncoder().encode(body) }),
  });
  if (stepUp) headers.set(STEP_UP_HEADER, stepUp);
  return (await SELF.fetch(new Request(new URL('/rpc', env.ACCOUNT_URL), { method: 'POST', body, headers }))).text();
}
async function value(from: TestBrowser, path: string, input: unknown, stepUp: string | null = null): Promise<unknown> {
  const text = await call(from, path, input, stepUp);
  const answer = Answer.parse(parse(text));
  if (answer.status !== 'ok') throw new Error(`${path}: ${text}`);
  return answer.value;
}
const library = async (from: TestBrowser, path: string, input: unknown, stepUp: string | null = null): Promise<MachineProfilesView> => MachineProfilesViewSchema.parse(await value(from, path, input, stepUp));
/** The passkey proof the page sends for `path` and `input`. */
async function proofFor(from: TestBrowser, path: 'machine.profiles.save' | 'machine.profiles.approve' | 'machine.profiles.approveForTeam', input: unknown): Promise<string> {
  const stepUp = procedureStepUp(path, input);
  if (!stepUp) throw new Error(`${path} takes a step-up`);
  return recoveryProof(from, stepUp.action);
}
const index = () => env.USER_PROJECTS.getByName(env.ACCOUNT_ID);
const catalog = () => env.FLEET_CATALOG.getByName(env.ACCOUNT_ID);
/** A project with `lead` as its Lead. */
async function leadOfProject(lead: Caller): Promise<void> {
  const projectId = `project-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name: `Crumb ${projectId.slice(8, 16)}`, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await index().put(await authority.setProjectLifecycle(created.revision, 'active'));
  await index().putProjectMember({ projectId, principalId: lead.principalId, roleId: 'lead', joinedVia: 'direct', addedBy: env.ACCOUNT_ID });
}
async function machine(id: string, owner: string | null): Promise<void> {
  await catalog().putMachine({ id, label: id, state: 'online', rpcEndpoint: null, kind: 'physical', provider: 'physical', notes: '', desiredState: 'online', lifecycleRevision: 0, operationId: null, error: null });
  if (owner !== null) await catalog().setMachineOwner(id, owner);
}
const content = (setup: string) => ({ checks: [{ label: 'bun', command: 'bun --version', install: 'curl -fsSL https://bun.sh/install | bash' }], setup, teardown: '' });
/** The setup execution hash of `setup` for profile `id`, as a workspace claims it. */
async function setupHash(id: string, setup: string): Promise<string> {
  const executions = await deriveProfileExecutions({ id, name: id, ...content(setup) });
  const found = executions.find((execution) => execution.phase === 'machine/prepare');
  if (!found) throw new Error('No setup execution');
  return found.hash;
}
const NeedsYou = z.object({ items: z.array(z.looseObject({ kind: z.string() })), notices: z.array(z.looseObject({ kind: z.string() })) });
const needsYou = async (from: TestBrowser) => NeedsYou.parse(await value(from, 'needsYou.list', {}));
const profileRows = async (from: TestBrowser) => (await needsYou(from)).items.filter((item) => item.kind === 'machine-profile');

it('a Lead proposes and an Admin approves it with a passkey: saved as the proposer and approved for team machines', async () => {
  const [admin, lead, member] = [await caller('admin'), await caller('member'), await caller('member')];
  await leadOfProject(lead);
  const name = `Web ${crypto.randomUUID().slice(0, 6)}`;
  const proposal = { profileId: null, base: null, name, summary: 'bun', image: null, note: 'For the web app', ...content('mise use -g bun@1.3\n') };
  // Proposing is a Lead's, in any project.
  expect(await call(member, 'machine.profiles.propose', proposal)).toContain('Only a project Lead proposes machine profiles');
  const proposed = await library(lead, 'machine.profiles.propose', proposal);
  const open = proposed.proposals.find((entry) => entry.input.name === name);
  if (!open) throw new Error('The proposal is not listed');
  expect(open).toMatchObject({ status: 'open', by: lead.principalId, hash: await machineProfileHash(content('mise use -g bun@1.3\n')) });
  // It waits in the Owners' and Admins' Needs you, not a Member's.
  expect(await profileRows(admin)).toEqual([expect.objectContaining({ proposal: expect.objectContaining({ proposalId: open.id, name, base: null, by: { principalId: lead.principalId, name: expect.any(String) } }) })]);
  expect(await profileRows(member)).toEqual([]);
  // Approving takes the passkey; a Lead may not decide.
  const input = { proposalId: open.id, hash: open.hash, against: null };
  expect(await call(admin, 'machine.profiles.approve', input)).toContain('use your recovery key, to confirm this');
  expect(await call(lead, 'machine.profiles.approve', input, await proofFor(lead, 'machine.profiles.approve', input))).not.toContain('"ok"');
  const approved = await library(admin, 'machine.profiles.approve', input, await proofFor(admin, 'machine.profiles.approve', input));
  const profile = approved.profiles.find((entry) => entry.name === name);
  if (!profile) throw new Error('The approved profile is not in the library');
  expect(profile.versions).toEqual([expect.objectContaining({ n: 1, by: lead.principalId, hash: open.hash })]);
  expect(approved.teamApprovals).toContainEqual({ profileId: profile.id, hash: open.hash, by: admin.principalId, at: expect.any(Number) });
  expect(approved.proposals.find((entry) => entry.id === open.id)).toMatchObject({ status: 'approved', decidedBy: admin.principalId });
  expect(await profileRows(admin)).toEqual([]);
  expect((await auditOutbox()).filter((row) => row.action === 'machine-profile.approve' && row.detail.proposal === open.id)).toEqual([
    expect.objectContaining({ actor: admin.principalId, confirmedWith: 'root', detail: expect.objectContaining({ profile: name, n: '1', by: lead.principalId }) }),
  ]);
  // A team machine may claim its setup; a personal machine's owner has not approved it there.
  await machine(`team-${profile.id}`, null);
  await machine(`ada-${profile.id}`, 'p-ada');
  expect(await catalog().machineProfileApprovals(`team-${profile.id}`, [profile.id])).toHaveProperty([await setupHash(profile.id, 'mise use -g bun@1.3\n')], true);
  expect(await catalog().machineProfileApprovals(`ada-${profile.id}`, [profile.id])).toEqual({});
});

it('a new version needs approval again: a team machine refuses it until an Admin approves it for team machines', async () => {
  const admin = await caller('admin');
  const name = `Ios ${crypto.randomUUID().slice(0, 6)}`;
  const first = { name, summary: '', image: null, note: '', ...content('echo one\n') };
  const saveInput = { ...first, hash: await machineProfileHash(content('echo one\n')) };
  // An Admin's own save takes the passkey and approves the version for team machines.
  expect(await call(admin, 'machine.profiles.save', saveInput)).toContain('use your recovery key, to confirm this');
  const saved = await library(admin, 'machine.profiles.save', saveInput, await proofFor(admin, 'machine.profiles.save', saveInput));
  const profile = saved.profiles.find((entry) => entry.name === name);
  if (!profile) throw new Error('The saved profile is not in the library');
  await machine(`team-${profile.id}`, null);
  expect(await catalog().machineProfileApprovals(`team-${profile.id}`, [profile.id])).toHaveProperty([await setupHash(profile.id, 'echo one\n')], true);
  // A version saved without a team approval (as before this release) is refused on team machines.
  await catalog().saveMachineProfile({ ...first, ...content('echo two\n'), id: profile.id, expected: 1 }, admin.principalId);
  expect(await catalog().machineProfileApprovals(`team-${profile.id}`, [profile.id])).toEqual({});
  const v2 = await machineProfileHash(content('echo two\n'));
  const approve = { id: profile.id, hash: v2 };
  const approved = await library(admin, 'machine.profiles.approveForTeam', approve, await proofFor(admin, 'machine.profiles.approveForTeam', approve));
  expect(approved.teamApprovals).toContainEqual(expect.objectContaining({ profileId: profile.id, hash: v2 }));
  expect(await catalog().machineProfileApprovals(`team-${profile.id}`, [profile.id])).toHaveProperty([await setupHash(profile.id, 'echo two\n')], true);
  // A save whose hash is not its content's is refused.
  const wrong = { ...first, id: profile.id, expected: 2, ...content('echo three\n'), hash: v2 };
  expect(await call(admin, 'machine.profiles.save', wrong, await proofFor(admin, 'machine.profiles.save', wrong))).toContain('content hash is');
});

it('a stale proposal is approved against the current version; a decline needs a reason and tells the proposer', async () => {
  const [admin, lead] = [await caller('admin'), await caller('member')];
  await leadOfProject(lead);
  const name = `Data ${crypto.randomUUID().slice(0, 6)}`;
  const base = { name, summary: '', image: null, note: '', ...content('echo one\n') };
  const saveInput = { ...base, hash: await machineProfileHash(content('echo one\n')) };
  const saved = await library(admin, 'machine.profiles.save', saveInput, await proofFor(admin, 'machine.profiles.save', saveInput));
  const profileId = saved.profiles.find((entry) => entry.name === name)?.id;
  if (profileId === undefined) throw new Error('The saved profile is not in the library');
  const against1 = await library(lead, 'machine.profiles.propose', { ...base, profileId, base: 1, note: 'Python too', ...content('echo python\n') });
  const proposal = against1.proposals.find((entry) => entry.input.profileId === profileId && entry.status === 'open');
  if (!proposal) throw new Error('The proposal is not listed');
  // An Admin saves version 2 meanwhile: the proposal is shown against it.
  const v2 = { ...base, id: profileId, expected: 1, ...content('echo two\n'), hash: await machineProfileHash(content('echo two\n')) };
  await library(admin, 'machine.profiles.save', v2, await proofFor(admin, 'machine.profiles.save', v2));
  expect(profileProposalStale(proposal, 2)).toBe(true);
  const stale = { proposalId: proposal.id, hash: proposal.hash, against: 1 };
  expect(await call(admin, 'machine.profiles.approve', stale, await proofFor(admin, 'machine.profiles.approve', stale))).toContain('not the one you reviewed the proposal against');
  const current = { ...stale, against: 2 };
  const approved = await library(admin, 'machine.profiles.approve', current, await proofFor(admin, 'machine.profiles.approve', current));
  expect(approved.profiles.find((entry) => entry.id === profileId)?.versions.map((version) => [version.n, version.by])).toEqual([[3, lead.principalId], [2, admin.principalId], [1, admin.principalId]]);

  const declined = await library(lead, 'machine.profiles.propose', { ...base, profileId, base: 3, note: 'Drop bun', ...content('echo none\n') });
  const next = declined.proposals.find((entry) => entry.input.note === 'Drop bun');
  if (!next) throw new Error('The proposal is not listed');
  expect(await profileRows(admin)).toEqual([expect.objectContaining({ proposal: expect.objectContaining({ proposalId: next.id, base: 3 }) })]);
  expect(await call(admin, 'machine.profiles.decline', { proposalId: next.id, reason: '  ' })).toContain('A decline gives a reason');
  const after = await library(admin, 'machine.profiles.decline', { proposalId: next.id, reason: 'Every project still needs bun' });
  expect(after.proposals.find((entry) => entry.id === next.id)).toMatchObject({ status: 'declined', reason: 'Every project still needs bun', decidedBy: admin.principalId });
  expect(await profileRows(admin)).toEqual([]);
  expect((await needsYou(lead)).notices).toContainEqual(expect.objectContaining({ kind: 'machine-profile.declined', profile: { name, reason: 'Every project still needs bun' } }));
  // A decided proposal is not decided again.
  expect(await call(admin, 'machine.profiles.decline', { proposalId: next.id, reason: 'Again' })).toContain('already declined');
});

// ── F2: per-machine decisions ──

/** A library profile saved by an Admin, with its id and current hash. */
async function savedProfile(admin: Caller, setup: string): Promise<{ id: string; name: string; hash: string }> {
  const name = `Mac ${crypto.randomUUID().slice(0, 6)}`;
  const input = { name, summary: '', image: null, note: '', ...content(setup), hash: await machineProfileHash(content(setup)) };
  const saved = await library(admin, 'machine.profiles.save', input, await proofFor(admin, 'machine.profiles.save', input));
  const id = saved.profiles.find((entry) => entry.name === name)?.id;
  if (id === undefined) throw new Error('The saved profile is not in the library');
  return { id, name, hash: input.hash };
}
async function decisionProof(from: TestBrowser, input: unknown): Promise<string> {
  const stepUp = procedureStepUp('machine.profiles.machineDecision', input);
  if (!stepUp) throw new Error('An approval takes a step-up');
  return recoveryProof(from, stepUp.action);
}
const machineRows = async (from: TestBrowser) => (await needsYou(from)).items.filter((item) => item.kind === 'profile-machine');

it('an owner approves a profile on their machine with a passkey and its setup is claimed there; another Member cannot decide', async () => {
  const [admin, ada, bo] = [await caller('admin'), await caller('member'), await caller('member')];
  const profile = await savedProfile(admin, 'brew install bun\n');
  const machineId = `ada-${profile.id}`;
  await machine(machineId, ada.principalId);
  const approve = { machineId, profileId: profile.id, hash: profile.hash, decision: 'approved' };
  // Another Member decides nothing on Ada's machine, even with a passkey.
  expect(await call(bo, 'machine.profiles.machineDecision', approve, await decisionProof(bo, approve))).toContain('Only the machine\'s owner approves profiles on it');
  expect(await call(bo, 'machine.profiles.machineDecision', { ...approve, decision: 'declined', reason: 'not mine' })).toContain('Only the machine\'s owner or an Owner or Admin declines');
  // The owner's approval takes the passkey.
  expect(await call(ada, 'machine.profiles.machineDecision', approve)).toContain('use your recovery key, to confirm this');
  const approved = await library(ada, 'machine.profiles.machineDecision', approve, await decisionProof(ada, approve));
  expect(approved.decisions).toContainEqual({ machineId, profileId: profile.id, decision: 'approved', hash: profile.hash, by: ada.principalId, at: expect.any(Number) });
  expect(await catalog().machineProfileApprovals(machineId, [profile.id])).toHaveProperty([await setupHash(profile.id, 'brew install bun\n')], true);
  // An owner's own decision is not audited.
  expect((await auditOutbox()).filter((row) => typeof row.action === 'string' && row.action.startsWith('machine-profile.machine') && row.detail.machineId === machineId)).toEqual([]);
});

it('an Admin declines on a personal machine: the claim is refused, it is audited, and the decline holds across versions', async () => {
  const [admin, ada] = [await caller('admin'), await caller('member')];
  const profile = await savedProfile(admin, 'echo v1\n');
  const machineId = `ada-${profile.id}`;
  await machine(machineId, ada.principalId);
  const approve = { machineId, profileId: profile.id, hash: profile.hash, decision: 'approved' };
  await library(ada, 'machine.profiles.machineDecision', approve, await decisionProof(ada, approve));
  // An Admin may decline (never approve) on someone's machine, without a passkey; a reason is required.
  expect(await call(admin, 'machine.profiles.machineDecision', approve, await decisionProof(admin, approve))).toContain('Only the machine\'s owner approves profiles on it');
  expect(await call(admin, 'machine.profiles.machineDecision', { ...approve, decision: 'declined', reason: ' ' })).not.toContain('"ok"');
  const declined = await library(admin, 'machine.profiles.machineDecision', { ...approve, decision: 'declined', reason: 'no Xcode here' });
  expect(declined.decisions).toContainEqual(expect.objectContaining({ machineId, decision: 'declined', reason: 'no Xcode here', by: admin.principalId }));
  expect(await catalog().machineProfileApprovals(machineId, [profile.id])).toEqual({});
  expect((await auditOutbox()).filter((row) => row.action === 'machine-profile.machine-decline' && row.detail.machineId === machineId)).toEqual([
    expect.objectContaining({ actor: admin.principalId, detail: expect.objectContaining({ profile: profile.name, reason: 'no Xcode here' }) }),
  ]);
  // A new version stays declined there until the owner approves it.
  const v2 = { name: profile.name, summary: '', image: null, note: '', id: profile.id, expected: 1, ...content('echo v2\n'), hash: await machineProfileHash(content('echo v2\n')) };
  await library(admin, 'machine.profiles.save', v2, await proofFor(admin, 'machine.profiles.save', v2));
  expect(await catalog().machineProfileApprovals(machineId, [profile.id])).toEqual({});
  expect(await catalog().machineProfileAsks(machineId, [profile.id])).toEqual([]);
});

it('a new version needs the owner again; the first need asks the owner once and never for a team machine', async () => {
  const [admin, ada] = [await caller('admin'), await caller('member')];
  const profile = await savedProfile(admin, 'echo one\n');
  const [mine, team] = [`ada-${profile.id}`, `team-${profile.id}`];
  await machine(mine, ada.principalId);
  await machine(team, null);
  const projectId = `project-${crypto.randomUUID()}`;
  const authority = env.PROJECT_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${projectId}`);
  const created = await authority.bootstrap({ id: projectId, name: `Orchard ${projectId.slice(8, 16)}`, repositoryReference: null, baseBranch: 'main', createdBy: 'human' });
  await index().put(await authority.setProjectLifecycle(created.revision, 'active'));
  await authority.saveEnvironmentRevision({ expected: null, snapshot: { instructions: '# Orchard', profiles: [profile.id], browser: { origins: [] } }, summary: 'Mac', by: admin.principalId, via: null });
  await askMachineProfileDecisions(env, projectId, team);
  await askMachineProfileDecisions(env, projectId, mine);
  await askMachineProfileDecisions(env, projectId, mine);
  // One row, for the owner only, naming the version; none for the team machine.
  expect(await machineRows(ada)).toEqual([expect.objectContaining({ count: 1, profileMachine: { machineId: mine, machine: mine, profileId: profile.id, name: profile.name, n: 1, hash: profile.hash } })]);
  expect(await machineRows(admin)).toEqual([]);
  const approve = { machineId: mine, profileId: profile.id, hash: profile.hash, decision: 'approved' };
  await library(ada, 'machine.profiles.machineDecision', approve, await decisionProof(ada, approve));
  expect(await machineRows(ada)).toEqual([]);
  // Version 2: the claim is refused until the owner approves it, and the next need asks again.
  const v2 = { name: profile.name, summary: '', image: null, note: '', id: profile.id, expected: 1, ...content('echo two\n'), hash: await machineProfileHash(content('echo two\n')) };
  await library(admin, 'machine.profiles.save', v2, await proofFor(admin, 'machine.profiles.save', v2));
  expect(await catalog().machineProfileApprovals(mine, [profile.id])).toEqual({});
  await askMachineProfileDecisions(env, projectId, mine);
  expect(await machineRows(ada)).toEqual([expect.objectContaining({ profileMachine: expect.objectContaining({ n: 2, hash: v2.hash }) })]);
  const again = { ...approve, hash: v2.hash };
  await library(ada, 'machine.profiles.machineDecision', again, await decisionProof(ada, again));
  expect(await catalog().machineProfileApprovals(mine, [profile.id])).toHaveProperty([await setupHash(profile.id, 'echo two\n')], true);
});

it('readiness and placement: a machine undecided or declined for a profile is not ready for it', async () => {
  const [admin, ada] = [await caller('admin'), await caller('member')];
  const profile = await savedProfile(admin, 'echo ready\n');
  const [mine, team] = [`ada-${profile.id}`, `team-${profile.id}`];
  await machine(mine, ada.principalId);
  await machine(team, null);
  for (const machineId of [mine, team]) await catalog().recordProfileReadiness(machineId, [{ profileId: profile.id, versionHash: profile.hash, state: 'ready', missing: [] }]);
  // The team machine follows the team approval; Ada has not decided on hers.
  expect(await catalog().readyMachines([profile.id])).toEqual({ [profile.id]: [team] });
  const approve = { machineId: mine, profileId: profile.id, hash: profile.hash, decision: 'approved' };
  await library(ada, 'machine.profiles.machineDecision', approve, await decisionProof(ada, approve));
  expect(await catalog().readyMachines([profile.id])).toEqual({ [profile.id]: [mine, team].sort() });
  await library(admin, 'machine.profiles.machineDecision', { machineId: team, profileId: profile.id, hash: profile.hash, decision: 'declined', reason: 'Linux runner' });
  expect(await catalog().readyMachines([profile.id])).toEqual({ [profile.id]: [mine] });
  // An Admin lifts the decline on a team machine; it follows the team approval again.
  const lift = { machineId: team, profileId: profile.id, hash: profile.hash, decision: 'approved' };
  await library(admin, 'machine.profiles.machineDecision', lift, await decisionProof(admin, lift));
  expect(await catalog().readyMachines([profile.id])).toEqual({ [profile.id]: [mine, team].sort() });
});
