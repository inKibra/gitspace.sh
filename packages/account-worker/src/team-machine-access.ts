// What a team machine may ask of the account with its own key. It runs commands for several projects, so its key is good
// for the projects GitSpace gave it work from: those of the workspaces it is attached to or being attached to, and those
// someone asked it for (`machine_tasks`). The fleet catalog answers both with whose machine it is, in the one read every
// signed request takes. A person's own computer is judged by its owner instead (`MACHINE_RULES`).
import type { ControlOperation, SignedControlRequest } from '@gitspace/protocol';
import { LifecycleMutationSchema } from '@gitspace/protocol-environment';
import { accountObject } from './account-objects.js';
import type { MachineAdmission, MachineTaskKind } from './fleet-catalog.js';
import { tenantNamespace } from './tenant-store.js';

/** A team machine as its requests are judged. */
export type MachineWork = Pick<MachineAdmission, 'label' | 'workspaces' | 'tasks'> & { readonly id: string };

type Payload = Readonly<Record<string, unknown>>;
/**
 * What an operation needs from a team machine.
 *
 * - `own`: nothing more. It reads and writes the machine's own records, or what every machine reads.
 * - `handled`: nothing more here. The handler checks the machine's attachment, its run or its request itself.
 * - `work`: the machine has work from the project (and from `workspaceId`, when named), or was asked for one of `tasks`
 *   there.
 * - `held`: as `work`, or the machine was attached to the workspace before: what it needs to clean its checkout up.
 * - `launch`: someone asked it to launch a release, and that launch still runs.
 * - `person`: no team machine; `why` tells what to do instead.
 */
type TeamRule =
  | { readonly needs: 'own' | 'handled' | 'launch' }
  | { readonly needs: 'work'; readonly projectId: unknown; readonly workspaceId?: unknown; readonly tasks?: readonly MachineTaskKind[] }
  | { readonly needs: 'held'; readonly projectId: unknown; readonly workspaceId: unknown }
  | { readonly needs: 'person'; readonly why: string };
type TeamRuleOf = (payload: Payload) => TeamRule;

const own: TeamRuleOf = () => ({ needs: 'own' });
const handled: TeamRuleOf = () => ({ needs: 'handled' });
const launch: TeamRuleOf = () => ({ needs: 'launch' });
const inProject = (...tasks: MachineTaskKind[]): TeamRuleOf => (payload) => ({ needs: 'work', projectId: payload.projectId, tasks });
const inWorkspace = (field: 'workspaceId' | 'spaceId'): TeamRuleOf => (payload) => ({ needs: 'work', projectId: payload.projectId, workspaceId: payload[field] });
const signedInOnly: TeamRuleOf = () => ({ needs: 'person', why: 'Prompts, answers and session changes come from a signed-in person: use GitSpace in the browser or an MCP client.' });
const sourceOnly: TeamRuleOf = () => ({ needs: 'person', why: 'This is for whoever manages GitSpace’s source: run it on an Owner’s own computer.' });

/** An LFS object is its project's. A drive's or workspace's needs the machine's checkout of it (`dataScopeDenied`). Any
 * other name is a release's file: every machine reads those, and one is written only for a launch. */
function object(access: 'read' | 'write'): TeamRuleOf {
  return (payload) => {
    const namespace = typeof payload.key === 'string' ? tenantNamespace(payload.key) : null;
    if (namespace === null) return { needs: access === 'read' ? 'own' : 'launch' };
    return namespace.kind === 'lfs' ? { needs: 'work', projectId: namespace.projectId } : { needs: 'handled' };
  };
}

/** A run is reported on and stopped by its own machine (`transitionLifecycle`, the handler), attached still or not, so it
 * always ends. Any other change is made where the machine is attached. */
const lifecycle: TeamRuleOf = (payload) => {
  const op = LifecycleMutationSchema.safeParse(payload.input).data?.op;
  return op === undefined || op === 'start' || op === 'append' || op === 'finish' || op === 'cancel' ? handled(payload) : inWorkspace('spaceId')(payload);
};

/** Every signed operation's rule for a team machine; a new operation does not compile without one. */
export const TEAM_MACHINE_RULES: Readonly<Record<ControlOperation, TeamRuleOf>> = {
  // Where the values go and as whom is checked with the names asked for (`machineSecretRefusal`).
  'secrets.materialize': handled,
  'secrets.effective.list': handled,
  'mcp.connections.status': handled,
  'mcp.audit.append': (payload) => typeof payload.projectId === 'string' ? inProject('mcp')(payload) : own(payload),
  'project.get': inProject('copy', 'origin'),
  'project.base.update': inProject('copy'),
  'project.environment.get': (payload) => ({ needs: 'held', projectId: payload.projectId, workspaceId: payload.spaceId }),
  'project.environment.mutate': lifecycle,
  'project.environment.runLog': inWorkspace('spaceId'),
  'project.environment.revision': inProject(),
  'project.environment.profiles': inProject(),
  'project.environment.signedCallers': inProject(),
  // A time, read with `project.environment.get` to clean a checkout up.
  'project.environment.retired': own,
  'project.workspaces.list': inProject(),
  'project.mcp.grants.list': inProject('mcp'),
  'project.routes.list': inProject(),
  'project.routes.lease': handled,
  'project.routes.pin': handled,
  'project.routes.release': own,
  'project.routes.ingress': inWorkspace('workspaceId'),
  'project.services.token': inWorkspace('workspaceId'),
  'project.events.append': inProject(),
  'devices.list': own,
  'browser.pair': own,
  'account.issues.list': sourceOnly,
  'account.issues.resolve': sourceOnly,
  'deploy.stage': launch,
  'deploy.launch': launch,
  'deploy.status': own,
  'deploy.launchProgress': handled,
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
  'storage.migration.start': sourceOnly,
  'storage.migration.status': sourceOnly,
  'storage.migration.verify': sourceOnly,
  'storage.migration.purge': sourceOnly,
  'lfs.pin': inProject(),
  'lfs.release': own,
  'catalog.machine.put': own,
  'catalog.machine.list': own,
  'settings.get': own,
  'settings.git.get': own,
  'settings.git.update': handled,
  'settings.subscribe': own,
  // Each names the workspace, and the handler finds the machine's attachment in it (`dispatchMachineControl`).
  'runtime.detach': handled,
  'runtime.heartbeat': handled,
  'runtime.repository.credentials': (payload) => typeof payload.repository === 'string' && payload.repository.startsWith('project-') ? inProject('copy')(payload) : handled(payload),
  'runtime.repository.originAccess': handled,
  'runtime.repository.githubToken': handled,
  'runtime.dispatch.secrets': handled,
  'runtime.script.secrets': handled,
  'runtime.script.prompt': handled,
  'runtime.browser.authority': handled,
  'runtime.snapshot': handled,
  'runtime.snapshot.commit': handled,
  'runtime.attachment.ready': handled,
  'runtime.process.exited': handled,
  // Queued for this machine and claimed once.
  'runtime.mcp.call': own,
  'runtime.mcp.test': own,
  'runtime.assignments': own,
  'runtime.checkouts.retired': own,
  'runtime.submit': signedInOnly,
  'runtime.cancel': signedInOnly,
  'runtime.answer': signedInOnly,
  'runtime.session': signedInOnly,
  // A machine asks again for an attachment it has; a person or an agent attaches it first.
  'runtime.attachment.cache.request': inWorkspace('workspaceId'),
};

/** Whether the machine has work from `projectId`, or from its `workspaceId` when one is named. */
export function hasWork(machine: Pick<MachineWork, 'workspaces'>, projectId: unknown, workspaceId?: unknown): boolean {
  return machine.workspaces.some((held) => held.projectId === projectId && (workspaceId === undefined || held.workspaceId === workspaceId));
}

async function wasAttached(env: Env, machineId: string, projectId: unknown, workspaceId: unknown): Promise<boolean> {
  if (typeof projectId !== 'string' || typeof workspaceId !== 'string') return false;
  const attachments = await accountObject(env.SPACE_AUTHORITY, `${env.ACCOUNT_ID}:${workspaceId}`).runtimeAttachmentRecords({ projectId, workspaceId });
  return attachments.some((item) => item.machineId === machineId);
}

/** Why `machine` has nothing to do in the project or workspace, as its people read it. */
export function noWork(machine: Pick<MachineWork, 'label'>, place: 'project' | 'workspace'): string {
  return `${machine.label} has no work from this ${place}, so its key does not reach it. Whoever holds ${place === 'workspace' ? 'the workspace' : 'one of its workspaces'} can attach the machine on the workspace’s page.`;
}

/** Why a team machine may not make `request`, or null. */
export async function teamMachineRefusal(env: Env, machine: MachineWork, request: Pick<SignedControlRequest, 'operation' | 'payload'>): Promise<string | null> {
  const rule = TEAM_MACHINE_RULES[request.operation](request.payload);
  switch (rule.needs) {
    case 'own':
    case 'handled': return null;
    case 'person': return `${machine.label} is a team machine. ${rule.why}`;
    case 'launch': return machine.tasks.some((task) => task.kind === 'launch') ? null
      : `Nobody asked ${machine.label} to launch a release. An Owner launches from Settings › Source, or from their own computer.`;
    case 'work': {
      const { projectId, tasks = [] } = rule;
      const named = 'workspaceId' in rule;
      if (named ? typeof rule.workspaceId === 'string' && hasWork(machine, projectId, rule.workspaceId) : hasWork(machine, projectId)) return null;
      return machine.tasks.some((task) => tasks.includes(task.kind) && task.projectId === projectId) ? null : noWork(machine, named ? 'workspace' : 'project');
    }
    case 'held': return hasWork(machine, rule.projectId, rule.workspaceId) || await wasAttached(env, machine.id, rule.projectId, rule.workspaceId) ? null : noWork(machine, 'workspace');
  }
}
