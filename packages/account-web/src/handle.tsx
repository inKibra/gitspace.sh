// The workspace handle (TEAMS-DESIGN §6) as the web shows it: its holders' chips on rows, cards and the workspace
// header, "Free · claim it" when no one holds it, and the header's one handle menu (Claim, Let go). Holders come on the
// directory's status rows; the viewer's project role comes on the directory's projects, so a refused Claim stays
// visible with `whyHandle`'s reason. Nothing here enforces the handle: the server does (`handleRefusal` in
// account-worker), and only while the account has two or more active people.
import { Button, DropdownContent, DropdownLabel, DropdownMenu, DropdownSeparator, DropdownTrigger, MenuItem, Tooltip } from '@gitspace/ui';
import { ChevronDown, Hand } from '@untitledui/icons';
import { DEFAULT_PROJECT_ROLES, HANDLE_ENFORCED_PEOPLE, whyHandle, type ProjectRole } from '@gitspace/protocol/teams';
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useAccountDirectorySnapshot } from './SynchronizationProvider.js';
import { Refusal } from './AppSidebar.js';
import { MachineRefusalsContext, machineRefusals, viewerProjectRole } from './machine-refusals.js';
import { rpcClient } from './rpc-client.js';
import { useStackToast } from './sidebar/stack-toast.js';
import { useViewer } from './SynchronizationProvider.js';
import { workspaceStatuses, type WorkspaceStatuses } from './workspace-statuses.js';

/** The person looking and their own name, how holders are named, each bot on the account to its sponsor (null while
 * blocked), whether their role in a project may assign holders (true when the directory sends no role: the server alone
 * decides), and the handle's calls; each call resolves to the holders after it. */
export interface HandleApi {
  principalId: string;
  /** The viewer's own name: the Owner's profile's for the Owner, else their display name or email among the account's
   * people; null until the people arrive or when the Owner's profile names no one. */
  viewerName: string | null;
  nameOf(principalId: string): string;
  sponsors: ReadonlyMap<string, string | null>;
  mayAssign(projectId: string): boolean;
  claim(workspaceId: string): Promise<readonly string[]>;
  release(workspaceId: string): Promise<readonly string[]>;
}
export const HandleContext = createContext<HandleApi | null>(null);
export function useHandle(): HandleApi | null {
  return useContext(HandleContext);
}

async function holdersAfter(request: Promise<{ status: 'ok'; value: { holders: readonly { principalId: string }[] } } | { status: 'error'; error: Error }>): Promise<readonly string[]> {
  const answer = await request;
  if (answer.status === 'error') throw answer.error;
  return answer.value.holders.map((holder) => holder.principalId);
}

/** Gives the account's views the handle: the viewer from settings, names, bots' sponsors and whether the handle is
 * enforced from the account's people (read once), and what it refuses of a workspace's machines. */
export function HandleProvider({ children }: { children: ReactNode }) {
  const viewer = useViewer();
  const directory = useAccountDirectorySnapshot().value;
  const projects = directory?.projects;
  const [people, setPeople] = useState<{ names: ReadonlyMap<string, string>; sponsors: ReadonlyMap<string, string | null>; enforced: boolean }>({ names: new Map(), sponsors: new Map(), enforced: false });
  useEffect(() => {
    if (!viewer) return;
    let current = true;
    void rpcClient.people.list({}).then((answer) => {
      if (current && answer.status === 'ok') {
        setPeople({
          names: new Map(answer.value.map((person) => [person.principalId, person.displayName ?? person.email ?? 'Someone'])),
          sponsors: new Map(answer.value.flatMap((person): [string, string | null][] => person.bot === null ? [] : [[person.principalId, person.bot.sponsor?.principalId ?? null]])),
          enforced: answer.value.filter((person) => person.kind === 'person' && person.status === 'active').length >= HANDLE_ENFORCED_PEOPLE,
        });
      }
    });
    return () => { current = false; };
  }, [viewer?.principalId]);
  const api = useMemo((): HandleApi | null => viewer ? {
    principalId: viewer.principalId,
    viewerName: viewer.principalId === viewer.owner.principalId ? viewer.owner.name : people.names.get(viewer.principalId) ?? null,
    nameOf: (principalId) => principalId === viewer.principalId ? 'You' : people.names.get(principalId) ?? 'Someone',
    sponsors: people.sponsors,
    mayAssign: (projectId) => projects?.find((project) => project.id === projectId)?.viewerRole?.allowed.includes('workspace.assign') ?? true,
    claim: (workspaceId) => holdersAfter(rpcClient.workspace.handle.claim({ workspaceId })),
    release: (workspaceId) => holdersAfter(rpcClient.workspace.handle.release({ workspaceId })),
  } : null, [viewer?.principalId, viewer?.owner.name, people, projects]);
  const refusals = useMemo(() => directory && api && viewer && people.enforced ? (workspaceId: string, holders: readonly string[]) => machineRefusals(directory, { ...api, accountRole: viewer.accountRole }, workspaceId, holders) : null, [directory, api, viewer?.accountRole, people.enforced]);
  return <HandleContext.Provider value={api}><MachineRefusalsContext.Provider value={refusals}>{children}</MachineRefusalsContext.Provider></HandleContext.Provider>;
}

/** A workspace's handle holders from its status row; none when it is free or its row is not here. `statuses`: the rows
 * the sidebar reads too (the account's, unless a test gives its own). */
export function useHandleHolders(workspaceId: string, statuses: WorkspaceStatuses = workspaceStatuses): readonly string[] {
  useSyncExternalStore(statuses.subscribe, statuses.revision, statuses.revision);
  return statuses.get(workspaceId)?.holders ?? NO_HOLDERS;
}
const NO_HOLDERS: readonly string[] = [];

/** Up to two letters a name starts with, for its avatar. */
export function initials(name: string): string {
  return name.split(/\s+/u).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? '').join('') || '?';
}

/** The holders' overlapping avatars, or the Free mark. `label` adds their names (the header). */
export function HandleChips({ holders, size = 16, label = false }: { holders: readonly string[]; size?: number; label?: boolean }) {
  const handle = useHandle();
  if (!holders.length) return <Tooltip content="Free · no one holds the handle; claim it" side="top">
    <span data-handle-free="" className="inline-flex h-4 shrink-0 items-center rounded-full border border-dashed border-border px-1.5 text-[10px] font-medium text-muted-foreground">{label ? 'Free · claim it' : 'Free'}</span>
  </Tooltip>;
  const names = holders.map((principalId) => handle?.nameOf(principalId) ?? 'Someone');
  return <Tooltip content={`Holding the handle: ${names.join(', ')}`} side="top">
    <span data-handle-holders={holders.join(',')} className="inline-flex shrink-0 items-center gap-1.5">
      <span className="inline-flex items-center" style={{ paddingLeft: size * 0.3 }}>
        {names.map((name, index) => <span key={holders[index]} aria-hidden style={{ marginLeft: -size * 0.3, width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.42)) }}
          className="inline-flex items-center justify-center rounded-full bg-muted font-semibold text-foreground shadow-[0_0_0_2px_var(--background)]">{initials(name)}</span>)}
      </span>
      <span className={label ? 'max-w-40 truncate text-caption text-muted-foreground' : 'sr-only'}>{names.join(', ')} {holders.length > 1 || holders[0] === handle?.principalId ? 'hold it' : 'holds it'}</span>
    </span>
  </Tooltip>;
}

/**
 * The workspace header's handle: its holders' chips and the one handle menu. A holder lets go; anyone else claims a
 * free workspace, the item disabled with why when their role or the holders refuse (`whyHandle`). `requestItems`:
 * further menu items, from index 1; `manageItems`: items acting for others (take over, assign, release), after a
 * separator. `role` undefined: the directory sends none, and the server alone decides.
 */
export function HandleMenu({ projectName, workspaceId, workspaceName, holders, role, requestItems, manageItems }: {
  projectName: string; workspaceId: string; workspaceName: string; holders: readonly string[]; role: ProjectRole | undefined; requestItems?: ReactNode; manageItems?: ReactNode;
}) {
  const handle = useHandle();
  const toast = useStackToast();
  // What the last call answered, until the status row brings the change.
  const [answered, setAnswered] = useState<{ before: readonly string[]; holders: readonly string[] } | null>(null);
  const shown = answered?.before === holders ? answered.holders : holders;
  const [pending, setPending] = useState(false);
  if (!handle) return <HandleChips holders={shown} label />;
  const mine = shown.includes(handle.principalId);
  const named = shown.map((principalId) => ({ principalId, name: handle.nameOf(principalId) }));
  // An unknown role (`undefined`) is read as Lead: only the holders refuse here, and the server checks the role.
  const refusal = mine ? null : whyHandle({ change: 'claim', actor: { principalId: handle.principalId, role: role ?? DEFAULT_PROJECT_ROLES.lead }, project: projectName, workspace: workspaceName, holders: named });
  const run = (change: 'claim' | 'release'): void => {
    setPending(true);
    const before = holders;
    void (change === 'claim' ? handle.claim(workspaceId) : handle.release(workspaceId)).then(
      (after) => setAnswered({ before, holders: after }),
      (failure: unknown) => toast.refused(failure, change === 'claim' ? 'Claim the handle' : 'Let go of the handle'),
    ).finally(() => setPending(false));
  };
  return <span className="flex shrink-0 items-center gap-1">
    <HandleChips holders={shown} label />
    <DropdownMenu>
      <DropdownTrigger render={<Button variant="ghost" size="compact" aria-label="Handle" disabled={pending}><Hand width={13} height={13} strokeWidth={1.75} />Handle<ChevronDown width={12} height={12} /></Button>} />
      <DropdownContent className="w-[260px]" align="end" sideOffset={4}>
        <DropdownLabel>{named.length ? `Handle · ${named.map((holder) => holder.name).join(', ')}` : 'Handle · free'}</DropdownLabel>
        {mine ? <MenuItem index={0} label="Let go of the handle" onSelect={() => run('release')} />
          : <><MenuItem index={0} label="Claim the handle" disabled={refusal !== null} onSelect={() => run('claim')} />{refusal ? <Refusal why={refusal} /> : null}</>}
        {requestItems}
        {manageItems ? <><DropdownSeparator />{manageItems}</> : null}
      </DropdownContent>
    </DropdownMenu>
  </span>;
}

/** The viewer's role in a project (`viewerProjectRole`). */
export function useViewerProjectRole(projectId: string): ProjectRole | undefined {
  const directory = useAccountDirectorySnapshot();
  return viewerProjectRole(directory.value?.projects.find((candidate) => candidate.id === projectId));
}

/** `HandleMenu` with the workspace's holders from its status row and the viewer's role from the directory. */
export function LiveHandleMenu({ projectId, projectName, workspaceId, workspaceName, requestItems, manageItems }: { projectId: string; projectName: string; workspaceId: string; workspaceName: string; requestItems?: ReactNode; manageItems?: ReactNode }) {
  const holders = useHandleHolders(workspaceId);
  const role = useViewerProjectRole(projectId);
  return <HandleMenu projectName={projectName} workspaceId={workspaceId} workspaceName={workspaceName} holders={holders} role={role} requestItems={requestItems} manageItems={manageItems} />;
}
