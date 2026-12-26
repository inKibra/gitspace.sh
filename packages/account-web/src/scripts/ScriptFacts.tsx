// What an approved-script version is, as its approval card shows it (TEAMS-DESIGN §14, approvals map §4c): its body
// with its content hash, the diff from the newest earlier approved version, each secret with whether the viewer could
// use it, then its typed inputs, prompts, network destinations, machine profile and where it runs.
import type { ReactNode } from 'react';
import type { ScriptInput, ScriptPrompt, ScriptReview } from '@gitspace/protocol/approved-scripts';
import { lineDiff } from '@gitspace/protocol/environment-revisions';
import { PROJECT_HOME_SCRIPT } from '@gitspace/protocol/project-home';
import { GitSpaceMarkdown } from '../GitSpaceMarkdown.js';
import { Pill } from '../settings/team-kit.js';

/** `text` as a fenced Markdown code block in `language`, its fence longer than any backtick run inside. */
export function fenced(text: string, language: string): string {
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/gu), (match) => match[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${text}\n${fence}`;
}

/** Whether `body` runs a file by a relative path (`./x`, `scripts/x.ts`): code in the agent's working copy, which the
 * agent can change after approval (approvals map Q-V3). */
export function runsWorkingCopyCode(body: string): boolean {
  return /(?:^|[\s;&|(=])(?:\.{1,2}\/|[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)[A-Za-z0-9_./-]+/mu.test(body);
}

function inputLabel(input: ScriptInput): string {
  return input.kind === 'enum' ? `one of ${input.values.join(' · ')}` : `matches ${input.pattern} · e.g. ${input.example}`;
}

function promptLabel(prompt: ScriptPrompt): string {
  const shape = prompt.kind === 'choice' ? ` · ${prompt.choices.join(' / ')}` : (prompt.kind === 'code' || prompt.kind === 'password') && prompt.pattern ? ` · ${prompt.pattern}` : '';
  const who = prompt.answeredBy === 'holder' ? 'the workspace’s holder (a bot’s sponsor)' : 'anyone in the approval’s scope';
  return `${prompt.label}${shape} · answered by ${who}`;
}

function Block({ label, children }: { label: string; children: ReactNode }) {
  return <div className="grid grid-cols-1 gap-x-3 gap-y-1 text-caption sm:grid-cols-[8.5rem_minmax(0,1fr)]"><span className="text-muted-foreground">{label}</span><div className="flex min-w-0 flex-col gap-1 text-foreground">{children}</div></div>;
}
const none = (text: string) => <span className="text-muted-foreground">{text}</span>;

/** The facts of version `review.n` for the viewer `review.viewer`. */
export function ScriptFacts({ review }: { review: ScriptReview }) {
  const version = review.script.versions.find((entry) => entry.n === review.n);
  if (version === undefined) return null;
  const { manifest } = version;
  const diff = review.previous === null ? null : lineDiff(review.previous.body.split('\n'), version.body.split('\n')).join('\n');
  const home = review.script.name === PROJECT_HOME_SCRIPT && review.script.scope === 'project';
  return <div data-script-facts="" className="flex flex-col gap-2.5">
    <Block label="Content">
      <div data-script-body="" className="max-h-72 min-w-0 overflow-auto rounded-[10px] text-[12px]"><GitSpaceMarkdown>{fenced(version.body, 'bash')}</GitSpaceMarkdown></div>
      <span className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]" data-script-hash="">{version.contentHash.replace('sha256:', 'sha256 #')}</span>
    </Block>
    {review.previous === null || diff === null ? null : <Block label={`Changes since v${review.previous.n}`}>
      <div data-script-diff="" className="max-h-72 min-w-0 overflow-auto rounded-[10px] text-[12px]"><GitSpaceMarkdown>{fenced(diff, 'diff')}</GitSpaceMarkdown></div>
    </Block>}
    <Block label="Secrets">{review.secrets.length ? review.secrets.map((secret) => <span key={secret.name} data-script-secret={secret.name} data-secret-refused={secret.refusal === null ? undefined : ''} className="flex flex-col gap-0.5">
      <span className="flex flex-wrap items-center gap-1.5"><span className="font-mono">{secret.name}</span>
        <Pill tone={secret.refusal === null ? 'blue' : 'amber'}>{secret.refusal === null ? `${review.viewer} may use it` : `${review.viewer} can’t use it`}</Pill>
        <span className="text-[11.5px] text-muted-foreground">{secret.rule ?? 'Not set in this project'}</span></span>
      {secret.refusal === null ? null : <span className="text-[11.5px] text-muted-foreground">{secret.refusal}</span>}
    </span>) : none('None')}
      {home && review.secrets.length ? <><span data-shared-secrets="" className="text-[11.5px] text-[#b54708]">Everyone who can work in this project may end up able to read {review.secrets.map((secret) => secret.name).join(', ')}: the base branch’s code and its packages run with {review.secrets.length === 1 ? 'it' : 'them'}, and what they leave goes to every new workspace. Approve only tokens that can do no more than read packages.</span>
        <span data-unheld-secrets="" className="text-[11.5px] text-muted-foreground">GitSpace runs this script by itself, while nobody holds a workspace. Approving lets it use {review.secrets.map((secret) => secret.name).join(', ')} then. That is for this script only: each secret’s rule stays as it is for everything else.</span></> : null}</Block>
    <Block label="Inputs">{manifest.inputs.length ? manifest.inputs.map((input) => <span key={input.name}><span className="font-mono">{input.name}</span> <span className="text-muted-foreground">{inputLabel(input)}</span></span>) : none('None')}</Block>
    <Block label="Network">{manifest.network.length ? <><span className="font-mono">{manifest.network.join(' · ')}</span><span className="text-[11.5px] text-muted-foreground">Declared, not enforced.</span></> : none('None declared')}</Block>
    <Block label="Machine profile">{manifest.profile === null ? none('Any machine') : <span className="font-mono">{manifest.profile}</span>}</Block>
    <Block label="Asks while running">{manifest.prompts.length ? <>{manifest.prompts.map((prompt) => <span key={prompt.name} data-script-prompt={prompt.name}><span className="font-mono">{prompt.name}</span> <Pill>{prompt.kind}</Pill> <span className="text-muted-foreground">{promptLabel(prompt)}</span></span>)}
      <span className="text-[11.5px] text-muted-foreground">Answers go straight into the process’s input, never into the transcript or the model.</span></> : none('Nothing')}</Block>
    <Block label="Runs in">{home ? <><span>A sandbox of its own with a fresh checkout of the base branch, on each machine the project is in use on. New workspaces start with a copy of all it leaves in its home folder.</span>
      <span data-working-copy-warning="" className="text-[11.5px] text-[#b54708]">It runs the base branch’s code and its packages’ install steps, which this approval doesn’t fix.</span></>
      : <><span>The agent’s working copy. The approval covers this content and what it declares; anything else it calls is the agent’s code.</span>
        {runsWorkingCopyCode(version.body) ? <span data-working-copy-warning="" className="text-[11.5px] text-[#b54708]">Runs working-copy code the agent can change{manifest.secrets.length ? ': approving gives it these secrets' : ''}.</span> : null}</>}</Block>
  </div>;
}
