// Project settings › Sites & test people: which sites agents of the project may open in somebody's Chrome, and the made-up
// people they sign in to its app as (`test-people.tsx`). Whoever may edit the project's settings allows a site, anybody else
// proposes one.
import type { ProjectSites } from '@gitspace/protocol/browser-sites';
import { Badge, Button, Switch } from '@gitspace/ui';
import { useState } from 'react';
import { AddSite, leadsAsked, SITE_LEVEL_LABEL, siteAddedText, SiteLevelSelect, useProjectSites } from '../browser-sites.js';
import { PROJECT_SETTINGS_PAGE_LABELS, SETTINGS_ITEM_PARAM } from '../routes.js';
import { rpcClient } from '../rpc-client.js';
import { SettingsCanvas, useAddressParam, useChangeLine } from './frame.js';
import { useNeedAction } from './needs.js';
import { makeChange, type Answer } from './page-parts.js';
import { FlowError, Hint, Pill, refusalOf, Row, Rows, Section } from './team-kit.js';
import { TestPeople } from './test-people.js';

const CLOUD = 'The cloud browser isn’t limited to these: it has nobody’s logins.';

export function ProjectSitesPage({ project }: { project: { id: string; name: string } }) {
  const { value, error, refresh, change } = useProjectSites(project.id);
  const { line, said, failed } = useChangeLine((cause) => refusalOf(cause, 'Undo the change'));
  const [busy, setBusy] = useState(false);
  // A row of Needs you leads to the proposal it is about, which is marked.
  const named = useAddressParam(SETTINGS_ITEM_PARAM);
  useNeedAction((does) => does === 'site', value !== null);
  const procedures = rpcClient.projects.sites, projectId = project.id;
  /** Answers whether the change was made. */
  const run = async (operation: string, call: () => Promise<Answer<ProjectSites>>, done: string, undo?: () => Promise<Answer<ProjectSites>>): Promise<boolean> => {
    setBusy(true);
    const refusal = await makeChange({ said, failed }, operation, () => change(call), done, undo ? () => change(undo) : undefined);
    setBusy(false);
    return refusal === null;
  };
  const mayAllow = value?.mayAllow ?? false;
  const proposals = value?.sites.filter(({ proposed }) => proposed) ?? [];
  const allowed = value?.sites.filter(({ proposed }) => !proposed) ?? [];
  return <SettingsCanvas kicker={`${project.name} · Project settings`} title={PROJECT_SETTINGS_PAGE_LABELS.sites} description="Which sites agents of this project may open in somebody’s Chrome, and the made-up people they sign in to your app as." line={line}>
    <div className="flex flex-col gap-10">
    {error ? <div className="flex flex-wrap items-center gap-2"><FlowError>{error}</FlowError><Button variant="tertiary" size="compact" onClick={() => void refresh()}>Try again</Button></div> : null}
    {value === null ? error ? null : <Hint>Loading sites…</Hint>
      : <Section title="Allowed sites" description={mayAllow ? `You may allow sites here, so a site you add is allowed at once. ${CLOUD}` : `A Lead allows sites. You can propose one. ${CLOUD}`}>
        {proposals.length ? <Rows label="Proposed sites">{proposals.map(({ pattern, by }, index) => <Row key={pattern} index={index} marked={pattern === named} title={<span className="font-mono text-[13px]">{pattern}</span>}
          description={`${by === null ? 'Proposed' : `${by} proposes it`}.${mayAllow ? '' : ` ${leadsAsked(value.leads)}.`}`}>
          {mayAllow ? <>
            <Button variant="ghost" size="compact" aria-label={`Decline ${pattern}`} disabled={busy} onClick={() => void run('Decline the site', () => procedures.decide({ projectId, pattern, allow: false }), `${pattern} is declined.`)}>Decline</Button>
            <Button variant="primary" size="compact" aria-label={`Allow ${pattern}`} disabled={busy} onClick={() => void run('Allow the site', () => procedures.decide({ projectId, pattern, allow: true }), `${pattern} is allowed in ${project.name}.`)}>Allow</Button>
          </> : <Badge size="compact" color="amber">Waiting</Badge>}
        </Row>)}</Rows> : null}
        <Rows label="Allowed sites">
          <Row index={0} title="Every workspace’s own addresses" description="Where this project’s app runs in a workspace. Always allowed."><Pill tone="blue">Our app</Pill></Row>
          {allowed.map(({ pattern, level, app, by }, index) => <Row key={pattern} index={index + 1} title={<span className="font-mono text-[13px]">{pattern}</span>} description={by === null ? 'From the project’s Environment' : `Added by ${by}`}>
            {mayAllow ? <>
              <Switch size="compact" label="Our app" checked={app} disabled={busy} onToggle={() => void run('Say whose site it is', () => procedures.put({ projectId, pattern, level, app: !app }), app ? `${pattern} is no longer your own app.` : `${pattern} is your own app: test people sign in there.`, () => procedures.put({ projectId, pattern, level, app }))} />
              <SiteLevelSelect host={pattern} value={level} disabled={busy} onPick={(next) => { if (next !== level) void run('Change what agents may do there', () => procedures.put({ projectId, pattern, level: next, app }), `${pattern}: ${SITE_LEVEL_LABEL[next].toLowerCase()}.`, () => procedures.put({ projectId, pattern, level, app })); }} />
              <Button variant="ghost" size="compact" aria-label={`Remove ${pattern}`} disabled={busy} onClick={() => void run('Remove the site', () => procedures.remove({ projectId, pattern }), `${pattern} is removed. It stays on people’s own lists.`, () => procedures.put({ projectId, pattern, level, app }))}>Remove</Button>
            </> : <span className="text-caption text-muted-foreground">{SITE_LEVEL_LABEL[level]}</span>}
          </Row>)}
        </Rows>
        <AddSite label={mayAllow ? 'Add site' : 'Propose site'} placeholder="supplier.example" listed={value.sites} known="It is on the list already." disabled={busy}
          onAdd={(pattern) => run(mayAllow ? 'Add the site' : 'Propose the site', () => procedures.put({ projectId, pattern, level: 'read', app: false }), siteAddedText(value, project.name, pattern), () => procedures.remove({ projectId, pattern }))} />
      </Section>}
      <TestPeople project={project} line={{ said, failed }} />
    </div>
  </SettingsCanvas>;
}
