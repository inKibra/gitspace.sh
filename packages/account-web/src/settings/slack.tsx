// Team › Slack: the team's Slack app, for Owners and Admins. Its channels come first, each with the projects and kinds of
// updates it gets, and then the app itself. An app made from an older manifest is brought up to date here. Slack's
// install comes back to this page with `?slack=installed`, or `error` and a `message`. The model that answers people is
// chosen on Team › Inference.
import { Button, Switch } from '@gitspace/ui';
import { Plus } from '@untitledui/icons';
import { useEffect, useState } from 'react';
import { SLACK_ASSISTANT_SCOPES, SLACK_ASSISTANT_VIEW_SCOPES, SLACK_POST_LABEL, type SlackState } from '@gitspace/protocol/slack';
import { EmptyState } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { navigateProductUrl, SETTINGS_PART_PARAM, settingsForUrl } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import { SettingsCanvas, useChangeLine, useSettingsProject, type SettingsHeading } from './frame.js';
import { dateText, Fold, makeChange, valueOf } from './page-parts.js';
import type { SettingsPageProps } from './props.js';
import { CopyManifest, READING_KINDS, SlackDialog, type SlackFlow } from './slack-flows.js';
import { Callout, FlowError, Hint, Pill, refusalOf, Row, Rows, Section } from './team-kit.js';

/** What GitSpace uses each Slack permission of its manifest for. */
const SCOPE_REASONS: ReadonlyArray<readonly [string, string]> = [
  ['chat:write', 'Posts updates, and answers people who ask.'],
  ['reactions:write', 'Shows it is working on a mention, and when it has answered.'],
  ['channels:read, groups:read', 'Finds the channels you add, and checks that it is in them.'],
  ['app_mentions:read', 'Hears when someone mentions it.'],
  ['users:read, users:read.email', 'Knows who is asking, by their name and confirmed email.'],
  ['channels:history, groups:history, im:history, mpim:history', 'Reads the conversation it is asked in. In channels marked “reads”, also what people write there. Slack sends every message of the channels it is in; GitSpace throws away the others.'],
  ['mpim:read', 'Sees the group messages it is in. It answers one only when mentioned.'],
  ['assistant:write', 'Only with Agents & AI Apps on: starter questions, “is thinking…” and titles.'],
];
/** How many channels show before the rest fold. */
const CHANNELS_SHOWN = 8;

/** What Slack's callback said, read once from the address and then dropped from it. */
function callbackOutcome(): { refusal: string | null } | null {
  const params = new URLSearchParams(window.location.search);
  const outcome = params.get('slack');
  if (outcome !== 'installed' && outcome !== 'error') return null;
  const message = params.get('message');
  const url = new URL(window.location.href);
  url.searchParams.delete('slack');
  url.searchParams.delete('message');
  navigateProductUrl(url, 'replace');
  return { refusal: outcome === 'error' ? message ?? 'Slack did not finish the install.' : null };
}

export function SlackPage({ heading, projects }: Pick<SettingsPageProps, 'projects'> & { heading: SettingsHeading }) {
  const { project, picker } = useSettingsProject(projects);
  const [state, setState] = useState<SlackState | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [flow, setFlow] = useState<SlackFlow | null>(null);
  const [all, setAll] = useState(false);
  const [switching, setSwitching] = useState(false);
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Undo the change'));
  useEffect(() => {
    let live = true;
    const outcome = callbackOutcome();
    if (outcome?.refusal) failed(outcome.refusal);
    void rpcClient.slack.get({}).then((read) => {
      if (!live) return;
      if (read.status === 'error') { setProblem(refusalOf(read.error, 'Read the Slack app')); return; }
      setState(read.value);
      const team = read.value.app?.installation?.teamName;
      if (outcome && outcome.refusal === null && team) said(`GitSpace is in ${team}. Invite it to a channel, then add the channel here.`);
    });
    return () => { live = false; };
  }, []);
  const app = state?.app ?? null;
  const installation = app?.installation ?? null;
  const dialog = flow && state ? <SlackDialog key={flow.kind} flow={flow} state={state} projects={projects} line={{ said, failed }} onState={setState} onClose={() => setFlow(null)} /> : null;
  if (state === null || app === null || installation === null) return <SettingsCanvas {...heading} line={line}>
    {problem ? <FlowError>{problem}</FlowError> : state === null ? <EmptyState title="Loading Slack…" />
      : app === null ? <EmptyState title="Slack isn’t set up yet." description="Create the app in Slack from GitSpace’s manifest, paste back its credentials, then install it." action={<Button variant="primary" onClick={() => setFlow({ kind: 'setup', step: 0 })}>Set up…</Button>} />
      : <EmptyState title="Slack isn’t installed yet." description="Your credentials are saved. Install the app to start using it." action={<Button variant="primary" onClick={() => setFlow({ kind: 'setup', step: 2 })}>Install…</Button>} />}
    {dialog}
  </SettingsCanvas>;
  const { teamName, installedBy, installedAt, update } = installation;
  const projectName = (id: string) => projects.find((entry) => entry.id === id)?.name ?? 'a project you can’t see';
  const listed = project === null ? state.channels : state.channels.filter((channel) => channel.projectIds.includes(project));
  const shown = all || listed.length <= CHANNELS_SHOWN ? listed : listed.slice(0, CHANNELS_SHOWN);
  // An app from before the assistant answers only mentions; one that lacks its panel's permission only lacks the panel.
  const lacksAnswers = update !== null && SLACK_ASSISTANT_SCOPES.some((scope) => update.scopes.includes(scope));
  const lacksPanel = update !== null && SLACK_ASSISTANT_VIEW_SCOPES.some((scope) => update.scopes.includes(scope));
  const setPanel = async (enabled: boolean) => { setState(await valueOf(rpcClient.slack.assistantView.set({ enabled }))); };
  const togglePanel = async () => {
    const on = !app.assistantView;
    setSwitching(true);
    await makeChange({ said, failed }, 'Change Slack’s Agents & AI Apps', () => setPanel(on), on ? 'Slack’s Agents & AI Apps is on. Update the app in Slack to start it.' : 'Slack’s Agents & AI Apps is off.', () => setPanel(!on));
    setSwitching(false);
  };
  const add = <Button variant="primary" leadingIcon={glyph(Plus)} onClick={() => setFlow({ kind: 'channel', channel: null })}>Add channel…</Button>;
  return <SettingsCanvas {...heading} picker={picker} line={line} actions={add}>
    <div className="flex flex-col gap-8">
      {update ? <div data-slack-update=""><Callout warn title="Reinstall the Slack app." actions={<Button variant="primary" size="compact" onClick={() => setFlow({ kind: 'update' })}>Reinstall…</Button>}>
        <span>{lacksAnswers ? 'It was made from an older manifest. Until you do, it answers only mentions, in fixed sentences, and no direct messages.' : 'Slack’s assistant panel is off until you do. Everything else works.'}</span>
      </Callout></div> : null}
      <Section title={`Channels · ${listed.length}`} description="Each channel gets the updates you pick. In channels marked “reads”, GitSpace also reads messages.">
        {listed.length ? <Rows label="Channels">{shown.map((channel, index) => <Row key={channel.channelId} index={index}
          title={<span data-slack-channel={channel.name} className="font-mono">#{channel.name}</span>}
          description={[channel.description, channel.projectIds.map(projectName).join(', '), `added by ${channel.addedBy}`].filter(Boolean).join(' · ')}
          extra={<span className="mt-1.5 flex flex-wrap gap-1">{channel.kinds.map((kind) => <Pill key={kind} tone={READING_KINDS[kind] ? 'violet' : 'gray'}>{SLACK_POST_LABEL[kind]}{READING_KINDS[kind] ? ' · reads' : ''}</Pill>)}</span>}>
          <Button variant="tertiary" size="compact" aria-label={`Edit #${channel.name}…`} onClick={() => setFlow({ kind: 'channel', channel })}>Edit…</Button>
        </Row>)}</Rows> : <EmptyState title={project === null ? 'No channels yet.' : `No channels for ${projectName(project)} yet.`} description="Add a channel to start posting to it." />}
        {listed.length > shown.length || (all && listed.length > CHANNELS_SHOWN) ? <div><Button variant="ghost" size="compact" aria-expanded={all} onClick={() => setAll((now) => !now)}>{all ? 'Show fewer' : `Show all ${listed.length} channels`}</Button></div> : null}
      </Section>
      <Section title="The app" description="One bot for the team. It answers with what the person asking can see in GitSpace. A change it suggests is made only when a teammate linked to Slack presses Do it, as that person.">
        <Rows label="The app">
          <Row title="GitSpace for Slack" description={`${teamName} · installed by ${installedBy} on ${dateText(installedAt)}. ${update ? 'Update it to use everything below.' : 'Answers mentions and direct messages.'}`}>
            <Button variant="tertiary" size="compact" onClick={() => setFlow({ kind: 'disconnect' })}>Disconnect…</Button>
          </Row>
          <Row title={<span data-slack-assistant-view="">Slack’s Agents & AI Apps</span>} description={app.assistantView && lacksPanel ? 'It starts once you update the app. Until then direct messages are answered as before.' : 'People can open GitSpace in Slack’s assistant panel, beside a conversation, with three questions to start from.'}>
            <Switch label={app.assistantView ? 'On' : 'Off'} aria-label="Slack’s Agents & AI Apps" checked={app.assistantView} disabled={switching} onToggle={() => void togglePanel()} />
          </Row>
          <Row title="Assistant model" description="Answers mentions and direct messages. It is chosen on the team’s Inference page.">
            <Button variant="tertiary" size="compact" onClick={() => { const url = settingsForUrl('inference', null); url.searchParams.set(SETTINGS_PART_PARAM, 'assistant'); navigateProductUrl(url); }}>Choose it under Inference</Button>
          </Row>
        </Rows>
        <Fold label="The app’s manifest">
          <pre data-slack-manifest-json="" className="max-h-64 overflow-auto rounded-lg bg-muted p-3 font-mono text-caption">{state.manifest}</pre>
          <div><CopyManifest manifest={state.manifest} /></div>
        </Fold>
        <Fold label="What each Slack permission is for">
          <dl data-slack-scopes="" className="flex flex-col gap-2 text-caption">{SCOPE_REASONS.map(([scopes, reason]) => <div key={scopes}><dt className="font-mono text-foreground">{scopes}</dt><dd className="text-muted-foreground">{reason}</dd></div>)}</dl>
          <Hint>GitSpace keeps the answers it wrote, who asked, and what each conversation is about. A message it reads to answer someone isn’t kept. What it keeps of a channel it reads is in that channel’s dialog.</Hint>
        </Fold>
      </Section>
    </div>
    {dialog}
  </SettingsCanvas>;
}
