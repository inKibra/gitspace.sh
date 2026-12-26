// Every part that gives rows to the Settings half of Needs you, in the order its rows are listed. The rows of
// `scripts.ts` and `approvals.ts` come from the list itself.
import type { NeedsYouItem } from '@gitspace/protocol/rpc-contract';
import { approvalNeeds } from './approvals.js';
import { browserNeeds } from './browsers.js';
import { githubNeeds } from './github.js';
import { inferenceNeeds } from './inference.js';
import { machineNeeds } from './machines.js';
import { peopleNeeds } from './people.js';
import { pluginNeeds } from './plugins.js';
import type { NeedsSource } from './reader.js';
import { scriptNeeds } from './scripts.js';
import { secretNeeds } from './secrets.js';

export function needsSources(items: readonly NeedsYouItem[]): NeedsSource[] {
  return [scriptNeeds(items), secretNeeds, inferenceNeeds, peopleNeeds, machineNeeds, pluginNeeds, browserNeeds, githubNeeds, approvalNeeds(items)];
}
