// First-run setup's Inference step, on the team's default profile: connect something for the team, or use GitSpace's own
// models, see what agents may use, and choose the main model. Setup goes on once that model runs.
import { GITSPACE_PROVIDER } from '@gitspace/protocol/credits';
import { Button, ThinkingIndicator } from '@gitspace/ui';
import { useEffect, useState } from 'react';
import { GITSPACE_DEFAULT_ROLES } from '../GitSpaceCredits.js';
import { useInference } from '../InferenceContext.js';
import { rpcClient } from '../rpc-client.js';
import { useChangeLine } from './frame.js';
import { useAutomations } from './inference-accounts.js';
import { useDesk, type Desk, type OpenProfile } from './inference-desk.js';
import { InferenceDialogs } from './inference-flows.js';
import { ModelSelect } from './inference-kit.js';
import { all, allowedModels, allowing, listedProviders, paysText, roleOf, runsOn, withRoleModel } from '@gitspace/protocol/inference-model';
import { AllowedModels, ConnectionRows, useTeamConnections, type InferenceFlow } from './inference-parts.js';
import { FlowError, Hint, refusalOf, Row, Rows, Section } from './team-kit.js';

/** What setup waits for on its Inference step. */
export type InferenceGate = 'loading' | 'connect' | 'choose-main' | 'ready';
const WAITS: Readonly<Record<Exclude<InferenceGate, 'ready'>, string>> = {
  loading: 'Loading the team’s models and connections…', connect: 'Connect a provider to go on.', 'choose-main': 'Choose a main model that is connected to go on.',
};
/** The providers setup offers first. */
const FIRST = ['claude-subscription', 'chatgpt-subscription', 'anthropic', 'openai', 'google'];

/** What the team's default profile still needs before agents can run. */
function inferenceGate(open: OpenProfile | null): InferenceGate {
  if (open === null) return 'loading';
  if (!open.read.accounts.some(({ disabled }) => !disabled)) return 'connect';
  return roleOf(open.profile, 'default').model !== null && runsOn(open.profile, open.on) !== null ? 'ready' : 'choose-main';
}

function Setup({ desk, open, onFlow }: { desk: Desk; open: OpenProfile; onFlow(flow: InferenceFlow): void }) {
  const { profile, read, stored } = open, { catalog } = profile, connections = useTeamConnections(desk, open), automations = useAutomations(desk.usedIn(stored.id));
  const has = new Set(listedProviders(profile).map(({ provider }) => provider.id)), connected = (id: string) => read.accounts.some((account) => account.provider === id);
  const offered = FIRST.filter((id) => !has.has(id) && !connected(id) && catalog.providers.some((entry) => entry.id === id)).map((id) => catalog.provider(id));
  const credits = catalog.providers.find(({ id }) => id === GITSPACE_PROVIDER), main = roleOf(profile, 'default').model;
  const [busy, setBusy] = useState(false);
  const runOnCredits = async () => {
    setBusy(true);
    try {
      const turned = await rpcClient.providers.credits.enable({ profileId: stored.id });
      if (turned.status === 'error') throw turned.error;
      await desk.inference.refresh();
      await desk.save(stored.id, 'Agents run on GitSpace’s models.', all(allowing(catalog.providers, GITSPACE_PROVIDER, 'all'), ...Object.entries(GITSPACE_DEFAULT_ROLES).map(([role, model]) => withRoleModel(role, model))));
    } catch (cause) { desk.failed(refusalOf(cause, 'Turn on GitSpace credits')); }
    await desk.reads.refresh(stored.id);
    setBusy(false);
  };
  return <>
    {credits && !connected(GITSPACE_PROVIDER) ? <Rows label="GitSpace’s models"><Row title="Use GitSpace’s models" description="Nothing to connect. The team pays from its GitSpace credits: the free ones first, then its balance."><Button variant="primary" loading={busy} disabled={busy} onClick={() => void runOnCredits()}>Use GitSpace’s models</Button></Row></Rows> : null}
    <Section title="Connections" description={paysText(profile)}>
      {has.size || read.accounts.length ? <ConnectionRows desk={desk} open={open} connections={connections} automations={[]} /> : null}
      <Rows label="Providers to connect">{[
        ...offered.map((provider) => <Row key={provider.id} title={provider.name} description={provider.connect.signIn ? 'Somebody signs in to it for the team.' : 'With an API key of the team’s.'}><Button variant="tertiary" size="compact" aria-label={`Connect ${provider.name} for the team…`} onClick={() => connections.connect(provider.id)}>Connect…</Button></Row>),
        <Row key="more" title="Another provider" description="Or a model server of your own."><Button variant="tertiary" size="compact" onClick={() => onFlow({ kind: 'allow', profileId: stored.id })}>Add a provider…</Button></Row>,
      ]}</Rows>
    </Section>
    {has.size ? <Section title="Allowed models" description="What agents may use. You can change it later."><AllowedModels desk={desk} open={open} ready={automations.ready} onFlow={onFlow} /></Section> : null}
    {has.size ? <Section title="Main model" description="For every conversation, unless it asks for another role."><div className="w-80 max-w-full"><ModelSelect label="Main model" value={main ?? ''} models={allowedModels(profile)} catalog={catalog} none="Choose a model…" can={open.on}
      onChange={(model) => void desk.save(stored.id, `Main uses ${catalog.full(model)}.`, withRoleModel('default', model))} /></div></Section> : null}
    {connections.dialogs}
  </>;
}

/** `onGate`: told what the step still needs, each time that changes. */
export function InferenceSetup({ onGate }: { onGate(gate: InferenceGate): void }) {
  const inference = useInference(), id = inference?.state?.defaultProfileId ?? null;
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  const desk = useDesk({ projects: [], said, failed, wanted: id === null ? [] : [id] });
  const [flow, setFlow] = useState<InferenceFlow | null>(null);
  const open = desk && id !== null ? desk.open(id) : null, gate = inferenceGate(open), error = inference?.error ?? desk?.reads.error ?? null;
  useEffect(() => onGate(gate), [gate]);
  return <>
    {desk && open ? <Setup desk={desk} open={open} onFlow={setFlow} /> : null}
    {error ? <div className="flex flex-wrap items-center gap-2"><FlowError>{error}</FlowError><Button variant="ghost" size="compact" onClick={() => { void inference?.refresh(); if (id !== null) void desk?.reads.refresh(id); }}>Try again</Button></div>
      : gate === 'ready' ? null : <span role="status" aria-label="Inference setup status" className="flex items-center gap-2">{gate === 'loading' ? <ThinkingIndicator aria-hidden /> : null}<Hint>{WAITS[gate]}</Hint></span>}
    {line}
    {desk ? <InferenceDialogs desk={desk} flow={flow} own={false} onFlow={setFlow} onOpen={() => undefined} /> : null}
  </>;
}
