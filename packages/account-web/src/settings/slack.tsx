// The team's Slack app on Settings › Plugins (TEAMS-DESIGN §7, step 13): an Owner or Admin opens Slack's Create app
// page with GitSpace's manifest filled in, pastes back the client ID, client secret and signing secret, and installs it;
// Slack's callback lands back here with `?slack=installed` (or `error` and a `message`). Once installed, channels the bot
// is in are added with the projects and kinds of posts they receive. An app made from an older manifest is updated
// here: what its install lacks, the new manifest to paste into the app's settings in Slack, and Reinstall.
import { Button, InputField, InputGroup } from '@gitspace/ui';
import { LinkExternal01, Plus } from '@untitledui/icons';
import { useEffect, useState } from 'react';
import { SLACK_POST_KINDS, SLACK_POST_LABEL, SlackChannelNameSchema, SlackCredentialsSchema, type SlackChannelView, type SlackPostKind, type SlackState } from '@gitspace/protocol/slack';
import { glyph } from '../glyph.js';
import { rpcClient } from '../rpc-client.js';
import { useConfirmedChange } from './team-flows.js';
import { Act, ChipPicker, Facts, Field, FlowDialog, FlowError, FlowSuccess, Hint, Note, Pill, Row, Rows, Section, refusalOf } from './team-kit.js';

const STEPS = ['Open in Slack', 'Paste credentials', 'Install', 'Done'] as const;

export interface SlackProject { id: string; name: string }

/** What Slack's callback said, read once from the address and then dropped from it. */
function callbackOutcome(): { installed: boolean; error: string | null } | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const outcome = params.get('slack');
  if (outcome !== 'installed' && outcome !== 'error') return null;
  const message = params.get('message');
  params.delete('slack');
  params.delete('message');
  const query = params.toString();
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
  return { installed: outcome === 'installed', error: outcome === 'error' ? message ?? 'Slack did not finish the install.' : null };
}

/** The team's Slack app and its channels. `refusal` says why the viewer may not change them, or null. */
export function SlackAppSettings({ refusal, projects }: { refusal: string | null; projects: readonly SlackProject[] }) {
  const [state, setState] = useState<SlackState | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [returned] = useState(callbackOutcome);
  const [setup, setSetup] = useState<'open' | 'done' | null>(returned?.installed ? 'done' : null);
  const [adding, setAdding] = useState<SlackChannelView | 'new' | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [copied, setCopied] = useState(false);
  const reinstall = useConfirmedChange(null, async () => {
    const result = await rpcClient.slack.install({});
    if (result.status === 'error') return refusalOf(result.error, 'Reinstall the Slack app');
    window.location.assign(result.value.url);
    return null;
  });
  const load = () => rpcClient.slack.get({}).then((result) => {
    if (result.status === 'error') setProblem(refusalOf(result.error, 'Read the Slack app'));
    else { setProblem(null); setState(result.value); }
  });
  useEffect(() => { void load(); }, []);
  const installation = state?.app?.installation ?? null;
  const projectName = (id: string) => projects.find((project) => project.id === id)?.name ?? 'A project you cannot see';
  const update = installation?.update ?? null;
  const status = state === null ? 'Loading…'
    : installation ? `Installed in ${installation.teamName} by ${installation.installedBy} · ${new Date(installation.installedAt).toLocaleDateString()}${update ? '' : ' · answers mentions and direct messages'}`
      : state.app ? `Credentials saved by ${state.app.credentialsBy}; not installed yet`
        : 'Not set up. An Owner or Admin creates the app in Slack from GitSpace’s manifest, then installs it.';
  return <Section title="Slack app" scope="Team" readOnly={refusal}
    description="One Slack bot for the team. It posts phase moves, merged pull requests and failed automation runs to the channels it is added to, in sentences GitSpace writes; it never posts what an agent wrote. Mentioned in a channel or group DM, it answers the person alone; sent a direct message, it answers there. It answers with what that person can see in GitSpace and changes nothing itself.">
    {returned?.error ? <FlowError>{returned.error}</FlowError> : null}
    {problem ? <FlowError>{problem}</FlowError> : null}
    <Rows label="Slack app">
      <Row index={0} title={<span className="flex flex-wrap items-center gap-2">GitSpace for Slack<Pill tone={installation ? 'blue' : 'gray'}>{installation ? 'Installed' : state?.app ? 'Not installed' : 'Not set up'}</Pill></span>} description={status}>
        {installation
          ? <Act reason={refusal} variant="secondary" size="compact" onClick={() => setDisconnecting(true)}>Disconnect</Act>
          : <Act reason={refusal} variant="primary" size="compact" disabled={state === null} onClick={() => setSetup('open')}>{state?.app ? 'Install' : 'Set up'}</Act>}
      </Row>
    </Rows>
    {update && state ? <div className="flex flex-col gap-2 pt-2" data-slack-update="">
      <Rows label="Slack app update">
        <Row index={0} title={<span className="flex flex-wrap items-center gap-2">Update the app<Pill tone="amber">Needs reinstall</Pill></span>}
          description={`This install lacks ${update.scopes.join(', ')}. Until it is updated, @GitSpace answers mentions only, in fixed sentences, without reading Slack messages, and does not answer direct messages.`}>
          <Act reason={refusal} variant="secondary" size="compact" onClick={() => void navigator.clipboard.writeText(state.manifest).then(() => setCopied(true))}>{copied ? 'Copied' : 'Copy manifest'}</Act>
          <Act reason={refusal} variant="primary" size="compact" loading={reinstall.busy} disabled={reinstall.busy} onClick={reinstall.confirm}>Reinstall</Act>
        </Row>
      </Rows>
      <Facts title="What the new manifest changes" items={[
        `Adds the scopes ${update.scopes.join(', ')}: reading the conversation @GitSpace is asked in, and seeing group DMs`,
        `Subscribes to ${update.events.join(', ')}: direct messages to @GitSpace, and group DM messages that mention it`,
        'Turns on the Messages tab in App Home, so people can message @GitSpace',
        'Sends button clicks to this account (Interactivity)',
      ]} />
      <Hint>In Slack, open the app’s settings › App Manifest, replace it with the copied manifest and save. Then press Reinstall here and allow the new scopes; channels, links and people stay as they are.</Hint>
      {reinstall.error ? <FlowError>{reinstall.error}</FlowError> : null}
      <details><summary className="cursor-pointer text-caption text-muted-foreground">Show the manifest</summary><pre className="mt-1 max-h-64 overflow-auto rounded-lg bg-muted p-2 text-[11px]" data-slack-manifest-json="">{state.manifest}</pre></details>
    </div> : null}
    {installation ? <>
      <div className="flex flex-wrap items-end justify-between gap-3 pt-2">
        <Note>Channels receive the kinds of posts picked for their projects. Run <code>/invite @GitSpace</code> in a channel before adding it.</Note>
        <Act reason={refusal} variant="secondary" size="compact" leadingIcon={glyph(Plus)} onClick={() => setAdding('new')}>Add channel</Act>
      </div>
      <Rows label="Slack channels">{state?.channels.length ? state.channels.map((channel, index) => <Row key={channel.channelId} index={index}
        title={<span data-slack-channel={channel.name}>#{channel.name}</span>}
        description={`${channel.projectIds.map(projectName).join(', ')} · added by ${channel.addedBy}`}
        extra={<span className="mt-1 flex flex-wrap gap-1">{channel.kinds.map((kind) => <Pill key={kind}>{SLACK_POST_LABEL[kind]}</Pill>)}</span>}>
        <Act reason={refusal} variant="ghost" size="compact" onClick={() => setAdding(channel)}>Edit</Act>
        <Act reason={refusal} variant="ghost" size="compact" onClick={() => void rpcClient.slack.channels.remove({ channelId: channel.channelId }).then((result) => {
          if (result.status === 'error') setProblem(refusalOf(result.error, 'Remove the channel'));
          else setState(result.value);
        })}>Remove</Act>
      </Row>) : <Row title="No channels yet" description="Add a channel to start posting to it." />}</Rows>
    </> : null}
    {setup && state ? <SlackSetupFlow state={state} done={setup === 'done'} onChanged={setState} onClose={() => setSetup(null)} /> : null}
    {adding ? <SlackChannelFlow channel={adding === 'new' ? null : adding} projects={projects} onChanged={setState} onClose={() => setAdding(null)} /> : null}
    {disconnecting && installation ? <SlackDisconnectFlow teamName={installation.teamName} onChanged={setState} onClose={() => setDisconnecting(false)} /> : null}
  </Section>;
}

/** Open in Slack → Paste credentials → Install, and Done when Slack's callback brought the browser back. */
function SlackSetupFlow({ state, done, onChanged, onClose }: { state: SlackState; done: boolean; onChanged(state: SlackState): void; onClose(): void }) {
  const [step, setStep] = useState(state.app ? 2 : 0);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [signingSecret, setSigningSecret] = useState('');
  const save = useConfirmedChange(null, async () => {
    const credentials = SlackCredentialsSchema.safeParse({ clientId, clientSecret, signingSecret });
    if (!credentials.success) return credentials.error.issues[0]?.message ?? 'Check the three values.';
    const result = await rpcClient.slack.credentials.set(credentials.data);
    if (result.status === 'error') return refusalOf(result.error, 'Save the credentials');
    onChanged(result.value);
    setStep(2);
    return null;
  });
  const install = useConfirmedChange(null, async () => {
    const result = await rpcClient.slack.install({});
    if (result.status === 'error') return refusalOf(result.error, 'Install the Slack app');
    window.location.assign(result.value.url);
    return null;
  });
  const installation = state.app?.installation ?? null;
  const footer = done ? <Button variant="primary" onClick={onClose}>Done</Button>
    : step === 0 ? <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="primary" onClick={() => setStep(1)}>I created the app</Button></>
      : step === 1 ? <><Button variant="secondary" onClick={() => setStep(0)}>Back</Button><Button variant="primary" loading={save.busy} disabled={save.busy} onClick={save.confirm}>Save credentials</Button></>
        : <><Button variant="secondary" onClick={() => setStep(1)}>Replace credentials</Button><Button variant="primary" loading={install.busy} disabled={install.busy} onClick={install.confirm}>Install to Slack</Button></>;
  return <FlowDialog id="slack-app" title={done ? 'Slack app installed' : 'Set up the Slack app'} steps={STEPS} step={done ? 3 : step} done={done} wide onClose={onClose} footer={footer}>
    {done ? <FlowSuccess title={installation ? `GitSpace is in ${installation.teamName}` : 'GitSpace is installed'}>Run /invite @GitSpace in a channel, then add it under Slack app.</FlowSuccess>
      : step === 0 ? <>
        <Facts title="Slack creates the app from GitSpace’s manifest" items={[
          'A bot named GitSpace that can post, see the channels it is in, hear when it is mentioned or sent a direct message, read the conversation it is asked in, and read the name and email of whoever asks it',
          'Its OAuth redirect comes back to this account',
          'It belongs to your Slack workspace; GitSpace keeps no shared Slack app',
        ]} />
        <div><Button variant="secondary" asChild><a href={state.manifestUrl} target="_blank" rel="noreferrer" data-slack-manifest="">Open in Slack<LinkExternal01 width={14} height={14} /></a></Button></div>
        <Hint>Pick your Slack workspace, review the manifest and create the app. Then come back here.</Hint>
      </>
        : step === 1 ? <>
          <Hint>In Slack, open the app’s Basic Information and copy its App Credentials. GitSpace encrypts them in the account vault and never shows them again.</Hint>
          <Field label="Client ID" value={clientId} onChange={(value) => { setClientId(value); save.setError(null); }} placeholder="1234567890.1234567890" />
          <InputGroup className="w-full"><InputField index={0} label="Client secret" type="password" autoComplete="off" value={clientSecret} onChange={(value) => { setClientSecret(value); save.setError(null); }} /></InputGroup>
          <InputGroup className="w-full"><InputField index={0} label="Signing secret" type="password" autoComplete="off" value={signingSecret} onChange={(value) => { setSigningSecret(value); save.setError(null); }} /></InputGroup>
          {save.error ? <FlowError>{save.error}</FlowError> : null}
        </>
          : <>
            <Hint>Credentials saved for client {state.app?.clientId ?? ''}. Slack asks you to allow the bot in your workspace, then brings you back here.</Hint>
            {install.error ? <FlowError>{install.error}</FlowError> : null}
          </>}
  </FlowDialog>;
}

/** Adds a channel, or changes an added one's projects and kinds of posts. */
function SlackChannelFlow({ channel, projects, onChanged, onClose }: { channel: SlackChannelView | null; projects: readonly SlackProject[]; onChanged(state: SlackState): void; onClose(): void }) {
  const [name, setName] = useState(channel ? `#${channel.name}` : '');
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set(channel?.projectIds ?? []));
  const [kinds, setKinds] = useState<ReadonlySet<string>>(new Set(channel?.kinds ?? SLACK_POST_KINDS));
  const [saved, setSaved] = useState<string | null>(null);
  const change = useConfirmedChange(null, async () => {
    const parsed = SlackChannelNameSchema.safeParse(name);
    if (!parsed.success) return parsed.error.issues[0]?.message ?? 'Enter the channel’s name.';
    if (picked.size === 0) return 'Pick at least one project.';
    const chosen: SlackPostKind[] = SLACK_POST_KINDS.filter((kind) => kinds.has(kind));
    if (chosen.length === 0) return 'Pick at least one kind of post.';
    const result = await rpcClient.slack.channels.set({ channel: parsed.data, projectIds: [...picked], kinds: chosen });
    if (result.status === 'error') return refusalOf(result.error, 'Add the channel');
    onChanged(result.value);
    setSaved(parsed.data);
    return null;
  });
  return <FlowDialog id="slack-channel" title={saved ? `#${saved} saved` : channel ? `#${channel.name}` : 'Add a Slack channel'} done={saved !== null} onClose={onClose}
    footer={saved ? <Button variant="primary" onClick={onClose}>Done</Button> : <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="primary" loading={change.busy} disabled={change.busy} onClick={change.confirm}>{channel ? 'Save' : 'Add channel'}</Button></>}>
    {saved ? <FlowSuccess title={`GitSpace posts to #${saved}`}>Only the kinds picked, for the projects picked.</FlowSuccess> : <>
      {channel ? null : <Field label="Channel" placeholder="#kitchen-dev" value={name} onChange={(value) => { setName(value); change.setError(null); }} onEnter={change.confirm}
        hint="Run /invite @GitSpace in the channel first; GitSpace refuses a channel it is not in." />}
      <span className="text-body font-medium text-foreground">Projects</span>
      {projects.length ? <ChipPicker label="Projects" options={projects.map((project) => ({ id: project.id, label: project.name }))} picked={picked} onChange={setPicked} /> : <Hint>No projects yet.</Hint>}
      <span className="text-body font-medium text-foreground">Posts</span>
      <ChipPicker label="Posts" options={SLACK_POST_KINDS.map((kind) => ({ id: kind, label: SLACK_POST_LABEL[kind] }))} picked={kinds} onChange={setKinds} />
      {change.error ? <FlowError>{change.error}</FlowError> : null}
    </>}
  </FlowDialog>;
}

function SlackDisconnectFlow({ teamName, onChanged, onClose }: { teamName: string; onChanged(state: SlackState): void; onClose(): void }) {
  const change = useConfirmedChange(null, async () => {
    const result = await rpcClient.slack.disconnect({});
    if (result.status === 'error') return refusalOf(result.error, 'Disconnect the Slack app');
    onChanged(result.value);
    onClose();
    return null;
  });
  return <FlowDialog id="slack-disconnect" title={`Disconnect GitSpace from ${teamName}?`} onClose={onClose}
    footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="primary" loading={change.busy} disabled={change.busy} onClick={change.confirm}>Disconnect</Button></>}>
    <Facts title="Disconnecting" items={['Revokes the bot’s token in Slack', 'Forgets the app’s credentials and every channel', 'Setting it up again starts from pasting the credentials']} />
    {change.error ? <FlowError>{change.error}</FlowError> : null}
  </FlowDialog>;
}
