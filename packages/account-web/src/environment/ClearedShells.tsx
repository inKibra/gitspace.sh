import { useState } from 'react';
import { Badge, Button, Card, CardDescription, CardGroup, CardHeader, CardTitle, CheckboxGroup, CheckboxItem, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, InputField, InputGroup } from '@gitspace/ui';
import { Fingerprint01 } from '@untitledui/icons';
import { STEP_UP_HEADER, type StepUpAction } from '@gitspace/protocol/device-grant';
import type { OpenSecretShell, SecretShellOffer } from '@gitspace/protocol/rpc-contract';
import { SECRET_SHELL_API_PATH, SecretShellAnswerSchema, secretShellStepUp, type SecretShellRequest } from '@gitspace/protocol/secret-shell';
import { z } from 'zod';
import { createDeviceSignedFetch, DeviceRejectedError, loadDevice } from '../device.js';
import { glyph } from '../glyph.js';
import { StepUpPrompt, stepUpErrorMessage, useStepUp } from '../StepUpPrompt.js';

const FingerprintIcon = glyph(Fingerprint01);
const signedFetch = createDeviceSignedFetch(loadDevice, code => { throw new DeviceRejectedError(code); });
const ErrorSchema = z.object({ status: z.literal('error'), error: z.object({ code: z.string().optional(), message: z.string() }) });
const AnswerSchema = z.object({ status: z.literal('ok'), value: SecretShellAnswerSchema });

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
  if (!response.ok || !AnswerSchema.safeParse(body).success) throw new Error(`GitSpace could not change the cleared shell (HTTP ${response.status}).`);
}

/**
 * The workspace's cleared shells (TEAMS-DESIGN §12): the shells open here, whose and for how much longer, with Drop on
 * the viewer's own; and, for the secrets whose rule gives the viewer a shell here (`offers`), a dialog that opens one
 * with their passkey.
 */
export function ClearedShells({ projectId, workspaceId, viewerId, shells, offers, onChanged }: {
  projectId: string; workspaceId: string; viewerId: string | null; shells: readonly OpenSecretShell[]; offers: readonly SecretShellOffer[]; onChanged(): void;
}) {
  const [opening, setOpening] = useState(false);
  const [dropping, setDropping] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (shells.length === 0 && offers.length === 0) return null;
  const now = Date.now();
  const drop = (id: string) => {
    setDropping(id);
    setError(null);
    void post({ op: 'drop', projectId, workspaceId, id }).then(onChanged, (cause: unknown) => setError(stepUpErrorMessage(cause, 'GitSpace could not drop the cleared shell.'))).finally(() => setDropping(null));
  };
  return <section aria-label="Cleared shells" className="flex flex-col gap-2">
    <div className="flex min-h-10 items-center justify-between gap-2">
      <h3 className="text-caption font-medium text-muted-foreground">Cleared shells</h3>
      {offers.length ? <Button variant="ghost" size="compact" leadingIcon={FingerprintIcon} onClick={() => setOpening(true)}>Open a cleared shell</Button> : null}
    </div>
    <p className="text-caption text-muted-foreground">A cleared shell puts secrets into the commands of turns its person starts here, redacted from their output. Co-holders’ turns don’t get it. Drop or letting go of the workspace closes it.</p>
    {shells.length ? <CardGroup border="outlined" separated proximityHover={false}>
      {shells.map((shell, index) => {
        // At least 1 while it is open.
        const left = Math.max(1, Math.ceil((Date.parse(shell.expiresAt) - now) / 60_000));
        const mine = shell.principalId === viewerId;
        return <Card size="compact" index={index} key={shell.id} aria-label={`Cleared shell ${shell.name}`}>
          <CardHeader className="py-2.5"><CardTitle><span className="flex items-center gap-2">
            <FingerprintIcon size={16} strokeWidth={1.5} className="text-muted-foreground" />
            <code className="min-w-0 truncate font-mono text-body">{shell.name}</code>
            <Badge className="ml-auto" size="compact" color={left <= 5 ? 'amber' : 'green'}>{left} min left</Badge>
            {mine ? <Button variant="ghost" size="compact" disabled={dropping !== null} loading={dropping === shell.id} onClick={() => drop(shell.id)}>Drop</Button> : null}
          </span></CardTitle>
            <CardDescription>{mine ? 'Yours' : shell.person}{` · ${shell.scope === 'personal' ? 'own value' : `${shell.scope} secret`} · only ${mine ? 'your' : 'their'} turns`}</CardDescription></CardHeader>
        </Card>;
      })}
    </CardGroup> : <p className="text-caption text-muted-foreground">No cleared shell is open here.</p>}
    {error ? <p role="alert" className="text-caption text-destructive">{error}</p> : null}
    {opening ? <OpenShellDialog projectId={projectId} workspaceId={workspaceId} offers={offers} onClose={() => setOpening(false)} onOpened={() => { setOpening(false); onChanged(); }} /> : null}
  </section>;
}

/** Choose the secrets and the minutes, then confirm with a passkey: the step-up names exactly those
 * (`secretShellStepUp`). The minutes stay within the shortest rule among the chosen secrets. */
export function OpenShellDialog({ projectId, workspaceId, offers, onClose, onOpened }: { projectId: string; workspaceId: string; offers: readonly SecretShellOffer[]; onClose(): void; onOpened(): void }) {
  const [chosen, setChosen] = useState<readonly string[]>(offers.length === 1 ? [offers[0]?.name ?? ''] : []);
  const [minutes, setMinutes] = useState('15');
  const [confirming, setConfirming] = useState<StepUpAction | null>(null);
  const stepUp = useStepUp(confirming);
  const limit = Math.min(...offers.filter(offer => chosen.includes(offer.name)).map(offer => offer.minutes));
  const asked = Number(minutes);
  const valid = chosen.length > 0 && Number.isInteger(asked) && asked >= 1 && asked <= limit;
  const request = { op: 'open' as const, projectId, workspaceId, names: [...chosen], minutes: asked };
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent size="sm">
      <DialogHeader>
        <DialogTitle>Open a cleared shell</DialogTitle>
        <DialogDescription>Turns you start in this workspace get these secrets in their commands’ environment until it closes. Their output shows them as [redacted].</DialogDescription>
      </DialogHeader>
      {confirming ? <>
        <p className="text-caption">{chosen.join(', ')} · {asked} min · confirm with your passkey.</p>
        {stepUp.error ? <p role="alert" className="text-caption text-destructive">{stepUp.error}</p> : null}
        <StepUpPrompt stepUp={stepUp.value} onProof={async proof => {
          try { await post(request, proof); onOpened(); }
          finally { stepUp.renew(); }
        }} />
      </> : <>
        <CheckboxGroup checkedIndices={new Set(offers.flatMap((offer, index) => chosen.includes(offer.name) ? [index] : []))}>
          {offers.map((offer, index) => <CheckboxItem key={offer.name} index={index} label={`${offer.name} · up to ${offer.minutes} min`} checked={chosen.includes(offer.name)}
            onToggle={() => setChosen(current => current.includes(offer.name) ? current.filter(name => name !== offer.name) : [...current, offer.name])} />)}
        </CheckboxGroup>
        <InputGroup className="w-full"><InputField index={0} label="Minutes" type="number" min="1" max={String(Number.isFinite(limit) ? limit : 60)} value={minutes} onChange={setMinutes} /></InputGroup>
        {chosen.length && !valid ? <p role="alert" className="text-caption text-destructive">Choose 1–{limit} minutes: the rules of the secrets you chose allow no longer.</p> : null}
      </>}
      <DialogFooter>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        {confirming ? null : <Button variant="primary" disabled={!valid} onClick={() => setConfirming(secretShellStepUp(request))}>Continue</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
