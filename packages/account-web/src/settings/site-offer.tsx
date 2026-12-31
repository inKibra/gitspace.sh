// A project's sites, offered to somebody with a Chrome of their own: from their Browsers page, and by itself when they
// open a project whose sites they have not decided on yet.
import type { OwnSitesChange, OwnSitesProject } from '@gitspace/protocol/browser-sites';
import { Button, CheckboxGroup, CheckboxItem, Switch } from '@gitspace/ui';
import { useEffect, useState } from 'react';
import { accountBrowserStatus } from '../browser-relay-client.js';
import { navigateProductUrl, ownSitesUrl } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import { valueOf } from './page-parts.js';
import { Callout, FlowDialog, FlowError, FlowSuccess, refusalOf } from './team-kit.js';

export function SiteOfferDialog({ project: { id, name, missing }, onClose }: { project: OwnSitesProject; onClose(): void }) {
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [always, setAlways] = useState(true);
  const [done, setDone] = useState<'added' | 'later' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chosen = missing.map(({ pattern }) => pattern).filter((pattern) => !left.has(pattern));
  const send = async (change: OwnSitesChange, outcome: 'added' | 'later') => {
    setBusy(true);
    setError(null);
    try { await valueOf(rpcClient.settings.sites.change(change)); setDone(outcome); }
    catch (cause) { setError(refusalOf(cause, outcome === 'added' ? 'Add the sites' : 'Save your answer')); }
    finally { setBusy(false); }
  };
  return <FlowDialog id="site-offer" onClose={onClose}
    title={<><span className="block pb-1 text-caption font-normal text-muted-foreground">{name}</span>Let agents open its sites in your Chrome?</>}
    description="Agents work there with your logins, only when you ask them to. Without this they use the cloud browser, where nobody is signed in."
    footer={done === null ? <>
      <Button variant="ghost" disabled={busy} onClick={() => void send({ kind: 'later', projectId: id }, 'later')}>Not now</Button>
      <Button variant="primary" loading={busy} disabled={busy || chosen.length === 0} onClick={() => void send({ kind: 'add', patterns: chosen, project: { id, always } }, 'added')}>{chosen.length === 1 ? 'Add 1 site' : `Add ${chosen.length} sites`}</Button>
    </> : <>
      <Button variant="ghost" onClick={() => { onClose(); navigateProductUrl(ownSitesUrl()); }}>See your list</Button>
      <Button variant="primary" onClick={onClose}>Done</Button>
    </>}>
    {done === null ? <>
      <div className="rounded-xl shadow-[inset_0_0_0_1px_var(--border)]"><CheckboxGroup aria-label="Sites" className="w-full max-w-none" checkedIndices={new Set(missing.flatMap(({ pattern }, index) => left.has(pattern) ? [] : [index]))}>
        {missing.map(({ pattern }, index) => <CheckboxItem key={pattern} index={index} label={pattern} checked={!left.has(pattern)} onToggle={() => { const next = new Set(left); if (!next.delete(pattern)) next.add(pattern); setLeft(next); }} />)}
      </CheckboxGroup></div>
      <Switch label={`Also add sites ${name} allows later`} checked={always} onToggle={() => setAlways((now) => !now)} />
      {error ? <FlowError>{error}</FlowError> : null}
    </> : done === 'added' ? <FlowSuccess title={`${chosen.length === 1 ? 'One site is' : `${chosen.length} sites are`} on your list.`}>{always ? `Sites ${name} allows later are added by themselves.` : `When ${name} allows another one, your Browsers page offers it.`}</FlowSuccess>
      : <Callout title="Nothing was added."><span>An agent asks when it needs one of them. Your Browsers page can add them too.</span></Callout>}
  </FlowDialog>;
}

/** The projects whose sites this page load offered already. */
const offered = new Set<string>();

/** What to offer somebody who opens `projectId`; null for somebody without a Chrome of their own, whom no list concerns. */
async function offerOf(projectId: string): Promise<OwnSitesProject | null> {
  const own = await valueOf(rpcClient.settings.sites.get({}));
  const project = own.projects.find(({ id }) => id === projectId);
  if (!project?.offer || !project.missing.length) return null;
  const { pairings } = await accountBrowserStatus();
  return pairings.some(({ yours, state }) => yours && state === 'confirmed') ? project : null;
}

/** Offers the sites of the project on screen, once. Mount it with the project as its key. */
export function ProjectSiteOffer({ projectId }: { projectId: string }) {
  const [project, setProject] = useState<OwnSitesProject | null>(null);
  useEffect(() => {
    if (offered.has(projectId)) return;
    let current = true;
    // A read that fails offers nothing: the Browsers page still does.
    void offerOf(projectId).then((found) => {
      if (!current || !found) return;
      offered.add(projectId);
      setProject(found);
    }, () => undefined);
    return () => { current = false; };
  }, [projectId]);
  return project ? <SiteOfferDialog project={project} onClose={() => setProject(null)} /> : null;
}
