import type { RuntimeAccountBrowserRelayStatus } from '@gitspace/protocol-runtime';
import { Badge, Button, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, TabsSubtlePanel } from '@gitspace/ui';
import { Globe02, Settings01 } from '@untitledui/icons';
import type { ReactElement } from 'react';
import { EmptyState, PageCanvas, PageHeader, StatusDot } from './GitSpaceShell.js';
import { glyph } from './glyph.js';
import { formatRelativeTime } from './relative-time.js';
import { ChromeOwnerBadge, useChromeScope } from './BrowserPlugins.js';

type Pairing = RuntimeAccountBrowserRelayStatus['pairings'][number];

export interface BrowsersPageProps {
  /** Undefined while the relay's status loads. */
  status: RuntimeAccountBrowserRelayStatus | undefined;
  error: string | null;
  now: number;
  onConfigure(): void;
}

function pairingState(pairing: Pairing): { label: string; color: 'green' | 'blue' | 'orange' | 'dim' } {
  if (pairing.state === 'awaiting-key') return { label: 'Waiting for its key', color: 'blue' };
  if (pairing.state === 'pending-confirmation') return { label: 'Confirm its fingerprint', color: 'orange' };
  return pairing.connected ? { label: 'Connected', color: 'green' } : { label: 'Offline', color: 'dim' };
}

/** The account's browsers as a live page: the paired Chromes the viewer sees (theirs and the team's; every one for
 * Owners and Admins), by Team | Yours, whether each is connected and how many agents use it now, and how many
 * workspaces have their cloud browser open. Pairing and approving Chromes happen in Settings → Plugins → Browsers. */
export function BrowsersPage({ status, error, now, onConfigure }: BrowsersPageProps): ReactElement {
  const configure = <Button variant="secondary" leadingIcon={glyph(Settings01)} onClick={onConfigure}>Browsers settings</Button>;
  const chromeScope = useChromeScope(status, 'browsers-page-scope');
  const listed = status?.pairings.filter(chromeScope.listed) ?? [];
  const paired = listed.filter((pairing) => pairing.state === 'confirmed');
  const connected = paired.filter((pairing) => pairing.connected);
  const agents = paired.reduce((sum, pairing) => sum + pairing.agentsUsing, 0);
  return <PageCanvas>
    <PageHeader kicker="Account" title="Browsers" description="The paired Chromes and cloud browsers agents use now: each paired Chrome, whether it is connected and how many agents use it, and the cloud browsers open. Browsers you signed in to GitSpace are under Settings › You › Passkeys and devices." actions={configure} />
    {error ? <p role="alert" className="pb-4 text-caption text-destructive">{error}</p> : null}
    {status === undefined ? error ? null : <p className="text-body text-muted-foreground">Loading paired Chromes…</p> : <>
      <div className="pb-4">{chromeScope.tabs}</div>
      <TabsSubtlePanel index={chromeScope.index} selectedIndex={chromeScope.index} idPrefix="browsers-page-scope">
      <p className="pb-4 text-caption text-muted-foreground">
        {connected.length} of {paired.length} {paired.length === 1 ? 'Chrome' : 'Chromes'} connected · {agents} {agents === 1 ? 'agent' : 'agents'} using them · {status.cloudWorkspaces} {status.cloudWorkspaces === 1 ? 'workspace has' : 'workspaces have'} the cloud browser open
      </p>
      {listed.length === 0 ? <EmptyState icon={<Globe02 width={24} height={24} strokeWidth={1.5} />} title={chromeScope.scope === 'Team' ? 'No team Chrome' : 'No Chrome of yours'} description="Pair a Chrome in Settings → Plugins → Browsers so agents can use the sites you are signed in to." action={configure} />
        : <div className="grid grid-cols-[repeat(auto-fill,minmax(18rem,1fr))] gap-3">
          {listed.map((pairing) => {
            const state = pairingState(pairing);
            const where = [pairing.platform, pairing.chromeVersion === null ? null : `Chrome ${pairing.chromeVersion}`].filter((part) => part !== null).join(' · ');
            return <Card key={pairing.pairingId} size="compact" data-browser={pairing.pairingId}>
              <CardHeader>
                <CardTitle><span className="inline-flex min-w-0 items-center gap-2"><Globe02 width={16} height={16} strokeWidth={1.5} /><span className="truncate">{pairing.name}</span></span></CardTitle>
                <CardDescription>
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <Badge size="compact" color="gray">Chrome</Badge>
                    <ChromeOwnerBadge pairing={pairing} />
                    <span className="inline-flex items-center gap-1.5"><StatusDot color={state.color} pulse={state.color === 'green'} />{state.label}</span>
                  </span>
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="flex flex-col gap-1 text-caption">
                  {pairing.state === 'confirmed' ? <span className="font-medium text-foreground">{pairing.agentsUsing ? `${pairing.agentsUsing} ${pairing.agentsUsing === 1 ? 'agent uses' : 'agents use'} it now` : 'No agent uses it now'}</span> : null}
                  {where ? <span className="text-muted-foreground">{where}</span> : null}
                  {pairing.extension?.updateRequired ? <span role="alert" className="text-destructive">Its extension{pairing.extension.version ? ` ${pairing.extension.version}` : ''} is too old for this release: update it in Chrome</span>
                    : pairing.extension?.version ? <span className="text-muted-foreground">Extension {pairing.extension.version}</span> : null}
                  {pairing.state === 'confirmed' && !pairing.connected ? <span className="text-muted-foreground">{pairing.seenAt ? `Last heard ${formatRelativeTime(new Date(pairing.seenAt), now)}` : 'Not heard from yet'}</span> : null}
                </div>
              </CardContent>
              <CardFooter>
                <Button variant="ghost" size="compact" aria-label={`${pairing.state === 'pending-confirmation' ? 'Confirm' : 'Configure'} ${pairing.name}`} onClick={onConfigure}>{pairing.state === 'pending-confirmation' ? 'Confirm in Settings' : 'Configure'}</Button>
              </CardFooter>
            </Card>;
          })}
        </div>}
      </TabsSubtlePanel>
    </>}
  </PageCanvas>;
}
