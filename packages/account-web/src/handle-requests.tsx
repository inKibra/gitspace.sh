// Handle requests (TEAMS-DESIGN §6, Q-H8–Q-H10, Q11) in the workspace header's handle menu: someone who does not hold
// a held workspace asks its holders, with a note; a holder answers each request: Add, Hand over or Decline. A bot holder
// answers no one: its sponsor is asked and answers in its place (`handleDeciders`). Requests are read from
// `workspace.handle.read` each time the menu opens and after each answer; the holders come on the status row.
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, MenuItem, Tooltip } from '@gitspace/ui';
import { handleDeciders } from '@gitspace/protocol/bots';
import { DEFAULT_PROJECT_ROLES, whyHandle } from '@gitspace/protocol/teams';
import { HANDLE_REQUEST_NOTE_MAX, type HandleRequest, type WorkspaceHandle } from '@gitspace/protocol/rpc-contract';
import { useEffect, useState } from 'react';
import { Refusal } from './AppSidebar.js';
import { LiveHandleMenu, useHandle, useHandleHolders, useViewerProjectRole } from './handle.js';
import { useHandleManage } from './handle-manage.js';
import { formatRelativeTime } from './relative-time.js';
import { rpcClient } from './rpc-client.js';
import { useStackToast } from './sidebar/stack-toast.js';

type RequestsDialog = 'ask' | 'decide' | null;

/** "Rina", "Rina and Theo", "Rina, Theo and Maya". */
export function listed(names: readonly string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join('');
}

/** Asks the holders of a held workspace for its handle, with an optional note: the holders are told (a bot holder's
 * sponsor in its place), and nothing changes until one of them answers. `onAsked`: the handle after the request. */
export function AskHandleDialog({ open, onClose, workspaceId, workspaceName, onAsked }: { open: boolean; onClose(): void; workspaceId: string; workspaceName: string; onAsked?(handle: WorkspaceHandle): void }) {
  const handle = useHandle();
  const holders = useHandleHolders(workspaceId);
  const toast = useStackToast();
  const [note, setNote] = useState('');
  const [pending, setPending] = useState(false);
  useEffect(() => { if (open) setNote(''); }, [open]);
  if (!handle) return null;
  const deciders = handleDeciders(holders, handle.sponsors);
  const askedNames = listed((deciders.length ? deciders : holders).map((principalId) => handle.nameOf(principalId)));
  const ask = (): void => {
    setPending(true);
    void rpcClient.workspace.handle.ask({ workspaceId, note }).then((answer) => {
      if (answer.status === 'error') { toast.refused(answer.error, 'Ask for the handle'); return; }
      toast.applied(`Asked ${askedNames} for ${workspaceName} · nothing changes until one of them answers`, null);
      onAsked?.(answer.value);
      onClose();
    }, (failure: unknown) => toast.refused(failure, 'Ask for the handle')).finally(() => setPending(false));
  };
  return <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Ask for the handle</DialogTitle>
        <DialogDescription>Ask {askedNames} for {workspaceName}. They’re told; nothing changes until one of them answers. A request no one answers lapses after a day.</DialogDescription>
      </DialogHeader>
      <label className="flex flex-col gap-1.5 text-caption text-muted-foreground">Note (optional)
        <textarea aria-label="Note" value={note} rows={3} maxLength={HANDLE_REQUEST_NOTE_MAX} placeholder="What you want to do with it" onChange={(event) => setNote(event.currentTarget.value)}
          className="w-full resize-y rounded-md border border-border bg-surface-2 p-2 text-body text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]" />
      </label>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={pending} onClick={ask}>Ask</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

/** Reads the workspace's open requests when it mounts: inside the dropdown, that is each time the menu opens. */
function ReadOnOpen({ read }: { read(): void }) {
  useEffect(read, []);
  return null;
}

/** The header's handle menu with Ask for the handle (anyone but a holder, while it is held) and a holder's Requests,
 * then Take over, Assign and Release for roles that may (`useHandleManage`), and their dialogs. */
export function HandleRequestsMenu({ projectId, projectName, workspaceId, workspaceName }: { projectId: string; projectName: string; workspaceId: string; workspaceName: string }) {
  const handle = useHandle();
  const holders = useHandleHolders(workspaceId);
  const role = useViewerProjectRole(projectId);
  const toast = useStackToast();
  const manage = useHandleManage({ projectId, projectName, workspaceId, workspaceName, holders, role, from: 2 });
  const [requests, setRequests] = useState<readonly HandleRequest[]>([]);
  const [dialog, setDialog] = useState<RequestsDialog>(null);
  const [pending, setPending] = useState(false);
  // A free workspace has no requests (letting go cancels them); a read that fails leaves the last list shown.
  const held = handle !== null && holders.length > 0;
  const read = (): void => {
    if (!held) { setRequests([]); return; }
    void rpcClient.workspace.handle.read({ workspaceId }).then((answer) => { if (answer.status === 'ok') setRequests(answer.value.requests); }, () => undefined);
  };
  useEffect(read, [workspaceId, holders, held]);
  if (!handle) return <LiveHandleMenu projectId={projectId} projectName={projectName} workspaceId={workspaceId} workspaceName={workspaceName} />;

  // The holder the viewer answers for: themself, or a bot holder they sponsor; none for anyone else.
  const place = holders.includes(handle.principalId) ? handle.principalId : holders.find((holder) => handle.sponsors.get(holder) === handle.principalId);
  const bot = place !== undefined && place !== handle.principalId ? handle.nameOf(place) : null;
  const deciders = handleDeciders(holders, handle.sponsors);
  const askedNames = listed((deciders.length ? deciders : holders).map((principalId) => handle.nameOf(principalId)));
  const asked = requests.some((request) => request.requester === handle.principalId);
  // An unknown role (`undefined`) is read as Lead: only the holders refuse here, and the server checks the role.
  const refusal = asked ? `You asked · waiting on ${askedNames}`
    : whyHandle({ change: 'ask', actor: { principalId: handle.principalId, role: role ?? DEFAULT_PROJECT_ROLES.lead }, project: projectName, workspace: workspaceName, holders: holders.map((principalId) => ({ principalId, name: handle.nameOf(principalId) })) });
  /** Answers one request; on success shows `said` and the requests left. */
  const run = (call: Promise<{ status: 'ok'; value: WorkspaceHandle } | { status: 'error'; error: Error }>, operation: string, said: string): void => {
    setPending(true);
    void call.then((answer) => {
      if (answer.status === 'error') { toast.refused(answer.error, operation); return; }
      setRequests(answer.value.requests);
      toast.applied(said, null);
      if (answer.value.requests.length === 0) setDialog(null);
    }, (failure: unknown) => toast.refused(failure, operation)).finally(() => setPending(false));
  };

  const items = <>
    <ReadOnOpen read={read} />
    {place !== undefined ? requests.length ? <MenuItem index={1} label={`Requests (${requests.length})`} onSelect={() => setDialog('decide')} /> : null
      : holders.length ? <><MenuItem index={1} label={`Ask ${askedNames} for the handle`} disabled={refusal !== null} onSelect={() => setDialog('ask')} />{refusal ? <Refusal why={refusal} /> : null}</> : null}
  </>;

  return <>
    <LiveHandleMenu projectId={projectId} projectName={projectName} workspaceId={workspaceId} workspaceName={workspaceName} requestItems={items} manageItems={manage.items} />
    {manage.dialog}
    <AskHandleDialog open={dialog === 'ask'} onClose={() => setDialog(null)} workspaceId={workspaceId} workspaceName={workspaceName} onAsked={(after) => setRequests(after.requests)} />
    <Dialog open={dialog === 'decide' && place !== undefined} onOpenChange={(open) => { if (!open) setDialog(null); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Requests for {workspaceName}</DialogTitle>
          <DialogDescription>{bot === null ? 'Add someone to hold it with you, hand it over (you let go), or decline.' : `You answer for ${bot}, which you sponsor: add someone to hold it with ${bot}, hand it over (${bot} lets go), or decline.`} Whoever asked is told.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          {requests.map((request) => {
            const from = handle.nameOf(request.requester);
            return <div key={request.requestId} data-request={request.requestId} className="flex min-w-0 flex-col gap-1.5">
              <p className="text-caption text-muted-foreground"><span className="font-medium text-foreground">{from}</span> asks for the handle · {formatRelativeTime(new Date(request.createdAt), Date.now())}</p>
              {request.note ? <p className="border-l-2 border-border pl-3 text-[12.5px] leading-relaxed text-muted-foreground">“{request.note}”</p> : null}
              <div className="-mx-1 flex flex-wrap items-center justify-end gap-1.5">
                <Button variant="ghost" size="compact" disabled={pending} onClick={() => run(rpcClient.workspace.handle.decide({ workspaceId, requestId: request.requestId, mode: 'decline' }), 'Decline', `Declined · ${from} is told`)}>Decline</Button>
                <Tooltip content={`${bot ?? 'You'} let${bot === null ? '' : 's'} go; ${from} holds it with anyone else holding it`} side="top">
                  <Button variant="secondary" size="compact" disabled={pending} onClick={() => run(rpcClient.workspace.handle.decide({ workspaceId, requestId: request.requestId, mode: 'hand-over' }), 'Hand over', `You handed ${workspaceName} to ${from}`)}>Hand over</Button>
                </Tooltip>
                <Button variant="primary" size="compact" disabled={pending} onClick={() => run(rpcClient.workspace.handle.decide({ workspaceId, requestId: request.requestId, mode: 'add' }), `Add ${from}`, `You gave ${from} the handle on ${workspaceName} · ${bot === null ? 'you hold it together' : `${from} holds it with ${bot}`}`)}>Add {from}</Button>
              </div>
            </div>;
          })}
        </div>
      </DialogContent>
    </Dialog>
  </>;
}
