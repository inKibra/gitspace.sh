// A bot's sign-ins (TEAMS-DESIGN §10), for the Owners and Admins who manage it: the clients connected as it from the
// consent page ("Connect as") and its client secrets for headless clients. Creating, widening or rotating a client
// secret takes the viewer's passkey (`bot.client-secret`, naming the bot); narrowing and revoking don't (Q-B8).
import { Button, InputCopy } from '@gitspace/ui';
import { Fingerprint01, Plus } from '@untitledui/icons';
import { useEffect, useState } from 'react';
import type { DeviceCapability, DeviceScope } from '@gitspace/protocol/device-grant';
import type { McpConnectionView } from '@gitspace/protocol/mcp-access';
import { botSignInRefusal } from '@gitspace/protocol/bots';
import type { PersonView } from '@gitspace/protocol/rpc-contract';
import { MCP_GRANT_TTLS, sliceCapabilityRefusals } from '../api-client-options.js';
import { glyph } from '../glyph.js';
import { requestMcpAccess, type McpAccessValue } from '../mcp-access.js';
import { ApiClientPermissions, McpEditFlow } from '../SettingsPage.js';
import { personName, useConfirmedChange, type InviteProject } from './team-flows.js';
import { Act, Facts, Field, FlowDialog, FlowError, FlowSuccess, Hint, Pill, Row, Rows } from './team-kit.js';

type Mode =
  | { kind: 'list' }
  | { kind: 'create' }
  | { kind: 'edit' | 'rotate' | 'revoke'; connection: McpConnectionView };

/** A grant's projects, by name. */
function reach(scope: DeviceScope | null, projects: readonly InviteProject[]): string {
  if (scope === null) return 'Unknown scope';
  const name = (id: string) => projects.find((project) => project.id === id)?.name ?? id;
  return scope.kind === 'user' ? 'Whole account' : scope.kind === 'project' ? name(scope.projectId) : scope.kind === 'projects' ? scope.projectIds.map(name).join(', ') : 'One workspace';
}

/** The bot's sign-ins, each with Edit access, Rotate secret (client secrets) and Revoke, and New client secret. */
export function BotSignIns({ bot, projects, onClose }: { bot: PersonView; projects: readonly InviteProject[]; onClose(): void }) {
  const name = personName(bot);
  const [view, setView] = useState<McpAccessValue | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>({ kind: 'list' });
  const [pending, setPending] = useState(false);
  useEffect(() => {
    let live = true;
    requestMcpAccess({ operation: 'status', bot: bot.principalId }).then((value) => { if (live) setView(value); }, (cause: unknown) => { if (live) setProblem(cause instanceof Error ? cause.message : 'GitSpace could not read its sign-ins'); });
    return () => { live = false; };
  }, [bot.principalId]);
  const blocked = bot.bot?.sponsor === null ? botSignInRefusal({ name, sponsor: null }) : null;
  const back = (next: McpAccessValue) => { setView(next); setMode({ kind: 'list' }); };
  if (view && mode.kind === 'create') return <ClientSecretFlow bot={bot} view={view} projects={projects} onDone={back} onCancel={() => setMode({ kind: 'list' })} />;
  if (view && mode.kind === 'rotate') return <RotateSecretFlow bot={bot} view={view} connection={mode.connection} onDone={back} onCancel={() => setMode({ kind: 'list' })} />;
  if (view && mode.kind === 'revoke') return <RevokeSignInFlow bot={bot} view={view} connection={mode.connection} onDone={back} onCancel={() => setMode({ kind: 'list' })} />;
  if (view && mode.kind === 'edit') {
    const { connection } = mode;
    return <McpEditFlow connection={connection} ceiling={view.ceiling ?? null} projects={projects} pending={pending} bot={bot.principalId} onCancel={() => setMode({ kind: 'list' })}
      onSave={(draft, stepUp) => {
        setPending(true);
        void stepUp.then((proof) => requestMcpAccess({ operation: 'regrant', bot: bot.principalId, expectedRevision: view.revision, connectionId: connection.connectionId, draft: { ...draft, stepUp: proof } }))
          .then(back, (cause: unknown) => { setProblem(cause instanceof Error ? cause.message : 'GitSpace could not change its access'); setMode({ kind: 'list' }); })
          .finally(() => setPending(false));
      }} />;
  }
  return <FlowDialog id="bot-signins" wide title={`${name}’s sign-ins`} onClose={onClose}
    description={`To connect an app as ${name}, start its connection from the app, then pick ${name} under “Connect as” on GitSpace’s consent page. A headless client uses a client secret.`}
    footer={<>
      <Button variant="secondary" onClick={onClose}>Close</Button>
      <Act reason={blocked ?? (view ? null : 'Loading its sign-ins')} variant="primary" leadingIcon={glyph(Plus)} onClick={() => setMode({ kind: 'create' })}>New client secret</Act>
    </>}>
    {blocked ? <FlowError>{blocked}</FlowError> : null}
    {problem ? <FlowError>{problem}</FlowError> : null}
    {view === null && !problem ? <Hint>Loading its sign-ins…</Hint> : null}
    {view ? <Rows label="Sign-ins">{view.connections.length ? view.connections.map((connection, index) => <Row key={connection.connectionId} index={index}
      title={<span data-bot-signin={connection.connectionId} className="flex flex-wrap items-center gap-2">{connection.label}<Pill tone={connection.kind === 'client-secret' ? 'amber' : 'blue'}>{connection.kind === 'client-secret' ? 'Client secret' : connection.kind === 'oauth' ? 'Connected app' : 'Token'}</Pill>{connection.active ? null : <Pill>Not active</Pill>}</span>}
      description={[
        connection.kind === 'client-secret' ? `Client id ${connection.clientId ?? ''}` : connection.oauth ? `Connected from ${connection.oauth.redirectHost}` : null,
        reach(connection.scope, projects),
        connection.expiresAt === null ? 'Until revoked' : `Expires ${new Date(connection.expiresAt).toLocaleDateString()}`,
      ].filter((part) => part !== null).join(' · ')}>
      <Act reason={blocked ?? (connection.active ? null : 'Its grant was revoked or expired')} variant="secondary" onClick={() => setMode({ kind: 'edit', connection })}>Edit access</Act>
      {connection.kind === 'client-secret' ? <Act reason={blocked ?? (connection.active ? null : 'Its grant was revoked or expired')} variant="secondary" onClick={() => setMode({ kind: 'rotate', connection })}>Rotate secret</Act> : null}
      <Button variant="secondary" onClick={() => setMode({ kind: 'revoke', connection })}>Revoke</Button>
    </Row>) : <Row title="No sign-ins yet" description={`Nothing acts as ${name} until an app connects as it or a client secret is made.`} />}</Rows> : null}
  </FlowDialog>;
}

const SECRET_STEPS = ['Name', 'Access', 'Confirm'] as const;

/** A new client secret: its name, its access within the bot's ceiling, then the viewer's passkey; the client id and the
 * secret are shown once. */
function ClientSecretFlow({ bot, view, projects, onDone, onCancel }: { bot: PersonView; view: McpAccessValue; projects: readonly InviteProject[]; onDone(view: McpAccessValue): void; onCancel(): void }) {
  const name = personName(bot);
  const ceiling = view.ceiling ?? null;
  const [inviteId] = useState(() => crypto.randomUUID());
  const [step, setStep] = useState(0);
  const [label, setLabel] = useState(`${bot.bot?.handle ?? 'bot'}-ci`);
  const [projectId, setProjectId] = useState(ceiling?.wholeAccount === null ? '' : ceiling?.projects[0]?.id ?? '');
  const [capabilities, setCapabilities] = useState<DeviceCapability[]>(['rpc.read']);
  const [ttl, setTtl] = useState('30d');
  const [created, setCreated] = useState<McpAccessValue | null>(null);
  const refusals = ceiling ? sliceCapabilityRefusals(ceiling, projectId ? [projectId] : ceiling.wholeAccount === null ? null : []) : new Map<DeviceCapability, string>();
  const granted = capabilities.filter((capability) => !refusals.has(capability));
  const scope: DeviceScope = projectId ? { kind: 'project', projectId } : { kind: 'user' };
  const change = useConfirmedChange(step === 2 ? { purpose: 'bot.client-secret', targets: [bot.principalId, inviteId] } : null, async (proof) => {
    setCreated(await requestMcpAccess({ operation: 'create', bot: bot.principalId, expectedRevision: view.revision, draft: { label: label.trim(), scope, capabilities: granted, ttlMs: MCP_GRANT_TTLS.find((option) => option.value === ttl)?.ms ?? null, inviteId, stepUp: proof } }));
    return null;
  });
  const next = () => {
    change.setError(null);
    if (step === 0 && !label.trim()) { change.setError('Name the client secret'); return; }
    if (step === 1 && granted.length === 0) { change.setError('Grant at least one permission'); return; }
    if (step === 1 && ceiling?.wholeAccount && !projectId) { change.setError(ceiling.wholeAccount); return; }
    if (step === 2) { change.confirm(); return; }
    setStep(step + 1);
  };
  const secret = created?.connections.find((connection) => connection.connectionId === created.connectionId);
  return <FlowDialog id="client-secret" wide steps={SECRET_STEPS} step={step} done={created !== null} onClose={created ? () => onDone(created) : onCancel}
    title={created ? `${label.trim()} is ready` : `New client secret for ${name}`}
    description={created ? undefined : `A headless client signs in as ${name} with a client id and secret, and acts with ${name}’s roles, never more.`}
    footer={created ? <Button variant="primary" onClick={() => onDone(created)}>Done</Button> : <>
      {step > 0 ? <Button variant="ghost" disabled={change.busy} onClick={() => { change.setError(null); setStep(step - 1); }}>Back</Button> : <Button variant="secondary" onClick={onCancel}>Cancel</Button>}
      <Button variant="primary" leadingIcon={step === 2 ? glyph(Fingerprint01) : undefined} loading={change.busy} disabled={change.busy || (step === 2 && !change.ready)} onClick={next}>{step === 2 ? 'Create with passkey' : 'Next'}</Button>
    </>}>
    {created ? <>
      <FlowSuccess title="Copy the secret now">GitSpace shows it once. The client exchanges the id and secret at the token endpoint with grant_type=client_credentials for an access token that lasts an hour.</FlowSuccess>
      <InputCopy label="Client id" value={secret?.clientId ?? ''} />
      <InputCopy label="Client secret" value={created.token ?? ''} />
      <InputCopy label="Token endpoint" value={new URL('/oauth/token', view.endpoint).href} />
      <InputCopy label="MCP endpoint" value={view.endpoint} />
    </> : null}
    {!created && step === 0 ? <Field label="Name" placeholder="release-ci" value={label} onChange={(value) => { setLabel(value); change.setError(null); }} onEnter={next} /> : null}
    {!created && step === 1 ? <ApiClientPermissions projects={projects} projectId={projectId} setProjectId={setProjectId} capabilities={capabilities} setCapabilities={setCapabilities}
      ttl={ttl} setTtl={setTtl} ttls={MCP_GRANT_TTLS} id="client-secret" ceiling={ceiling} refusals={refusals} /> : null}
    {!created && step === 2 ? <>
      <Facts title="The client secret" items={[`${label.trim()} · signs in as ${name}`, `Reaches: ${reach(scope, projects)}`, `Permissions: ${granted.join(', ')}`, `Expires in ${MCP_GRANT_TTLS.find((option) => option.value === ttl)?.label ?? ttl}`]} />
      <Hint>Creating a client secret needs your passkey.</Hint>
      {change.prompt}
    </> : null}
    {!created && change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}

/** A new secret for a client secret, with the viewer's passkey: the old secret and its access tokens stop at once. */
function RotateSecretFlow({ bot, view, connection, onDone, onCancel }: { bot: PersonView; view: McpAccessValue; connection: McpConnectionView; onDone(view: McpAccessValue): void; onCancel(): void }) {
  const [rotated, setRotated] = useState<McpAccessValue | null>(null);
  const change = useConfirmedChange({ purpose: 'bot.client-secret', targets: [bot.principalId, connection.connectionId] }, async (proof) => {
    setRotated(await requestMcpAccess({ operation: 'rotate', bot: bot.principalId, expectedRevision: view.revision, connectionId: connection.connectionId, stepUp: proof }));
    return null;
  });
  return <FlowDialog id="rotate-secret" done={rotated !== null} onClose={rotated ? () => onDone(rotated) : onCancel}
    title={rotated ? `${connection.label} has a new secret` : `Rotate ${connection.label}’s secret`}
    description={rotated ? undefined : 'The old secret, and every access token it got, stop working at once. Rotating needs your passkey.'}
    footer={rotated ? <Button variant="primary" onClick={() => onDone(rotated)}>Done</Button> : <>
      <Button variant="secondary" onClick={onCancel}>Cancel</Button>
      <Button variant="primary" leadingIcon={glyph(Fingerprint01)} loading={change.busy} disabled={change.busy || !change.ready} onClick={change.confirm}>Rotate with passkey</Button>
    </>}>
    {rotated ? <>
      <FlowSuccess title="Copy the secret now">GitSpace shows it once.</FlowSuccess>
      <InputCopy label="Client id" value={connection.clientId ?? ''} />
      <InputCopy label="Client secret" value={rotated.token ?? ''} />
    </> : change.prompt}
    {!rotated && change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}

/** Revokes one sign-in; no passkey (Q-B8). */
function RevokeSignInFlow({ bot, view, connection, onDone, onCancel }: { bot: PersonView; view: McpAccessValue; connection: McpConnectionView; onDone(view: McpAccessValue): void; onCancel(): void }) {
  const change = useConfirmedChange(null, async () => {
    onDone(await requestMcpAccess({ operation: 'disable', bot: bot.principalId, expectedRevision: view.revision, connectionId: connection.connectionId }));
    return null;
  });
  return <FlowDialog id="revoke-signin" title={`Revoke ${connection.label}?`} onClose={onCancel}
    description={`It stops acting as ${personName(bot)} at once. ${connection.kind === 'client-secret' ? 'Its client id and secret stop working.' : 'The app has to connect again.'}`}
    footer={<>
      <Button variant="secondary" onClick={onCancel}>Cancel</Button>
      <Button variant="primary" loading={change.busy} disabled={change.busy} onClick={change.confirm}>Revoke</Button>
    </>}>
    {change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}
