// What a computer may ask of the account with its own key. Anyone on the team may pair their own computer, whose key is
// then on their disk, so a request from a person's own computer may do only what that person may do in the web app. A
// team machine is no one's own: it reaches the projects it has work from (`team-machine-access.ts`). Every refusal is a
// row of the audit log.
import { waitUntil } from 'cloudflare:workers';
import { deviceGrantDependency, type ControlOperation, type DeviceGrantRecord, type SignedControlRequest } from '@gitspace/protocol';
import { SYSTEM_ACTOR, auditEntry } from '@gitspace/protocol/audit';
import { WORKSPACE_PAUSED_CODE } from '@gitspace/protocol/storage-breaker';
import { HANDLE_ENFORCED_PEOPLE, PROCEDURE_POLICY, ownComputerText, whyAccount, type AccountAction, type ProcedurePolicy, type ProjectAction } from '@gitspace/protocol/teams';
import { LifecycleMutationSchema } from '@gitspace/protocol-environment';
import { accountObject } from './account-objects.js';
import type { CredentialVaultResult } from './application.js';
import { DEVICE_AUTHORITY_UNAVAILABLE, DeviceVerifier, deviceAuthority, snapshotRegistry, withDeviceAuthority, type DeviceVerdict } from './device-authority.js';
import type { MachineAdmission } from './fleet-catalog.js';
import type { ProjectViewer } from './project-authority.js';
import { acrossRelease } from './release-worker.js';
import { projectRefusal } from './runtime-access.js';
import { teamMachineRefusal } from './team-machine-access.js';
import { tenantNamespace } from './tenant-store.js';

/** The person or bot whose own computer a machine is, with their role on the team. */
export interface MachineOwner extends ProjectViewer { readonly name: string }
/** An enrolled machine the fleet catalog holds; `owner` is null for a team machine. `workspaces` and `tasks`: as
 * `MachineAdmission` has them. */
export interface AdmittedMachine extends Pick<MachineAdmission, 'label' | 'workspaces' | 'tasks'> { readonly id: string; readonly owner: MachineOwner | null }

export const MACHINE_ACCESS_DENIED = 'MACHINE_ACCESS_DENIED';
const NOT_ENROLLED = 'This computer is not one of the team’s machines. Pair it again from Settings › Machines.';

type Payload = Readonly<Record<string, unknown>>;
/**
 * What an operation needs from a person's own computer. A team machine meets `TEAM_MACHINE_RULES` instead.
 *
 * - `own`: nothing more. The handler reads and writes the signing machine's own records.
 * - `filtered`: nothing more here. The handler answers with only what the owner may see or use.
 * - `project`: the owner is in the project (`visible`), and their project role allows `action`. `attached`: the machine
 *   also has an attachment to this workspace.
 * - `account`: the owner's team role allows `action`.
 * - `join`: the machine is attached to this workspace already, or its owner may bring it in (`ownComputerRefusal`).
 * - `team`: team machines only; `why` tells the person what to do instead.
 */
type MachineRule =
  | { readonly needs: 'own' | 'filtered' }
  | { readonly needs: 'project'; readonly action: ProjectAction | 'visible'; readonly projectId: unknown; readonly attached?: unknown }
  | { readonly needs: 'account'; readonly action: AccountAction }
  | { readonly needs: 'join'; readonly projectId: unknown; readonly workspaceId: unknown }
  | { readonly needs: 'team'; readonly why: string };
type RuleOf = (payload: Payload) => MachineRule;

const own: RuleOf = () => ({ needs: 'own' });
const filtered: RuleOf = () => ({ needs: 'filtered' });
const account = (action: AccountAction): RuleOf => () => ({ needs: 'account', action });
const project = (action: ProjectAction | 'visible'): RuleOf => (payload) => ({ needs: 'project', action, projectId: payload.projectId });
const read = project('visible');
/** Changing a workspace's files takes the role that may hold workspaces. It never takes the handle: work already on the
 * computer reaches the cloud after its owner lets go. */
const change = project('workspace.claim');
/** The rule the web app's `path` has for the same act. */
function asInWeb(path: keyof typeof PROCEDURE_POLICY): RuleOf {
  const policy: ProcedurePolicy = PROCEDURE_POLICY[path];
  if (policy.account !== undefined) return account(policy.account);
  if (policy.project !== undefined) return project(policy.project);
  throw new Error(`${path} needs no role in the web app, so it is no rule for a computer`);
}
const launch = asInWeb('deployment.launch');
/** Moving the base branch of the project's own copy. */
const seed = asInWeb('project.seed');
const signedInOnly: RuleOf = () => ({ needs: 'team', why: 'Prompts, answers and session changes come from a signed-in person: use GitSpace in the browser or an MCP client.' });

function record(value: unknown): Payload {
  return typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value)) : {};
}

/** An object of the data endpoint is in the project its name or its request names. Any other name is a release's file:
 * every machine reads those, and writing one takes the right to launch it. */
function object(access: 'read' | 'write'): RuleOf {
  return (payload) => {
    const namespace = typeof payload.key === 'string' ? tenantNamespace(payload.key) : null;
    if (namespace === null) return access === 'read' ? own(payload) : launch(payload);
    return { needs: 'project', action: access === 'read' ? 'visible' : 'workspace.claim', projectId: namespace.kind === 'drive' ? payload.projectId : namespace.projectId };
  };
}

/** A lifecycle change. A machine claims and reports runs and records what its checkout declares, which takes an
 * attachment; it reports only its own runs (`transitionLifecycle`), so a report takes none and a run always ends. */
const lifecycle: RuleOf = (payload) => {
  const input = LifecycleMutationSchema.safeParse(payload.input).data;
  if (input === undefined || input.op === 'start' || input.op === 'append' || input.op === 'finish') return read(payload);
  const approves = input.op === 'profile' || (input.op === 'claim' && input.phase === 'cloud/destroy');
  return { needs: 'project', action: approves ? 'environment.approve' : 'workspace.claim', projectId: payload.projectId, attached: payload.spaceId };
};

/** Every signed operation's rule for a person's own computer; a new operation does not compile without one. */
export const MACHINE_RULES: Readonly<Record<ControlOperation, RuleOf>> = {
  // Each secret's own rule decides for the owner at delivery (`deliverSecrets`).
  'secrets.materialize': filtered,
  'secrets.effective.list': filtered,
  'mcp.connections.status': filtered,
  'mcp.audit.append': filtered,
  'project.get': read,
  'project.base.update': asInWeb('project.updateBase'),
  'project.environment.get': asInWeb('environment.get'),
  'project.environment.mutate': lifecycle,
  'project.environment.runLog': asInWeb('environment.runLog'),
  'project.environment.revision': read,
  'project.environment.profiles': read,
  'project.environment.signedCallers': read,
  'project.environment.retired': read,
  'project.workspaces.list': read,
  'project.mcp.grants.list': asInWeb('mcp.grants.list'),
  'project.routes.list': read,
  'project.routes.lease': (payload) => ({ needs: 'project', action: 'workspace.claim', projectId: payload.projectId, attached: record(payload.route).workspaceId }),
  'project.routes.pin': (payload) => ({ needs: 'project', action: 'workspace.claim', projectId: payload.projectId, attached: record(payload.route).workspaceId }),
  'project.routes.release': own,
  // Its running run and its approved routes are checked by the handler.
  'project.routes.ingress': (payload) => ({ needs: 'project', action: 'workspace.claim', projectId: payload.projectId, attached: payload.workspaceId }),
  'project.services.token': asInWeb('environment.mintServiceToken'),
  'project.events.append': (payload) => record(payload.event).scope === 'code' ? read(payload)
    : { needs: 'team', why: 'GitSpace records a project’s events itself: make the change in the browser.' },
  'devices.list': filtered,
  'browser.pair': own,
  // The queue of issues filed with GitSpace, from every project: it is worked by whoever manages GitSpace's source.
  'account.issues.list': account('account.source'),
  'account.issues.resolve': account('account.source'),
  'deploy.stage': launch,
  'deploy.launch': launch,
  'deploy.status': asInWeb('deployment.status'),
  'deploy.launchProgress': launch,
  'deploy.machineApplied': own,
  'deploy.launcherStarted': own,
  'deploy.machineChannelApplied': own,
  'deploy.machineProtocol': own,
  'data.head': object('read'),
  'data.get': object('read'),
  'data.put': object('write'),
  'data.multipart.create': object('write'),
  'data.multipart.part': object('write'),
  'data.multipart.complete': object('write'),
  'data.multipart.abort': object('write'),
  // Run by hand by whoever manages the account's releases; the web app has no such call.
  'storage.migration.start': account('account.source'),
  'storage.migration.status': account('account.source'),
  'storage.migration.verify': account('account.source'),
  'storage.migration.purge': account('account.source'),
  'lfs.pin': change,
  'lfs.release': own,
  'catalog.machine.put': own,
  'catalog.machine.list': filtered,
  'settings.get': filtered,
  'settings.git.get': own,
  'settings.git.update': own,
  'settings.subscribe': own,
  // Letting go of its own attachment is always allowed.
  'runtime.detach': own,
  'runtime.heartbeat': read,
  // `project-<id>` is the project's own copy, whose base branch the web app moves with `project.seed`.
  'runtime.repository.credentials': (payload) => payload.scope === 'read' ? read(payload)
    : typeof payload.repository === 'string' && payload.repository.startsWith('project-') ? seed(payload) : change(payload),
  'runtime.repository.originAccess': read,
  'runtime.repository.githubToken': (payload) => payload.access === 'read' ? read(payload) : change(payload),
  // Each secret's own rule also decides for the owner (`deliverShellSecrets`, `deliverScriptRunSecrets`).
  'runtime.dispatch.secrets': read,
  'runtime.script.secrets': read,
  'runtime.script.prompt': read,
  // Queued for this machine, which hosts the server, and claimed once; it needs no checkout of the workspace.
  'runtime.mcp.call': own,
  'runtime.mcp.test': own,
  'runtime.browser.authority': read,
  'runtime.snapshot': asInWeb('runtime.snapshot'),
  'runtime.submit': signedInOnly,
  'runtime.cancel': signedInOnly,
  'runtime.answer': signedInOnly,
  'runtime.session': signedInOnly,
  'runtime.snapshot.commit': change,
  'runtime.assignments': own,
  'runtime.checkouts.retired': own,
  'runtime.attachment.cache.request': (payload) => ({ needs: 'join', projectId: payload.projectId, workspaceId: payload.workspaceId }),
  'runtime.attachment.ready': read,
  'runtime.process.exited': read,
};

/** `principalId`, whose computer `label` is, as the team knows them now; an error when they are not an active principal.
 * One this isolate's registry lacks may have just joined (`miss`). */
export function machineOwner(view: Pick<DeviceVerifier, 'registry'>, principalId: string, label: string): DeviceVerdict<MachineOwner> {
  const principals = view.registry?.principals;
  // A vault older than the principal tables lists none; everyone is then the owner.
  if (principals === undefined) return { status: 'ok', value: { principalId, accountRole: 'owner', name: principalId } };
  const principal = principals.find((candidate) => candidate.principalId === principalId);
  const name = principal?.displayName ?? principalId;
  if (principal === undefined || (principal.status ?? 'active') !== 'active') {
    return {
      status: 'error', miss: principal === undefined,
      error: { code: MACHINE_ACCESS_DENIED, message: `${label} is the computer of ${name}, who is not on this team, so it can’t reach the team’s work. An Owner or Admin can give it to someone else or to the team, or remove it, in Settings › Machines.` },
    };
  }
  return { status: 'ok', value: { principalId, accountRole: principal.accountRole ?? 'owner', name } };
}

/** The machine as the fleet catalog and the team know it now: refused when the catalog holds no such machine, or its
 * owner is not an active principal. Its credential was checked by the caller. One object call. */
export async function machineStanding(env: Env, machineId: string): Promise<CredentialVaultResult<AdmittedMachine>> {
  const entry = await acrossRelease(() => accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).machineAdmission(machineId));
  if (entry === null) return { status: 'error', error: { code: MACHINE_ACCESS_DENIED, message: NOT_ENROLLED } };
  const { label, owner, workspaces, tasks } = entry;
  const machine = { id: machineId, label, workspaces, tasks };
  if (owner === null) return { status: 'ok', value: { ...machine, owner: null } };
  const known = await withDeviceAuthority(env, (view) => machineOwner(view, owner, label));
  return known.status === 'ok' ? { status: 'ok', value: { ...machine, owner: known.value } } : known;
}

/** Why `owner` may not do `action` in project `projectId`, or null. An Owner leads every project and is not looked up. */
export async function ownerProjectRefusal(env: Env, owner: MachineOwner, projectId: unknown, action: ProjectAction | 'visible'): Promise<string | null> {
  if (owner.accountRole === 'owner') return null;
  const access = typeof projectId === 'string' ? await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).projectAccess(owner, projectId) : null;
  if (access?.status !== 'member') return `${owner.name} is not in this project, so their computer isn’t either. A Lead of the project can add them.`;
  const why = action === 'visible' ? null : projectRefusal(access, action, owner.name);
  return why === null ? null : `${why}, so their computer can’t either. A Lead of the project can change their role.`;
}

/** Why `owner` may not do account action `action`, or null. */
export function ownerAccountRefusal(owner: MachineOwner, action: AccountAction): string | null {
  const why = whyAccount(owner.accountRole, action, owner.name);
  return why === null ? null : `${why}, so their computer can’t either. An Owner can change their role, or use a team machine.`;
}

async function attachedTo(env: Env, machineId: string, projectId: string, workspaceId: string): Promise<boolean> {
  const attachments = await accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${workspaceId}`).runtimeAttachmentRecords({ projectId, workspaceId });
  return attachments.some((item) => item.machineId === machineId && item.state !== 'detached');
}

/** Whether `owner` holds the workspace for their computer. The handle binds only while the team has
 * `HANDLE_ENFORCED_PEOPLE` active people, so a solo team's person counts as holding (TEAMS-DESIGN §6). A project's own
 * space is where a machine keeps the project's copy of its repository, a project setting: while nobody holds it, an owner
 * who edits the project's settings counts as holding it for a computer they bring in themselves (`asker`). */
async function holds(env: Env, owner: MachineOwner, projectId: string, workspaceId: string, asker: string | null): Promise<boolean> {
  const handle = await accountObject(env.USER_PROJECTS, env.ACCOUNT_ID).drivingHandle(workspaceId, owner);
  if (handle?.projectId !== projectId) return false;
  if (handle.holders.includes(owner.principalId)) return true;
  const principals = (await deviceAuthority(env).current())?.registry?.principals ?? [];
  if (principals.filter((principal) => principal.kind === 'person' && (principal.status ?? 'active') === 'active').length < HANDLE_ENFORCED_PEOPLE) return true;
  return workspaceId === projectId && handle.holders.length === 0 && asker === owner.principalId
    && await ownerProjectRefusal(env, owner, projectId, 'project.settings') === null;
}

/** Why the computer of `owner` may not join a workspace or start work in it, or null: its owner is in the project and
 * holds the workspace. `asker`: the person asking, null for none. */
async function joinRefusal(env: Env, label: string, owner: MachineOwner, place: { projectId: string; workspaceId: string }, asker: string | null): Promise<string | null> {
  const why = await ownerProjectRefusal(env, owner, place.projectId, 'visible');
  if (why !== null || await holds(env, owner, place.projectId, place.workspaceId, asker)) return why;
  return ownComputerText(label, owner.name);
}

/**
 * Why a machine may not join a workspace or start work in it, or null. A team machine always may, when someone attaches
 * it: its own key only asks again for an attachment it has (`TEAM_MACHINE_RULES`). Someone's own computer (`owner`: their
 * principal) may only where its owner holds the workspace, whoever asks and however: the web app, an MCP client, an
 * agent, an automation, a service start or the computer itself (`joinRefusal`). The workspace asks this before it
 * attaches a machine or starts anything on one; syncing, reading, stopping and detaching never need it, so work already
 * on a computer reaches the cloud after its owner lets go.
 */
export async function ownComputerRefusal(env: Env, machine: { label: string; owner?: string | null }, place: { projectId: string; workspaceId: string }, asker: string | null): Promise<string | null> {
  const { label, owner = null } = machine;
  if (owner === null) return null;
  const known = await withDeviceAuthority(env, (view) => machineOwner(view, owner, label));
  return known.status === 'error' ? known.error.message : joinRefusal(env, label, known.value, place, asker);
}

/** `ownComputerRefusal` for a machine known by its id. One the catalog lacks is no one's computer: it has no attachment
 * and gets none (`attachMachineWorkspace`). */
export async function machineWorkRefusal(env: Env, machineId: string, place: { projectId: string; workspaceId: string }, asker: string | null): Promise<string | null> {
  const entry = await acrossRelease(() => accountObject(env.FLEET_CATALOG, env.ACCOUNT_ID).machineAdmission(machineId));
  return entry === null ? null : ownComputerRefusal(env, entry, place, asker);
}

async function ruleRefusal(env: Env, machine: AdmittedMachine, owner: MachineOwner, rule: MachineRule): Promise<string | null> {
  switch (rule.needs) {
    case 'own':
    case 'filtered': return null;
    case 'account': return ownerAccountRefusal(owner, rule.action);
    case 'team': return `${machine.label} is ${owner.name}’s own computer. ${rule.why}`;
    case 'project': {
      const why = await ownerProjectRefusal(env, owner, rule.projectId, rule.action);
      if (why !== null || !('attached' in rule)) return why;
      if (typeof rule.projectId === 'string' && typeof rule.attached === 'string' && await attachedTo(env, machine.id, rule.projectId, rule.attached)) return null;
      return `${machine.label} is not attached to this workspace. Whoever holds the workspace can attach it on the workspace’s page.`;
    }
    case 'join': {
      const { projectId, workspaceId } = rule;
      if (typeof projectId !== 'string' || typeof workspaceId !== 'string') return `${machine.label} named no workspace to join.`;
      return await attachedTo(env, machine.id, projectId, workspaceId) ? ownerProjectRefusal(env, owner, projectId, 'visible')
        : joinRefusal(env, machine.label, owner, { projectId, workspaceId }, owner.principalId);
    }
  }
}

/** Refusals this isolate recorded, by their row's `uid`: a machine that asks again each minute appends once. */
const recorded = new Set<string>();
const RECORDED_MAX = 2_000;

/** Records why a machine was refused in the audit log, where an Owner or Admin finds it: one row a day for each machine,
 * operation and project. `machine`: its name, or its id when the fleet lacks it. In the background, best effort. */
export function recordMachineRefusal(env: Env, machine: { readonly id: string; readonly label: string }, operation: string, projectId: unknown, why: string): void {
  const project = typeof projectId === 'string' && projectId !== '' ? projectId.slice(0, 256) : null;
  const now = Date.now();
  const uid = `machine.refused:${new Date(now).toISOString().slice(0, 10)}:${machine.id}:${operation}:${project ?? ''}`;
  if (recorded.has(uid)) return;
  if (recorded.size >= RECORDED_MAX) recorded.clear();
  recorded.add(uid);
  const entry = auditEntry(uid, now, { actor: SYSTEM_ACTOR, action: 'machine.refused', subject: null, projectId: project, detail: { machine: machine.label, machineId: machine.id, operation, why } });
  waitUntil(accountObject(env.AUDIT_LOG, env.ACCOUNT_ID).append([entry]).catch((error: unknown) => {
    recorded.delete(uid);
    console.error(JSON.stringify({ event: 'machine_refusal_unrecorded', machineId: machine.id, operation, message: error instanceof Error ? error.message : String(error) }));
  }));
}

/** Admits a signed request whose signature, capability and clock `authorizeControl` accepted: the machine is in the
 * fleet catalog, and passes the operation's rule: a team machine's (`TEAM_MACHINE_RULES`), or on a person's own computer,
 * whose owner is an active principal, its owner's (`MACHINE_RULES`). A team machine costs one object call, and one more
 * to read a workspace it was detached from. */
export async function admitMachine(env: Env, request: SignedControlRequest): Promise<CredentialVaultResult<AdmittedMachine>> {
  const standing = await machineStanding(env, request.machineId);
  if (standing.status === 'error') {
    if (standing.error.code === MACHINE_ACCESS_DENIED) recordMachineRefusal(env, { id: request.machineId, label: request.machineId }, request.operation, request.payload.projectId, standing.error.message);
    return standing;
  }
  const machine = standing.value;
  const why = machine.owner === null ? await teamMachineRefusal(env, machine, request)
    : await ruleRefusal(env, machine, machine.owner, MACHINE_RULES[request.operation](request.payload));
  if (why === null) return standing;
  recordMachineRefusal(env, machine, request.operation, request.payload.projectId, why);
  return { status: 'error', error: { code: MACHINE_ACCESS_DENIED, message: why } };
}

/** Refuses a request its handler judged, and records why (`machineRefusalResponse`). */
export function refuseMachine(env: Env, machine: AdmittedMachine, request: Pick<SignedControlRequest, 'operation' | 'payload'>, why: string): Response {
  recordMachineRefusal(env, machine, request.operation, request.payload.projectId, why);
  return machineRefusalResponse({ code: MACHINE_ACCESS_DENIED, message: why }, request.operation);
}

/** The answer to a machine the gate refused, in the code its release takes as final. A lifecycle run ends on an
 * `EnvironmentFailure`, and a checkout's Git setup stops asking about a workspace only on `WORKSPACE_PAUSED_CODE`; any
 * other code there is retried each minute. An upload or download is not retried on 403. */
export function machineRefusalResponse(error: { code: string; message: string }, operation: ControlOperation | null = null): Response {
  const headers = { 'cache-control': 'private, no-store' };
  const { message } = error;
  if (error.code === DEVICE_AUTHORITY_UNAVAILABLE) return Response.json({ status: 'error', error }, { status: 503, headers });
  const refusal = operation?.startsWith('project.environment.') ? { code: 'PermissionDenied', message, context: {} }
    : { code: operation?.startsWith('runtime.') ? WORKSPACE_PAUSED_CODE : error.code, message };
  return Response.json({ status: 'error', error: refusal }, { status: 403, headers });
}

/** The device grants a person's own computer checks its callers against, offline: its owner's, those of Owners and
 * Admins, who open terminals on any machine, and those of members of the projects it holds work of, who read the
 * terminals there; with every issuer their chains need. */
export async function machineCallers(env: Env, machine: AdmittedMachine, owner: MachineOwner): Promise<DeviceGrantRecord[]> {
  const index = accountObject(env.USER_PROJECTS, env.ACCOUNT_ID);
  const snapshot = await accountObject(env.CREDENTIALS, env.ACCOUNT_ID).deviceRegistrySnapshot();
  if (snapshot === null) return [];
  const members = await Promise.all([...new Set(machine.workspaces.map((workspace) => workspace.projectId))].map((projectId) => index.projectMembers(projectId)));
  const callers = new Set([owner.principalId, ...members.flat().map((member) => member.principalId)]);
  for (const principal of snapshot.principals ?? []) {
    if ((principal.status ?? 'active') === 'active' && whyAccount(principal.accountRole ?? 'owner', 'account.resources') === null) callers.add(principal.principalId);
  }
  const verifier = new DeviceVerifier(snapshotRegistry(snapshot));
  const records = new Map(snapshot.devices.map((device) => [device.binding.deviceId, device]));
  const sent = new Set<string>();
  for (const deviceId of records.keys()) {
    if (!callers.has(verifier.authorPrincipal(deviceId))) continue;
    for (let current: string | null = deviceId; current !== null && !sent.has(current);) {
      sent.add(current);
      const record = records.get(current);
      current = record === undefined ? null : deviceGrantDependency(record);
    }
  }
  return snapshot.devices.filter((device) => sent.has(device.binding.deviceId));
}
