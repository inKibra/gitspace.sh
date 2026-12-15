// The team's Slack app on Settings › Plugins (TEAMS-DESIGN §7, step 13): an Owner or Admin opens Slack's Create app
// page with GitSpace's manifest filled in, pastes back the client ID, client secret and signing secret, and installs it;
// Slack's callback lands back here with `?slack=installed` (or `error` and a `message`). Once installed, channels the bot
// is in are added with the projects and kinds of posts they receive. An app made from an older manifest is updated
// here: what its install lacks, the new manifest to paste into the app's settings in Slack, and Reinstall. An Owner or
// Admin turns Slack's Agents & AI Apps surface on or off here (off by default); on, the manifest asks for it, so the app
// is updated the same way.
import { Button, InputField, InputGroup, Switch } from '@gitspace/ui';
import { LinkExternal01, Plus } from '@untitledui/icons';
import { useEffect, useState } from 'react';
import {
  SLACK_ASSISTANT_EVENTS, SLACK_ASSISTANT_SCOPES, SLACK_ASSISTANT_VIEW_EVENTS, SLACK_ASSISTANT_VIEW_SCOPES, SLACK_POST_KINDS, SLACK_POST_LABEL, SlackChannelNameSchema, SlackCredentialsSchema,
  type SlackChannelView, type SlackPostKind, type SlackState,
} from '@gitspace/protocol/slack';
import { glyph } from '../glyph.js';
import { rpcClient } from '../rpc-client.js';
import { useConfirmedChange } from './team-flows.js';
import { ChipPicker, Facts, Field, FlowDialog, FlowError, FlowSuccess, Hint, Note, Pill, Row, Rows, Section, refusalOf } from './team-kit.js';

const STEPS = ['Open in Slack', 'Paste credentials', 'Install', 'Done'] as const;

/** What each scope the manifest asks for lets GitSpace do, for the Admin who allows it. */
const SCOPE_REASONS: ReadonlyArray<readonly [string, string]> = [
  ['chat:write', 'Post updates to the channels you add, and answer the people who ask it.'],
  ['reactions:write', 'React with 👀 while working on a mention and ✅ once answered.'],
  ['channels:read, groups:read', 'Find a channel you add by its name, and check that GitSpace is in it.'],
  ['app_mentions:read', 'Hear when someone mentions @GitSpace.'],
  ['users:read, users:read.email', 'Know who is asking: their Slack name, and the email Slack confirmed for them, matched to a person of the team.'],
  ['channels:history, groups:history, im:history, mpim:history', 'Read the thread, or the latest messages before the question, when someone mentions @GitSpace or messages it, for that answer. In a channel added below with Slack → Project Chatter or Ghost thread updates picked, also read its threads and latest messages as people write. With message.channels and message.groups in the manifest, Slack sends GitSpace every message of every channel the app is in; GitSpace discards those of a channel with neither kind picked.'],
  ['mpim:read', 'See the group DMs @GitSpace is in; a group DM message is answered only when it mentions @GitSpace.'],
  ['assistant:write', 'Only with Agents & AI Apps on: set an assistant thread’s starter questions, its “is thinking…” status and its title.'],
];

/** What the two kinds that read a channel (`chatter`, `pulse`: `slack-pulse.ts` in the account worker) send and keep,
 * for the Admin who picks them. */
const CHANNEL_READING: readonly string[] = [
  'Slack → Project Chatter and Ghost thread updates make GitSpace read this channel without being mentioned. Once a thread, or the channel outside threads, has been quiet for 90 seconds (5 minutes at most), GitSpace reads the thread (up to 30 messages) or the channel’s latest 15 messages, and sends the last 15 to the Decisions service of the team’s Default inference profile: everyone’s messages, people not linked to GitSpace included. GitSpace keeps none of what it sent.',
  'Slack → Project Chatter: when that service judges that a teammate linked to GitSpace stated a decision, priority, constraint or blocker, GitSpace copies the new messages of linked teammates, word for word and up to 800 characters in all, into the Chatter of the first project picked above, where that project’s agents read them. They are kept until 90 days after their topic’s last post. Nobody else’s messages are copied.',
  'Ghost thread updates: when that service judges that a workspace’s or the project’s agent knows something the thread needs, GitSpace puts the last 12 messages (up to 4,000 characters) to a ghost of it: a reader of that agent’s session that asks the Default profile’s model, lives in memory only and is gone 10 minutes after its last answer. GitSpace writes that question to no storage and no log. An answer a second model check finds worth posting is posted in the thread, as the agent’s words, at most once every 30 minutes a thread.',
  'Slack sends channel messages only to an app whose manifest subscribes to message.channels and message.groups. An app created in Slack before these two kinds existed does not, and GitSpace cannot see which manifest Slack holds, so it shows no update for it: copy the manifest under Show the manifest on the Slack app page, paste it in Slack under the app’s settings › App Manifest and save. Until then these two kinds read nothing.',
  'To stop either, clear it here and save, or remove the channel; GitSpace reads nothing more from the channel from then on. Chatter already copied stays until it expires.',
];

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

/** Team › Plugins: the team's Slack app and its channels, for Owners and Admins. */
export function SlackAppSettings({ projects }: { projects: readonly SlackProject[] }) {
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
  const [teamModels, setTeamModels] = useState<readonly string[]>([]);
  const [modelProblem, setModelProblem] = useState<string | null>(null);
  const load = () => rpcClient.slack.get({}).then((result) => {
    if (result.status === 'error') setProblem(refusalOf(result.error, 'Read the Slack app'));
    else { setProblem(null); setState(result.value); }
  });
  const hasApp = state?.app != null;
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (!hasApp) return;
    const timer = setTimeout(() => {
      void rpcClient.providers.models({ profileId: 'default' }).then((result) => {
        if (result.status === 'ok') setTeamModels(result.value.models.map((m) => `${m.provider}/${m.id}`));
      }).catch(() => undefined);
    }, 50);
    return () => clearTimeout(timer);
  }, [hasApp]);
  const installation = state?.app?.installation ?? null;
  const projectName = (id: string) => projects.find((project) => project.id === id)?.name ?? 'A project you cannot see';
  const update = installation?.update ?? null;
  // What the update brings: the assistant's scopes (an app from before them), and the Agents & AI Apps surface's.
  const updatesAssistant = update !== null && SLACK_ASSISTANT_SCOPES.some((scope) => update.scopes.includes(scope));
  const updatesView = update !== null && SLACK_ASSISTANT_VIEW_SCOPES.some((scope) => update.scopes.includes(scope));
  const assistantView = state?.app?.assistantView ?? false;
  const assistantModel = state?.app?.assistantModel ?? '';
  const [viewProblem, setViewProblem] = useState<string | null>(null);
  const toggleView = () => void rpcClient.slack.assistantView.set({ enabled: !assistantView }).then((result) => {
    if (result.status === 'error') setViewProblem(refusalOf(result.error, 'Change Slack’s Agents & AI Apps surface'));
    else { setViewProblem(null); setState(result.value); }
  });
  const pickModel = (next: string) => void rpcClient.slack.model.set({ model: next === '' ? null : next }).then((result) => {
    if (result.status === 'error') setModelProblem(refusalOf(result.error, 'Change Slack’s assistant model'));
    else { setModelProblem(null); setState(result.value); }
  });
  const status = state === null ? 'Loading…'
    : installation ? `Installed in ${installation.teamName} by ${installation.installedBy} · ${new Date(installation.installedAt).toLocaleDateString()}${update ? '' : ' · answers mentions and direct messages'}`
      : state.app ? `Credentials saved by ${state.app.credentialsBy}; not installed yet`
        : 'Not set up. An Owner or Admin creates the app in Slack from GitSpace’s manifest, then installs it.';
  return <Section title="Slack app" scope="Team"
    description="One Slack bot for the team. It posts the kinds of updates picked for each channel it is added to. Mentioned in a channel or group DM, it answers in the thread for everyone there, after sending the asker alone anything private; sent a direct message, it answers there. It answers with what the asker can see in GitSpace. A change it suggests is made only when a teammate who linked their Slack account presses Do it, as that teammate and with their permissions. It reads what people write in a channel, without being mentioned, only with Slack → Project Chatter or Ghost thread updates picked for that channel.">
    {returned?.error ? <FlowError>{returned.error}</FlowError> : null}
    {problem ? <FlowError>{problem}</FlowError> : null}
    <Rows label="Slack app">
      <Row index={0} title={<span className="flex flex-wrap items-center gap-2">GitSpace for Slack<Pill tone={installation ? 'blue' : 'gray'}>{installation ? 'Installed' : state?.app ? 'Not installed' : 'Not set up'}</Pill></span>} description={status}>
        {installation
          ? <Button variant="secondary" size="compact" onClick={() => setDisconnecting(true)}>Disconnect</Button>
          : <Button variant="primary" size="compact" disabled={state === null} onClick={() => setSetup('open')}>{state?.app ? 'Install' : 'Set up'}</Button>}
      </Row>
    </Rows>
    {state?.app ? <div className="flex flex-col gap-2 pt-2" data-slack-assistant-view="">
      <Rows label="Agents & AI Apps">
        <Row index={0} title={<span className="flex flex-wrap items-center gap-2">Slack’s Agents & AI Apps<Pill tone={assistantView ? 'blue' : 'gray'}>{assistantView ? 'On' : 'Off'}</Pill></span>}
          description={assistantView
            ? updatesView ? 'On in the manifest. It starts once the app is updated below; until then direct messages are answered as before.'
              : 'People can open GitSpace in Slack’s assistant panel. A new thread offers three starter questions; opened beside a channel that posts one project, it is about that project. It shows “is thinking…” while GitSpace answers, and takes the name of what it is about as its title.'
            : 'Off. Turning it on adds Slack’s assistant panel to the manifest, so the app needs an update and a reinstall; until then, and while it is off, direct messages to @GitSpace are answered as normal messages.'}>
          <Switch label="Agents & AI Apps" checked={assistantView} onToggle={toggleView} />
        </Row>
      </Rows>
      {viewProblem ? <FlowError>{viewProblem}</FlowError> : null}
    </div> : null}
    {state?.app ? <div className="flex flex-col gap-2 pt-2" data-slack-assistant-model="">
      <Rows label="Assistant model">
        <Row index={0} title={<span className="flex flex-wrap items-center gap-2">Assistant model<Pill tone={assistantModel ? 'blue' : 'gray'}>{assistantModel || 'Auto'}</Pill></span>}
          description={assistantModel
            ? `Using ${assistantModel} from the team’s connected inference providers.`
            : 'Auto: uses the team’s Default inference profile roles, or the first connected team model.'}>
          <select
            aria-label="Assistant model"
            className="h-8 max-w-64 rounded-md border border-border bg-background px-2 text-caption text-foreground"
            value={assistantModel}
            onChange={(event) => pickModel(event.target.value)}>
            <option value="">Auto (team default)</option>
            {assistantModel && !teamModels.includes(assistantModel) ? <option value={assistantModel}>{assistantModel}</option> : null}
            {teamModels.map((id) => <option key={id} value={id}>{id}</option>)}
          </select>
        </Row>
      </Rows>
      {modelProblem ? <FlowError>{modelProblem}</FlowError> : null}
    </div> : null}
    {update && state ? <div className="flex flex-col gap-2 pt-2" data-slack-update="">
      <Rows label="Slack app update">
        <Row index={0} title={<span className="flex flex-wrap items-center gap-2">Update the app<Pill tone="amber">Needs reinstall</Pill></span>}
          description={updatesAssistant
            ? `This install lacks ${update.scopes.join(', ')}. Until it is updated, @GitSpace answers mentions only, in fixed sentences, without reading Slack messages, and does not answer direct messages.`
            : `This install lacks ${update.scopes.join(', ')}. Until it is updated, Slack’s Agents & AI Apps surface stays off; mentions and direct messages are answered as now.`}>
          <Button variant="secondary" size="compact" onClick={() => void navigator.clipboard.writeText(state.manifest).then(() => setCopied(true))}>{copied ? 'Copied' : 'Copy manifest'}</Button>
          <Button variant="primary" size="compact" loading={reinstall.busy} disabled={reinstall.busy} onClick={reinstall.confirm}>Reinstall</Button>
        </Row>
      </Rows>
      <Facts title="What the new manifest changes" items={[
        ...updatesAssistant ? [
          `Adds the scopes ${SLACK_ASSISTANT_SCOPES.filter((scope) => update.scopes.includes(scope)).join(', ')}: reading the conversation @GitSpace is asked in, and seeing group DMs`,
          `Subscribes to ${SLACK_ASSISTANT_EVENTS.join(', ')}: direct messages to @GitSpace, and group DM messages (answered only when they mention it)`,
          'Turns on the Messages tab in App Home, so people can message @GitSpace',
          'Sends button clicks to this team (Interactivity)',
        ] : [],
        ...updatesView ? [
          `Adds the scope ${SLACK_ASSISTANT_VIEW_SCOPES.join(', ')}: setting an assistant thread’s starter questions, status and title`,
          `Subscribes to ${SLACK_ASSISTANT_VIEW_EVENTS.join(', ')}: a person opening an assistant thread, and changing the channel it is about`,
          'Turns on the Agents & AI Apps assistant panel',
        ] : [],
      ]} />
      <Hint>In Slack, open the app’s settings › App Manifest, replace it with the copied manifest and save. Then press Reinstall here and allow the new scopes; channels, links and people stay as they are.</Hint>
      {reinstall.error ? <FlowError>{reinstall.error}</FlowError> : null}
    </div> : null}
    {state?.app ? <details className="pt-2"><summary className="cursor-pointer text-caption text-muted-foreground">Show the manifest</summary><pre className="mt-1 max-h-64 overflow-auto rounded-lg bg-muted p-2 text-[11px]" data-slack-manifest-json="">{state.manifest}</pre></details> : null}
    {state?.app ? <details className="pt-2" data-slack-scopes="">
      <summary className="cursor-pointer text-caption text-muted-foreground">What each Slack scope is for</summary>
      <dl className="mt-1 flex flex-col gap-1 text-caption">
        {SCOPE_REASONS.map(([scopes, reason]) => <div key={scopes}><dt className="font-medium text-foreground"><code>{scopes}</code></dt><dd className="text-muted-foreground">{reason}</dd></div>)}
      </dl>
      <Hint>What GitSpace keeps from Slack: the answers it wrote, each asker’s Slack name and confirmed email, what each thread is about, and, for a channel with Slack → Project Chatter picked, the messages of linked teammates it copied into the project’s Chatter. A message read for an answer is given to that one answer and not kept. Add or Edit a channel to see what the two reading kinds send and keep.</Hint>
    </details> : null}
    {installation ? <>
      <div className="flex flex-wrap items-end justify-between gap-3 pt-2">
        <Note>Channels receive the kinds of posts picked for their projects. Run <code>/invite @GitSpace</code> in a channel before adding it.</Note>
        <Button variant="secondary" size="compact" leadingIcon={glyph(Plus)} onClick={() => setAdding('new')}>Add channel</Button>
      </div>
      <Rows label="Slack channels">{state?.channels.length ? state.channels.map((channel, index) => <Row key={channel.channelId} index={index}
        title={<span data-slack-channel={channel.name}>#{channel.name}</span>}
        description={`${channel.description ? `${channel.description} · ` : ''}${channel.projectIds.map(projectName).join(', ')} · added by ${channel.addedBy}`}
        extra={<span className="mt-1 flex flex-wrap gap-1">{channel.kinds.map((kind) => <Pill key={kind}>{SLACK_POST_LABEL[kind]}</Pill>)}</span>}>
        <Button variant="ghost" size="compact" onClick={() => setAdding(channel)}>Edit</Button>
        <Button variant="ghost" size="compact" onClick={() => void rpcClient.slack.channels.remove({ channelId: channel.channelId }).then((result) => {
          if (result.status === 'error') setProblem(refusalOf(result.error, 'Remove the channel'));
          else setState(result.value);
        })}>Remove</Button>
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
          'Its OAuth redirect comes back to this team',
          'It belongs to your Slack workspace; GitSpace keeps no shared Slack app',
        ]} />
        <div><Button variant="secondary" asChild><a href={state.manifestUrl} target="_blank" rel="noreferrer" data-slack-manifest="">Open in Slack<LinkExternal01 width={14} height={14} /></a></Button></div>
        <Hint>Pick your Slack workspace, review the manifest and create the app. Then come back here.</Hint>
      </>
        : step === 1 ? <>
          <Hint>In Slack, open the app’s Basic Information and copy its App Credentials. GitSpace encrypts them in the team’s vault and never shows them again.</Hint>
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
  const [description, setDescription] = useState(channel?.description ?? '');
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set(channel?.projectIds ?? []));
  const [kinds, setKinds] = useState<ReadonlySet<string>>(new Set(channel?.kinds ?? ['phase', 'merged', 'failed']));
  const [saved, setSaved] = useState<string | null>(null);
  const change = useConfirmedChange(null, async () => {
    const parsed = SlackChannelNameSchema.safeParse(name);
    if (!parsed.success) return parsed.error.issues[0]?.message ?? 'Enter the channel’s name.';
    if (picked.size === 0) return 'Pick at least one project.';
    const chosen: SlackPostKind[] = SLACK_POST_KINDS.filter((kind) => kinds.has(kind));
    if (chosen.length === 0) return 'Pick at least one kind of post.';
    const trimmed = description.trim();
    const result = await rpcClient.slack.channels.set({ channel: parsed.data, projectIds: [...picked], kinds: chosen, ...(trimmed ? { description: trimmed } : {}) });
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
      <Field label="Description" placeholder="What this channel is for (e.g. PR review guides, deploy announcements)" value={description} onChange={(value) => { setDescription(value); change.setError(null); }}
        hint="Optional. Agents read this when choosing which channel to post an update to." />
      <span className="text-body font-medium text-foreground">Projects</span>
      {projects.length ? <ChipPicker label="Projects" options={projects.map((project) => ({ id: project.id, label: project.name }))} picked={picked} onChange={setPicked} /> : <Hint>No projects yet.</Hint>}
      <span className="text-body font-medium text-foreground">Posts</span>
      <ChipPicker label="Posts" options={SLACK_POST_KINDS.map((kind) => ({ id: kind, label: SLACK_POST_LABEL[kind] }))} picked={kinds} onChange={setKinds} />
      <div className="flex flex-col gap-1" data-slack-reading="">{CHANNEL_READING.map((sentence) => <Hint key={sentence}>{sentence}</Hint>)}</div>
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
