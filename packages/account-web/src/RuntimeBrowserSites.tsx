import type { RuntimeBrowserOverview } from '@gitspace/protocol-runtime';
import { useState } from 'react';
import { AddSite, SITE_LEVEL_LABEL, siteAddedText, useProjectSites } from './browser-sites.js';
import { navigateProductUrl, projectSettingsUrl } from './routes.js';
import { rpcClient } from './rpc-client.js';
import { FlowError, Hint, refusalOf } from './settings/team-kit.js';

/** The sites agents of a workspace may open in a Chrome, and adding one to its project's list: allowed at once by whoever
 * may, proposed by anybody else. `onChanged` runs once the project's list changed. */
export function WorkspaceSites({ projectId, projectName, sites, onChanged }: { projectId: string; projectName: string; sites: RuntimeBrowserOverview['sites']['origins']; onChanged(): void }) {
  const { value, error, change } = useProjectSites(projectId);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; failed: boolean } | null>(null);
  return <section aria-label="Sites this workspace may open" className="flex flex-col gap-2">
    <h3 className="text-body font-medium">Sites this workspace may open</h3>
    {sites.length ? <ul className="flex flex-wrap gap-1.5">{sites.map((site) => <li key={site.pattern} className="inline-flex items-center gap-1 rounded-md bg-surface-3 px-2 py-0.5 font-mono text-caption">{site.pattern}<span className="font-sans text-muted-foreground">· {SITE_LEVEL_LABEL[site.level]}</span></li>)}</ul> : null}
    <p className="text-caption text-muted-foreground">{sites.length ? 'They come from ' : 'None yet. They come from '}<button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => navigateProductUrl(projectSettingsUrl(projectId, 'sites'))}>Project settings › Sites &amp; test people</button>. Your own Chrome opens one only when your own list allows it too; the cloud browser isn’t limited to these.</p>
    {value ? <AddSite label={value.mayAllow ? 'Add site' : 'Propose site'} placeholder="supplier.example" listed={value.sites} known="It is on the project’s list already." disabled={busy} onAdd={async (pattern) => {
      setBusy(true);
      setSaid(null);
      try {
        await change(() => rpcClient.projects.sites.put({ projectId, pattern, level: 'read', app: false }));
        setSaid({ text: siteAddedText(value, projectName, pattern), failed: false });
        onChanged();
        return true;
      } catch (cause) {
        setSaid({ text: refusalOf(cause, value.mayAllow ? 'Add the site' : 'Propose the site'), failed: true });
        return false;
      } finally { setBusy(false); }
    }} /> : null}
    {error ? <FlowError>{error}</FlowError> : null}
    {said ? said.failed ? <FlowError>{said.text}</FlowError> : <div role="status"><Hint>{said.text}</Hint></div> : null}
  </section>;
}
