// You › Browsers › Sites: the sites agents may open in the viewer's own Chromes. One opens there only when its project
// allows it too.
import type { OwnSites, OwnSitesChange, OwnSitesProject } from '@gitspace/protocol/browser-sites';
import { Button, Switch } from '@gitspace/ui';
import { useState } from 'react';
import { AddSite, namesText, type SitesRead } from '../browser-sites.js';
import { rpcClient } from '../rpc-client.js';
import { useNeedAction } from './needs.js';
import { makeChange, type ChangeLine } from './page-parts.js';
import { SiteOfferDialog } from './site-offer.js';
import { Callout, FlowError, Hint, Row, Rows, Section } from './team-kit.js';

export function OwnSitesPart({ sites: { value, error, refresh, change }, line }: { sites: SitesRead<OwnSites>; line: ChangeLine }) {
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState<OwnSitesProject | null>(null);
  useNeedAction((does, item) => {
    if (does !== 'sites') return false;
    const project = value?.projects.find(({ id }) => id === item);
    if (project?.missing.length) setChoosing(project);
    return true;
  }, value !== null);
  /** Makes `next`; Undo makes each of `back`, in order. Answers whether the change was made. */
  const run = async (operation: string, next: OwnSitesChange, done: string, back: readonly OwnSitesChange[]): Promise<boolean> => {
    setBusy(true);
    const refusal = await makeChange(line, operation, () => change(() => rpcClient.settings.sites.change(next)), done, async () => { for (const step of back) await change(() => rpcClient.settings.sites.change(step)); });
    setBusy(false);
    return refusal === null;
  };
  const addMissing = ({ id, name, always, missing }: OwnSitesProject, from: 'now' | 'always') => {
    const patterns = missing.map(({ pattern }) => pattern);
    void run('Add the sites', { kind: 'add', patterns, project: { id, always: always || from === 'always' } },
      from === 'always' ? `Added. Sites ${name} allows later are added by themselves.` : `${namesText(patterns)} ${patterns.length === 1 ? 'is' : 'are'} on your list.`,
      [...(from === 'always' ? [{ kind: 'always', projectId: id, on: false } as const] : []), ...patterns.map((pattern) => ({ kind: 'remove', pattern }) as const)]);
  };
  return <div className="flex flex-col gap-10">
    {error ? <div className="flex flex-wrap items-center gap-2"><FlowError>{error}</FlowError><Button variant="tertiary" size="compact" onClick={() => void refresh()}>Try again</Button></div> : null}
    {value === null ? error ? null : <Hint>Loading sites…</Hint> : <>
      {value.projects.filter(({ missing }) => missing.length).map((project) => {
        const { id, name, always, missing } = project;
        return <Callout key={id} warn title={`${name} allows ${missing.length === 1 ? 'a site' : `${missing.length} sites`} you don’t.`} actions={<>
          <Button variant="primary" size="compact" disabled={busy} onClick={() => addMissing(project, 'now')}>{missing.length === 1 ? 'Add it' : missing.length === 2 ? 'Add both' : `Add all ${missing.length}`}</Button>
          <Button variant="tertiary" size="compact" disabled={busy} onClick={() => setChoosing(project)}>Choose…</Button>
          {always ? null : <Button variant="ghost" size="compact" disabled={busy} onClick={() => addMissing(project, 'always')}>Add, and always from now on</Button>}
        </>}><span className="flex flex-wrap gap-1.5">{missing.map(({ pattern }) => <code key={pattern} className="rounded bg-muted px-1 py-0.5 font-mono text-[12px] text-foreground [overflow-wrap:anywhere]">{pattern}</code>)}</span></Callout>;
      })}
      <Section title="Your sites" description="An agent opens a site in your Chrome only when it is on this list and its project allows it too.">
        {value.sites.length ? <Rows label="Your sites">{value.sites.map(({ pattern, projects }, index) => <Row key={pattern} index={index} title={<span className="font-mono text-[13px]">{pattern}</span>}
          description={projects.length ? `Used in ${namesText(projects)}` : 'No project of yours allows it, so no agent opens it yet.'}>
          <Button variant="ghost" size="compact" aria-label={`Remove ${pattern}`} disabled={busy} onClick={() => void run('Remove the site', { kind: 'remove', pattern }, `${pattern} is off your list. Agents can’t open it in your Chrome any more.`, [{ kind: 'add', patterns: [pattern], project: null }])}>Remove</Button>
        </Row>)}</Rows> : <Hint>No site yet. Agents use the cloud browser, where nobody is signed in.</Hint>}
        <AddSite label="Add site" placeholder="shop.example" listed={value.sites} known="It is on your list already." disabled={busy}
          onAdd={(pattern) => run('Add the site', { kind: 'add', patterns: [pattern], project: null }, `${pattern} is on your list.`, [{ kind: 'remove', pattern }])} />
      </Section>
      {value.projects.length ? <Section title="Add new sites automatically" description="What these projects allow later goes on your list without asking you.">
        <Rows label="Projects">{value.projects.map(({ id, name, always }, index) => <Row key={id} index={index} title={name}>
          <Switch aria-label={name} label="" checked={always} disabled={busy} onToggle={() => void run('Change what is added', { kind: 'always', projectId: id, on: !always },
            always ? `Sites ${name} allows later aren’t added by themselves.` : `Sites ${name} allows later are added by themselves.`, [{ kind: 'always', projectId: id, on: always }])} />
        </Row>)}</Rows>
      </Section> : null}
    </>}
    {choosing ? <SiteOfferDialog project={choosing} onClose={() => { setChoosing(null); void refresh(); }} /> : null}
  </div>;
}
