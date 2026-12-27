// What the viewer can do about a waiting version of an approved script, and what people asked about it. Whoever may
// approve it picks whom it is for and approves it with their passkey once they opened every file it runs, asks a
// colleague to check it first, asks the agent for changes or declines it. Whoever can't get on with it reads why, and
// asks someone who could help.
import { Button } from '@gitspace/ui';
import { Building07, Check, Fingerprint01, FolderClosed, User01 } from '@untitledui/icons';
import { useState, type ReactNode } from 'react';
import type { ApprovedScriptView, ScriptAsk, ScriptReview, ScriptScopeKind, ScriptVersionView } from '@gitspace/protocol/approved-scripts';
import { glyph } from '../glyph.js';
import { formatRelativeTime } from '../relative-time.js';
import { settingsUrl } from '../routes.js';
import { TextArea } from '../settings/fields.js';
import { PanelSection } from '../settings/list.js';
import { useNeedAction } from '../settings/needs.js';
import { PasskeyDialog } from '../settings/passkey-dialog.js';
import { ActionDialog, Callout, ChoiceCards, Hint } from '../settings/team-kit.js';
import type { ApproveInput, AskInput, ScriptActions, ScriptTarget } from './script-actions.js';
import { listed, ScriptUnlockWarning, unread, type ScriptVersionRead } from './ScriptVersion.js';

type Scoped = Pick<ScriptReview, 'projectName' | 'personalFor' | 'viewer'>;
/** Whom an approval for `scope` is for, as its button and what it did name them. */
export function approvedFor(scope: ScriptScopeKind, { projectName, personalFor, viewer }: Scoped): string {
  if (scope === 'team') return 'the team';
  if (scope === 'project') return projectName;
  return personalFor === null || personalFor.name === viewer ? 'your agents' : personalFor.name;
}
/** Whose agents can run a version approved for `scope`, starting a sentence. */
export function runners(scope: ScriptScopeKind, scoped: Scoped): string {
  if (scope === 'team') return 'Agents in every project';
  if (scope === 'project') return `Every agent in ${scoped.projectName}`;
  const whose = approvedFor(scope, scoped);
  return whose === 'your agents' ? 'Your agents' : `${whose}’s agents`;
}

/** Whether the viewer's role decides `scope`, a secret or not. */
export function decidesScope(review: ScriptReview, scope: ScriptScopeKind): boolean {
  return review.scopes.some((entry) => entry.scope === scope && (entry.refusal === null || entry.secretBlock));
}
/** The scopes the viewer may approve the version for. */
export const allowedScopes = (review: ScriptReview): ScriptScopeKind[] => review.scopes.filter((entry) => entry.refusal === null).map((entry) => entry.scope);

const SCOPE_ICON = { personal: User01, project: FolderClosed, team: Building07 } as const;
/** One card for each of `scopes`, or, for one only, a line saying whom it is for. */
export function ScopeChoice({ review, scopes, scope, onPick }: { review: ScriptReview; scopes: readonly ScriptScopeKind[]; scope: ScriptScopeKind; onPick(scope: ScriptScopeKind): void }) {
  const own = approvedFor('personal', review) === 'your agents';
  const title = { personal: own ? 'My agents' : `${approvedFor('personal', review)}’s agents`, project: review.projectName, team: 'The team' };
  const detail = { personal: own ? 'Only in workspaces you’re driving' : 'Only in workspaces it is driving', project: `Every agent in ${review.projectName}`, team: 'Agents in every project' };
  const [only, ...others] = scopes;
  if (only !== undefined && others.length === 0) return <p>{detail[only]}.</p>;
  return <ChoiceCards label="Who it is for" value={scope} onChange={(id) => { const next = scopes.find((entry) => entry === id); if (next) onPick(next); }}
    choices={scopes.map((entry) => ({ id: entry, icon: SCOPE_ICON[entry], title: title[entry], detail: detail[entry] }))} />;
}

/** A dialog whose change is what somebody writes in it. */
function NoteDialog({ id, title, description, field, label, act, onClose }: { id: string; title: string; description: string; field: string; label: string; act(note: string): Promise<string | null>; onClose(): void }) {
  const [note, setNote] = useState('');
  return <ActionDialog id={id} title={title} description={description} label={label} ready={note.trim() !== ''} act={() => act(note.trim())} onClose={onClose}>
    <TextArea label={field} rows={3} value={note} onChange={setNote} />
  </ActionDialog>;
}
type People = ScriptAsk['to'];
/** Asks some of `people`; `first`: whom it starts with. */
function AskDialog({ title, description, people, first, placeholder, after, act, onClose }: { title: string; description: string; people: People; first: string | undefined; placeholder: string; after?: ReactNode; act(to: string[], note: string): Promise<string | null>; onClose(): void }) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set(first === undefined ? [] : [first]));
  const [note, setNote] = useState('');
  const to = people.filter((person) => picked.has(person.principalId));
  return <ActionDialog id="script-ask" title={title} description={description} label={to.length ? `Ask ${listed(to.map((person) => person.name))}` : 'Ask'} ready={to.length > 0}
    act={() => act(to.map((person) => person.principalId), note.trim())} onClose={onClose}>
    <div role="group" aria-label="Whom to ask" className="flex flex-wrap gap-1.5">{people.map(({ principalId, name }) => {
      const on = picked.has(principalId);
      return <Button key={principalId} variant={on ? 'primary' : 'tertiary'} size="compact" aria-pressed={on} onClick={() => setPicked(new Set(on ? [...picked].filter((id) => id !== principalId) : [...picked, principalId]))}>{name}</Button>;
    })}</div>
    <TextArea label="Anything they should know?" rows={3} value={note} onChange={setNote} placeholder={placeholder} hint="Optional." />
    {after}
  </ActionDialog>;
}

type Dialog = { kind: 'approve' | 'changes' | 'decline' | 'check' | 'help' } | { kind: 'value'; about: string } | { kind: 'refuse' | 'where'; ask: ScriptAsk };
/** The parts of a version's page the decision fills: `callouts` over it, `who` it is for after what it can reach, the
 * `footer`'s buttons, and `missing` beside a value nobody has (`ScriptReach`). `decides`: the viewer may approve it. */
export interface DecisionParts { callouts: ReactNode; who: ReactNode; footer: ReactNode; missing: ((name: string) => ReactNode) | undefined; decides: boolean }

/** `onDone`: after a decision or a request, with what it did and, for a decision, the script the version is in now. */
export function ScriptDecision({ read, review, version, actions, onDone, children }: {
  read: ScriptVersionRead; review: ScriptReview; version: ScriptVersionView; actions: ScriptActions; onDone(text: string, script: ApprovedScriptView | null): void; children(parts: DecisionParts): ReactNode;
}) {
  const { script, previous } = review;
  const { standing } = read;
  const pending = version.state === 'pending';
  const scopes = pending ? allowedScopes(review) : [];
  const decides = scopes.length > 0;
  const [picked, setPicked] = useState<ScriptScopeKind | null>(null);
  const [stops, setStops] = useState(true);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const scope = scopes.find((entry) => entry === picked) ?? scopes.find((entry) => entry === version.requestedScope) ?? scopes[0] ?? version.requestedScope;
  const close = () => setDialog(null);
  const done = (text: string, decided: ApprovedScriptView | null): null => {
    close();
    read.reload();
    onDone(text, decided);
    return null;
  };
  const target = (at: ScriptScopeKind): ScriptTarget => ({ scriptId: script.id, n: review.n, scope: at, ...(at === 'project' ? { projectId: version.projectId } : {}) });
  // Declining and asking for changes take a scope the viewer's role decides, whatever the script's secrets say.
  const closes = !pending ? undefined : [version.requestedScope, ...review.scopes.map((entry) => entry.scope)].find((entry) => decidesScope(review, entry));
  const replaces = previous !== null && scope === script.scope;
  const approval: ApproveInput = { ...target(scope), versionHash: version.versionHash, revokeOld: replaces && stops };
  const gate = unread(read);
  const named = `${script.name} v${review.n}`;

  const asks = standing?.asks ?? [];
  const me = standing?.viewer;
  const toMe = pending ? asks.filter((ask) => ask.state === 'open' && ask.from.principalId !== me) : [];
  const sent = pending ? asks.filter((ask) => ask.from.principalId === me) : [];
  const help = toMe.find((ask) => ask.kind === 'help');
  const helpSent = sent.find((ask) => ask.kind === 'help');
  const stuck = pending ? standing?.stuck ?? null : null;
  const colleagues = standing?.colleagues ?? [];
  const from = review.workspaceName === null ? '' : ` in ${review.workspaceName}`;
  const old = previous === null ? 'Agents can’t run it yet.' : `Agents run v${previous.n} until then.`;
  const quote = (text: string | null) => text === null ? null : <span>“{text}”</span>;
  const when = (ask: ScriptAsk) => formatRelativeTime(new Date(ask.at));
  const askedOf = (ask: ScriptAsk) => listed(ask.to.map((person) => person.name));
  const answer = async (ask: ScriptAsk, says: 'yes' | 'no', note: string | null, text: string): Promise<string | null> => {
    const answered = await actions.answer({ askId: ask.id, answer: says, ...(note === null ? {} : { note }) });
    return typeof answered === 'string' ? answered : done(text, null);
  };
  // A row of Needs you asks for one of these, once what surrounds the version is read.
  useNeedAction((does, item) => {
    if (item !== script.id || !['help', 'where', 'refuse'].includes(does)) return false;
    const value = toMe.find((ask) => ask.kind === 'value');
    if (does === 'help' && stuck?.helpers.length && helpSent?.state !== 'open') setDialog({ kind: 'help' });
    if (does === 'where' && value) setDialog({ kind: 'where', ask: value });
    const [first] = toMe;
    if (does === 'refuse' && first) setDialog({ kind: 'refuse', ask: first });
    return true;
  }, standing !== null);

  const unlocks = version.manifest.unlocks === undefined ? null : listed(version.manifest.unlocks.map((unlock) => unlock.name));
  const callouts = <>
    {toMe.map((ask) => ask.kind === 'help' ? <Callout key={ask.id} warn title={`${ask.from.name} asks for your help.`} actions={<Button variant="secondary" size="compact" onClick={() => setDialog({ kind: 'refuse', ask })}>Say no…</Button>}>
      <span>Their agent{from} can’t go on until somebody approves this.</span>{quote(ask.note)}
      {version.manifest.secrets.length ? <span>It runs for them only if they may use {listed(version.manifest.secrets)}. <a className="underline underline-offset-2" href={settingsUrl(decidesScope(review, 'team') ? 'secrets' : 'my-secrets').href}>Change who can use it</a> under Secrets.</span> : null}
      <span>Approve the script below, or say no.</span>
    </Callout> : ask.kind === 'check' ? <Callout key={ask.id} warn title={`${ask.from.name} asks you to check this.`} actions={<>
      <CheckButton act={() => answer(ask, 'yes', null, `Told ${ask.from.name} it looks right`)} />
      <Button variant="secondary" size="compact" onClick={() => setDialog({ kind: 'refuse', ask })}>It has a problem…</Button></>}>
      {quote(ask.note)}<span>Read what it runs and what it can reach. {ask.from.name} decides after you answer.</span>
    </Callout> : <Callout key={ask.id} warn title={<>{ask.from.name} has no <span className="font-mono">{ask.about}</span>.</>} actions={<>
      <Button variant="secondary" size="compact" onClick={() => setDialog({ kind: 'where', ask })}>Say where to get it…</Button>
      <Button variant="ghost" size="compact" onClick={() => setDialog({ kind: 'refuse', ask })}>You can’t help…</Button></>}>
      {quote(ask.note)}<span>The script asks for it.</span>
    </Callout>)}
    {stuck === null ? null : helpSent?.state === 'open' ? <Callout title={`Asked ${askedOf(helpSent)} · ${when(helpSent)}.`}>{review.personalFor === null ? null : <span>Your agent waits until then.</span>}</Callout>
      : <Callout warn title={review.personalFor === null ? 'You can’t approve this.' : `Your agent${from} is stuck.`}
        actions={stuck.helpers.length ? <Button variant="primary" size="compact" onClick={() => setDialog({ kind: 'help' })}>Ask {stuck.helpers.length === 1 ? stuck.helpers[0]?.name : 'for help'}…</Button> : undefined}>
        <span>It {stuck.why}.</span>
        {helpSent?.state === 'no' ? <span>{helpSent.by?.name ?? askedOf(helpSent)} said no: “{helpSent.answer}”</span> : null}
        {stuck.helpers.length ? null : <span>Nobody else can approve it either.</span>}
      </Callout>}
    {decides && !help ? <Callout warn title={`${version.submittedVia === null ? review.submittedBy : review.submittedBy === review.viewer ? 'Your agent' : `${review.submittedBy}’s agent`}${from} is waiting for this.`}><span>Read what it runs, then approve it or ask for changes.</span></Callout> : null}
    {pending && !decides && stuck === null && toMe.length === 0 ? <Callout title={`Waiting for ${version.requestedScope === 'team' ? 'an Owner or Admin' : version.requestedScope === 'project' ? `a Lead of ${review.projectName}, an Owner or an Admin` : 'whoever is driving its workspace'}.`}><span>{old}</span></Callout> : null}
    <ScriptUnlockWarning review={review} version={version} />
    {sent.filter((ask) => ask.kind !== 'help').map((ask) => ask.state === 'open' ? <Callout key={ask.id} title={`Asked ${askedOf(ask)} ${ask.kind === 'check' ? 'to check it' : `about ${ask.about ?? 'it'}`} · ${when(ask)}.`} />
      : ask.kind === 'value' ? <Callout key={ask.id} title={`${ask.by?.name ?? askedOf(ask)} answered about ${ask.about ?? 'it'}.`}>{quote(ask.answer)}</Callout>
        : ask.state === 'yes' ? <Callout key={ask.id} title={`${ask.by?.name ?? askedOf(ask)} checked it: it looks right.`}>{quote(ask.answer)}</Callout>
          : <Callout key={ask.id} warn title={`${ask.by?.name ?? askedOf(ask)} found a problem.`}>{quote(ask.answer)}</Callout>)}
  </>;

  const wider = decidesScope(review, 'project') || script.scope === 'team' ? decidesScope(review, 'team') ? null : 'For every project, ask an Owner or an Admin.' : `For the whole project, ask a Lead of ${review.projectName}, an Owner or an Admin.`;
  const gone = previous === null ? '' : replaces ? stops ? ` v${previous.n} stops.` : ` v${previous.n} stays approved too.` : ` v${previous.n} stays as it is.`;
  const who = decides ? <PanelSection title="Who it is for">
    <ScopeChoice review={review} scopes={scopes} scope={scope} onPick={setPicked} />
    {wider === null ? null : <Hint>{wider}</Hint>}
    {replaces ? <button type="button" role="checkbox" aria-checked={stops} data-revoke-old={previous.n} onClick={() => setStops(!stops)} className="flex items-center gap-2 self-start text-left text-body text-foreground">
      <span aria-hidden className={`flex size-4 shrink-0 items-center justify-center rounded ${stops ? 'bg-[#6B97FF] text-white' : 'shadow-[inset_0_0_0_1.5px_var(--border)]'}`}>{stops ? <Check width={12} height={12} strokeWidth={3} /> : null}</span>
      Stop agents using v{previous.n} when this is approved
    </button> : null}
    <Hint>{runners(scope, review)} can run v{review.n} whenever they need to, until somebody stops it in Approved scripts.{gone}</Hint>
  </PanelSection> : null;

  const footer = !pending || (!decides && closes === undefined) ? null : <>
    {decides ? <>
      <Button variant="primary" size="compact" leadingIcon={glyph(Fingerprint01)} disabled={gate !== null} onClick={() => setDialog({ kind: 'approve' })}>Approve for {approvedFor(scope, review)} with passkey</Button>
      {gate === null ? null : <span data-script-gate="" className="text-caption text-muted-foreground [overflow-wrap:anywhere]">{gate}</span>}
      {help || colleagues.length === 0 ? null : <Button variant="secondary" size="compact" onClick={() => setDialog({ kind: 'check' })}>Ask someone to check it…</Button>}
    </> : null}
    {closes === undefined ? null : <>
      <Button variant="secondary" size="compact" onClick={() => setDialog({ kind: 'changes' })}>Ask for changes…</Button>
      <Button variant="ghost" size="compact" onClick={() => setDialog({ kind: 'decline' })}>Decline…</Button>
    </>}
  </>;
  const asking = async (input: Pick<AskInput, 'kind' | 'about'>, to: string[], note: string, text: string): Promise<string | null> => {
    const asked = await actions.ask({ scriptId: script.id, n: review.n, ...input, to, ...(note ? { note } : {}) });
    return typeof asked === 'string' ? asked : done(text, null);
  };
  const nameOf = (people: People, to: readonly string[]) => listed(people.filter((person) => to.includes(person.principalId)).map((person) => person.name));
  const missing = pending && (decides || stuck !== null) && colleagues.length ? (name: string) => sent.some((ask) => ask.kind === 'value' && ask.about === name) ? null
    : <Button variant="tertiary" size="compact" aria-label={`I don’t have ${name}`} onClick={() => setDialog({ kind: 'value', about: name })}>I don’t have it…</Button> : undefined;

  return <>
    {children({ callouts, who, footer, missing, decides })}
    {dialog === null ? null : dialog.kind === 'approve' ? <PasskeyDialog id="script-approve" title={`Approve ${named} for ${approvedFor(scope, review)}?`} label="Approve with passkey" procedure="scripts.approve" input={approval} onClose={close}
      act={async (proof) => {
        const landed = await actions.approve(approval, proof);
        return typeof landed === 'string' ? landed : done(`${named} is approved. ${runners(scope, review)} can run it.${gone}`, landed);
      }}><p className="text-body text-foreground">{runners(scope, review)} can run it whenever they need to, until somebody stops it.{gone}</p>
        {unlocks === null ? null : <p className="text-body text-foreground">Each time somebody answers it, it unlocks {unlocks} for them for up to 12 hours.</p>}</PasskeyDialog>
      : dialog.kind === 'changes' ? <NoteDialog id="script-changes" title={`Ask for changes to ${script.name}`} description="The agent reads your note, changes the script and submits it again." field="What should the agent change?" label="Send to the agent" onClose={close}
        act={async (note) => {
          if (closes === undefined) return 'It waits for no decision any more';
          const decided = await actions.requestChanges({ ...target(closes), note });
          return typeof decided === 'string' ? decided : done(`Asked for changes to ${named}`, decided);
        }} />
      : dialog.kind === 'decline' ? <NoteDialog id="script-decline" title={`Decline ${named}?`} description={previous === null ? 'Agents can’t run it.' : `Agents keep running v${previous.n}.`} field="Why? The agent reads this." label="Decline" onClose={close}
        act={async (reason) => {
          if (closes === undefined) return 'It waits for no decision any more';
          const decided = await actions.decline({ ...target(closes), reason });
          return typeof decided === 'string' ? decided : done(`${named} is declined`, decided);
        }} />
      : dialog.kind === 'check' ? <AskDialog title={`Ask someone to check ${script.name}`} description="They read it and tell you if it looks right. You still decide." people={colleagues} first={undefined} placeholder="Is this safe to run on staging?" onClose={close}
        act={(to, note) => asking({ kind: 'check' }, to, note, `Asked ${nameOf(colleagues, to)} to check ${script.name}`)} />
      : dialog.kind === 'help' && stuck ? <AskDialog title={`Ask for help with ${script.name}`} description={`It ${stuck.why}.`} people={stuck.helpers} first={stuck.helpers[0]?.principalId} placeholder="What is it for?" onClose={close}
        after={<Hint>It appears in their Needs you. They approve the script, or say no.</Hint>}
        act={(to, note) => asking({ kind: 'help' }, to, note, `Asked ${nameOf(stuck.helpers, to)} for help with ${script.name}`)} />
      : dialog.kind === 'value' ? <AskDialog title={`Ask about ${dialog.about}`} description="They can say where to get it, or that the script doesn’t need it." people={colleagues} first={colleagues.find((person) => person.principalId === version.submittedBy)?.principalId} placeholder={`I have no ${dialog.about}.`} onClose={close}
        act={(to, note) => asking({ kind: 'value', about: dialog.about }, to, note, `Asked ${nameOf(colleagues, to)} about ${dialog.about}`)} />
      : dialog.kind === 'where' ? <NoteDialog id="script-answer" title={`Where to get ${dialog.ask.about ?? 'it'}`} description={`${dialog.ask.from.name} reads this before deciding. Never write the value itself here.`} field="Where can they get it?" label={`Tell ${dialog.ask.from.name}`} onClose={close}
        act={(note) => answer(dialog.ask, 'yes', note, `Told ${dialog.ask.from.name} where to get it`)} />
      : dialog.kind === 'refuse' ? dialog.ask.kind === 'check' ? <NoteDialog id="script-answer" title={`What is wrong with ${script.name}?`} description={`${dialog.ask.from.name} reads this before deciding.`} field="The problem" label={`Tell ${dialog.ask.from.name}`} onClose={close}
          act={(note) => answer(dialog.ask, 'no', note, `Told ${dialog.ask.from.name} about the problem`)} />
        : <NoteDialog id="script-answer" title={`Say no to ${dialog.ask.from.name}?`} description={dialog.ask.kind === 'help' ? 'Their agent stays stuck on this script.' : 'They read why, and decide without it.'} field={`Why? ${dialog.ask.from.name} reads this.`} label="Say no" onClose={close}
          act={(note) => answer(dialog.ask, 'no', note, `Said no to ${dialog.ask.from.name}`)} />
      : null}
  </>;
}

/** Answers that the version looks right. A refusal shows in its place. */
function CheckButton({ act }: { act(): Promise<string | null> }) {
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setRefusal(await act());
    setBusy(false);
  };
  return <>{refusal ? <span role="alert" className="w-full text-caption text-destructive">{refusal}</span> : null}<Button variant="primary" size="compact" loading={busy} disabled={busy} onClick={() => void go()}>It looks right</Button></>;
}
