import { useState } from 'react';
import { Badge, Button, Card, CardDescription, CardGroup, CardHeader, CardTitle, CheckboxGroup, CheckboxItem, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, RadioGroup, RadioItem } from '@gitspace/ui';
import { Fingerprint01 } from '@untitledui/icons';
import { STEP_UP_HEADER, type StepUpAction } from '@gitspace/protocol/device-grant';
import type { OpenSecretShell, SecretShellOffer } from '@gitspace/protocol/rpc-contract';
import { lengthText } from '@gitspace/protocol/secret-rules';
import { SECRET_SHELL_API_PATH, SecretShellAnswerSchema, secretShellStepUp, type SecretShellRequest } from '@gitspace/protocol/secret-shell';
import { z } from 'zod';
import { createDeviceSignedFetch, DeviceRejectedError, loadDevice } from '../device.js';
import { glyph } from '../glyph.js';
import { useNow } from '../pane.js';
import { StepUpPrompt, stepUpErrorMessage, useStepUp } from '../StepUpPrompt.js';

const FingerprintIcon = glyph(Fingerprint01);
const signedFetch = createDeviceSignedFetch(loadDevice, code => { throw new DeviceRejectedError(code); });
const ErrorSchema = z.object({ status: z.literal('error'), error: z.object({ code: z.string().optional(), message: z.string() }) });
const AnswerSchema = z.object({ status: z.literal('ok'), value: SecretShellAnswerSchema });
/** The times the dialog offers, in minutes, up to the secrets' own limit. */
const TIMES = [15, 60, 240, 480, 720];
/** Amber from this many minutes before the end. */
const SOON_MINUTES = 10;

/** A refusal from the cleared shell API, with the account's error code (`STEP_UP_*` when the step-up was refused). */
class ShellError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ShellError';
  }
}

/** Sends one request to the cleared shell API (`SecretShellRequestSchema`), with the step-up `proof` for an open. */
async function post(request: SecretShellRequest, proof: string | null = null): Promise<void> {
  const response = await signedFetch(SECRET_SHELL_API_PATH, { method: 'POST', headers: { 'content-type': 'application/json', ...proof ? { [STEP_UP_HEADER]: proof } : {} }, body: JSON.stringify(request) });
  const body: unknown = await response.json().catch(() => null);
  const failure = ErrorSchema.safeParse(body);
  if (failure.success) throw new ShellError(failure.data.error.code ?? '', failure.data.error.message);
  if (!response.ok || !AnswerSchema.safeParse(body).success) throw new Error(`GitSpace could not change what is unlocked (HTTP ${response.status}).`);
}

/**
 * What is unlocked in the workspace (TEAMS-DESIGN §12): each secret, whose unlock it is, until when (with what is left
 * in its last hour), and why it is not here or off in the turn running now, with Renew and End now on the viewer's own;
 * and, for the secrets whose rule lets the viewer unlock them (`offers`), a dialog that does with their passkey. A login
 * is renewed by the script that unlocked it, which the viewer's agent runs when asked (`onAskAgent`): it asks the viewer.
 */
export function ClearedShells({ projectId, workspaceId, viewerId, shells, offers, onAskAgent, onChanged }: {
  projectId: string; workspaceId: string; viewerId: string | null; shells: readonly OpenSecretShell[]; offers: readonly SecretShellOffer[]; onAskAgent?: (text: string) => Promise<void>; onChanged(): void;
}) {
  const [opening, setOpening] = useState<{ offers: readonly SecretShellOffer[]; renew: string | null } | null>(null);
  const [changing, setChanging] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = useNow(15_000, shells.length > 0);
  if (shells.length === 0 && offers.length === 0) return null;
  const open = shells.filter(shell => Date.parse(shell.expiresAt) > now);
  const left = offers.filter(offer => !open.some(shell => shell.principalId === viewerId && shell.name === offer.name));
  const change = (id: string, done: Promise<void>, failure: string) => {
    setChanging(id);
    setError(null);
    void done.catch((cause: unknown) => setError(stepUpErrorMessage(cause, failure))).finally(() => setChanging(null));
  };
  return <section aria-label="Unlocked secrets" className="flex flex-col gap-2">
    <div className="flex min-h-10 items-center justify-between gap-2">
      <h3 className="text-caption font-medium text-muted-foreground">Unlocked secrets</h3>
      {left.length ? <Button variant="ghost" size="compact" leadingIcon={FingerprintIcon} onClick={() => setOpening({ offers: left, renew: null })}>Unlock…</Button> : null}
    </div>
    <p className="text-caption text-muted-foreground">Commands in your turns and terminals you open get what you unlock, in every workspace of this project you hold. GitSpace blacks it out of their output, but whatever runs in your turns can use it and copy it.</p>
    {open.length ? <CardGroup border="outlined" separated proximityHover={false}>
      {open.map((shell, index) => {
        const mine = shell.principalId === viewerId, ends = new Date(shell.expiresAt), remaining = Math.ceil((ends.getTime() - now) / 60_000);
        const offer = offers.find(entry => entry.name === shell.name && entry.scope === shell.scope), { script } = shell;
        const renew = script !== null && onAskAgent ? () => change(`renew:${shell.id}`, onAskAgent(`Run the approved script ${script} to renew ${shell.name}.`), 'GitSpace could not ask the agent.')
          : offer ? () => setOpening({ offers: [offer], renew: shell.name }) : null;
        return <Card size="compact" index={index} key={shell.id} aria-label={`Unlocked ${shell.name}`}>
          <CardHeader className="py-2.5"><CardTitle><span className="flex min-h-8 items-center gap-2">
            <FingerprintIcon size={16} strokeWidth={1.5} className="shrink-0 text-muted-foreground" />
            <code className="min-w-0 break-all font-mono text-body">{shell.name}</code>
            {mine ? <span className="ml-auto flex shrink-0">
              {renew ? <Button variant="ghost" size="compact" aria-label={`Renew ${shell.name}`} disabled={changing !== null} loading={changing === `renew:${shell.id}`} onClick={renew}>Renew</Button> : null}
              <Button variant="ghost" size="compact" className="whitespace-nowrap" disabled={changing !== null} loading={changing === shell.id} onClick={() => change(shell.id, post({ op: 'drop', projectId, workspaceId, id: shell.id }).then(onChanged), 'GitSpace could not end it.')}>End now</Button>
            </span> : null}
          </span></CardTitle>
            <CardDescription className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
              <Badge className="shrink-0" size="compact" color={shell.notHere !== null || shell.off !== null ? 'gray' : remaining <= SOON_MINUTES ? 'amber' : 'green'}><time dateTime={shell.expiresAt}>until {ends.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time>{remaining < 60 ? ` · ${lengthText(remaining)} left` : null}</Badge>
              <span>{mine ? 'Yours' : shell.person}{` · ${shell.scope === 'personal' ? 'own value' : shell.scope === 'script' ? 'login from a script' : `${shell.scope} secret`} · only ${mine ? 'your' : 'their'} turns`}</span></CardDescription>
            {shell.notHere !== null ? <p className="text-caption text-warning">Not here: {shell.notHere}.</p> : null}
            {shell.off !== null ? <p className="text-caption text-warning">Off in the turn running now: {shell.off}. {mine ? 'Your' : 'Their'} next message has it again.</p> : null}</CardHeader>
        </Card>;
      })}
    </CardGroup> : <p className="text-caption text-muted-foreground">Nothing is unlocked here.</p>}
    {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
    {opening ? <OpenShellDialog projectId={projectId} workspaceId={workspaceId} offers={opening.offers} renew={opening.renew} onClose={() => setOpening(null)} onOpened={() => { setOpening(null); onChanged(); }} /> : null}
  </section>;
}

/** Choose the secrets and for how long, then confirm with a passkey: the step-up names exactly those
 * (`secretShellStepUp`). The times stay within the shortest rule among the chosen secrets. `renew`: the one it is for is
 * unlocked already, and the new time takes the place of what is left. */
export function OpenShellDialog({ projectId, workspaceId, offers, renew = null, onClose, onOpened }: { projectId: string; workspaceId: string; offers: readonly SecretShellOffer[]; renew?: string | null; onClose(): void; onOpened(): void }) {
  const [chosen, setChosen] = useState<readonly string[]>(offers.length === 1 ? offers.map(offer => offer.name) : []);
  const [picked, setPicked] = useState<number | null>(null);
  const [confirming, setConfirming] = useState<StepUpAction | null>(null);
  const stepUp = useStepUp(confirming);
  const limit = Math.min(...(chosen.length ? offers.filter(offer => chosen.includes(offer.name)) : offers).map(offer => offer.minutes));
  const times = [...TIMES.filter(minutes => minutes < limit), limit];
  const minutes = picked !== null && picked <= limit ? picked : times[0] ?? limit;
  const request = { op: 'open' as const, projectId, workspaceId, names: [...chosen], minutes };
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent size="sm">
      <DialogHeader>
        <DialogTitle>{renew ? `Renew ${renew}` : 'Unlock secrets'}</DialogTitle>
        <DialogDescription>Commands in your turns and terminals you open get them in their environment, in every workspace of this project you hold. Somebody else’s words in a turn switch them off until your next message.</DialogDescription>
      </DialogHeader>
      {confirming ? <>
        <p className="mb-3 text-caption [overflow-wrap:anywhere]">{chosen.join(', ')} · {lengthText(minutes)} · confirm with your passkey.</p>
        {stepUp.error ? <p role="alert" className="text-caption text-destructive">{stepUp.error}</p> : null}
        <StepUpPrompt stepUp={stepUp.value} onProof={async proof => {
          try { await post(request, proof); onOpened(); }
          finally { stepUp.renew(); }
        }} />
      </> : <>
        <div className="flex flex-col gap-1">
          <p className="text-caption font-medium text-muted-foreground">Which</p>
          <CheckboxGroup checkedIndices={new Set(offers.flatMap((offer, index) => chosen.includes(offer.name) ? [index] : []))}>
            {offers.map((offer, index) => <CheckboxItem key={offer.name} index={index} label={`${offer.name} · up to ${lengthText(offer.minutes)}`} checked={chosen.includes(offer.name)}
              onToggle={() => setChosen(current => current.includes(offer.name) ? current.filter(name => name !== offer.name) : [...current, offer.name])} />)}
          </CheckboxGroup>
        </div>
        <div className="mt-3 flex flex-col gap-1">
          <p className="text-caption font-medium text-muted-foreground">For how long</p>
          <RadioGroup aria-label="For how long" value={String(minutes)} onValueChange={value => setPicked(Number(value))}>
            {times.map((time, index) => <RadioItem key={time} index={index} value={String(time)} label={lengthText(time)} />)}
          </RadioGroup>
        </div>
      </>}
      <DialogFooter>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        {confirming ? null : <Button variant="primary" disabled={chosen.length === 0} onClick={() => setConfirming(secretShellStepUp(request))}>Continue</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
