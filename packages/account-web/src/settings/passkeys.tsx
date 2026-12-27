// You › Passkeys and devices: how the viewer signs in, and where they are signed in. Only their own, whatever their role;
// `devices.list` gives an Owner or Admin everyone's, and People & roles shows those. Three lists: passkeys with the
// recovery key, signed-in browsers, and, while one is left, the API clients GitSpace doesn't make any more. What was
// revoked folds under its list.
import { Button } from '@gitspace/ui';
import type { DeviceView } from '@gitspace/protocol';
import type { PasskeyListView, PasskeyView } from '@gitspace/protocol/passkey-access';
import { whyAccount } from '@gitspace/protocol/teams';
import { Plus } from '@untitledui/icons';
import { useEffect, useState } from 'react';
import { ConnectBrowserDialog } from '../ConnectBrowserDialog.js';
import { glyph } from '../glyph.js';
import { listPasskeys, passkeysSupported } from '../passkeys.js';
import { formatRelativeTime } from '../relative-time.js';
import { navigateProductUrl, newBotUrl } from '../routes.js';
import { stepUpErrorMessage } from '../StepUpPrompt.js';
import { useViewer } from '../SynchronizationProvider.js';
import { SettingsCanvas, useChangeLine, type SettingsHeading } from './frame.js';
import { OwnLostDevice } from './own-lost-device.js';
import { dateText, Fold, makeChange, PageLink } from './page-parts.js';
import { AddPasskeyDialog, RevokePasskeyDialog } from './passkey-flows.js';
import type { SettingsPageProps } from './props.js';
import { ActionDialog, Callout, FlowError, Hint, Note, Pill, refusalOf, Row, Rows, Section } from './team-kit.js';

const SECURITY_KEY_TRANSPORTS: Readonly<Record<string, true>> = { usb: true, nfc: true, ble: true };
/** The three kinds of passkey, each in a plain sentence. */
const KEY_KIND = {
  'Synced passkey': 'Kept by your phone’s or password manager’s account, on all its devices.',
  'Security key': 'A small key you plug in or tap.',
  'Device passkey': 'Stays on one device.',
} as const;
function kindOf(passkey: PasskeyView): keyof typeof KEY_KIND {
  if (passkey.backupEligible) return 'Synced passkey';
  return passkey.transports.some((transport) => SECURITY_KEY_TRANSPORTS[transport]) ? 'Security key' : 'Device passkey';
}
/** A device's scope as Settings names it: `user` is the whole team; a project or workspace scope shows as stored. */
export function deviceScopeName(scope: string): string {
  return scope === 'user' ? 'Whole team' : scope;
}

type Flow = { kind: 'add' | 'connect' | 'lost' } | { kind: 'passkey'; passkey: PasskeyView } | { kind: 'device' | 'sign-out'; device: DeviceView };

export function PasskeysPage({ heading, devices, machines, onRevokeDevice, onSignOut, ...connection }: Pick<SettingsPageProps, 'devices' | 'machines' | 'onRevokeDevice' | 'onSignOut' | 'canConnectBrowser' | 'onPrepareBrowserInvitation' | 'onCreateBrowserInvitation' | 'onBrowserInvitationStatus' | 'onCancelBrowserInvitation' | 'onBrowserConnected'> & { heading: SettingsHeading }) {
  const viewer = useViewer();
  const [list, setList] = useState<PasskeyListView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [flow, setFlow] = useState<Flow | null>(null);
  const [supported] = useState(passkeysSupported);
  const { line, said, failed } = useChangeLine((cause) => refusalOf(cause, 'Undo the change'));
  const refresh = async (): Promise<void> => {
    try { setList(await listPasskeys()); setError(null); }
    catch (cause) { setError(stepUpErrorMessage(cause, 'Could not list passkeys.')); }
  };
  useEffect(() => { void refresh(); }, []);
  const own = devices === null || viewer === null ? null : devices.filter((device) => device.principalId === viewer.principalId);
  const browsers = own?.filter((device) => device.kind === 'browser') ?? [];
  const signedIn = browsers.filter((device) => device.revokedAt === null);
  const legacy = own?.filter((device) => device.revokesAt !== null) ?? [];
  const active = list?.passkeys.filter((passkey) => passkey.revokedAt === null) ?? [];
  const revoked = list?.passkeys.filter((passkey) => passkey.revokedAt !== null) ?? [];
  const makesBots = viewer !== null && whyAccount(viewer.accountRole, 'account.bots') === null;
  /** The browser that signed for a passkey, when it is one of theirs: for whoever joined with GitHub, somebody else's did. */
  const addedFrom = (passkey: PasskeyView): string => {
    const from = own?.find((device) => device.deviceId === passkey.enrolledBy);
    return from ? ` from ${from.label}` : '';
  };
  const none = list !== null && active.length === 0;
  // The recovery key is the team's: only an Owner may have it.
  const owner = viewer?.accountRole === 'owner';
  const actions = <><Button variant="secondary" disabled={viewer === null} onClick={() => setFlow({ kind: 'lost' })}>Lost a device?</Button>
    <Button variant="primary" leadingIcon={glyph(Plus)} disabled={!supported || list === null} onClick={() => setFlow({ kind: 'add' })}>{none ? 'Enroll this device…' : 'Add a passkey…'}</Button></>;
  const close = () => setFlow(null);
  return <SettingsCanvas {...heading} line={line} actions={actions}>
    <div className="flex flex-col gap-8">
      <Section title={list === null ? 'Passkeys' : `Passkeys · ${active.length}`} description="Your fingerprint, your face or a security key. They sign you in on new browsers and confirm what matters: adding a browser, changing passkeys, approving.">
        {error ? <FlowError>{error}</FlowError> : null}
        {supported ? null : <Hint>This browser can’t make passkeys. Open GitSpace in one that can.</Hint>}
        {none ? <Callout warn title="You have no passkey."><span>You need one to approve what agents ask for, and to sign in on a new browser without a link.</span></Callout> : null}
        {active.length === 1 ? <Callout warn title="You have one passkey."><span>Add a second one of another kind, such as a security key{owner ? ', or make sure you kept your recovery key. Losing every passkey, every browser and the recovery key leaves no way back in.' : '. If you lose every passkey and every browser, an Owner can make you a sign-in link.'}</span></Callout> : null}
        <Rows label="Passkeys">
          {list === null && error === null ? <Row title="Loading…" /> : null}
          {active.map((passkey) => <Row key={passkey.credentialId} title={<span className="flex flex-wrap items-center gap-2" data-passkey={passkey.credentialId}>{passkey.label || 'Passkey'}<Pill>{kindOf(passkey)}</Pill></span>}
            description={`${KEY_KIND[kindOf(passkey)]} Added ${dateText(passkey.createdAt)}${addedFrom(passkey)} · ${passkey.lastUsedAt === null ? 'never used' : `used ${formatRelativeTime(new Date(passkey.lastUsedAt))}`}`}>
            <Button variant="tertiary" size="compact" aria-label={`Revoke the passkey ${passkey.label || 'Passkey'}…`} onClick={() => setFlow({ kind: 'passkey', passkey })}>Revoke…</Button>
          </Row>)}
          {owner ? <Row title="Recovery key" description="A key that starts with gsr_, shown once when the account was made. It confirms anything a passkey can. GitSpace never stores it, and can’t tell whether you kept it."><span className="text-caption text-muted-foreground">Not stored</span></Row> : null}
        </Rows>
        {revoked.length ? <Fold label={`Revoked · ${revoked.length}`}><Rows label="Revoked passkeys">{revoked.map((passkey) => <Row key={passkey.credentialId} title={passkey.label || 'Passkey'} description={`Added ${dateText(passkey.createdAt)}${passkey.revokedAt === null ? '' : ` · revoked ${dateText(passkey.revokedAt)}`}`}><Pill>Revoked</Pill></Row>)}</Rows></Fold> : null}
      </Section>
      <Section title={own === null ? 'Signed-in browsers' : `Signed-in browsers · ${signedIn.length}`} description={<>These are browsers you use GitSpace in. The Chromes agents work in are under <PageLink page={viewer?.accountRole === 'member' ? 'my-browsers' : 'browsers'}>Browsers</PageLink>.</>}>
        <Rows label="Signed-in browsers">{own === null ? <Row title="Loading…" /> : signedIn.length === 0 ? <Row title="No signed-in browser" /> : signedIn.map((device) => <Row key={device.deviceId}
          title={<span className="flex flex-wrap items-center gap-2" data-browser={device.deviceId}>{device.label}{device.current ? <Pill tone="blue">This browser</Pill> : null}{device.active ? null : <Pill tone="amber">Doesn’t work any more</Pill>}</span>}
          description={`${deviceScopeName(device.scope)} · signed in ${dateText(device.boundAt)}${device.expiresAt === null ? '' : ` · until ${dateText(device.expiresAt)}`}`}>
          {device.current ? <Button variant="tertiary" size="compact" onClick={() => setFlow({ kind: 'sign-out', device })}>Sign out…</Button>
            : <Button variant="tertiary" size="compact" aria-label={`Revoke ${device.label}…`} onClick={() => setFlow({ kind: 'device', device })}>Revoke…</Button>}
        </Row>)}</Rows>
        {browsers.length > signedIn.length ? <Fold label={`Revoked · ${browsers.length - signedIn.length}`}><Rows label="Revoked browsers">{browsers.map((device) => device.revokedAt === null ? null : <Row key={device.deviceId} title={device.label} description={`Signed in ${dateText(device.boundAt)} · revoked ${dateText(device.revokedAt)}`}><Pill>Revoked</Pill></Row>)}</Rows></Fold> : null}
        <div><Button variant="tertiary" size="compact" disabled={!connection.canConnectBrowser} onClick={() => setFlow({ kind: 'connect' })}>Connect another browser…</Button></div>
        {!connection.canConnectBrowser && own !== null ? <Hint>This browser can’t give access to the whole team. {owner ? 'Use your recovery key on the other browser instead.' : 'An Owner can make you a sign-in link for the other browser.'}</Hint> : null}
      </Section>
      {legacy.length ? <Section title={`API clients (legacy) · ${legacy.length}`} description={`GitSpace doesn’t make these any more. Each works until its date. ${makesBots ? 'Make a bot for each script instead: it signs in by itself, with its own roles.' : 'An Owner or Admin can make a bot to replace one.'}`}>
        <Rows label="API clients">{legacy.map((device) => <Row key={device.deviceId} title={<span data-legacy-client={device.deviceId}>{device.label}</span>}
          description={<>{deviceScopeName(device.scope)} · added {dateText(device.boundAt)} · <strong className="font-medium text-foreground">stops on {dateText(device.revokesAt ?? device.boundAt)}</strong>{device.active ? '' : ' · doesn’t work any more'}</>}>
          {makesBots ? <Button variant="tertiary" size="compact" data-make-bot={device.deviceId} aria-label={`Make a bot for ${device.label}…`} onClick={() => navigateProductUrl(newBotUrl(device.label))}>Make a bot for this…</Button> : null}
          <Button variant="tertiary" size="compact" aria-label={`Revoke ${device.label}…`} onClick={() => setFlow({ kind: 'device', device })}>Revoke…</Button>
        </Row>)}</Rows>
      </Section> : null}
      <Note>Apps such as Claude that act as you are under <PageLink page="mcp">MCP clients</PageLink>.</Note>
    </div>
    {flow?.kind === 'add' ? <AddPasskeyDialog count={active.length} onClose={close} onAdded={async (label) => { await refresh(); said(`The passkey ${label} is added.`); }} /> : null}
    {flow?.kind === 'passkey' ? <RevokePasskeyDialog passkey={flow.passkey} last={active.length === 1} onClose={close} onRevoked={async () => { await refresh(); said(`${flow.passkey.label || 'The passkey'} is revoked.`); }} /> : null}
    {flow?.kind === 'connect' ? <ConnectBrowserDialog open onOpenChange={(open) => { if (!open) close(); }} {...connection} /> : null}
    {flow?.kind === 'device' ? <ActionDialog id="revoke-device" title={`Revoke ${flow.device.label}?`} label="Revoke" onClose={close}
      act={() => makeChange({ said, failed }, `Revoke ${flow.device.label}`, async () => { await onRevokeDevice(flow.device.deviceId); close(); }, `${flow.device.label} is revoked.`)}>
      <p className="text-body text-foreground">{flow.device.kind === 'browser' ? 'It is signed out within seconds, and so is every browser and client you connected from it. You can sign in there again with a passkey.' : 'Whatever uses it stops within seconds. It can’t be made again.'}</p>
    </ActionDialog> : null}
    {flow?.kind === 'sign-out' ? <ActionDialog id="sign-out" title="Sign out of this browser?" label="Sign out" onClose={close}
      act={async () => { try { await onSignOut(); return null; } catch (cause) { return refusalOf(cause, 'Sign out'); } }}>
      <p className="text-body text-foreground">Browsers and clients you connected from this one are signed out too.</p>
      {none ? <Callout warn title="You have no passkey."><span>To come back you need {owner ? 'your recovery key' : 'a sign-in link from an Owner'}, or a link from another browser.</span></Callout> : null}
    </ActionDialog> : null}
    {flow?.kind === 'lost' && viewer ? <OwnLostDevice viewer={viewer} machines={machines} line={{ said, failed }} onClose={close}
      onCutOff={() => { void refresh(); connection.onBrowserConnected().catch((cause: unknown) => failed(refusalOf(cause, 'Read your signed-in browsers'))); }} /> : null}
  </SettingsCanvas>;
}
