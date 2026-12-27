import type { ReactElement } from 'react';
import { PageCanvas, PageHeader } from './GitSpaceShell.js';
import { StorageIncidents } from './StorageIncidents.js';
import { WorkspaceSaves } from './WorkspaceSaves.js';

/** The account's Monitoring page: what the platform's watchdog and each object's storage breaker found, and how long
 * saving takes in each workspace. */
export function MonitoringPage(): ReactElement {
  return <PageCanvas>
    <PageHeader kicker="Team" title="Monitoring" description="Durable Objects the storage breaker paused or the watchdog found writing, reading or waking too much, what has resolved since, and how long workspaces take to save." />
    <StorageIncidents />
    <WorkspaceSaves />
  </PageCanvas>;
}
