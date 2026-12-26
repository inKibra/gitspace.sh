import { useEffect, useState } from 'react';
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle } from '@gitspace/ui';
import { CONFIRM_API_PATH, CONFIRMATION_TTL_MS, ConfirmationViewSchema, type ConfirmationPageRequest, type ConfirmationView } from '@gitspace/protocol/confirmations';
import { STEP_UP_HEADER } from '@gitspace/protocol/device-grant';
import { z } from 'zod';
import { signTeamInvitation } from './browser-enrollment.js';
import { createDeviceSignedFetch, DeviceRejectedError, loadDevice } from './device.js';
import { rpcClient } from './rpc-client.js';
import { StepUpPrompt, stepUpErrorMessage, TAP, useStepUp } from './StepUpPrompt.js';
import { STANDALONE_PAGE } from './standalonePage.js';
import { SCRIPT_SCOPES } from '@gitspace/protocol/approved-scripts';
import { liveScriptActions, type ScriptActions } from './scripts/script-actions.js';
import { ScriptApprovalCard } from './scripts/ScriptApprovalCard.js';
import { unread, useScriptVersion } from './scripts/ScriptVersion.js';

const signedFetch = createDeviceSignedFetch(loadDevice, code => { throw new DeviceRejectedError(code); });
const ErrorSchema = z.object({ status: z.literal('error'), error: z.object({ code: z.string().optional(), message: z.string() }) });
const AnswerSchema = z.object({ status: z.literal('ok'), value: ConfirmationViewSchema });
const ASKED_AT = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** A refusal from the page's API, with the account's error code (`STEP_UP_*` when the step-up was refused). */
class ConfirmationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ConfirmationError';
  }
}

/** Posts one request to the page's API (`ConfirmationPageRequestSchema`) with `headers` (the step-up, for `confirm`)
 * and reads the confirmation as the account answers it, or the error it gave. */
async function post(request: ConfirmationPageRequest, headers: Readonly<Record<string, string>> = {}): Promise<ConfirmationView> {
  const response = await signedFetch(CONFIRM_API_PATH, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(request) });
  const body: unknown = await response.json().catch(() => null);
  const failure = ErrorSchema.safeParse(body);
  if (failure.success) throw new ConfirmationError(failure.data.error.code ?? '', failure.data.error.message);
  const answer = AnswerSchema.safeParse(body);
  if (!response.ok || !answer.success) throw new Error(`GitSpace could not read this confirmation (HTTP ${response.status}).`);
  return answer.data.value;
}

/** The call's input as the page shows it: indented when it is JSON, else as sent. */
function indented(input: string): string {
  try {
    const parsed: unknown = JSON.parse(input);
    return JSON.stringify(parsed, null, 2);
  } catch { return input; }
}

/** What a confirmation that is not open says: how its change ended, or why it never ran. */
function Ended({ confirmation, expired }: { confirmation: ConfirmationView; expired: boolean }) {
  const { client, outcome } = confirmation;
  const minutes = CONFIRMATION_TTL_MS / 60_000;
  const state = expired ? 'expired' : confirmation.state;
  return <div role="status" data-confirmation-state={state} className="flex flex-col gap-1 text-body text-foreground [overflow-wrap:anywhere]">
    {state === 'done' ? <><p className="font-medium">Done: GitSpace made this change, as you, through {client}.</p>
      <p className="text-caption text-muted-foreground">{client} gets its result when it sends the same call again within {minutes} minutes.</p></>
      : state === 'failed' ? <><p className="font-medium">GitSpace ran this change; it was refused or failed.</p>
        <p className="text-caption text-destructive" data-confirmation-outcome>{outcome ?? 'GitSpace gave no reason.'}</p></>
      : state === 'running' ? <><p className="font-medium">Confirmed: GitSpace is making this change.</p>
        <p className="text-caption text-muted-foreground">Reload this page to see how it ended.</p></>
      : state === 'cancelled' ? <p>You cancelled this confirmation. The change was not made.</p>
      : <p>This confirmation expired before it was confirmed. The change was not made; ask again from {client}.</p>}
  </div>;
}

/** The call of an approve or revoke of an approved script, as far as the card needs it. */
const ScriptCallSchema = z.looseObject({ scriptId: z.string().min(1), n: z.number().int().positive().optional(), scope: z.enum(SCRIPT_SCOPES).optional(), revokeOld: z.boolean().optional() });

/** For `scripts.approve` and `scripts.revoke`, the version's whole approval card (approvals map Q-V9), read-only: this
 * page's Confirm makes the decision. Nothing for any other procedure. `onGate`: what keeps an approval from being
 * confirmed, the files the viewer hasn't opened, or null. */
function ScriptConfirmation({ procedure, input, actions, onGate }: { procedure: string; input: string; actions: ScriptActions; onGate(gate: string | null): void }) {
  let call: z.infer<typeof ScriptCallSchema> | null = null;
  if (procedure === 'scripts.approve' || procedure === 'scripts.revoke') {
    try { call = ScriptCallSchema.safeParse(JSON.parse(input)).data ?? null; } catch { call = null; }
  }
  const read = useScriptVersion(call?.scriptId ?? null, call?.n ?? null, actions);
  const { review, error } = read;
  const gate = procedure === 'scripts.approve' ? unread(read) : null;
  useEffect(() => onGate(gate), [gate]);
  if (call === null) return null;
  const scope = call.scope === 'team' ? 'for the team' : call.scope === 'project' ? `for ${review?.projectName ?? 'the project'}` : call.scope === 'personal' ? 'for the holder only' : null;
  const what = procedure === 'scripts.approve'
    ? `Approves ${call.n === undefined ? 'it' : `version ${call.n}`}${scope ? ` ${scope}` : ''}${call.revokeOld && review?.previous ? `, and stops version ${review.previous.n}` : ''}.`
    : call.n === undefined ? 'Stops agents running the script: every approved version stops, and a waiting one is declined.' : `Stops agents running version ${call.n}.`;
  return <div className="flex flex-col gap-2" data-confirmation-script={call.scriptId}>
    <p className="text-body text-foreground">{what}</p>
    {review !== null ? <ScriptApprovalCard read={read} review={review} actions={actions} decide={false} />
      : error !== null ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{error}</p>
        : <p role="status" className="text-caption text-muted-foreground">Loading the script…</p>}
  </div>;
}

/**
 * The confirmation page (TEAMS-DESIGN §8), `/confirm/<id>` on a signed-in GitSpace browser: a change an MCP or API
 * client asked for that needs its person's passkey. It shows the change, the client that asked, the procedure and the
 * call's input in full, and the time left; an approved script's approve or revoke also shows the version's whole
 * approval card (`scripts`: the calls it reads with). While it is open, Confirm with passkey spends a `confirm.action` step-up
 * naming it (prefetched, so the click runs the passkey straight away; the recovery key works instead) and the account
 * runs the call once, as the person, through that client; Cancel drops it. Then the page shows how the change ended.
 * Only the person it belongs to sees it.
 */
/** Signs a team invitation token using this enrolled browser's delegating device key. */
async function liveSignInvite(): Promise<string> {
  const listed = await rpcClient.devices.list({});
  if (listed.status === 'error') throw new Error('GitSpace could not read this browser’s device status to sign the invitation.');
  const current = listed.value.find(device => device.current);
  return (await signTeamInvitation(new URL(window.location.origin), current)).token;
}

export function ConfirmPage({ id, scripts = liveScriptActions, signInvite = liveSignInvite }: { id: string; scripts?: ScriptActions; signInvite?: () => Promise<string> }) {
  const [view, setView] = useState<{ confirmation: ConfirmationView } | { error: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [gate, setGate] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const confirmation = view && 'confirmation' in view ? view.confirmation : null;
  const left = confirmation ? Date.parse(confirmation.expiresAt) - now : 0;
  const open = confirmation?.state === 'open' && left > 0;
  const needsInvite = confirmation?.procedure === 'invites.create' || confirmation?.procedure === 'invites.resend';
  const confirming = useStepUp(open ? { purpose: 'confirm.action', targets: [id] } : null);
  const challenge = confirming.value;
  useEffect(() => {
    let live = true;
    post({ op: 'view', id }).then(value => { if (live) setView({ confirmation: value }); }, (failure: unknown) => {
      if (live) setView({ error: failure instanceof Error ? failure.message : 'GitSpace could not load this confirmation.' });
    });
    return () => { live = false; };
  }, [id]);
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [open]);
  /** Sends `op`; `proof` is the pending `confirm.action` step-up for confirm, null for cancel. */
  async function send(op: 'confirm' | 'cancel', proof: Promise<string | null> | null) {
    setBusy(true); setError(null);
    try {
      const header = proof ? await proof : null;
      const invite = op === 'confirm' && needsInvite ? await signInvite() : undefined;
      const body: ConfirmationPageRequest = op === 'confirm' ? { op: 'confirm', id, ...(invite ? { invite } : {}) } : { op: 'cancel', id };
      setView({ confirmation: await post(body, header ? { [STEP_UP_HEADER]: header } : {}) });
    } catch (failure) {
      setError(stepUpErrorMessage(failure, op === 'confirm' ? 'GitSpace could not confirm this change.' : 'GitSpace could not cancel this confirmation.'));
    } finally {
      setBusy(false);
      if (proof) confirming.renew();
    }
  }
  const seconds = Math.max(0, Math.ceil(left / 1000));
  return <main className={`${STANDALONE_PAGE} items-center p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:p-6`}>
    <Card className="w-full max-w-lg shrink-0 sm:my-auto">
      <CardHeader>
        <CardTitle>Confirm a change</CardTitle>
        <CardDescription>A change an app or agent asked for, which needs your passkey</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {view === null ? <p role="status" className="text-body text-muted-foreground">Loading the confirmation…</p>
          : confirmation === null ? <p role="alert" className="text-body text-destructive [overflow-wrap:anywhere]">{'error' in view ? view.error : null}</p>
            : <>
              <p className="text-[20px] font-semibold leading-snug text-foreground [overflow-wrap:anywhere] sm:text-[22px]" data-confirmation-change>{confirmation.change}</p>
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-caption">
                <dt className="text-muted-foreground">Asked by</dt><dd className="text-foreground [overflow-wrap:anywhere]" data-confirmation-client>{confirmation.client}</dd>
                <dt className="text-muted-foreground">Procedure</dt><dd className="font-mono text-foreground [overflow-wrap:anywhere]">{confirmation.procedure}</dd>
                <dt className="text-muted-foreground">Asked</dt><dd className="text-foreground">{ASKED_AT.format(new Date(confirmation.createdAt))}</dd>
                <dt className="text-muted-foreground">Expires</dt><dd className="tabular-nums text-foreground">{open ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} left` : ASKED_AT.format(new Date(confirmation.expiresAt))}</dd>
              </dl>
              <ScriptConfirmation procedure={confirmation.procedure} input={confirmation.input} actions={scripts} onGate={setGate} />
              <div className="flex flex-col gap-1">
                <span className="text-caption text-muted-foreground">The call, in full</span>
                <pre className="max-h-64 overflow-auto rounded-lg bg-muted px-3 py-2 font-mono text-caption text-foreground [overflow-wrap:anywhere] whitespace-pre-wrap" data-confirmation-input>{indented(confirmation.input)}</pre>
              </div>
              {open ? <>
                <p className="text-caption text-muted-foreground [text-wrap:pretty]">Confirming runs this call once, as you, through {confirmation.client}. Nothing runs until you confirm.</p>
                {error ?? confirming.error ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{error ?? confirming.error}</p> : null}
                {gate === null ? null : <p data-script-gate="" className="text-caption text-muted-foreground [overflow-wrap:anywhere]">{gate}</p>}
                <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                  <Button type="button" variant="secondary" className={TAP} disabled={busy} onClick={() => void send('cancel', null)}>Cancel</Button>
                  {challenge?.passkeyAvailable === false ? null
                    : <Button type="button" className={TAP} disabled={busy || !challenge || gate !== null} loading={busy} onClick={() => { if (challenge) void send('confirm', challenge.withPasskey()); }}>Confirm with passkey</Button>}
                </div>
                {challenge?.required && gate === null ? <StepUpPrompt stepUp={challenge} recoveryOnly onProof={proof => send('confirm', Promise.resolve(proof))} /> : null}
              </> : <>
                <Ended confirmation={confirmation} expired={confirmation.state === 'open'} />
                {error ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
              </>}
            </>}
      </CardContent>
    </Card>
  </main>;
}
