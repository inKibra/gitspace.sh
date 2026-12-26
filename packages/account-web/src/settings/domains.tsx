// Team › Domains: the team's handle, which is permanent once reserved, and every address made from it. The page that
// served the app names the install's two domains, and an address is one of those with the handle in it
// (`protocol-environment/domains`), so nothing is asked of the server here. Only the Owner reserves the handle.
import { accountHostname, hostedServiceSuffix, relayHostname } from '@gitspace/protocol-environment/domains';
import { Button } from '@gitspace/ui';
import { useRef, useState } from 'react';
import { installDomains } from '../install-domains.js';
import { navigateProductUrl, settingsForUrl } from '../routes.js';
import { useAccountHandle, useViewer } from '../SynchronizationProvider.js';
import { SettingsCanvas, useChangeLine, type SettingsHeading } from './frame.js';
import { makeChange } from './page-parts.js';
import type { SettingsPageProps } from './props.js';
import { ActionDialog, Pill, refusalOf, Row, RowField, Rows, Section } from './team-kit.js';

/** What a handle may be, as the server takes it. */
const HANDLE = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/u;
const HANDLE_RULE = 'Use up to 30 small letters, digits and hyphens. It starts and ends with a letter or digit.';

export function DomainsPage({ heading, settings, onSave, machines }: Pick<SettingsPageProps, 'settings' | 'onSave' | 'machines'> & { heading: SettingsHeading }) {
  const viewer = useViewer();
  const reserved = useAccountHandle();
  const [typed, setTyped] = useState('');
  const [wrong, setWrong] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const { line, said, failed } = useChangeLine((error) => refusalOf(error, 'Reserve the handle'));
  const latest = useRef({ settings, onSave });
  latest.current = { settings, onSave };
  // Settings from a server that names no people are the Owner's.
  const owner = viewer === null || viewer.principalId === viewer.owner.principalId;
  const domains = installDomains();
  const label = reserved ?? (typed || 'your-handle');
  const machineCount = machines.filter(({ owner: whose }) => whose === undefined).length;
  const save = () => { if (HANDLE.test(typed)) setAsking(true); else setWrong(HANDLE_RULE); };
  const reserve = () => makeChange({ said, failed }, 'Reserve the handle', async () => {
    const now = latest.current;
    await now.onSave({ ...now.settings, profile: { ...now.settings.profile, handle: typed } });
    setAsking(false);
  }, `${accountHostname(domains, typed)} is the team’s address.`);
  return <SettingsCanvas {...heading} line={line} actions={reserved === null && owner ? <Button variant="primary" disabled={typed === ''} onClick={save}>Save changes</Button> : undefined}>
    <div className="flex flex-col gap-8">
      <Section title="GitSpace handle"><Rows label="GitSpace handle">
        {reserved !== null ? <Row title={<span data-handle="">{accountHostname(domains, reserved)}</span>} description="Where people open the team. It is permanent: it can’t be changed or given back."><Pill tone="blue">Reserved</Pill></Row>
          : owner ? <Row title="Handle" description="Small letters, digits and hyphens. Once saved it is permanent.">
            <RowField className="w-44" label="Handle" placeholder="your-handle" value={typed} error={wrong} onChange={(value) => { setTyped(value.toLowerCase().replace(/[^a-z0-9-]/gu, '')); setWrong(null); }} />
            <span className="text-caption text-muted-foreground">.{domains.account}</span>
          </Row>
          : <Row title="Not reserved yet" description={`${viewer?.owner.name ?? 'The Owner'} reserves it.`} />}
      </Rows></Section>
      <Section title="Addresses made from it" description="GitSpace makes these. There is nothing to set."><Rows label="Addresses made from it">
        <Row title={<span className="font-mono">{accountHostname(domains, label)}</span>} description="The app, the install command and the address for MCP clients."><Aside>{reserved === null ? 'After it is saved' : 'In use'}</Aside></Row>
        <Row title={<span className="font-mono">{relayHostname(domains, label)}</span>} description="How GitSpace reaches your machines."><Aside>{reserved === null ? 'After it is saved' : machineCount === 0 ? 'No team machine yet' : machineCount === 1 ? '1 team machine' : `${machineCount} team machines`}</Aside></Row>
        <Row title={<>Such as <span className="font-mono">menu--winter-menu{hostedServiceSuffix(domains, label)}</span></>} description="Each app or server a workspace runs gets an address of its own: its name, the workspace, then the team’s handle."><Aside>Made as they start</Aside></Row>
      </Rows></Section>
      <Section title="Who can join"><Rows label="Who can join">
        <Row title="Invites and allowed email domains" description="They are on People & roles."><Button variant="tertiary" size="compact" onClick={() => navigateProductUrl(settingsForUrl('people', null))}>Open People & roles</Button></Row>
      </Rows></Section>
    </div>
    {asking ? <ActionDialog id="reserve-handle" title={`Reserve ${accountHostname(domains, typed)}?`} label="Reserve it" act={reserve} onClose={() => setAsking(false)}>
      <p className="text-body text-foreground">You can’t change it later, and nobody else can take it.</p>
    </ActionDialog> : null}
  </SettingsCanvas>;
}

function Aside({ children }: { children: string }) {
  return <span className="text-caption text-muted-foreground">{children}</span>;
}
