// Handle requests (TEAMS-DESIGN §6, Q-H8–Q-H10, Q11): in the workspace header's handle menu someone who does not hold a
// held workspace asks its holders, with a note; a holder answers in a strip under the header: Add, Hand over or Decline.
// A bot holder answers no one: its sponsor is asked and answers in its place (`handleDeciders`). Whether the viewer has
// asked is read from `workspace.handle.read` each time the menu opens; what a holder answers comes with the Inbox's
// sources, and the holders on the status row.
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, MenuItem } from '@gitspace/ui';
import { handleDeciders } from '@gitspace/protocol/bots';
import { DEFAULT_PROJECT_ROLES, whyHandle } from '@gitspace/protocol/teams';
import { HANDLE_REQUEST_NOTE_MAX, type HandleRequest, type WorkspaceHandle, type WorkspaceWaits } from '@gitspace/protocol/rpc-contract';
import type { WorkspacePhase } from '@gitspace/protocol-workspace';
import { useContext, useEffect, useState } from 'react';
import { Refusal } from './AppSidebar.js';
import { AskForReview, AskForReviewItem, useMayAsk } from './AskForReview.js';
import { TookMessageContext } from './board/waits-context.js';
import { LiveHandleMenu, useHandle, useHandleHolders, useViewerProjectRole } from './handle.js';
import { useHandleManage } from './handle-manage.js';
import { decideHandleRequest, InboxSourcesContext } from './inbox/data.js';
import { handleRequests } from './inbox/model.js';
import { useNow } from './pane.js';
import { rpcClient } from './rpc-client.js';
import { useStackToast } from './sidebar/stack-toast.js';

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

/** The header's handle menu with Ask for the handle (anyone but a holder, while it is held) or Ask for review (a holder,
 * in Work and Review), then Take over, Assign and Release for roles that may (`useHandleManage`), and their dialogs.
 * `phase`: null once the workspace is archived. */
export function HandleRequestsMenu({ projectId, projectName, workspaceId, workspaceName, phase }: { projectId: string; projectName: string; workspaceId: string; workspaceName: string; phase: WorkspacePhase | null }) {
  const handle = useHandle();
  const holders = useHandleHolders(workspaceId);
  const role = useViewerProjectRole(projectId);
  const manage = useHandleManage({ projectId, projectName, workspaceId, workspaceName, holders, role, from: 2 });
  const [requests, setRequests] = useState<readonly HandleRequest[]>([]);
  const [asking, setAsking] = useState(false), [reviewing, setReviewing] = useState(false), mayAskForReview = useMayAsk(workspaceId, phase);
  // Whoever holds it, or sponsors a bot that does, is asked, in the strip below, and asks nobody; a free workspace has
  // nobody to ask.
  const mayAsk = handle !== null && holders.length > 0 && !holders.some((holder) => holder === handle.principalId || handle.sponsors.get(holder) === handle.principalId);
  // A read that fails leaves the last list shown.
  const read = (): void => {
    if (!mayAsk) { setRequests([]); return; }
    void rpcClient.workspace.handle.read({ workspaceId }).then((answer) => { if (answer.status === 'ok') setRequests(answer.value.requests); }, () => undefined);
  };
  useEffect(read, [workspaceId, holders, mayAsk]);
  if (!handle) return <LiveHandleMenu projectId={projectId} projectName={projectName} workspaceId={workspaceId} workspaceName={workspaceName} />;

  const deciders = handleDeciders(holders, handle.sponsors);
  const askedNames = listed((deciders.length ? deciders : holders).map((principalId) => handle.nameOf(principalId)));
  const asked = requests.some((request) => request.requester === handle.principalId);
  // An unknown role (`undefined`) is read as Lead: only the holders refuse here, and the server checks the role.
  const refusal = asked ? `You asked · waiting on ${askedNames}`
    : whyHandle({ change: 'ask', actor: { principalId: handle.principalId, role: role ?? DEFAULT_PROJECT_ROLES.lead }, project: projectName, workspace: workspaceName, holders: holders.map((principalId) => ({ principalId, name: handle.nameOf(principalId) })) });
  const items = mayAsk ? <>
    <ReadOnOpen read={read} />
    <MenuItem index={1} label={`Ask ${askedNames} for the handle`} disabled={refusal !== null} onSelect={() => setAsking(true)} />{refusal ? <Refusal why={refusal} /> : null}
  </> : mayAskForReview ? <AskForReviewItem index={1} projectId={projectId} workspaceId={workspaceId} onSelect={() => setReviewing(true)} /> : null;

  return <>
    <LiveHandleMenu projectId={projectId} projectName={projectName} workspaceId={workspaceId} workspaceName={workspaceName} requestItems={items} manageItems={manage.items} />
    {manage.dialog}
    <AskHandleDialog open={asking} onClose={() => setAsking(false)} workspaceId={workspaceId} workspaceName={workspaceName} onAsked={(after) => setRequests(after.requests)} />
    {reviewing ? <AskForReview projectId={projectId} workspaceId={workspaceId} phase={phase} onClose={() => setReviewing(false)} /> : null}
  </>;
}

/** Under the header of a workspace whose handle somebody asks for: who, their note, and the holder's three answers, of
 * which one is picked and then sent. Each request in turn, the oldest first; nothing for anyone who isn't asked. */
export function HandleStrip({ workspaceId, workspaceName }: { workspaceId: string; workspaceName: string }) {
  const sources = useContext(InboxSourcesContext), now = useNow(60_000);
  const request = sources ? handleRequests(sources, null, now).find((open) => open.workspaceId === workspaceId) : undefined;
  return request ? <HandleAnswer key={request.requestId} request={request} workspaceName={workspaceName} /> : null;
}

type HandleAnswerMode = 'decline' | 'hand-over' | 'add';
function HandleAnswer({ request, workspaceName }: { request: WorkspaceWaits['requests'][number]; workspaceName: string }) {
  const { workspaceId, requestId, requester: { name }, note } = request;
  const handle = useHandle(), holders = useHandleHolders(workspaceId), toast = useStackToast(), tookMessage = useContext(TookMessageContext);
  const [mode, setMode] = useState<HandleAnswerMode | null>(null);
  const [state, setState] = useState<'open' | 'sending' | 'sent'>('open');
  // The holder the viewer answers for is a bot they sponsor, unless they hold it themself.
  const sponsored = handle && !holders.includes(handle.principalId) ? holders.find((holder) => handle.sponsors.get(holder) === handle.principalId) : undefined;
  const bot = handle && sponsored !== undefined ? handle.nameOf(sponsored) : null;
  if (state === 'sent') return null;
  const answers: Record<HandleAnswerMode, { label: string; means: string; said: string }> = {
    decline: { label: 'Decline', means: `${bot ?? 'You'} keep${bot === null ? '' : 's'} it, and ${name} is told.`, said: `Declined · ${name} is told` },
    'hand-over': { label: 'Hand over', means: `${bot ?? 'You'} let${bot === null ? '' : 's'} go, and ${name} holds it.`, said: `You handed ${workspaceName} to ${name}` },
    add: { label: `Add ${name}`, means: `${bot ?? 'You'} and ${name} hold it together.`, said: `${bot ?? 'You'} and ${name} hold ${workspaceName} together` },
  };
  const send = async (chosen: HandleAnswerMode): Promise<void> => {
    setState('sending');
    try {
      await decideHandleRequest(workspaceId, requestId, chosen);
      setState('sent');
      tookMessage(workspaceId);
      toast.applied(answers[chosen].said, null);
    } catch (failure) { setState('open'); toast.refused(failure, 'Answer the request'); }
  };
  return <section data-handle-strip="" aria-label="Request for the handle" className="flex shrink-0 flex-col gap-2 border-b border-border bg-surface-2 px-4 py-2 text-[12.5px]">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <p className="min-w-0 flex-1 basis-60 text-foreground [overflow-wrap:anywhere]"><span className="font-medium">{name} asks for the handle{bot === null ? '' : ` from ${bot}`}.</span>{note ? <span className="text-muted-foreground"> “{note}”</span> : null}</p>
      <span role="group" aria-label="Answer" className="flex shrink-0 flex-wrap items-center gap-1">{(['decline', 'hand-over', 'add'] as const).map((id) => <Button key={id} variant="secondary" size="compact" active={mode === id} aria-pressed={mode === id} onClick={() => setMode(mode === id ? null : id)}>{answers[id].label}</Button>)}</span>
    </div>
    {mode ? <div className="flex flex-wrap items-center justify-end gap-2"><span className="text-muted-foreground">{answers[mode].means}</span><Button variant="primary" size="compact" autoFocus loading={state === 'sending'} disabled={state === 'sending'} onClick={() => void send(mode)}>Send</Button></div> : null}
  </section>;
}
