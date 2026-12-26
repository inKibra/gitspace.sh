// A dialog that makes one change its passkey confirms, as `ActionDialog` makes one without.
import { Button } from '@gitspace/ui';
import { Fingerprint01 } from '@untitledui/icons';
import type { ReactNode } from 'react';
import { procedureStepUp } from '@gitspace/protocol/teams';
import { glyph } from '../glyph.js';
import { useConfirmedChange } from './team-flows.js';
import { FlowDialog, FlowError } from './team-kit.js';

/** `procedure` and `input`: the call the passkey is for; `input` null while the dialog isn't filled in. `act` makes the
 * call with the proof, or without one where none was needed, and answers why it was refused, or null once it is made and
 * the dialog closed. `other`: a second way out, before the change's button. */
export function PasskeyDialog({ id, title, description, label, wide = false, procedure, input, act, other, onClose, children }: {
  id: string; title: string; description?: ReactNode; label: string; wide?: boolean; procedure: string; input: unknown; act(proof: string | null): Promise<string | null>; other?: ReactNode; onClose(): void; children?: ReactNode;
}) {
  const change = useConfirmedChange(input === null ? null : procedureStepUp(procedure, input)?.action ?? null, act);
  return <FlowDialog id={id} wide={wide} title={title} description={description} onClose={onClose} footer={<>
    <Button variant="ghost" onClick={onClose}>{change.busy ? 'Close' : 'Cancel'}</Button>
    {other}
    <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={change.busy} disabled={input === null || change.busy || !change.ready} onClick={change.confirm}>{label}</Button>
  </>}>
    {children}
    {change.prompt}
    {change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}
