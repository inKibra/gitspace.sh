// What You › MCP clients does to a client, each change in its dialog: connecting one (an app that signs in needs only the
// address; anything else gets a token, shown once), changing what it may do and where, replacing its token, and revoking
// it. A bot's Sign-ins use the same access fields and the same edit. What someone gives is never more than their own roles
// allow (`SliceCeiling`), and a strong permission, or giving more than before, takes their passkey.
import type { DeviceCapability, DeviceScope } from '@gitspace/protocol/device-grant';
import type { McpAccessView, McpConnectionView } from '@gitspace/protocol/mcp-access';
import { MCP_STEP_UP_CAPABILITIES } from '@gitspace/protocol/mcp-authorization';
import { sliceWidens, type SliceCeiling } from '@gitspace/protocol/mcp-slice';
import { Button, InputCopy, Select, SelectContent, SelectItem, SelectTrigger, Switch } from '@gitspace/ui';
import { Fingerprint01 } from '@untitledui/icons';
import { useState, type ReactNode } from 'react';
import { CLIENT_CAPABILITIES, MCP_GRANT_TTLS, UNCAPPED_GRANT_TTLS, sliceCapabilityRefusals } from '../client-options.js';
import { glyph } from '../glyph.js';
import type { McpAccessActions, McpAccessDraft, McpAccessValue } from '../mcp-access.js';
import type { StepUp } from '../passkeys.js';
import { StepUpPrompt, stepUpErrorMessage, useStepUp } from '../StepUpPrompt.js';
import { dateText } from './page-parts.js';
import { useConfirmedChange } from './team-flows.js';
import { Callout, ChoiceCards, Field, FlowDialog, FlowError, Hint } from './team-kit.js';

function Picked({ label, value, options, placeholder, onChange }: { label: string; value: string; options: ReadonlyArray<{ value: string; label: string }>; placeholder?: string; onChange(value: string): void }) {
  return <div className="flex flex-col gap-1.5"><span className="text-body font-medium text-foreground">{label}</span>
    <Select value={value} onValueChange={(next) => onChange(next ?? '')}><SelectTrigger aria-label={label} className="w-full" placeholder={placeholder} />
      <SelectContent>{options.map((option, index) => <SelectItem key={option.value} value={option.value} index={index}>{option.label}</SelectItem>)}</SelectContent>
    </Select>
  </div>;
}

/** Where a client reaches, what it may do there and until when. With `ceiling` (from a server that sends one): only the
 * projects the person is in, with their role there, the whole team only when their team role allows it, permissions in
 * `refusals` off with the reason, and an end within a year. */
export function ClientPermissions({ projects, projectId, setProjectId, capabilities, setCapabilities, ttl, setTtl, ttls, id, ceiling, refusals }: {
  projects: ReadonlyArray<{ id: string; name: string }>;
  projectId: string;
  setProjectId: (value: string) => void;
  capabilities: DeviceCapability[];
  setCapabilities: (value: DeviceCapability[]) => void;
  ttl: string;
  setTtl: (value: string) => void;
  ttls: ReadonlyArray<{ value: string; label: string }>;
  id: string;
  ceiling: SliceCeiling | null;
  refusals: ReadonlyMap<DeviceCapability, string>;
}) {
  const places = ceiling
    ? [...(ceiling.wholeAccount === null ? [{ value: '', label: 'Whole team' }] : []), ...ceiling.projects.map((project) => ({ value: project.id, label: `${project.name}, as ${project.roleName}` }))]
    : [{ value: '', label: 'Whole team' }, ...projects.map((project) => ({ value: project.id, label: project.name }))];
  return <div data-client-access={id} className="flex flex-col gap-4">
    <div className="flex flex-col gap-1.5">
      <Picked label="Where?" value={projectId} options={places} placeholder={ceiling?.wholeAccount ? 'Choose a project…' : 'Whole team'} onChange={setProjectId} />
      {ceiling ? <Hint>{ceiling.wholeAccount ? `${ceiling.wholeAccount}. ` : ''}{ceiling.holder === undefined ? 'Only projects you’re in. In each, it can do what your role there can, never more.' : `Only projects ${ceiling.holder} is in. In each, it can do what its role there can, never more.`}</Hint> : null}
    </div>
    <div role="group" aria-label="What may it do?" className="flex flex-col gap-1.5"><span className="text-body font-medium text-foreground">What may it do?</span>
      {CLIENT_CAPABILITIES.map((capability) => {
        const refused = refusals.get(capability.id) ?? null;
        return <div key={capability.id} className="flex flex-col">
          <Switch label={capability.label} disabled={refused !== null} checked={refused === null && capabilities.includes(capability.id)} onToggle={() => setCapabilities(capabilities.includes(capability.id) ? capabilities.filter((value) => value !== capability.id) : [...capabilities, capability.id])} />
          <Hint>{refused ?? `${capability.description}${MCP_STEP_UP_CAPABILITIES[capability.id] ? ' Needs your passkey.' : ''}`}</Hint>
        </div>;
      })}
    </div>
    <Picked label="Until when?" value={ttl} options={ttls} onChange={(value) => { if (value) setTtl(value); }} />
  </div>;
}

/** What `projectId` ('' for the whole team) leaves of the chosen permissions, and why the others can't be given. */
function within(ceiling: SliceCeiling | null, projectId: string, capabilities: readonly DeviceCapability[]): { refusals: ReadonlyMap<DeviceCapability, string>; granted: DeviceCapability[] } {
  const refusals = ceiling ? sliceCapabilityRefusals(ceiling, projectId ? [projectId] : ceiling.wholeAccount === null ? null : []) : new Map<DeviceCapability, string>();
  return { refusals, granted: capabilities.filter((capability) => !refusals.has(capability)) };
}

/** Edits one client's access. The vault reissues its grant under the same connection and revokes the old one, so its token
 * or sign-in keeps working. Giving less needs no passkey; giving more (a project or permission it lacks, or a later end)
 * asks for an `mcp-client.slice` step-up naming the new invitation (Q-M4). */
export function McpEditFlow({ connection, ceiling, projects, pending, bot = null, error = null, onSave, onCancel }: {
  connection: McpConnectionView;
  ceiling: SliceCeiling | null;
  projects: ReadonlyArray<{ id: string; name: string }>;
  pending: boolean;
  /** The bot whose sign-in this is: widening its client secret takes a `bot.client-secret` step-up naming it. */
  bot?: string | null;
  /** Why the last save was refused. */
  error?: string | null;
  onSave: (draft: Omit<McpAccessDraft, 'stepUp'>, stepUp: Promise<string | null>) => void;
  onCancel: () => void;
}) {
  const { scope, expiresAt } = connection;
  const [inviteId] = useState(() => crypto.randomUUID());
  const [projectId, setProjectId] = useState(scope?.kind === 'project' ? scope.projectId : scope?.kind === 'projects' ? scope.projectIds[0] ?? '' : '');
  const [capabilities, setCapabilities] = useState<DeviceCapability[]>([...connection.capabilities]);
  const [ttl, setTtl] = useState(expiresAt !== null ? 'keep' : ceiling ? '30d' : 'never');
  const [recovery, setRecovery] = useState<{ stepUp: StepUp; proof: string | null } | null>(null);
  const lifetimes = ceiling ? MCP_GRANT_TTLS : UNCAPPED_GRANT_TTLS;
  const ttls = [...(expiresAt !== null ? [{ value: 'keep', label: `Keep: until ${dateText(expiresAt)}` }] : []), ...lifetimes];
  const { refusals, granted } = within(ceiling, projectId, capabilities);
  const nextScope: DeviceScope = projectId ? { kind: 'project', projectId } : { kind: 'user' };
  const chosenMs = lifetimes.find((option) => option.value === ttl)?.ms ?? null;
  const widens = scope === null || sliceWidens({ scope, capabilities: connection.capabilities, expiresAt },
    { scope: nextScope, capabilities: granted, expiresAt: ttl === 'keep' ? expiresAt : chosenMs === null ? null : Date.now() + chosenMs });
  const confirming = useStepUp(!widens ? null : bot !== null && connection.kind === 'client-secret' ? { purpose: 'bot.client-secret', targets: [bot, inviteId] } : { purpose: 'mcp-client.slice', targets: [inviteId] });
  const challenge = confirming.value;
  const recovered = recovery && recovery.stepUp === challenge ? recovery : null;
  const confirmed = !widens || (challenge !== null && (recovered !== null || challenge.passkeyAvailable));
  const reached = scope?.kind === 'projects' && scope.projectIds.length > 1 ? scope.projectIds.length : 0;
  const save = (): void => {
    // The passkey runs first in the click: Safari runs WebAuthn only inside a gesture.
    const stepUp = widens && challenge ? (recovered ? Promise.resolve(recovered.proof) : challenge.withPasskey()) : Promise.resolve(null);
    // A minute short of the current end: the new grant counts from when the browser signs it, a moment later.
    const ttlMs = ttl === 'keep' && expiresAt !== null ? expiresAt - Date.now() - 60_000 : chosenMs;
    onSave({ label: connection.label, scope: nextScope, capabilities: granted, ttlMs, inviteId }, stepUp);
  };
  const refusal = error ?? confirming.error;
  return <FlowDialog id="mcp-edit" wide title={`Edit ${connection.label}`} description={`Its ${connection.oauth ? 'sign-in' : connection.kind === 'client-secret' ? 'client secret' : 'token'} keeps working. Giving less counts at once.`} onClose={() => { if (!pending) onCancel(); }} footer={<>
    <Button variant="ghost" disabled={pending} onClick={onCancel}>Cancel</Button>
    <Button variant="primary" leadingIcon={widens ? glyph(Fingerprint01) : undefined} loading={pending} disabled={pending || granted.length === 0 || (Boolean(ceiling?.wholeAccount) && !projectId) || !confirmed} onClick={save}>{widens ? 'Give more, with passkey' : 'Save'}</Button>
  </>}>
    {reached ? <Callout title={`It reaches ${reached} projects now.`}><span>Saving here keeps only the one you choose.</span></Callout> : null}
    <ClientPermissions projects={projects} projectId={projectId} setProjectId={setProjectId} capabilities={capabilities} setCapabilities={setCapabilities} ttl={ttl} setTtl={setTtl} ttls={ttls} id="mcp-edit" ceiling={ceiling} refusals={refusals} />
    {granted.length === 0 ? <Hint>Allow at least one thing, or revoke it.</Hint> : null}
    {widens ? <Hint>This gives it more than it has now.</Hint> : null}
    {recovered ? <Hint>Recovery key accepted.</Hint> : null}
    {widens && challenge && !recovered ? <StepUpPrompt stepUp={challenge} recoveryOnly onProof={(proof) => setRecovery({ stepUp: challenge, proof })} /> : null}
    {refusal ? <FlowError>{refusal}</FlowError> : null}
  </FlowDialog>;
}

/** A client's token right after it is made, and never again. */
function TokenShown({ endpoint, token }: { endpoint: string; token: string }) {
  return <>
    <Callout warn title="Copy the token now."><span>It is shown once. When you close this, nobody can see it again.</span></Callout>
    <InputCopy label="Address (Streamable HTTP)" value={endpoint} />
    <InputCopy label="Token" value={token} />
    <InputCopy label="Or the whole configuration" value={JSON.stringify({ mcpServers: { gitspace: { type: 'http', url: endpoint, headers: { Authorization: `Bearer ${token}` } } } }, null, 2)} />
    <Hint>Send the token in the Authorization header, never in the address. Some apps write their configuration differently.</Hint>
  </>;
}

export type McpFlow = { kind: 'connect' } | { kind: 'edit' | 'rotate' | 'revoke'; connection: McpConnectionView };
/** `change`: makes a request and shows the page its answer, saying what it did. */
interface FlowProps { view: McpAccessView; projects: ReadonlyArray<{ id: string; name: string }>; calls: McpAccessActions; change(request: () => Promise<McpAccessValue>, done: string): Promise<McpAccessValue>; onClose(): void }

/** The open dialog. */
export function McpDialog({ flow, ...props }: FlowProps & { flow: McpFlow }): ReactNode {
  switch (flow.kind) {
    case 'connect': return <ConnectDialog {...props} />;
    case 'edit': return <EditDialog connection={flow.connection} {...props} />;
    case 'rotate': return <RotateDialog connection={flow.connection} {...props} />;
    case 'revoke': return <RevokeDialog connection={flow.connection} {...props} />;
  }
}

function ConnectDialog({ view, projects, calls, change, onClose }: FlowProps) {
  const ceiling = view.ceiling ?? null;
  const [how, setHow] = useState('');
  const [step, setStep] = useState(0);
  const [label, setLabel] = useState('');
  const [projectId, setProjectId] = useState(ceiling?.wholeAccount ? ceiling.projects[0]?.id ?? '' : '');
  const [capabilities, setCapabilities] = useState<DeviceCapability[]>(['rpc.read', 'session.prompt']);
  const [ttl, setTtl] = useState(ceiling ? '30d' : 'never');
  const [inviteId, setInviteId] = useState(() => crypto.randomUUID());
  const [token, setToken] = useState<string | null>(null);
  const ttls = ceiling ? MCP_GRANT_TTLS : UNCAPPED_GRANT_TTLS;
  const { refusals, granted } = within(ceiling, projectId, capabilities);
  const strong = granted.some((capability) => MCP_STEP_UP_CAPABILITIES[capability]);
  const name = label.trim();
  const make = useConfirmedChange(step === 1 && how === 'token' && strong ? { purpose: 'mcp-token.create', targets: [inviteId] } : null, async (stepUp) => {
    try {
      const made = await change(() => calls.onMcpCreate(view.revision, { label: name, scope: projectId ? { kind: 'project', projectId } : { kind: 'user' }, capabilities: granted, ttlMs: ttls.find((option) => option.value === ttl)?.ms ?? null, inviteId, stepUp }), `${name} can act as you.`);
      setToken(made.token ?? null);
      setStep(2);
      return null;
    } catch (error) {
      // A refused invitation may be spent: the next attempt makes its own.
      setInviteId(crypto.randomUUID());
      return stepUpErrorMessage(error, 'Could not make the token.');
    }
  });
  if (token !== null) return <FlowDialog id="mcp-connect" wide title={`The token for ${name}`} onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}><TokenShown endpoint={view.endpoint} token={token} /></FlowDialog>;
  if (step === 0) return <FlowDialog id="mcp-connect" title="Connect a client" description="It acts as you, with only what you give it." onClose={onClose} footer={<>
    <Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={how === ''} onClick={() => setStep(1)}>Next</Button>
  </>}>
    <ChoiceCards label="How does it connect?" value={how} onChange={setHow} choices={[
      { id: 'app', title: 'An app that signs in', detail: 'Claude, ChatGPT, Claude Code and most others. You only paste an address.' },
      { id: 'token', title: 'With a token', detail: 'For a script, or an app that asks for a token. You choose what it may do here.' },
    ]} />
  </FlowDialog>;
  if (how === 'app') return <FlowDialog id="mcp-connect" title="Connect an app" onClose={onClose} footer={<><Button variant="ghost" onClick={() => setStep(0)}>Back</Button><Button variant="primary" onClick={onClose}>Done</Button></>}>
    <ol className="flex list-decimal flex-col gap-3 pl-5 text-body text-foreground">
      <li><div className="flex flex-col gap-1.5"><span>Add GitSpace in the app as an MCP server, with this address.</span><InputCopy value={view.endpoint} /></div></li>
      <li>The app opens a GitSpace page in your browser. There you choose what it may do and in which projects.</li>
    </ol>
    <Hint>No token to copy. The app is listed here once you allow it.</Hint>
  </FlowDialog>;
  return <FlowDialog id="mcp-connect" wide title="A client with a token" onClose={onClose} footer={<>
    <Button variant="ghost" disabled={make.busy} onClick={() => setStep(0)}>Back</Button>
    <Button variant="primary" leadingIcon={strong ? glyph(Fingerprint01) : undefined} loading={make.busy} disabled={make.busy || !make.ready || !name || granted.length === 0 || (Boolean(ceiling?.wholeAccount) && !projectId)} onClick={make.confirm}>{strong ? 'Make token with passkey' : 'Make token'}</Button>
  </>}>
    <Field label="Name" placeholder="Studio screen" value={label} onChange={setLabel} />
    <ClientPermissions projects={projects} projectId={projectId} setProjectId={setProjectId} capabilities={capabilities} setCapabilities={setCapabilities} ttl={ttl} setTtl={setTtl} ttls={ttls} id="mcp-client" ceiling={ceiling} refusals={refusals} />
    {strong ? <Hint>One of these permissions is powerful, so you confirm with your passkey.</Hint> : null}
    {make.prompt}
    {make.error ? <FlowError>{make.error}</FlowError> : null}
  </FlowDialog>;
}

function EditDialog({ connection, view, projects, calls, change, onClose }: FlowProps & { connection: McpConnectionView }) {
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (draft: Omit<McpAccessDraft, 'stepUp'>, proof: Promise<string | null>): Promise<void> => {
    setPending(true);
    setError(null);
    try {
      const stepUp = await proof;
      await change(() => calls.onMcpRegrant(view.revision, connection.connectionId, { ...draft, stepUp }), `What ${connection.label} can do is saved.`);
      onClose();
    } catch (failure) {
      setError(stepUpErrorMessage(failure, 'Could not change what it can do.'));
      // A refused invitation or confirmation may be spent: the next attempt makes its own.
      setAttempt((now) => now + 1);
    } finally { setPending(false); }
  };
  return <McpEditFlow key={attempt} connection={connection} ceiling={view.ceiling ?? null} projects={projects} pending={pending} error={error} onCancel={onClose} onSave={(draft, proof) => void save(draft, proof)} />;
}

function RotateDialog({ connection, view, calls, change, onClose }: FlowProps & { connection: McpConnectionView }) {
  const [token, setToken] = useState<string | null>(null);
  const replace = useConfirmedChange(null, async () => {
    try {
      const made = await change(() => calls.onMcpRotate(view.revision, connection.connectionId), `${connection.label} has a new token.`);
      setToken(made.token ?? null);
      return null;
    } catch (error) { return stepUpErrorMessage(error, 'Could not replace the token.'); }
  });
  if (token !== null) return <FlowDialog id="mcp-rotate" wide title={`The new token for ${connection.label}`} onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}><TokenShown endpoint={view.endpoint} token={token} /></FlowDialog>;
  return <FlowDialog id="mcp-rotate" title={`Replace the token of ${connection.label}?`} onClose={onClose} footer={<>
    <Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={replace.busy} disabled={replace.busy} onClick={replace.confirm}>Replace token</Button>
  </>}>
    <p className="text-body text-foreground">The token it has now stops at once. Put the new one in wherever it is used. Your other clients aren’t affected.</p>
    {replace.error ? <FlowError>{replace.error}</FlowError> : null}
  </FlowDialog>;
}

function RevokeDialog({ connection, view, calls, change, onClose }: FlowProps & { connection: McpConnectionView }) {
  const revoke = useConfirmedChange(null, async () => {
    try {
      await change(() => calls.onMcpDisable(view.revision, connection.connectionId), `${connection.label} is revoked.`);
      onClose();
      return null;
    } catch (error) { return stepUpErrorMessage(error, 'Could not revoke it.'); }
  });
  return <FlowDialog id="mcp-revoke" title={`Revoke ${connection.label}?`} onClose={onClose} footer={<>
    <Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={revoke.busy} disabled={revoke.busy} onClick={revoke.confirm}>Revoke</Button>
  </>}>
    <p className="text-body text-foreground">It stops acting as you at once. {connection.oauth ? 'To use it again, connect it again from the app.' : 'Its token stops working, and can’t come back.'} Your other clients aren’t affected.</p>
    {revoke.error ? <FlowError>{revoke.error}</FlowError> : null}
  </FlowDialog>;
}
