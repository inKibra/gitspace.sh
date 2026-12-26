// First steps: what helps somebody new get their agents ready, as a list they can leave and come back to
// (`settings.steps`). A step opens the page it is about and ticks itself once that is done there, whoever does it. The
// page then leads back to the list. Someone without a list sees nothing of this.
import { accountLiveKey } from '@gitspace/protocol/live-notice';
import { FIRST_STEPS, type FirstStep, type FirstStepsChange, type FirstStepsView, type FirstStepView } from '@gitspace/protocol/first-steps';
import { Button, ThinkingIndicator } from '@gitspace/ui';
import { Check } from '@untitledui/icons';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { EmptyState, PageCanvas } from '../GitSpaceShell.js';
import { liveState } from '../live-notices.js';
import { navigateProductUrl, settingsForUrl, SETTINGS_PART_PARAM, type SettingsPageId } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import { useSynchronizedResource } from '../SynchronizationProvider.js';
import { SettingsCanvas, useChangeLine, type SettingsHeading } from './frame.js';
import { valueOf } from './page-parts.js';
import { FlowError, Hint, refusalOf } from './team-kit.js';

const stepsSource = liveState('settings:first-steps', ['people', 'machines', 'inference', 'needs-you'].map(accountLiveKey), (signal) => rpcClient.settings.steps.get({}, { signal }));
/** How often the list is read while the step opened from it is not done: most of what a step is about sends no notice. */
const READ_EVERY_MS = 5_000;
/** The step opened from the list, kept in this tab: connecting GitHub or an app leaves GitSpace and comes back. */
const OPENED_KEY = 'gitspace.first-step';

const STEP_PAGE: Readonly<Record<FirstStep, { page: SettingsPageId; part?: string }>> = {
  name: { page: 'domains' }, github: { page: 'github' }, inference: { page: 'inference' }, machine: { page: 'machines' }, invite: { page: 'people' },
  git: { page: 'profile', part: 'git' }, passkey: { page: 'passkeys' }, secrets: { page: 'my-secrets' }, skill: { page: 'my-skills' }, plugin: { page: 'my-plugins' }, chrome: { page: 'my-browsers' }, account: { page: 'my-inference' },
};
/** A step's title and the line under it, unless the list says what it is about in particular (`about`). */
function wordsOf({ id, about }: FirstStepView, { steps, code }: FirstStepsView): { title: string; text: string } {
  switch (id) {
    case 'name': return { title: 'Name the team', text: 'The address people open it at. It can’t be changed later' };
    case 'github': return { title: 'Connect GitHub', text: 'So agents can read and push to your repositories' };
    case 'inference': return { title: 'Set up the default inference profile', text: 'Which models agents may use, and what connects them' };
    case 'machine': return { title: 'Add a machine', text: 'A cloud machine, or a computer you have' };
    case 'invite': return { title: steps.some((step) => step.id === 'github' && step.done) ? 'Invite people, or let them join with GitHub' : 'Invite people', text: 'You can do this at any time' };
    case 'git': return { title: 'Check the name and email on your commits', text: 'Agents commit as you' };
    case 'passkey': return { title: 'Add a passkey', text: 'Your fingerprint, face or a security key, so you can approve what agents ask for' };
    case 'secrets': return { title: 'Add the secrets your projects ask you for', text: about ?? '' };
    case 'skill': return code ? { title: 'Tell your agents how you write commit messages', text: 'A short note they read each time they commit' } : { title: 'Tell your agents how you like screens to look', text: 'A short note they read each time they change a screen' };
    case 'plugin': return { title: 'Connect an app you use, such as Figma', text: 'So agents can use it as you' };
    case 'chrome': return { title: 'Let agents use your own Chrome', text: 'On your computer. Agents have a cloud browser without it' };
    case 'account': return { title: 'Connect your own Claude or ChatGPT subscription', text: about ?? '' };
  }
}

export interface FirstSteps {
  /** The viewer's list; null when they have none, undefined until it is read. */
  view: FirstStepsView | null | undefined;
  error: string | null;
  /** The step they opened from the list. */
  opened: FirstStep | null;
  open(step: FirstStep): void;
  /** Changes the list, and rejects with why it could not. */
  change(change: FirstStepsChange): Promise<void>;
  refresh(): Promise<void>;
}
export const FirstStepsContext = createContext<FirstSteps | null>(null);

/** Reads the viewer's first steps for Settings, which shows `page`: once, on what a step may be about, and every few
 * seconds while the step they opened is not done. */
export function FirstStepsProvider({ page, children }: { page: SettingsPageId; children: ReactNode }) {
  const read = useSynchronizedResource('settings:first-steps', stepsSource);
  const view = read.value;
  const [opened, setOpened] = useState<FirstStep | null>(() => { const kept = window.sessionStorage.getItem(OPENED_KEY); return FIRST_STEPS.find((id) => id === kept) ?? null; });
  useEffect(() => {
    if (opened === null) window.sessionStorage.removeItem(OPENED_KEY);
    else window.sessionStorage.setItem(OPENED_KEY, opened);
  }, [opened]);
  const refresh = useRef(read.refetch);
  refresh.current = read.refetch;
  const under = opened !== null && STEP_PAGE[opened].page === page && view?.steps.some(({ id, done }) => id === opened && !done) === true;
  useEffect(() => {
    if (!under) return;
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void refresh.current(); }, READ_EVERY_MS);
    return () => window.clearInterval(timer);
  }, [under]);
  // The list again: the step was left, done or not.
  const listed = page === 'start', has = view != null;
  useEffect(() => {
    if (!listed) return;
    setOpened(null);
    if (has) void refresh.current();
  }, [listed]);
  const open = (step: FirstStep) => {
    const { page: to, part } = STEP_PAGE[step], url = settingsForUrl(to, null);
    if (part !== undefined) url.searchParams.set(SETTINGS_PART_PARAM, part);
    setOpened(step);
    navigateProductUrl(url);
  };
  const change = async (next: FirstStepsChange) => {
    await valueOf(rpcClient.settings.steps.set(next));
    if (next.kind === 'dismiss') setOpened(null);
    await read.refetch();
  };
  return <FirstStepsContext.Provider value={{ view, error: read.transportError === null ? null : refusalOf(read.transportError, 'Read your first steps'), opened, open, change, refresh: read.refetch }}>{children}</FirstStepsContext.Provider>;
}

/** The list's own name: the team's first Owner sets up the team with it. A new team has only its Owner's name. */
export function useStepsTitle(): string {
  return useContext(FirstStepsContext)?.view?.steps.some(({ whose }) => whose === 'team') ? 'Set up your team' : 'Get your agents ready';
}

/** Heads the page of the step just done with the way back to the list. */
export function StepDone({ page }: { page: SettingsPageId }) {
  const steps = useContext(FirstStepsContext);
  if (steps === null || steps.opened === null || STEP_PAGE[steps.opened].page !== page || steps.view === undefined) return null;
  const { view, opened } = steps;
  if (view?.steps.some(({ id, done }) => id === opened && !done)) return null;
  // It stays in view under a long page's own index: what was just done may be far down.
  return <div data-step-done={opened} className="sticky top-14 z-10 mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl bg-muted px-4 py-2.5 text-body text-foreground">
    <Tick done /><span role="status" className="min-w-0 flex-1">{view === null ? 'Done. That was the last step.' : 'Done.'}</span>
    <Button variant="tertiary" size="compact" onClick={() => navigateProductUrl(settingsForUrl(view === null ? 'needs' : 'start', null))}>{view === null ? 'Go to Needs you' : 'Back to your steps'}</Button>
  </div>;
}

function Tick({ done }: { done: boolean }) {
  return <span aria-hidden className={`grid size-5 shrink-0 place-items-center rounded-full ${done ? 'bg-foreground text-background' : 'shadow-[inset_0_0_0_1.5px_var(--border)]'}`}>{done ? <Check size={12} strokeWidth={2.5} /> : null}</span>;
}
function Steps({ label, steps, view, onOpen }: { label: string; steps: readonly FirstStepView[]; view: FirstStepsView; onOpen(step: FirstStep): void }) {
  return <ol aria-label={label} className="flex flex-col divide-y divide-border overflow-hidden rounded-xl bg-card shadow-[inset_0_0_0_1px_var(--border)]">{steps.map((step) => {
    const { title, text } = wordsOf(step, view);
    return <li key={step.id} data-step={step.id} className="flex min-w-0 items-center gap-3 px-4 py-3">
      <Tick done={step.done} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 [overflow-wrap:anywhere]">
        <span className={`text-body font-medium ${step.done ? 'text-muted-foreground' : 'text-foreground'}`}>{step.optional ? <span className="font-normal text-muted-foreground">Optional: </span> : null}{title}</span>
        <span className="text-caption text-muted-foreground">{text}</span>
      </span>
      {step.done ? <span className="shrink-0 text-caption text-muted-foreground">Done</span> : <Button variant="tertiary" size="compact" aria-label={`Open: ${title}`} onClick={() => onOpen(step.id)}>Open</Button>}
    </li>;
  })}</ol>;
}

/** Settings › First steps. */
export function FirstStepsPage({ heading }: { heading: SettingsHeading }) {
  const steps = useContext(FirstStepsContext);
  const title = useStepsTitle();
  const [leaving, setLeaving] = useState(false);
  const { line, failed } = useChangeLine((error) => refusalOf(error, 'Dismiss your first steps'));
  const view = steps?.view;
  const next = () => navigateProductUrl(settingsForUrl('needs', null));
  if (steps !== null && view === undefined) return <SettingsCanvas kicker={heading.kicker} title={title}>
    {steps.error === null ? <Hint>Loading your first steps…</Hint> : <div className="flex flex-col items-start gap-2"><FlowError>{steps.error}</FlowError><Button variant="tertiary" size="compact" onClick={() => void steps.refresh()}>Try again</Button></div>}
  </SettingsCanvas>;
  if (steps === null || view == null) return <SettingsCanvas kicker={heading.kicker} title="You’re ready" description="There is nothing left to set up."><div><Button variant="primary" onClick={next}>Go to Needs you</Button></div></SettingsCanvas>;
  const team = view.steps.filter(({ whose }) => whose === 'team'), yours = view.steps.filter(({ whose }) => whose === 'yours');
  const left = view.steps.some(({ done, optional }) => !done && !optional);
  const dismiss = async () => {
    setLeaving(true);
    try { await steps.change({ kind: 'dismiss' }); next(); }
    catch (error) { failed(refusalOf(error, 'Dismiss your first steps')); setLeaving(false); }
  };
  return <SettingsCanvas kicker={heading.kicker} title={title} line={line} description={`${team.length ? 'A few steps, and agents can start work.' : 'What helps agents work the way you do.'} Each one ticks itself when it is done.`}
    actions={<Button variant={left ? 'tertiary' : 'primary'} loading={leaving} disabled={leaving} onClick={() => void dismiss()}>{left ? 'Dismiss' : 'Finish'}</Button>}>
    <div className="flex flex-col gap-6">
      {team.length ? <>
        <section className="flex flex-col gap-2"><h2 className="text-body font-semibold text-foreground">For the team</h2><Steps label="For the team" steps={team} view={view} onOpen={steps.open} /></section>
        <section className="flex flex-col gap-2"><h2 className="text-body font-semibold text-foreground">For you</h2><Steps label="For you" steps={yours} view={view} onOpen={steps.open} /></section>
      </> : <Steps label="Steps" steps={yours} view={view} onOpen={steps.open} />}
      {team.length === 0 && view.machine !== null ? <Hint>You don’t need to add a machine. Your team’s {view.machine} runs your work.</Hint> : null}
    </div>
  </SettingsCanvas>;
}

/** Under a person's commit author, while checking it is a step of theirs: it needs no change. */
export function KeepCommitAuthor() {
  const steps = useContext(FirstStepsContext);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!steps?.view?.steps.some(({ id, done }) => id === 'git' && !done)) return null;
  const keep = async () => {
    setSaving(true);
    try { await steps.change({ kind: 'keep', step: 'git' }); }
    catch (cause) { setError(refusalOf(cause, 'Finish this step')); }
    finally { setSaving(false); }
  };
  return <div className="flex flex-col items-start gap-1.5"><Button variant="tertiary" size="compact" loading={saving} disabled={saving} onClick={() => void keep()}>It’s right as it is</Button>{error === null ? null : <FlowError>{error}</FlowError>}</div>;
}

/** The first time somebody opens GitSpace: makes what the team starts with (`onPrepare`) and begins their steps
 * (`onBegun`). Without the first, work starts all the same, so it may be passed over. */
export function FirstRun({ onPrepare, onBegun }: { onPrepare(): Promise<void>; onBegun(): Promise<void> }) {
  const [failure, setFailure] = useState<{ text: string; prepared: boolean } | null>(null);
  const latest = useRef({ onPrepare, onBegun });
  latest.current = { onPrepare, onBegun };
  const begin = async () => {
    setFailure(null);
    try {
      await valueOf(rpcClient.settings.steps.set({ kind: 'begin' }));
      await latest.current.onBegun();
    } catch (error) { setFailure({ text: refusalOf(error, 'Begin your first steps'), prepared: true }); }
  };
  const run = async () => {
    setFailure(null);
    try { await latest.current.onPrepare(); }
    catch (error) { setFailure({ text: `GitSpace couldn’t make the project that holds its own source. ${refusalOf(error, 'Make the team’s GitSpace project')}`, prepared: false }); return; }
    await begin();
  };
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void run();
  }, []);
  return <PageCanvas>{failure === null ? <EmptyState icon={<ThinkingIndicator />} title="Getting GitSpace ready…" description="This happens once." />
    : <EmptyState title="GitSpace isn’t ready yet" description={failure.text} action={<span className="flex flex-wrap items-center justify-center gap-2">
      <Button variant="primary" onClick={() => void (failure.prepared ? begin() : run())}>Try again</Button>
      {failure.prepared ? null : <Button variant="ghost" onClick={() => void begin()}>Go on without it</Button>}
    </span>} />}</PageCanvas>;
}
