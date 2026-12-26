// What every page's dialogs share when they change something about a person, or take the viewer's passkey: how a person is
// named, a change confirmed with a passkey (`useConfirmedChange`) and its dialog, revoking one thing someone connected,
// from Settings and from their page under People, and joining a project.
import { Button, Switch } from '@gitspace/ui';
import { Fingerprint01 } from '@untitledui/icons';
import { useState, type ReactNode } from 'react';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import { credentialRevokeNeedsStepUp, type PersonCredentialKind } from '@gitspace/protocol/teams';
import type { StepUpAction } from '@gitspace/protocol/device-grant';
import { glyph } from '../glyph.js';
import { rpcClient, stepUpRpcClient } from '../rpc-client.js';
import { StepUpPrompt, stepUpErrorMessage, useStepUp } from '../StepUpPrompt.js';
import { ActionDialog, Callout, FlowDialog, FlowError, Hint, refusalOf } from './team-kit.js';

/** A person's name as the page shows it: their display name, else their email, else their principal id. */
export function personName(person: PersonView): string {
  return person.displayName?.trim() || person.email || person.principalId;
}
/** What people call someone: their first name, or a bot's whole name. */
export function firstName(person: PersonView): string {
  const name = personName(person);
  return person.kind === 'bot' ? name : name.split(/[\s@]/u)[0] ?? name;
}
/** A project as Settings lists it. */
export interface InviteProject { id: string; name: string }

/** A change as its dialog reads it. `passkey`: it takes the viewer's. `ready`: `confirm` can be called; it runs the
 * passkey straight from the click. `prompt`: the recovery key instead. */
export interface ConfirmedChange {
  busy: boolean;
  error: string | null;
  setError(error: string | null): void;
  passkey: boolean;
  ready: boolean;
  confirm(): void;
  prompt: ReactNode;
}
/**
 * Sends one change, with a step-up first when `action` is non-null: `confirm()` runs the passkey from the click, and
 * the recovery key goes through `prompt`. A refusal is kept in `error` and spends the challenge, so it is renewed.
 */
export function useConfirmedChange(action: StepUpAction | null, send: (proof: string | null) => Promise<string | null>): ConfirmedChange {
  const stepUp = useStepUp(action);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (proof: () => Promise<string | null>) => {
    setBusy(true);
    setError(null);
    try {
      const refusal = await send(await proof());
      if (refusal) { setError(refusal); if (action) stepUp.renew(); }
    } catch (cause) {
      setError(stepUpErrorMessage(cause, 'The confirmation failed. Try again.'));
      if (action) stepUp.renew();
    } finally { setBusy(false); }
  };
  const challenge = stepUp.value;
  return {
    busy, error: error ?? stepUp.error, setError, passkey: action !== null,
    // Someone with no passkey confirms with their recovery key, in the prompt.
    ready: action === null || (challenge !== null && (challenge.passkeyAvailable || !challenge.required)),
    confirm: () => { if (action === null) void run(async () => null); else if (challenge) void run(() => challenge.withPasskey()); },
    prompt: action && challenge?.required ? <StepUpPrompt stepUp={challenge} recoveryOnly onProof={(proof) => run(async () => proof)} /> : null,
  };
}

/** The dialog of a change that may take the viewer's passkey. `ready`: it can be made as it is filled in. `check`:
 * whether what is filled in is right, said beside its field when it isn't; the change runs only then. `passkey`: the
 * button says it takes one before the change knows. `extra`: a button at the footer's start. */
export function PasskeyDialog({ id, title, description, label, change, ready = true, check, passkey = change.passkey, close = 'Cancel', wide, extra, onClose, children }: {
  id: string; title: string; description?: ReactNode; label: string; change: ConfirmedChange; ready?: boolean; check?(): boolean; passkey?: boolean; close?: string; wide?: boolean; extra?: ReactNode; onClose(): void; children: ReactNode;
}) {
  return <FlowDialog id={id} title={title} description={description} wide={wide} onClose={onClose} footer={<>
    {extra}
    <Button variant="ghost" onClick={onClose}>{change.busy ? 'Close' : close}</Button>
    <Button variant="primary" leadingIcon={passkey ? glyph(Fingerprint01) : undefined} loading={change.busy} disabled={change.busy || !ready || !change.ready}
      onClick={() => { if (check === undefined || check()) change.confirm(); }}>{passkey ? `${label} with passkey` : label}</Button>
  </>}>
    {children}
    {change.prompt}
    {change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}

/** Someone's last passkey goes: how they get back in. `link`: whether to make them a sign-in link next; absent for
 * somebody who may not make one. */
export function LastPasskey({ name, own, link, onLink }: { name: string; own: boolean; link?: boolean; onLink(link: boolean): void }) {
  if (own) return <Callout warn title="This is your last passkey."><span>Add another one first, or you can’t sign in on a new browser.</span></Callout>;
  return <>
    <Callout warn title={`This is ${name}’s last passkey.`}><span>{name} can’t sign in again without one, and an invite doesn’t work for someone who is on the team. {link === undefined ? 'An Owner who didn’t end it can make them a sign-in link.' : `Since you end it, only another Owner can make ${name} a sign-in link in the next three days, or you with the recovery key.`}</span></Callout>
    {link === undefined ? null : <div className="flex flex-col gap-1"><Switch label={`Then make a sign-in link for ${name} with the recovery key`} checked={link} onToggle={() => onLink(!link)} /><Hint>Works once, for one day. Send it yourself.</Hint></div>}
  </>;
}

/** One thing a person connected, as their page lists it. */
export interface RevokeTarget { kind: PersonCredentialKind; id: string; label: string }

/** Revoking one thing `person` connected (`own`: the viewer's own): what ends, then the change; a device or passkey takes
 * the viewer's passkey. `last`: it is their last passkey. `makesLinks`: the viewer may make them a sign-in link, and
 * `onChanged` says whether they want one next. `onRefused`: the refusal, which the dialog shows too. */
export function RevokeCredentialDialog({ person, target, own, last, makesLinks = false, onClose, onChanged, onRefused }: {
  person: PersonView; target: RevokeTarget; own: boolean; last: boolean; makesLinks?: boolean; onClose(): void; onChanged(makeLink: boolean): void; onRefused?(refusal: string): void;
}) {
  const name = firstName(person);
  const [link, setLink] = useState(false);
  const stepUp = credentialRevokeNeedsStepUp(target.kind);
  const change = useConfirmedChange(stepUp ? { purpose: 'team.credential.revoke', targets: [person.principalId, target.kind, target.id] } : null, async (proof) => {
    const result = await (proof ? stepUpRpcClient(proof) : rpcClient).people.revoke({ principalId: person.principalId, kind: target.kind, id: target.id });
    if (result.status === 'error') {
      const refusal = refusalOf(result.error, `Revoke ${target.label}`);
      onRefused?.(refusal);
      return refusal;
    }
    onClose();
    onChanged(last && !own && makesLinks && link);
    return null;
  });
  const after: Readonly<Record<PersonCredentialKind, string>> = {
    device: `It is signed out at once. ${own ? 'You' : name} can sign in again with a passkey.`,
    passkey: `It can’t sign in or confirm anything any more.${last ? '' : ` ${own ? 'You have' : `${name} has`} another passkey.`}`,
    'mcp-client': `It stops acting as ${own ? 'you' : name}.`,
    plugin: `${own ? 'Your' : `${name}’s`} agents can’t use it until ${own ? 'you sign' : `${name} signs`} in again.`,
  };
  const signsOut = target.kind === 'plugin';
  return <PasskeyDialog id="revoke-credential" title={signsOut ? `Sign ${own ? 'yourself' : name} out of ${target.label}?` : `Revoke ${own ? 'your' : `${name}’s`} ${target.label}?`} label={signsOut ? 'Sign out' : 'Revoke'} change={change} onClose={onClose}>
    <p className="text-body text-foreground">{after[target.kind]}</p>
    {last ? <LastPasskey name={name} own={own} link={makesLinks ? link : undefined} onLink={setLink} /> : null}
    {own ? null : <Hint>{name} is told that you did this.</Hint>}
  </PasskeyDialog>;
}

/** An Admin joins a project they aren't in, as Lead. `onJoin` answers why not, or null. */
export function JoinProjectDialog({ project, onJoin, onJoined, onClose }: { project: InviteProject; onJoin(): Promise<string | null>; onJoined(): void; onClose(): void }) {
  return <ActionDialog id="join-project" title={`Join ${project.name}?`} label="Join as Lead" onClose={onClose} act={async () => {
    const refusal = await onJoin();
    if (refusal === null) { onClose(); onJoined(); }
    return refusal;
  }}>
    <p className="text-body text-foreground">You’re an Admin but not in {project.name}, so you don’t see its workspaces, conversations or people. Joining makes you a Lead there.</p>
    <Hint>The people in it see that you joined, and the audit log records it.</Hint>
  </ActionDialog>;
}
