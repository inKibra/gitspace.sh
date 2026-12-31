import { useEffect, useState, type ReactNode } from 'react';
import { Badge, Button, InputField, InputGroup } from '@gitspace/ui';
import { Fingerprint01 } from '@untitledui/icons';
import { STEP_UP_HEADER } from '@gitspace/protocol/device-grant';
import {
  MCP_OAUTH_CONSENT_API, MCP_STEP_UP_CAPABILITIES, mcpOAuthConsentDecisionResultSchema, mcpOAuthConsentViewResultSchema,
  type McpOAuthConsentDecision, type McpOAuthConsentView,
} from '@gitspace/protocol/mcp-authorization';
import type { z } from 'zod';
import { CLIENT_CAPABILITIES, MCP_GRANT_TTLS, UNCAPPED_GRANT_TTLS } from './client-options.js';
import { createDeviceSignedFetch, DeviceRejectedError, loadDevice, prepareClientInvite } from './device.js';
import { glyph } from './glyph.js';
import { chosenAccess, joined, McpWayEditor, McpWhereEditor, Pick, scopeFor, startChoice, suitedWay, useMcpPlugins, whereRefusals, type McpChoice, type McpWhere } from './McpWayEditor.js';
import type { StepUp } from './passkeys.js';
import { Row } from './settings/team-kit.js';
import { StepUpPrompt, stepUpErrorMessage, useStepUp } from './StepUpPrompt.js';

const signedFetch = createDeviceSignedFetch(loadDevice, code => { throw new DeviceRejectedError(code); });

/** A refusal from the consent API, with the account's error code (`STEP_UP_*` when the step-up was refused). */
class ConsentError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ConsentError';
  }
}

/** Posts to the consent API (`MCP_OAUTH_CONSENT_API`), signed by this browser, with `headers` (the step-up, when one is
 * due), and reads its value or the error it gave. */
async function consentRequest<T>(operation: 'view' | 'decide', body: object, schema: z.ZodType<{ status: 'ok'; value: T } | { status: 'error'; error: { code: string; message: string } }>, headers: Readonly<Record<string, string>> = {}): Promise<T> {
  const response = await signedFetch(`${MCP_OAUTH_CONSENT_API}/${operation}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const answer = schema.safeParse(await response.json().catch(() => null));
  if (!answer.success) throw new Error(`GitSpace could not read this request (HTTP ${response.status}).`);
  if (answer.data.status === 'error') throw new ConsentError(answer.data.error.code, answer.data.error.message);
  return answer.data.value;
}

/** The account's projects as the page lists and creates them. */
export interface OAuthConsentProjects {
  list(): Promise<ReadonlyArray<{ id: string; name: string }>>;
  create(name: string): Promise<{ id: string; name: string }>;
}

/** A lifetime (`MCP_GRANT_TTLS`, `UNCAPPED_GRANT_TTLS`) at the end of the sentence the person agrees to. */
const FOR_HOW_LONG: Readonly<Record<string, string>> = { '1d': 'for a day', '7d': 'for 7 days', '30d': 'for 30 days', '90d': 'for 90 days', '1y': 'for a year', never: 'until you revoke it' };

/** Who asks, and where the answer goes: the app's host as its metadata document confirms it, or that nothing does. */
function Asking({ view }: { view: McpOAuthConsentView }) {
  const { client, redirectHost, loopback } = view;
  return <div className="flex flex-col gap-1 text-caption text-muted-foreground [overflow-wrap:anywhere] [text-wrap:pretty]">
    {client.registration === 'metadata-document'
      ? <p>Confirmed: this request comes from <strong className="font-semibold text-foreground" data-oauth-client-host>{client.host}</strong>.</p>
      : <p data-oauth-unverified><Badge size="compact" color="amber">Unverified</Badge> Nothing confirms its name{client.host ? `, or that it belongs to ${client.host}` : ''}.</p>}
    <p>Your answer, and the access you allow, go to <strong className="font-semibold text-foreground" data-oauth-redirect-host>{redirectHost}</strong>.</p>
    {loopback ? <p role="note" className="text-foreground">That address is this computer, where any program could receive this access. Continue only if you just started this yourself.</p> : null}
  </div>;
}

/**
 * The OAuth consent page (`/oauth/consent?request=<id>`) on a signed-in GitSpace browser. Its header says who asks (the
 * app's name, logo and host from its metadata document, or marked unverified when it registered itself) and the host its
 * answer goes to. Its middle chooses how the app works with GitSpace (`McpWayEditor`): through the person's personal
 * agent, or straight to the tools; the permissions that take a passkey, those the app asked for switched on; for an Owner
 * or Admin who manages bots, "Connect as": you, or one of those bots, whose roles then bound what the app may get; the
 * whole team, or one or more projects, including a new one made here (as you only); and the lifetime. Its footer says the
 * choice in a sentence. Connect signs a client invitation with this browser's key for exactly that choice, naming the bot
 * when it connects as one. Powerful permissions (`MCP_STEP_UP_CAPABILITIES`) take an `mcp-oauth.grant` step-up,
 * prefetched while they are on so Connect runs the passkey straight away; with no passkey enrolled, the recovery key
 * answers it.
 */
export function OAuthConsentPage({ requestId, projects }: { requestId: string; projects: OAuthConsentProjects }) {
  const [view, setView] = useState<McpOAuthConsentView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [ownProjects, setOwnProjects] = useState<ReadonlyArray<{ id: string; name: string }> | null>(null);
  const [choice, setChoice] = useState<McpChoice>(() => startChoice('agent'));
  const [where, setWhere] = useState<McpWhere>({ everywhere: true, projects: new Set(), until: '30d' });
  const [newProject, setNewProject] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [leavingFor, setLeavingFor] = useState<string | null>(null);
  // The bot the app connects as; null connects it as you.
  const [actAs, setActAs] = useState<string | null>(null);
  // A recovery-key proof answers the one challenge it signed: a renewed challenge needs a new one.
  const [recovery, setRecovery] = useState<{ stepUp: StepUp; proof: string | null } | null>(null);
  const ownPlugins = useMcpPlugins(view !== null);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const device = await loadDevice();
        if (!device) throw new Error('This browser is not signed in to GitSpace.');
        const loaded = await consentRequest('view', { userId: device.userId, requestId }, mcpOAuthConsentViewResultSchema);
        if (!live) return;
        setView(loaded);
        setChoice(startChoice(suitedWay(loaded.client.name), loaded.requestedCapabilities));
        // A ceiling lists the projects this person may grant; a server that predates it leaves the account's list.
        if (loaded.ceiling) {
          const everywhere = loaded.ceiling.wholeAccount === null;
          setWhere(now => ({ ...now, everywhere }));
        } else {
          projects.list().then(listed => { if (live) setOwnProjects(listed); }, () => { if (live) setOwnProjects([]); });
        }
      } catch (failure) {
        if (live) setLoadError(failure instanceof Error ? failure.message : 'GitSpace could not load this request.');
      }
    })();
    return () => { live = false; };
  }, [requestId]);
  const bots = view?.bots ?? [];
  const bot = bots.find(entry => entry.principalId === actAs) ?? null;
  const ceiling = bot?.ceiling ?? view?.ceiling ?? null;
  function connectAs(principalId: string) {
    const next = bots.find(entry => entry.principalId === principalId) ?? null;
    const bound = next?.ceiling ?? view?.ceiling ?? null;
    setActAs(next?.principalId ?? null);
    setNewProject('');
    setWhere(now => ({ ...now, everywhere: bound === null || bound.wholeAccount === null, projects: new Set() }));
  }
  // What the person's roles refuse is shown off with the reason and never granted.
  const refusals = whereRefusals(ceiling, where);
  const plugins = bot === null ? ownPlugins : null;
  const { way, granted, ready } = chosenAccess(choice, refusals, plugins);
  const ttls = ceiling ? MCP_GRANT_TTLS : UNCAPPED_GRANT_TTLS;
  // Only Owners and Admins make projects; their ceiling allows the whole account. A bot joins projects through a Lead.
  const canCreate = bot === null && (ceiling === null || ceiling.wholeAccount === null);
  const powerful = CLIENT_CAPABILITIES.filter(({ id }) => granted.includes(id) && MCP_STEP_UP_CAPABILITIES[id]);
  const confirming = useStepUp(view && powerful.length ? { purpose: 'mcp-oauth.grant', targets: [requestId] } : null);
  const challenge = confirming.value;
  const recovered = recovery && recovery.stepUp === challenge ? recovery : null;
  const name = canCreate && !where.everywhere ? newProject.trim() : '';
  const placed = where.everywhere || where.projects.size > 0 || name !== '';
  const canAllow = view !== null && ready && placed && (!powerful.length || (challenge !== null && (recovered !== null || challenge.passkeyAvailable)));

  async function decide(allow: boolean) {
    if (!view || busy) return;
    // The passkey runs first in the click: Safari runs WebAuthn only inside a gesture.
    const proof = allow && powerful.length && challenge ? (recovered ? Promise.resolve(recovered.proof) : challenge.withPasskey()) : Promise.resolve(null);
    setBusy(true);
    setError(null);
    try {
      const device = await loadDevice();
      if (!device) throw new Error('This browser is not signed in to GitSpace.');
      let decision: McpOAuthConsentDecision = { userId: device.userId, requestId, decision: 'deny' };
      const header = await proof;
      if (allow) {
        const projectIds = [...where.projects];
        if (name !== '') {
          const created = await projects.create(name);
          projectIds.push(created.id);
          setOwnProjects(current => [...(current ?? []), created]);
          // Who makes a project leads it: a second try, after a refusal, finds it among theirs.
          setView(now => now?.ceiling ? { ...now, ceiling: { ...now.ceiling, projects: [...now.ceiling.projects, { ...created, roleName: 'Lead' }] } } : now);
          setWhere(now => ({ ...now, projects: new Set(projectIds) }));
          setNewProject('');
        }
        const invite = await prepareClientInvite(device, { label: view.client.name, scope: scopeFor(where.everywhere, projectIds), capabilities: granted, ttlMs: ttls.find(option => option.value === where.until)?.ms ?? null }, undefined, bot?.principalId ?? null);
        decision = { userId: device.userId, requestId, decision: 'allow', invite, way, ...(bot ? { principalId: bot.principalId } : {}) };
      }
      const { redirectUrl } = await consentRequest('decide', decision, mcpOAuthConsentDecisionResultSchema, header ? { [STEP_UP_HEADER]: header } : {});
      setLeavingFor(new URL(redirectUrl).host);
      window.location.assign(redirectUrl);
    } catch (failure) {
      setError(stepUpErrorMessage(failure, 'GitSpace could not answer this request.'));
      if (allow && powerful.length) { setRecovery(null); confirming.renew(); }
    } finally {
      setBusy(false);
    }
  }

  /** The whole choice as one sentence, which is what the person agrees to. */
  function summary(app: string): string {
    const names = [...(ceiling?.projects ?? ownProjects ?? []).filter(({ id }) => where.projects.has(id)).map(entry => entry.name), ...(name ? [name] : [])];
    const place = where.everywhere ? 'the whole team' : joined(names) || 'no project yet';
    const through = way.kind === 'tools' ? '' : bot ? `, through ${bot.name}’s personal agent` : ', through your personal agent';
    const strong = powerful.length ? ` It also gets: ${powerful.map(({ label }) => label).join(', ')}.` : '';
    return `${app} may look${granted.includes('rpc.write') ? ' and make changes' : ''} in ${place}${bot && !through ? ` as ${bot.name}` : ''}${through}, ${FOR_HOW_LONG[where.until] ?? ''}.${strong}`;
  }

  // Before the request is read, when it can't be, and once it is answered, the card holds one line.
  const line: ReactNode = loadError ? <p role="alert" className="text-body text-destructive [overflow-wrap:anywhere]">{loadError}</p>
    : view === null ? <p role="status" className="text-body text-muted-foreground">Loading the request…</p>
    : leavingFor ? <p role="status" className="text-body text-foreground">Returning to <strong className="font-semibold">{leavingFor}</strong>…</p> : null;
  if (view === null || line) return <div className="flex h-dvh flex-col items-center justify-center bg-background p-3 text-foreground antialiased sm:p-6">
    <main className="flex w-full max-w-2xl flex-col gap-3 rounded-2xl border border-border bg-card px-4 py-5 sm:px-7 sm:py-6"><h1 className="text-[22px] font-semibold leading-tight">Connect an app to GitSpace</h1>{line}</main>
  </div>;
  const byPasskey = powerful.length > 0 && !recovered && challenge?.passkeyAvailable !== false;
  const app = view.client.name;
  // The middle scrolls. In a window too low for that (a phone on its side, or with its keyboard up) the page does.
  return <div className="flex h-dvh flex-col items-center overflow-y-auto overscroll-contain bg-background p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] text-foreground antialiased sm:p-6">
    <main className="my-auto flex max-h-full min-h-[28rem] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-card">
      <header className="flex shrink-0 items-start gap-4 border-b border-border px-4 py-4 sm:px-7 sm:py-5" aria-label="Who is asking">
        {view.client.logoUri ? <img src={view.client.logoUri} alt="" referrerPolicy="no-referrer" className="size-12 shrink-0 rounded-xl object-contain" />
          : <span aria-hidden className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-foreground text-[18px] font-semibold text-background">{app.slice(0, 1).toUpperCase()}</span>}
        <div className="flex min-w-0 flex-col gap-1.5">
          <h1 className="text-[22px] font-semibold leading-tight [overflow-wrap:anywhere]">Connect <span data-oauth-client-name>{app}</span> to GitSpace{bot ? ` as ${bot.name}` : ''}?</h1>
          <Asking view={view} />
        </div>
      </header>
      <div className="flex min-h-0 flex-col gap-7 overflow-y-auto overscroll-contain px-4 py-5 sm:px-7 sm:py-6" inert={busy}>
        <McpWayEditor app={app} suited={suitedWay(app)} bot={bot?.name ?? null} choice={choice} change={next => setChoice(now => ({ ...now, ...next }))} refusals={refusals} plugins={plugins} />
        <McpWhereEditor where={where} change={next => setWhere(now => ({ ...now, ...next }))} projects={ownProjects} ceiling={ceiling} lifetimes={ttls}
          none={canCreate ? 'No projects yet: name a new one below.' : bot ? `${bot.name} is in no project yet: a project’s Lead adds it.` : 'You’re in no project yet: ask a Lead to add you to one.'}
          actor={bots.length ? <Row title="Connect as" description={bot ? `It has ${bot.name}’s roles and never more. The audit log names ${bot.name} and its sponsor.` : 'You, or a bot you manage.'}>
            <Pick label="Connect as" value={actAs ?? 'you'} options={[{ id: 'you', label: 'You' }, ...bots.map(entry => ({ id: entry.principalId, label: `${entry.name} (bot)` }))]} onPick={connectAs} className="w-48" />
          </Row> : null}
          more={canCreate ? <InputGroup className="w-full"><InputField index={0} label="New project for this app (optional)" value={newProject} onChange={setNewProject} placeholder="Project name" maxLength={80} disabled={busy} /></InputGroup> : null} />
        {powerful.length ? <section aria-label="Confirm" className="flex flex-col gap-3">
          <p className="text-body text-foreground [text-wrap:pretty]">{challenge?.passkeyAvailable === false ? 'What you chose needs a confirmation. This account has no passkey yet, so confirm with your recovery key.' : 'What you chose needs your passkey: Connect asks for it.'}</p>
          {confirming.error ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{confirming.error}</p> : null}
          {recovered ? <p role="status" className="text-caption text-foreground">Recovery key accepted. Connect to finish.</p> : null}
          {challenge && !recovered ? <StepUpPrompt stepUp={challenge} recoveryOnly onProof={proof => setRecovery({ stepUp: challenge, proof })} /> : null}
        </section> : null}
        <p className="text-caption text-muted-foreground">You can change or end this any time in {bot ? `${bot.name}’s sign-ins, under Settings › People & roles` : 'Settings › MCP clients'}.</p>
      </div>
      <footer className="flex shrink-0 flex-wrap items-center gap-3 border-t border-border px-4 py-3 sm:px-7 sm:py-4" data-oauth-decision>
        <div className="flex min-w-0 grow basis-60 flex-col gap-1">
          <p className="text-caption text-foreground [overflow-wrap:anywhere] [text-wrap:pretty]" aria-live="polite">{summary(app)}</p>
          {error ? <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
        </div>
        <div className="flex gap-2 max-sm:w-full">
          <Button type="button" variant="ghost" className="max-sm:h-11 max-sm:grow" disabled={busy} onClick={() => { void decide(false); }}>Don’t connect</Button>
          <Button type="button" variant="primary" className="whitespace-nowrap max-sm:h-11 max-sm:grow" leadingIcon={byPasskey ? glyph(Fingerprint01) : undefined} disabled={busy || !canAllow} loading={busy} onClick={() => { void decide(true); }}>{byPasskey ? 'Connect with passkey' : 'Connect'}</Button>
        </div>
      </footer>
    </main>
  </div>;
}
