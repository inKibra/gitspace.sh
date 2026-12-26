// Who can join: the people you invite, at the email domains invites may go to.
import { Button } from '@gitspace/ui';
import { allowedEntryLabel } from '@gitspace/protocol/teams';
import type { PeopleFlow } from './people-dialogs.js';
import type { PeopleScene } from './people-scene.js';
import { joined } from './people-words.js';
import { Row, Rows, Section } from './team-kit.js';

export function JoinTab({ scene, onFlow }: { scene: PeopleScene; onFlow(flow: PeopleFlow): void }) {
  const { domains } = scene.data;
  return <Section title="People you invite"><Rows label="People you invite"><Row title="Allowed email domains" description={domains.length ? joined(domains.map(({ domain }) => allowedEntryLabel(domain))) : 'None yet. Allow one to invite people.'}>
    <Button variant="tertiary" size="compact" aria-label="Change the allowed email domains…" onClick={() => onFlow({ kind: 'domains' })}>Change…</Button>
  </Row></Rows></Section>;
}
