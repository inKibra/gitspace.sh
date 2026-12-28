// One version of an approved script as whoever decides it reads it: what it runs, with every file of the agent's working
// copy it runs (opened here, which approving needs), and what it can reach. Settings' side panel, the approval card and the
// confirmation page draw these.
import { Button } from '@gitspace/ui';
import { ArrowRight, CheckCircle } from '@untitledui/icons';
import { useEffect, useState, type ReactNode } from 'react';
import type { OpenedScriptFile, ScriptFileView, ScriptInput, ScriptPrompt, ScriptReview, ScriptStanding, ScriptVersionView } from '@gitspace/protocol/approved-scripts';
import { lineDiff } from '@gitspace/protocol/environment-revisions';
import { ColouredCode, scriptLanguage, useChangedLines } from '../code-colours.js';
import { inspectionUrl, navigateProductUrl } from '../routes.js';
import { PanelSection } from '../settings/list.js';
import { Callout, FlowDialog, FlowError, Hint, Summary } from '../settings/team-kit.js';
import type { ScriptActions } from './script-actions.js';

/** A version as the viewer may decide it (`review`) and what surrounds it (`standing`: its files and requests, null until
 * read). `openFile` marks the file opened. */
export interface ScriptVersionRead { review: ScriptReview | null; standing: ScriptStanding | null; error: string | null; reload(): void; openFile(path: string): Promise<OpenedScriptFile | string> }

/** Reads version `n` of `scriptId` (null: its newest); nothing while `scriptId` is null. */
export function useScriptVersion(scriptId: string | null, n: number | null, actions: ScriptActions): ScriptVersionRead {
  const [read, setRead] = useState<{ review: ScriptReview | null; standing: ScriptStanding | null; error: string | null }>({ review: null, standing: null, error: null });
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (scriptId === null) return;
    let live = true;
    void (async () => {
      const review = await actions.review(scriptId, n);
      if (!live) return;
      if (typeof review === 'string') { setRead({ review: null, standing: null, error: review }); return; }
      // The requests of the version read before stay until this one's are here.
      setRead((now) => ({ review, standing: now.review?.script.id === review.script.id && now.review.n === review.n ? now.standing : null, error: null }));
      const standing = await actions.standing(scriptId, review.n);
      if (!live) return;
      setRead(typeof standing === 'string' ? { review, standing: null, error: standing } : { review, standing, error: null });
    })();
    return () => { live = false; };
  }, [scriptId, n, round, actions]);
  return {
    ...read, reload: () => setRound((value) => value + 1),
    openFile: async (path) => {
      if (read.review === null) return 'The script is still loading';
      const opened = await actions.openFile(read.review.script.id, read.review.n, path);
      if (typeof opened !== 'string') setRead((now) => now.standing === null ? now : { ...now, standing: { ...now.standing, files: now.standing.files?.map((file) => file.path === path ? { ...file, opened: true } : file) ?? null } });
      return opened;
    },
  };
}

/** What keeps the viewer from approving a version until they have read it: the files not opened yet, or null once each
 * is. A version from before GitSpace kept its files can't be read here. */
export function unread({ standing, error }: Pick<ScriptVersionRead, 'standing' | 'error'>): string | null {
  if (standing === null) return error === null ? 'Reading the files it runs…' : 'The files it runs couldn’t be read. Reload the page.';
  const closed = standing.files === null ? standing.unkept : standing.files.filter((file) => !file.opened).map((file) => file.path);
  if (closed.length === 0) return null;
  return standing.files === null ? `${listed(closed)} can’t be read here` : `Open ${listed(closed)} first.`;
}

/** "Theo", "Theo and Ines", "Theo, Ines and Sam". */
export function listed(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;
}

const CODE = 'max-h-[60vh] overflow-auto whitespace-pre-wrap rounded-[10px] bg-muted font-mono text-[12px] leading-relaxed text-foreground [overflow-wrap:anywhere]';
/** Lines wrap: whoever approves a script reads all of each. `language`: a shell script's unless its first line says
 * otherwise; null draws it plain. */
export function Code({ children, language = scriptLanguage(children) }: { children: string; language?: string | null }) {
  return <pre className={`${CODE} px-3 py-2`}><ColouredCode text={children} language={language} /></pre>;
}
export const shortHash = (hash: string): string => `#${hash.replace('sha256:', '').slice(0, 8)}`;

/** Longer texts are shown whole: comparing them line by line would hold the page up. */
const DIFF_MAX = 100_000;
/** What changed between `before` and `after`, with the whole of `after` a click away. `path`: the file's, for its language. */
function Changes({ before, after, whole, path }: { before: string; after: string; whole: string; path?: string }) {
  const language = scriptLanguage(after, path);
  const draw = useChangedLines(before, after, language);
  const [all, setAll] = useState(false);
  const ends = before.endsWith('\n') && after.endsWith('\n');
  const lines = (text: string) => (ends ? text.slice(0, -1) : text).split('\n');
  return <>
    <pre data-script-diff="" className={`${CODE} py-2`}>{lineDiff(lines(before), lines(after)).map((line, index) => <span key={index}
      className={`block pl-7 pr-3 -indent-4 ${line.startsWith('+') ? 'bg-[color-mix(in_oklab,#17b26a_16%,transparent)]' : line.startsWith('-') ? 'bg-[color-mix(in_oklab,#f04438_14%,transparent)]' : ''}`}>{line.slice(0, 2)}{draw(line.slice(2))}{'\n'}</span>)}</pre>
    <div><Button variant="tertiary" size="compact" aria-expanded={all} onClick={() => setAll(!all)}>{all ? `Hide ${whole}` : `Show ${whole}`}</Button></div>
    {all ? <Code language={language}>{after}</Code> : null}
  </>;
}

const CHANGE: Readonly<Record<NonNullable<ScriptFileView['change']>, string>> = { same: 'The same as in', changed: 'Changed since', new: 'Not in' };

/** The version's body, what changed since the one in use, and the files it runs. `decides`: the viewer may approve it,
 * so what they haven't opened yet is theirs to read. */
export function ScriptRuns({ read, review, version, decides }: { read: ScriptVersionRead; review: ScriptReview; version: ScriptVersionView; decides: boolean }) {
  const [file, setFile] = useState<{ path: string; opened: OpenedScriptFile | string | null } | null>(null);
  const { standing } = read;
  const pending = version.state === 'pending';
  const files = standing?.files ?? [];
  const open = (path: string) => {
    setFile({ path, opened: null });
    void read.openFile(path).then((opened) => setFile((now) => now?.path === path ? { path, opened } : now));
  };
  const todo = decides && unread(read) !== null;
  return <PanelSection title={pending ? `What v${version.n} runs` : 'What it runs'}>
    {pending && review.previous ? <><Hint>Changes since v{review.previous.n}</Hint><Changes before={review.previous.body} after={version.body} whole="the whole script" /></>
      : <Code>{version.body}</Code>}
    <Hint>In the agent’s own copy of the files. Content <span className="font-mono" title={version.contentHash}>{shortHash(version.contentHash)}</span>. An approval covers {files.length ? 'this and what each file below holds' : 'exactly this'}.</Hint>
    {standing === null ? read.error === null ? <Hint>Reading the files it runs…</Hint> : <FlowError>{read.error}</FlowError>
      : standing.files === null ? standing.unkept.length === 0 ? null : <Callout warn={decides} title={`It runs ${listed(standing.unkept)}, which can’t be read here.`}>
        <span>GitSpace kept no copy when the agent submitted it. {pending ? 'Ask for changes, and the agent submits it again.' : 'An agent can have changed it since.'}</span></Callout>
        : files.length === 0 ? null : <Callout warn={todo} title={files.length === 1 ? 'It runs a file' : `It runs ${files.length} files`}>
          {todo ? <span>Open each and read it before you approve.</span> : null}
          <ul className="flex w-full flex-col gap-1.5">{files.map((entry) => <li key={entry.path} data-script-file={entry.path} className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="flex min-w-0 flex-1 basis-40 flex-col"><span className="font-mono text-caption [overflow-wrap:anywhere]">{entry.path}</span>
              {entry.change !== null && review.previous ? <span className="text-caption text-muted-foreground">{CHANGE[entry.change]} v{review.previous.n}</span> : null}</span>
            {entry.opened && decides ? <span className="inline-flex items-center gap-1 text-caption text-muted-foreground"><CheckCircle width={14} height={14} strokeWidth={1.75} aria-hidden />Opened</span> : null}
            <Button variant={todo && !entry.opened ? 'secondary' : 'tertiary'} size="compact" aria-label={`Open ${entry.path}`} onClick={() => open(entry.path)}>Open…</Button>
          </li>)}</ul>
        </Callout>}
    {file ? <FlowDialog id="script-file" wide title={<span className="font-mono [overflow-wrap:anywhere]">{file.path}</span>} onClose={() => setFile(null)}
      description={`${review.workspaceName ? `From ${review.workspaceName}, as` : 'As'} it was when the agent submitted v${version.n}. A machine won’t run the script once it holds something else.`}
      footer={<Button variant="primary" onClick={() => setFile(null)}>Close</Button>}>
      {file.opened === null ? <Hint>Opening…</Hint> : typeof file.opened === 'string' ? <FlowError>{file.opened}</FlowError>
        : file.opened.before !== null && file.opened.before !== file.opened.text && review.previous && file.opened.before.length + file.opened.text.length < DIFF_MAX
          ? <><Hint>Changes since v{review.previous.n}</Hint><Changes before={file.opened.before} after={file.opened.text} whole="the whole file" path={file.path} /></>
          : <Code language={scriptLanguage(file.opened.text, file.path)}>{file.opened.text}</Code>}
    </FlowDialog> : null}
  </PanelSection>;
}

function inputText(input: ScriptInput): string {
  return input.kind === 'enum' ? `one of ${input.values.join(', ')}` : `matches ${input.pattern}, such as ${input.example}`;
}
/** `unlocks`: the script unlocks a login, so it asks only the person whose login it becomes. */
function promptText(prompt: ScriptPrompt, unlocks: boolean): string {
  const shape = prompt.kind === 'choice' ? `, one of ${prompt.choices.join(', ')}` : '';
  return `${prompt.label}${shape}, answered by ${unlocks ? 'the person whose agent runs it, nobody else' : prompt.answeredBy === 'holder' ? 'whoever is driving' : 'anyone in the project'}`;
}

/** What a waiting version unlocks that the one in use doesn't: whoever approves it lets that login reach every command of
 * the person who answers, which the script itself doesn't show. */
export function ScriptUnlockWarning({ review, version }: { review: ScriptReview; version: ScriptVersionView }) {
  const { unlocks = [] } = version.manifest, { previous } = review;
  if (version.state !== 'pending' || unlocks.length === 0) return null;
  const before = previous === null ? [] : review.script.versions.find((entry) => entry.n === previous.n)?.manifest.unlocks ?? [];
  const logins = unlocks.filter((unlock) => !before.some((entry) => entry.name === unlock.name)).map((unlock) => unlock.name);
  const more = unlocks.flatMap((unlock) => unlock.variables.filter((name) => before.some((entry) => entry.name === unlock.name && !entry.variables.includes(name))));
  if (logins.length === 0 && more.length === 0) return null;
  const unlocked = logins.length > 0 ? `unlocks ${listed(logins)}` : `also unlocks ${listed(more)}`;
  const all = listed(unlocks.map((unlock) => unlock.name));
  return <Callout warn title={previous === null ? `It ${unlocked}.` : `New in v${version.n}: it ${unlocked}.`}>
    <span>Whoever’s agent runs it gets asked first. Once they answer, every command in their turns has {all}, not only this script, for up to 12 hours. Those commands can use it for everything it allows, and can copy it.</span>
  </Callout>;
}

/** Whose agent asked for the version, and the way back to its workspace. Nothing for a version a person wrote. */
export function ScriptOrigin({ review }: { review: ScriptReview }) {
  const version = review.script.versions.find((entry) => entry.n === review.n);
  if (version === undefined || version.submittedVia === null || (version.workspaceId !== null && review.workspaceName === null)) return null;
  const url = inspectionUrl(version.projectId, version.workspaceId);
  return <a data-script-origin="" href={url.href} className="group/origin flex items-center gap-3 rounded-xl px-3 py-2.5 shadow-[inset_0_0_0_1px_var(--border)] outline-none transition-colors duration-80 hover:bg-hover focus-visible:ring-2 focus-visible:ring-[#6B97FF]/60"
    onClick={(event) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); navigateProductUrl(url); }}>
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="text-caption text-muted-foreground">{review.submittedBy === review.viewer ? 'Your agent' : `${review.submittedBy}’s agent`} asked for it in {review.projectName}</span>
      <span className="truncate text-body font-medium text-foreground">{review.workspaceName ?? 'Project agent'}</span>
    </span>
    <span className="flex shrink-0 items-center gap-1 text-body font-medium text-foreground">Open<ArrowRight width={16} height={16} strokeWidth={1.75} aria-hidden className="transition-transform duration-80 group-hover/origin:translate-x-0.5" /></span>
  </a>;
}

/** The secrets, sites and inputs of the version, and what it asks. `missing`: what the viewer can do about a secret that
 * isn't set or a value they don't have, beside its name. */
export function ScriptReach({ review, version, missing }: { review: ScriptReview; version: ScriptVersionView; missing?(name: string): ReactNode }) {
  const { manifest } = version, { unlocks = [] } = manifest;
  const lines = (entries: readonly ReactNode[]) => <div className="flex flex-col gap-1.5">{entries.map((entry, index) => <div key={index}>{entry}</div>)}</div>;
  return <PanelSection title="What it can reach"><Summary rows={[
    ['Secrets', review.secrets.length === 0 ? 'None' : lines(review.secrets.map((secret) => <span data-script-secret={secret.name} data-secret-refused={secret.refusal === null ? undefined : ''}>
      <span className="font-mono text-caption">{secret.name}</span> <span className="text-caption text-muted-foreground">{secret.rule === null ? `not set in ${review.projectName}` : `${secret.refusal === null ? 'you can use it' : 'you can’t use it'} · for ${secret.rule}`}</span>
      {secret.whose === undefined ? null : <span className="mt-0.5 block text-caption text-foreground">{secret.whose === 'each' ? 'Each run uses the value of the person whose agent runs it.' : `One value for ${secret.whose === 'team' ? 'the whole team' : review.projectName}: every run uses it, whoever’s agent runs it.`}</span>}
      {secret.rule === null && missing ? <div className="mt-1">{missing(secret.name)}</div> : null}</span>))],
    ...(unlocks.length === 0 ? [] : [['Unlocks', <>{lines(unlocks.map((unlock) => <span data-script-unlock={unlock.name}><span className="font-mono text-caption">{unlock.name}</span>: <span className="font-mono text-caption [overflow-wrap:anywhere]">{unlock.variables.join(', ')}</span></span>))}
      <Hint>Only these names. Until the time {listed(unlocks.map((unlock) => unlock.name))} gives it, 12 hours at most. Each person gets their own, sees it under Environment and can end it there.</Hint></>] satisfies [string, ReactNode]]),
    ['Sites it says it uses', manifest.network.length === 0 ? 'None' : <><span className="font-mono text-caption">{manifest.network.join(', ')}</span><Hint>GitSpace doesn’t block others.</Hint></>],
    ['Inputs', manifest.inputs.length === 0 ? 'None' : lines(manifest.inputs.map((input) => <><span className="font-mono text-caption">{input.name}</span> {inputText(input)}</>))],
    ['Asks while it runs', manifest.prompts.length === 0 ? 'Nothing' : <>{lines(manifest.prompts.map((prompt) => <span data-script-prompt={prompt.name}><span className="font-mono text-caption">{prompt.name}</span> {promptText(prompt, unlocks.length > 0)}
      {missing ? <div className="mt-1">{missing(prompt.name)}</div> : null}</span>))}<Hint>Answers go straight to the script. The agent never sees them.</Hint></>],
    ['Machine', manifest.profile === null ? 'Any' : `One set up for ${manifest.profile}`],
  ]} /></PanelSection>;
}
