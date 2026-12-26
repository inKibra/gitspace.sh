// What Team › Slack does to the team's Slack app, each change in its dialog: setting it up (create the app in Slack from
// GitSpace's manifest, paste back its credentials, install it), bringing an older install up to date, adding a channel
// and choosing what it gets, and disconnecting.
import { Button, InputField, InputGroup, Switch } from '@gitspace/ui';
import { LinkExternal01 } from '@untitledui/icons';
import { useState } from 'react';
import {
  SLACK_ASSISTANT_EVENTS, SLACK_ASSISTANT_SCOPES, SLACK_ASSISTANT_VIEW_EVENTS, SLACK_ASSISTANT_VIEW_SCOPES, SLACK_POST_KINDS, SLACK_POST_LABEL, SlackChannelNameSchema, SlackCredentialsSchema,
  type SlackChannelView, type SlackPostKind, type SlackState,
} from '@gitspace/protocol/slack';
import { rpcClient } from '../rpc-client.js';
import { makeChange, valueOf, type ChangeLine } from './page-parts.js';
import { useConfirmedChange } from './team-flows.js';
import { ActionDialog, Callout, ChipPicker, Facts, Field, FlowDialog, FlowError, Hint, refusalOf } from './team-kit.js';

/** The kinds that make GitSpace read a channel, and what each does with what it reads. */
export const READING_KINDS: Partial<Readonly<Record<SlackPostKind, string>>> = {
  chatter: 'Saves what a teammate decides in Slack to the project’s Chatter.',
  pulse: 'Answers in a thread when an agent knows something it needs.',
};

export type SlackFlow = { kind: 'setup'; step: 0 | 1 | 2 } | { kind: 'update' } | { kind: 'disconnect' } | { kind: 'channel'; channel: SlackChannelView | null };

/** Sends the browser to Slack, which asks to allow the app and brings it back to this page. */
async function install(): Promise<void> {
  window.location.assign((await valueOf(rpcClient.slack.install({}))).url);
}

/** The open dialog. `state`: the app as the page last read it; `onState`: as the change left it. */
export function SlackDialog({ flow, state, projects, line, onState, onClose }: { flow: SlackFlow; state: SlackState; projects: ReadonlyArray<{ id: string; name: string }>; line: ChangeLine; onState(state: SlackState): void; onClose(): void }) {
  switch (flow.kind) {
    case 'setup': return <SetupDialog first={flow.step} state={state} onState={onState} onClose={onClose} />;
    case 'update': return <UpdateDialog state={state} onClose={onClose} />;
    case 'channel': return <ChannelDialog channel={flow.channel} projects={projects} line={line} onState={onState} onClose={onClose} />;
    case 'disconnect': {
      const team = state.app?.installation?.teamName ?? 'Slack';
      return <ActionDialog id="slack-disconnect" title={`Disconnect GitSpace from ${team}?`} label="Disconnect" onClose={onClose}
        act={() => makeChange(line, 'Disconnect the Slack app', async () => { onState(await valueOf(rpcClient.slack.disconnect({}))); onClose(); }, 'Slack is disconnected.')}>
        <p className="text-body text-foreground">It stops posting and answering, and forgets the app’s credentials and every channel. Setting it up again starts from the credentials. People’s own Slack links stay.</p>
      </ActionDialog>;
    }
  }
}

const STEPS = ['Open in Slack', 'Paste credentials', 'Install'] as const;
/** Creates the app in Slack, saves its credentials, and installs it. `first`: the step it opens on. */
function SetupDialog({ first, state, onState, onClose }: { first: 0 | 1 | 2; state: SlackState; onState(state: SlackState): void; onClose(): void }) {
  const [step, setStep] = useState<number>(first);
  const [credentials, setCredentials] = useState({ clientId: '', clientSecret: '', signingSecret: '' });
  const save = useConfirmedChange(null, async () => {
    const typed = SlackCredentialsSchema.safeParse(credentials);
    if (!typed.success) return typed.error.issues[0]?.message ?? 'Check the three values.';
    const saved = await rpcClient.slack.credentials.set(typed.data);
    if (saved.status === 'error') return refusalOf(saved.error, 'Save the credentials');
    onState(saved.value);
    setStep(2);
    return null;
  });
  const go = useConfirmedChange(null, async () => {
    try { await install(); return null; } catch (error) { return refusalOf(error, 'Install the Slack app'); }
  });
  const type = (name: keyof typeof credentials) => (value: string) => { setCredentials((now) => ({ ...now, [name]: value })); save.setError(null); };
  return <FlowDialog id="slack-app" title="Set up the Slack app" steps={STEPS} step={step} onClose={onClose} footer={<>
    {step === 0 ? <Button variant="ghost" onClick={onClose}>Cancel</Button> : <Button variant="ghost" disabled={save.busy || go.busy} onClick={() => setStep(step - 1)}>{step === 2 ? 'Replace credentials' : 'Back'}</Button>}
    {step === 0 ? <Button variant="primary" onClick={() => setStep(1)}>I created the app</Button>
      : step === 1 ? <Button variant="primary" loading={save.busy} disabled={save.busy} onClick={save.confirm}>Save credentials</Button>
      : <Button variant="primary" loading={go.busy} disabled={go.busy} onClick={go.confirm}>Install to Slack</Button>}
  </>}>
    {step === 0 ? <>
      <Facts title="Slack makes the app from GitSpace’s manifest" items={['A bot that posts, answers when it is mentioned or messaged, and sees who asks', 'It belongs to your Slack workspace. GitSpace has no shared app']} />
      <div><Button variant="tertiary" asChild><a href={state.manifestUrl} target="_blank" rel="noreferrer" data-slack-manifest="">Open in Slack<LinkExternal01 width={14} height={14} /></a></Button></div>
      <Hint>Pick your Slack workspace, read the manifest and create the app. Then come back here.</Hint>
    </> : step === 1 ? <>
      <Hint>In Slack, open the app’s Basic Information and copy its App Credentials. They can’t be viewed here after saving.</Hint>
      <Field label="Client ID" value={credentials.clientId} onChange={type('clientId')} placeholder="1234567890.1234567890" />
      <InputGroup className="w-full"><InputField index={0} label="Client secret" type="password" autoComplete="off" value={credentials.clientSecret} onChange={type('clientSecret')} /></InputGroup>
      <InputGroup className="w-full"><InputField index={0} label="Signing secret" type="password" autoComplete="off" value={credentials.signingSecret} onChange={type('signingSecret')} /></InputGroup>
      {save.error ? <FlowError>{save.error}</FlowError> : null}
    </> : <>
      <p className="text-body text-foreground">Your credentials are saved. Slack asks you to allow the bot, then brings you back here.</p>
      {go.error ? <FlowError>{go.error}</FlowError> : null}
    </>}
  </FlowDialog>;
}

/** The manifest, copied: pasted into the app's settings in Slack. */
export function CopyManifest({ manifest }: { manifest: string }) {
  const [copied, setCopied] = useState<'copied' | 'failed' | null>(null);
  return <Button variant="tertiary" size="compact" onClick={() => void navigator.clipboard.writeText(manifest).then(() => setCopied('copied'), () => setCopied('failed'))}>{copied === 'copied' ? 'Copied' : copied === 'failed' ? 'It couldn’t be copied' : 'Copy manifest'}</Button>;
}

/** Brings an app made from an older manifest up to date: the new manifest goes into the app in Slack, then the app is
 * installed again for what it newly asks. */
function UpdateDialog({ state, onClose }: { state: SlackState; onClose(): void }) {
  const lacks = state.app?.installation?.update?.scopes ?? [];
  const assistant = SLACK_ASSISTANT_SCOPES.filter((scope) => lacks.includes(scope));
  const view = SLACK_ASSISTANT_VIEW_SCOPES.filter((scope) => lacks.includes(scope));
  return <ActionDialog id="slack-update" title="Update the Slack app" description="Channels, links and people stay as they are." label="Reinstall" onClose={onClose}
    act={async () => { try { await install(); return null; } catch (error) { return refusalOf(error, 'Reinstall the Slack app'); } }}>
    <ol className="flex list-decimal flex-col gap-1 pl-5 text-body text-foreground">
      <li>Copy the new manifest.</li>
      <li>In Slack, open the app’s settings › App Manifest, paste it over the old one and save.</li>
      <li>Press Reinstall here and allow the new permissions.</li>
    </ol>
    <div><CopyManifest manifest={state.manifest} /></div>
    <Facts title="What the new manifest changes" items={[
      ...assistant.length ? [`Adds ${assistant.join(', ')}: reading the conversation it is asked in, and seeing group messages`, `Tells GitSpace about ${SLACK_ASSISTANT_EVENTS.join(', ')}: messages to it, and group messages, which it answers only when they mention it`, 'Lets people message it from its own page in Slack', 'Sends a press of one of its buttons to this team'] : [],
      ...view.length ? [`Adds ${view.join(', ')}: starter questions, “is thinking…” and a title for each conversation`, `Tells GitSpace about ${SLACK_ASSISTANT_VIEW_EVENTS.join(', ')}: someone opening Slack’s assistant panel, and which channel it is beside`, 'Turns on Slack’s Agents & AI Apps'] : [],
    ]} />
  </ActionDialog>;
}

/** Adds a channel, or changes what an added one is for, its projects and what it gets. An added one is removed here too,
 * once it asked. */
function ChannelDialog({ channel, projects, line, onState, onClose }: { channel: SlackChannelView | null; projects: ReadonlyArray<{ id: string; name: string }>; line: ChangeLine; onState(state: SlackState): void; onClose(): void }) {
  const [removing, setRemoving] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState(channel?.description ?? '');
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set(channel?.projectIds ?? []));
  const [kinds, setKinds] = useState<ReadonlySet<SlackPostKind>>(new Set(channel?.kinds ?? ['phase', 'merged', 'failed']));
  if (channel && removing) return <ActionDialog key="remove" id="slack-channel-remove" title={`Remove #${channel.name}?`} label="Remove channel" close="Keep it" onClose={() => setRemoving(false)}
    act={() => makeChange(line, 'Remove the channel', async () => { onState(await valueOf(rpcClient.slack.channels.remove({ channelId: channel.channelId }))); onClose(); }, `#${channel.name} is removed.`)}>
    <p className="text-body text-foreground">GitSpace stops posting to it{channel.kinds.some((kind) => READING_KINDS[kind]) ? ' and reading it' : ''}. The channel itself stays in Slack.</p>
  </ActionDialog>;
  const save = async (): Promise<string | null> => {
    const typed = SlackChannelNameSchema.safeParse(channel?.name ?? name);
    if (!typed.success) return typed.error.issues[0]?.message ?? 'Type the channel’s name.';
    if (picked.size === 0) return 'Pick at least one project.';
    const chosen = SLACK_POST_KINDS.filter((kind) => kinds.has(kind));
    if (chosen.length === 0) return 'Turn on at least one update.';
    const about = description.trim();
    return makeChange(line, channel ? 'Save the channel' : 'Add the channel', async () => {
      onState(await valueOf(rpcClient.slack.channels.set({ channel: typed.data, projectIds: [...picked], kinds: chosen, ...(about ? { description: about } : {}) })));
      onClose();
    }, channel ? `#${typed.data} is saved.` : `#${typed.data} is added.`);
  };
  const kind = (id: SlackPostKind) => <div key={id} className="flex flex-col"><Switch label={SLACK_POST_LABEL[id]} checked={kinds.has(id)} onToggle={() => setKinds((now) => { const next = new Set(now); if (!next.delete(id)) next.add(id); return next; })} />{READING_KINDS[id] ? <Hint>{READING_KINDS[id]}</Hint> : null}</div>;
  return <ActionDialog key="channel" id="slack-channel" title={channel ? `#${channel.name}` : 'Add a Slack channel'} label={channel ? 'Save' : 'Add channel'} act={save} onClose={onClose}>
    {channel ? null : <Field label="Channel" placeholder="kitchen-dev" value={name} onChange={setName} hint={<>Run <code>/invite @GitSpace</code> in it first.</>} />}
    <Field label="What it’s for" placeholder="Release announcements" value={description} onChange={setDescription} hint="Optional. Agents read this when choosing where to post an update." />
    <div className="flex flex-col gap-2"><span className="text-body font-medium text-foreground">Projects</span>
      {projects.length ? <ChipPicker label="Projects" options={projects.map((project) => ({ id: project.id, label: project.name }))} picked={picked} onChange={setPicked} /> : <Hint>No projects yet.</Hint>}</div>
    <div role="group" aria-label="Posts to the channel" className="flex flex-col gap-1"><span className="text-body font-medium text-foreground">Posts to the channel</span>{SLACK_POST_KINDS.filter((id) => !READING_KINDS[id]).map(kind)}</div>
    <div role="group" aria-label="Reads the channel" className="flex flex-col gap-1"><span className="text-body font-medium text-foreground">Reads the channel</span>{SLACK_POST_KINDS.filter((id) => READING_KINDS[id]).map(kind)}</div>
    <Callout title="What reading sends and keeps">
      <span className="text-caption"><strong className="font-medium">Sent:</strong> the last 15 messages, everyone’s included, to the Decisions service of the Default inference profile, once a thread has been quiet for 90 seconds. For Ghost thread updates, the last 12 messages also go to a short-lived reader of the agent’s session. It answers a thread at most once in 30 minutes.</span>
      <span className="text-caption"><strong className="font-medium">Kept:</strong> only for Slack → Project Chatter, and only new messages of teammates linked to GitSpace, up to 800 characters, in the first project you picked, until 90 days after the topic’s last post. Nothing else is kept.</span>
      <span className="text-caption">Turn both off here, or remove the channel, and GitSpace reads nothing more. If your Slack app is older than these two, copy its manifest again from this page, or they read nothing.</span>
    </Callout>
    {channel ? <div><Button variant="ghost" size="compact" className="-ml-2 text-destructive" onClick={() => setRemoving(true)}>Remove channel…</Button></div> : null}
  </ActionDialog>;
}
