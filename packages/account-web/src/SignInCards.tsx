// The cards of programs in a workspace that wait for somebody to sign in on a page (`@gitspace/protocol-runtime/sign-in`),
// over the composer for what an agent runs and over the terminal for what a person runs there. They are the workspace's
// `sign-in` rows of Needs you. Its person's card opens the page and takes the address their browser came back to, from
// the GitSpace extension where this browser has it (`sign-in-extension.ts`) or pasted. It goes to the program and is kept
// nowhere: it leaves this page's state the moment it is sent. Everybody else in the project reads whom the workspace
// waits for.
import { useContext, useState, type FormEvent } from 'react';
import type { NeedsYouItem } from '@gitspace/protocol/rpc-contract';
import { SIGN_IN_API_PATH, signInLink, SignInPageReplySchema, type SignInPageReply, type SignInPageRequest } from '@gitspace/protocol-runtime/sign-in';
import { Badge, Button, InputField, InputGroup, useShape } from '@gitspace/ui';
import { Key01, LinkExternal01, XClose } from '@untitledui/icons';
import { z } from 'zod';
import { shortTime } from './chat/time.js';
import { createDeviceSignedFetch, DeviceRejectedError, loadDevice } from './device.js';
import { InboxSourcesContext } from './inbox/data.js';
import { useNow } from './pane.js';
import { useSignInExtension } from './sign-in-extension.js';

type SignIn = Extract<NeedsYouItem, { kind: 'sign-in' }>['signIn'];
type Ask = NonNullable<SignIn['ask']>;

const signedFetch = createDeviceSignedFetch(loadDevice, code => { throw new DeviceRejectedError(code); });
const AnswerSchema = z.union([z.object({ status: z.literal('ok'), value: SignInPageReplySchema }), z.object({ status: z.literal('error'), error: z.object({ code: z.string().optional(), message: z.string() }) })]);
/** A refusal that ends the sign-in, so its card says so after its row is gone. */
class SignInOver extends Error {}
const KEEPS_WAITING: Readonly<Record<string, true>> = { SIGN_IN_WRONG_ADDRESS: true, SIGN_IN_UNREACHABLE: true, SIGN_IN_NOT_HELD: true };

async function post(request: SignInPageRequest): Promise<SignInPageReply> {
  const response = await signedFetch(SIGN_IN_API_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
  const answer = AnswerSchema.safeParse(await response.json().catch(() => null));
  if (!answer.success) throw new Error(`GitSpace didn’t answer (HTTP ${response.status}). Try again.`);
  if (answer.data.status === 'ok') return answer.data.value;
  const { code = '', message } = answer.data.error;
  const text = `${message.charAt(0).toUpperCase()}${message.slice(1)}`;
  throw code.startsWith('SIGN_IN_') && !KEEPS_WAITING[code] ? new SignInOver(text) : new Error(text);
}

/** Opens `url` in a tab that knows nothing of this page. The tab is made at the click, before the address is known, so
 * the browser doesn't take it for one a page opened by itself. False when it did. */
async function openTab(url: Promise<string>): Promise<boolean> {
  const tab = window.open('', '_blank');
  try {
    const address = await url;
    if (tab === null) return false;
    tab.opener = null;
    const link = tab.document.createElement('a');
    link.href = address;
    link.rel = 'noreferrer';
    tab.document.body.append(link);
    link.click();
    return true;
  } catch (error) {
    tab?.close();
    throw error;
  }
}

/** Scrolls the field to paste into above the buttons, where a card is higher than its pane. */
function showField(form: HTMLFormElement | null) { form?.scrollIntoView({ block: 'nearest' }); }

/** `onEnd`: the sign-in is over here, with what is left to say about it. */
export function SignInCard({ signIn, ask, onEnd }: { signIn: SignIn; ask: Ask; onEnd(said: string | null): void }) {
  const shape = useShape();
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<string | null>(null);
  const program = ask.program ?? (ask.command === null ? 'A program in this terminal' : 'This command'), { signsIn } = signIn;
  async function run(action: () => Promise<void>) {
    setBusy(true); setError(null);
    try { await action(); }
    catch (failure) {
      const said = failure instanceof Error ? failure.message : 'That didn’t work. Try again.';
      if (failure instanceof SignInOver) onEnd(said); else setError(said);
    } finally { setBusy(false); }
  }
  const taken = `${program} has the answer.`, refused = `${program} got the answer and didn’t accept it. See there what it says.`;
  /** Sends the address the browser came back to; false when the program didn't accept it. */
  async function hand(given: string, form?: string): Promise<boolean> {
    const reply = await post({ op: 'answer', id: ask.id, address: given, form });
    return reply.outcome === 'sent' && reply.ok;
  }
  const extension = useSignInExtension(ask.id, ask.way !== 'none', (given, form) => {
    void run(async () => {
      const ok = await hand(given, form).catch((failure: unknown) => { extension?.said(failure instanceof Error ? failure.message : 'That didn’t work. Go back to GitSpace and try again.'); throw failure; });
      extension?.said(ok ? `${taken} You can close this tab.` : refused);
      onEnd(ok ? taken : refused);
    });
  });
  const open = () => run(async () => {
    const url = post({ op: 'open', id: ask.id }).then(reply => {
      if (reply.outcome !== 'open') throw new Error('GitSpace didn’t answer. Try again.');
      return reply.url;
    });
    if (!extension) {
      if (!await openTab(url)) { setBlocked(await url); return; }
      setBlocked(null);
      // A page that doesn't answer the program is all there was to do.
      if (!signsIn) { await post({ op: 'decline', id: ask.id }); onEnd(null); }
      return;
    }
    const way = signInLink(await url)?.way;
    const opened = way !== undefined && way.kind !== 'none' && await extension.open({ url: await url, form: way.kind === 'form', address: way.address, state: way.state, program, workspace: signIn.workspace });
    if (!opened && ask.way === 'form') throw new Error('Your browser opened no tab. Try again.');
    setBlocked(opened ? null : await url);
  });
  function send(event: FormEvent) {
    event.preventDefault();
    const typed = address;
    if (busy || !typed.trim()) return;
    setAddress('');
    void run(async () => { onEnd(await hand(typed) ? `${taken} You can close the tab you signed in on.` : refused); });
  }
  // Nothing says when a terminal's program is done, or a page that doesn't answer one: such a card is closed by hand.
  const closes = ask.opened && (ask.command === null || !signsIn);
  const decline = () => run(async () => { await post({ op: 'decline', id: ask.id }); extension?.stop(); onEnd(closes ? null : signsIn ? 'Not signed in.' : 'Not opened.'); });
  const waitsForAddress = ask.way === 'address' && ask.opened && !extension?.watching;
  // A posted answer isn't in the address, so there is nothing to paste.
  const needsExtension = ask.way === 'form' && extension === null;
  // Beside its buttons where there is room, as over a terminal, which it leaves in view.
  return <section aria-label={`${signsIn ? 'Sign in' : 'Open a page'} at ${ask.site}`} data-sign-in={ask.id} className={`@container w-full shrink-0 border border-border bg-card shadow-surface-3 ${shape.container}`}><div className="@3xl:flex @3xl:items-end">
    <div className="flex min-w-0 flex-1 flex-col gap-2 px-4 pb-1 pt-3 @md:px-5 @3xl:gap-1.5 @3xl:pb-3">
      <div className="flex items-center justify-between gap-2 text-[12px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5"><Key01 className="shrink-0" width={12} height={12} strokeWidth={1.5} aria-hidden />{ask.command === null ? 'Your terminal' : 'The agent’s command'} wants {signsIn ? 'you to sign in' : 'to open a page'}</span>
        <Badge variant="dot" color="orange" className="hidden @md:inline-flex @3xl:hidden">Waiting for you</Badge>
      </div>
      <div className="flex flex-col gap-0.5 @3xl:flex-row @3xl:flex-wrap @3xl:items-baseline @3xl:gap-x-2">
        <p className="line-clamp-3 font-mono text-[17px] font-semibold leading-snug text-foreground [overflow-wrap:anywhere]" title={ask.command ?? undefined} data-sign-in-command>{ask.command ?? program}</p>
        <p className="flex flex-wrap items-baseline gap-x-1.5 text-[12px] text-muted-foreground">at <span className="break-all font-mono text-[17px] font-semibold leading-snug text-foreground" data-sign-in-site>{ask.site}</span></p>
      </div>
      {ask.why === null ? null : <p className="text-[13px] leading-snug text-muted-foreground [overflow-wrap:anywhere]" data-sign-in-why>Why, in the agent’s words: “{ask.why}”</p>}
      {needsExtension ? <p className="text-[13px] leading-relaxed text-foreground">{program} takes its answer in a way that needs the GitSpace extension in Chrome, from Settings › Browsers. Or start it again with its sign-in by code, often <span className="font-mono text-[12px]">--use-device-code</span>.</p>
        : waitsForAddress ? <p className="text-[13px] leading-relaxed text-foreground">Sign in on the page that opened. If the last page doesn’t load, copy its whole address and paste it here.</p>
          : signsIn && ask.opened && (ask.way !== 'form' || extension?.watching) ? <p className="text-[13px] leading-relaxed text-foreground">Sign in on the page that opened. {program} goes on by itself.</p>
            : signsIn ? <p className="text-[13px] leading-relaxed text-foreground">If you sign in there, this command can use your account there, and so can everything else that runs in {signIn.workspace}. If you’re signed in there already, opening the page can be enough.</p>
              : <p className="text-[13px] leading-relaxed text-foreground">It opens in your own browser, and nothing goes back from it by itself. If it asks you to allow something or to enter a code, this command can then use your account there, and so can everything else that runs in {signIn.workspace}.</p>}
      {waitsForAddress ? <form ref={showField} id={`sign-in-${ask.id}`} className="scroll-mb-16" autoComplete="off" onSubmit={send}>
        <InputGroup className="w-full"><InputField index={0} label="Address of the last page" value={address} onChange={setAddress} placeholder="http://…" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} inputMode="url" disabled={busy} /></InputGroup>
      </form> : null}
      {blocked === null ? null : <p className="text-caption text-foreground">Your browser stopped the new tab. <a className="font-medium underline underline-offset-2" href={blocked} target="_blank" rel="noopener noreferrer" onClick={() => setBlocked(null)}>Open {ask.site}</a></p>}
      {error === null ? null : <p role="alert" className="text-caption text-destructive [overflow-wrap:anywhere]">{error}</p>}
    </div>
    <div className={`sticky bottom-0 flex flex-wrap items-center gap-2 bg-card px-3 pb-2.5 pt-1.5 @md:px-4 ${shape.container}`}>
      <span className="basis-full pl-1 text-caption text-muted-foreground @md:flex-1 @md:basis-0">This card waits until {shortTime(new Date(signIn.expiresAt))}</span>
      <span className="flex-1 @md:hidden" />
      <Button type="button" variant="ghost" size="sm" className="max-sm:min-h-10" disabled={busy} onClick={() => void decline()}>{closes ? 'Close' : 'Not now'}</Button>
      {needsExtension ? null : <Button type="button" variant={ask.opened ? 'secondary' : 'primary'} size="sm" className="max-sm:min-h-10" disabled={busy} onClick={() => void open()}>{ask.opened ? 'Open again' : <>Open the page<LinkExternal01 width={13} height={13} aria-hidden /></>}</Button>}
      {waitsForAddress ? <Button type="submit" form={`sign-in-${ask.id}`} variant="primary" size="sm" className="max-sm:min-h-10" disabled={busy || !address.trim()} loading={busy}>Send</Button> : null}
    </div>
  </div></section>;
}

/** The workspace's sign-ins, or `terminal`'s; `terminal` null: those of what its agents run, and what its approved scripts
 * ask the viewer, each answered on the prompt's own page. */
export function SignInCards({ workspaceId, terminal }: { workspaceId: string; terminal: string | null }) {
  const shape = useShape();
  // A card that is over here stays over until its row goes too; `said` null: its last word was read.
  const [ended, setEnded] = useState<readonly { id: string; said: string | null }[]>([]);
  const rows = useContext(InboxSourcesContext)?.needsYou.items ?? [];
  const waiting = rows.flatMap(item => item.kind === 'sign-in' && item.signIn.workspaceId === workspaceId && item.signIn.terminal === terminal ? [item] : []);
  const prompts = terminal === null ? rows.flatMap(item => item.kind === 'script-prompt' && item.scriptPrompt.workspaceId === workspaceId ? [item] : []) : [];
  const now = useNow(1_000, waiting.length + prompts.length > 0);
  const open = waiting.filter(({ signIn }) => Date.parse(signIn.expiresAt) > now && !ended.some(({ id }) => id === signIn.ask?.id));
  const over = ended.flatMap(({ id, said }) => said === null ? [] : [{ id, said }]);
  const asked = prompts.filter(({ scriptPrompt }) => Date.parse(scriptPrompt.expiresAt) > now);
  if (open.length === 0 && over.length === 0 && asked.length === 0) return null;
  // Over a terminal its pane scrolls (`WorkspaceTerminals`), which can be lower than a card; the buttons stay in view.
  return <div className={`pointer-events-auto mb-2 flex flex-col gap-2 ${terminal === null ? 'max-h-[60dvh] overflow-y-auto' : ''}`} data-sign-ins>
    {over.map(({ id, said }) => <p key={id} role="status" className={`flex items-start gap-2 border border-border bg-card px-4 py-2.5 text-[13px] leading-relaxed text-foreground shadow-surface-1 ${shape.container}`}>
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{said}</span>
      <Button type="button" variant="ghost" size="icon-compact" aria-label="Close" onClick={() => setEnded(current => current.map(entry => entry.id === id ? { id, said: null } : entry))}><XClose width={14} height={14} strokeWidth={1.5} /></Button>
    </p>)}
    {asked.map(({ id, scriptPrompt: prompt }) => <div key={id} role="group" aria-label={`${prompt.script} asks you`} className={`flex flex-wrap items-center gap-x-3 gap-y-2 border border-border bg-card px-4 py-2.5 shadow-surface-1 ${shape.container}`} data-script-prompt={prompt.prompt}>
      <span className="flex min-w-0 flex-1 basis-56 flex-col gap-0.5">
        <span className="text-[13px] font-medium text-foreground [overflow-wrap:anywhere]"><span className="font-mono">{prompt.script}</span> asks: {prompt.label}</span>
        <span className="text-caption text-muted-foreground">It waits until {shortTime(new Date(prompt.expiresAt))}. Your answer goes only to the script.</span>
      </span>
      <Button type="button" variant="primary" size="sm" className="ml-auto max-sm:min-h-10" onClick={() => window.open(prompt.url, '_blank', 'noopener')}>Answer<LinkExternal01 width={13} height={13} strokeWidth={1.75} /></Button>
    </div>)}
    {open.map(({ id, signIn }) => {
      const { ask } = signIn;
      return ask ? <SignInCard key={ask.id} signIn={signIn} ask={ask} onEnd={said => setEnded(current => [...current, { id: ask.id, said }])} />
        : <p key={id} role="status" className={`border border-border bg-card px-4 py-2.5 text-[13px] text-muted-foreground shadow-surface-1 ${shape.container}`}>Waits for {signIn.person.name} to {signIn.signsIn ? 'sign in' : 'open a page'}</p>;
    })}
  </div>;
}
