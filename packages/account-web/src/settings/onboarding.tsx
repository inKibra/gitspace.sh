// First-run setup: profile, machine, inference, voice, the runtime's shared settings, Git and new work, one step at a
// time. It edits the settings draft, saved at each step; Team › Runtime opens it again. The inference step reads and
// changes the team's default profile itself (`inference-setup.tsx`).
import type { UserSettings } from '@gitspace/protocol';
import { Badge, Button } from '@gitspace/ui';
import { Zap } from '@untitledui/icons';
import { useState } from 'react';
import { PageCanvas, PageHeader } from '../GitSpaceShell.js';
import { installDomains } from '../install-domains.js';
import { VoiceSetup } from '../SpeechSettings.js';
import { useAccountHandle, useViewer } from '../SynchronizationProvider.js';
import { useChangeLine } from './frame.js';
import { InferenceSetup, type InferenceGate } from './inference-setup.js';
import { MachineSetup, NewWorkSetup } from './machines.js';
import { GitSetup, YouSection } from './profile.js';
import type { SettingsPageProps } from './props.js';
import { RuntimeSettings, RuntimeState } from './runtime.js';
import { FlowError, refusalOf, Row, RowField, Rows, Section } from './team-kit.js';

type StepId = 'profile' | 'machines' | 'inference' | 'voice' | 'runtime' | 'git' | 'defaults';
interface Step { id: StepId; kicker: string; title: string; description: string }
const FIRST: Step = { id: 'profile', kicker: 'Team', title: 'Your GitSpace profile', description: 'Who you are here, and the team’s address. Every machine shares them.' };
const STEPS: readonly Step[] = [
  FIRST,
  { id: 'machines', kicker: 'Machines', title: 'Machines', description: 'Where workspaces run. You can add more later, under Settings › Machines.' },
  { id: 'inference', kicker: 'Inference', title: 'Models for your agents', description: 'What the team’s default profile may use, and who runs it. You find it again under Settings › Inference.' },
  { id: 'voice', kicker: 'Voice', title: 'Pick a voice', description: 'The voice that reads walkthroughs aloud, kept in the team’s default inference profile.' },
  { id: 'runtime', kicker: 'Runtime', title: 'How agents run', description: 'For every agent in the team, whichever inference profile it uses. You can leave this as it is; it is under Settings › Runtime.' },
  { id: 'git', kicker: 'Git', title: 'Git', description: 'Who signs your commits, your GitHub, and the SSH key your own machines use. Team machines’ SSH key is under Settings › GitHub.' },
  { id: 'defaults', kicker: 'New work', title: 'New work', description: 'You can change this later on a machine, under Settings › Machines.' },
];

/** The team's handle, which names its address. Its Owner (or anyone, where the server names no people) reserves it once;
 * anyone else reads it. */
function HandleField({ settings, teamHandle, onChange }: Pick<SettingsPageProps, 'settings' | 'onChange'> & { teamHandle: string | null }) {
  const viewer = useViewer();
  const owner = viewer === null || viewer.principalId === viewer.owner.principalId;
  const reserved = settings.profile.handle ?? teamHandle;
  const domain = installDomains().account;
  return <Section title="The team’s address"><Rows label="The team’s address">
    {owner && teamHandle === null ? <Row title="GitSpace handle" description="Lower-case letters, digits and dashes. It can’t be changed once it is reserved.">
      <RowField className="w-44" label="GitSpace handle" placeholder="handle" value={settings.profile.handle ?? ''} onChange={(value) => onChange({ ...settings, profile: { ...settings.profile, handle: value.toLowerCase().replace(/[^a-z0-9-]/g, '') || null } })} />
      <span className="text-caption text-muted-foreground">.{domain}</span>
    </Row> : <Row title="GitSpace handle" description={reserved === null ? 'The team’s Owner reserves it.' : 'The team’s, for good.'}><span className="font-mono text-caption text-foreground">{reserved === null ? 'Not reserved yet' : `${reserved}.${domain}`}</span></Row>}
  </Rows></Section>;
}

export function OnboardingPage(props: SettingsPageProps) {
  const { settings, saving, error, onChange, onSave, onComplete } = props;
  const teamHandle = useAccountHandle();
  const [at, setAt] = useState(0);
  const [gate, setGate] = useState<InferenceGate>('loading');
  const { line, said, failed } = useChangeLine((cause) => refusalOf(cause, 'Save the setting'));
  const step = STEPS[at] ?? FIRST;
  const last = at === STEPS.length - 1;
  const profileIncomplete = step.id === 'profile' && (!settings.profile.displayName.trim() || (teamHandle === null && !settings.profile.handle));
  // Setup goes on from Inference once the default profile's main model runs.
  const inferenceIncomplete = step.id === 'inference' && gate !== 'ready';
  // With no provider there is nothing else to do on this step; the Inbox lists the missing provider until one connects.
  const inferenceSkippable = step.id === 'inference' && gate === 'connect';
  // A refused save says why in the header (`error`), and the step stays.
  const advance = async (): Promise<void> => {
    try {
      if (last) await onComplete({ ...settings, onboardingComplete: true });
      else { await onSave(settings); setAt((value) => value + 1); }
    } catch { return; }
  };
  const content = () => {
    switch (step.id) {
      case 'machines': return <MachineSetup {...props} />;
      case 'inference': return <InferenceSetup onGate={setGate} />;
      case 'voice': return <VoiceSetup />;
      case 'runtime': return <>{line}<RuntimeSettings items={props.runtimeSettings} line={{ said, failed }} onSet={props.onSetRuntimeSetting} /></>;
      case 'git': return <GitSetup {...props} />;
      case 'defaults': return <NewWorkSetup {...props} />;
      case 'profile': {
        const profile = (displayName: string): UserSettings => ({ ...settings, profile: { ...settings.profile, displayName } });
        return <>
          <YouSection settings={settings} name={settings.profile.displayName} nameError={null} onName={(displayName) => onChange(profile(displayName))} onAppearance={(appearance) => onChange({ ...settings, defaults: { ...settings.defaults, appearance } })} />
          <HandleField settings={settings} teamHandle={teamHandle} onChange={onChange} />
        </>;
      }
    }
  };
  return <div className="flex min-h-0 flex-1 flex-col bg-background text-foreground"><PageCanvas>
    <div className="flex items-center justify-between gap-4 pb-4">
      <span className="flex items-center gap-2 text-body font-semibold text-foreground"><Zap width={16} height={16} strokeWidth={1.5} />GitSpace</span>
      <span className="flex items-center gap-3">{error ? <FlowError>{error}</FlowError> : saving ? <span className="text-caption text-muted-foreground">Saving…</span> : null}<Badge color="gray"><span className="tabular-nums">{at + 1} of {STEPS.length}</span></Badge></span>
    </div>
    <PageHeader kicker={step.kicker} title={step.title} description={step.description} actions={<>
      {step.id === 'runtime' ? <RuntimeState runtimeSync={props.runtimeSync} runtimeGeneration={props.runtimeGeneration} /> : null}
      <span aria-hidden className="flex items-center gap-1.5">{STEPS.map(({ id }, index) => <i key={id} className={`h-1.5 w-1.5 rounded-full ${index === at ? 'bg-foreground' : 'bg-border'}`} />)}</span>
    </>} />
    <div className="flex flex-col gap-8">
      {content()}
      {last ? <Section title="Your GitSpace source"><Rows label="Your GitSpace source"><Row title="GitSpace is included" description="The team always has the GitSpace source project. Open it on a machine when you want to change GitSpace; setup needs neither a machine nor GitHub."><Badge color="green">Included</Badge></Row></Rows></Section> : null}
    </div>
    <footer className="mt-10 flex items-center justify-between gap-4 border-t border-border pt-6">
      <Button variant="secondary" disabled={at === 0 || saving} onClick={() => setAt((value) => value - 1)}>Back</Button>
      <span className="flex flex-wrap items-center justify-end gap-3 max-md:min-w-0 max-md:flex-1">
        {inferenceSkippable ? <>
          <span className="text-caption text-muted-foreground max-md:w-full max-md:text-right">Agents can’t run until a provider is connected.</span>
          <Button variant="secondary" className="shrink-0" disabled={saving} onClick={() => void advance()}>Skip for now</Button>
        </> : null}
        <Button variant="primary" disabled={profileIncomplete || inferenceIncomplete || saving} onClick={() => void advance()}>{last ? saving ? 'Finishing setup…' : 'Open GitSpace' : 'Continue'}</Button>
      </span>
    </footer>
  </PageCanvas></div>;
}
