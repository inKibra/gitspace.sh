// Pairing a Chrome, in one dialog with every step in view: install the extension, type a short code into it, compare the
// fingerprint it reports, then name the Chrome and choose the projects it is on in. Nothing can use it before the
// fingerprint is confirmed, and one that doesn't match is forgotten. Also how a Chrome's extension is updated.
import { Button, InputCopy, Switch } from '@gitspace/ui';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { RuntimeAccountBrowserPairingCode } from '@gitspace/protocol-runtime';
import type { BrowserPluginsState, PairChromeRequest } from '../BrowserPlugins.js';
import { approveChrome } from '../browser-approvals.js';
import { formatClock } from '../capture/CapturePlayer.js';
import { StatusDot } from '../GitSpaceShell.js';
import { rpcErrorMessage } from '../rpc-error-message.js';
import { ActionDialog, ChipPicker, ChoiceCards, Field, FlowDialog, FlowError, Hint } from './team-kit.js';

const POLL_MS = 2_000;

/** The first 16 hex digits of a key's SHA-256, upper case in groups of four, as the extension's popup shows them. */
export function shortFingerprint(fingerprint: string): string {
  return fingerprint.slice(0, 16).toUpperCase().replace(/(.{4})(?!$)/gu, '$1 ');
}

/** What installs the extension, or brings it up to date, on the computer with that Chrome. A web page can't open
 * Chrome's extensions page, so its address is there to copy. */
function InstallSteps({ update, onDownload, busy }: { update: boolean; onDownload(): void; busy: boolean }) {
  const [other, setOther] = useState(false);
  return <>
    <p>On the computer with that Chrome, run:</p>
    <InputCopy value="gitspace browser install" label="Install command" size="compact" />
    <p>{update ? 'Then open Chrome’s extensions page, and reload GitSpace there.' : 'Then open Chrome’s extensions page, turn on Developer mode, choose Load unpacked, and pick the folder it shows you. That computer keeps the extension up to date.'}</p>
    <InputCopy value="chrome://extensions" label="Chrome’s extensions page" size="compact" />
    <div><Button variant="ghost" size="compact" aria-expanded={other} onClick={() => setOther((now) => !now)}>Can’t run that command?</Button></div>
    {other ? <>
      <p>Install the <code className="font-mono">gitspace</code> command first:</p>
      <InputCopy value={`curl -fsSL ${window.location.origin}/install | sh`} label="Install the gitspace command" size="compact" />
      <p>Or download the extension, unzip it{update ? ' over the old one, and reload it' : ', and load that folder the same way'}. A download isn’t kept up to date.</p>
      <div><Button variant="tertiary" size="compact" loading={busy} disabled={busy} onClick={onDownload}>Download extension</Button></div>
    </> : null}
  </>;
}

/** One numbered step; its circle turns into a check once done. */
function PairStep({ number, title, done, children }: { number: number; title: string; done: boolean; children: ReactNode }) {
  return <li className="flex gap-3" aria-label={`Step ${number}: ${title}${done ? ', done' : ''}`}>
    <span aria-hidden className={`flex size-6 shrink-0 items-center justify-center rounded-full text-caption font-semibold ${done ? 'bg-[#22c55e] text-white' : 'bg-muted'}`}>{done ? '✓' : number}</span>
    <div className="flex min-w-0 flex-1 flex-col gap-2 pb-2 text-body text-foreground"><h3 className="font-medium">{title}</h3>{children}</div>
  </li>;
}

/** Pairs a Chrome, or goes on with a pairing (`request.pairingId`). `startTeam`: it starts as the team's, for an Owner or
 * Admin, who may choose. `onPaired`: it is paired, named and on in `projectIds`. */
export function PairChromeDialog({ request, startTeam = false, projects, browsers, onPaired, onClose }: {
  request: PairChromeRequest; startTeam?: boolean; projects: readonly { id: string; name: string }[]; browsers: BrowserPluginsState; onPaired?(pairingId: string, name: string, projectIds: readonly string[]): void; onClose(): void;
}) {
  const manager = browsers.relay?.teamManager ?? false;
  const [whose, setWhose] = useState<'mine' | 'team'>(startTeam && manager ? 'team' : 'mine');
  const [pairing, setPairing] = useState<RuntimeAccountBrowserPairingCode | null>(null);
  const [pairingId, setPairingId] = useState<string | null>(request.pairingId ?? null);
  const [confirmedHere, setConfirmedHere] = useState(false);
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(request.projectId ? [request.projectId] : projects.length === 1 ? projects.map(({ id }) => id) : []));
  const [mine, setMine] = useState(() => !browsers.relay?.pairings.some((entry) => entry.yourDefault));
  const [now, setNow] = useState(Date.now);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const run = async (key: string, action: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setPending(key);
    setError(null);
    try { await action(); } catch (cause) { setError(rpcErrorMessage(cause, 'Pair a Chrome')); }
    finally { busy.current = false; setPending(null); }
  };
  const identity = browsers.relay?.pairings.find((entry) => entry.pairingId === pairingId) ?? null;
  const team = identity ? identity.owner === null : whose === 'team';
  const answered = identity && identity.state !== 'awaiting-key' ? identity.pairedKeyFingerprint : null;
  const confirmed = confirmedHere || identity?.state === 'confirmed';
  // A code tried wrongly too often is withdrawn with its pairing.
  const withdrawn = pairing !== null && browsers.relay !== null && identity === null;
  const waiting = pairingId !== null && answered === null && !withdrawn;
  const poll = useRef(browsers.pollStatus);
  poll.current = browsers.pollStatus;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => { void poll.current().then(() => setError(null), (cause: unknown) => setError(rpcErrorMessage(cause, 'Read pairing status'))); }, POLL_MS);
    return () => clearInterval(timer);
  }, [waiting]);
  // The code's countdown.
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting]);
  const createCode = () => void run('pair', async () => {
    // A new code replaces one that ran out: its pairing is forgotten first.
    if (pairingId) await browsers.forget(pairingId);
    const value = await browsers.pair(manager && whose === 'team');
    setNow(Date.now());
    setPairing(value);
    setPairingId(value.pairingId);
  });
  // Where the viewer may turn this Chrome on: their own anywhere, the team's where they lead.
  const choosable = projects.filter(({ id }) => browsers.settings[id]?.browsers.some((entry) => entry.pairingId === pairingId && entry.canApprove));
  const chosen = choosable.filter(({ id }) => picked.has(id)).map(({ id }) => id);
  const finish = () => void run('finish', async () => {
    if (!pairingId) return;
    const typed = name.trim();
    if (team && !typed) { setError('Name it, so everyone knows which Chrome this is.'); return; }
    if (typed && typed !== identity?.name) await browsers.updateChrome(pairingId, { name: typed });
    for (const projectId of chosen) {
      const settings = browsers.settings[projectId];
      if (settings && !settings.browsers.some((entry) => entry.pairingId === pairingId && entry.approved)) await browsers.updateProject(projectId, settings.revision, approveChrome(settings, pairingId));
    }
    if (!team && mine) await browsers.setDefault(pairingId);
    onPaired?.(pairingId, typed || (identity?.name ?? 'The Chrome'), chosen);
    onClose();
  });
  const expiresAt = pairing?.expiresAt ?? identity?.expiresAt ?? null;
  const left = expiresAt === null ? 0 : Date.parse(expiresAt) - now;
  const used = answered !== null;
  const again = <div><Button variant="tertiary" size="compact" loading={pending === 'pair'} disabled={pending !== null} onClick={createCode}>Get a new code</Button></div>;
  const code = pairing === null ? null : `${pairing.code.slice(0, 3)}-${pairing.code.slice(3)}`;
  return <FlowDialog id="pair-chrome" wide title={request.pairingId && team ? 'Check a Chrome for the team' : 'Pair a Chrome'} onClose={onClose}
    description={`${team ? 'Agents in any workspace of its projects can use it. ' : ''}Nothing can use it until you confirm the fingerprint.`}
    footer={<>
      <Button variant="ghost" onClick={onClose}>Cancel</Button>
      <Button variant="primary" loading={pending === 'finish'} disabled={pending !== null || !confirmed} onClick={finish}>{chosen.length ? 'Finish' : 'Finish without a project'}</Button>
    </>}>
    <div className="flex flex-col gap-2 rounded-xl bg-muted px-3 py-2.5 text-body md:hidden"><p><strong className="font-medium">Do this on the computer that has {team ? 'that' : 'your'} Chrome.</strong> Open this page there.</p><InputCopy value={window.location.href} label="This page’s address" size="compact" /></div>
    <ol className="flex flex-col gap-2">
      <PairStep number={1} title="Install the GitSpace extension" done={pairingId !== null}>
        {used ? null : <InstallSteps update={false} busy={pending === 'download'} onDownload={() => void run('download', browsers.downloadExtension)} />}
      </PairStep>
      <PairStep number={2} title="Type this code into the extension" done={used}>
        {code !== null ? <>
          <div className="flex flex-wrap items-center gap-3">
            <span aria-label="Pairing code" className={`font-mono text-title font-semibold tracking-[0.2em] ${used || (left > 0 && !withdrawn) ? '' : 'text-muted-foreground line-through'}`}>{code}</span>
            <span className="text-caption tabular-nums text-muted-foreground">{used ? 'used' : withdrawn ? 'no longer works: it was tried wrongly too often' : left > 0 ? `expires in ${formatClock(left)}` : 'expired'}</span>
          </div>
          {used ? null : left > 0 && !withdrawn ? <><Hint>In Chrome, open the GitSpace extension, then Identity &amp; pairing. The code works once.</Hint>
            <p role="status" className="flex items-center gap-2 text-caption text-muted-foreground"><StatusDot color="blue" pulse />Waiting for a Chrome to answer…</p></> : again}
        </> : identity?.state === 'awaiting-key' ? left > 0 ? <Hint>Type the code shown when this pairing started. It works until {new Date(identity.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</Hint> : <><Hint>The code of this pairing expired.</Hint>{again}</>
          : pairingId === null ? <>
            {manager ? <ChoiceCards label="Whose Chrome is it?" value={whose} onChange={(id) => setWhose(id === 'team' ? 'team' : 'mine')} choices={[
              { id: 'mine', title: 'Mine', detail: 'Agents use it only in workspaces you’re driving.' }, { id: 'team', title: 'The team’s', detail: 'Agents use it in any workspace of a project where it is on.' },
            ]} /> : <Hint>Yours: agents use it only in workspaces you’re driving.</Hint>}
            <div><Button variant="primary" size="compact" loading={pending === 'pair'} disabled={pending !== null} onClick={createCode}>Get pairing code</Button></div>
          </> : null}
      </PairStep>
      <PairStep number={3} title={team ? 'Check it’s the right Chrome' : 'Check it’s your Chrome'} done={confirmed}>
        {answered === null ? <Hint>The Chrome you type the code into answers here.</Hint> : <>
          <p>A Chrome answered. Its popup should show <strong className="font-mono" title={`SHA-256 ${answered}`}>{shortFingerprint(answered)}</strong></p>
          {confirmed ? null : <div className="flex flex-wrap gap-2">
            <Button variant="primary" size="compact" loading={pending === 'confirm'} disabled={pending !== null} onClick={() => void run('confirm', async () => { if (!pairingId) return; await browsers.confirm(pairingId, answered); setConfirmedHere(true); })}>It matches</Button>
            <Button variant="tertiary" size="compact" loading={pending === 'forget'} disabled={pending !== null} onClick={() => void run('forget', async () => { if (pairingId) await browsers.forget(pairingId); onClose(); })}>It doesn’t match</Button>
          </div>}
        </>}
      </PairStep>
      <PairStep number={4} title="Use it in projects" done={false}>
        {!confirmed ? <Hint>Confirm the fingerprint first.</Hint> : <>
          <Field label="Name this Chrome" value={name} onChange={(value) => { setName(value); setError(null); }} placeholder={team ? 'Studio Chrome' : 'Work Chrome'} hint={team ? 'Everyone sees this name.' : undefined} />
          {choosable.length ? <div className="flex flex-col gap-1.5"><span className="text-caption font-medium">On in</span><ChipPicker label="On in" options={choosable.map(({ id, name: label }) => ({ id, label }))} picked={picked} onChange={setPicked} /></div>
            : <Hint>{projects.length ? 'A Lead of a project turns it on there.' : 'There is no project yet to use it in.'}</Hint>}
          {team ? null : <Switch label="Make this my default Chrome" checked={mine} onToggle={() => setMine((on) => !on)} />}
        </>}
      </PairStep>
    </ol>
    {error ? <FlowError>{error}</FlowError> : null}
  </FlowDialog>;
}

/** How to update the extension of a Chrome: the Chrome says itself once it runs the new one. */
export function UpdateExtensionDialog({ name, version, browsers, onClose }: { name: string; version: string | null; browsers: BrowserPluginsState; onClose(): void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const download = async () => {
    setBusy(true);
    setFailed(null);
    try { await browsers.downloadExtension(); } catch (cause) { setFailed(rpcErrorMessage(cause, 'Download the extension')); }
    finally { setBusy(false); }
  };
  return <ActionDialog id="update-extension" title={`Update the extension in ${name}`} description={version === null ? undefined : `It runs ${version}.`} label="I updated it" onClose={onClose} act={async () => {
    try { await browsers.refresh(); } catch (cause) { return rpcErrorMessage(cause, 'Read your Chromes'); }
    onClose();
    return null;
  }}>
    <div className="flex flex-col gap-2 text-body text-foreground"><InstallSteps update busy={busy} onDownload={() => void download()} /></div>
    {failed ? <FlowError>{failed}</FlowError> : null}
  </ActionDialog>;
}
