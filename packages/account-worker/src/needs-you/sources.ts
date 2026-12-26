// Every part that gives rows to the Settings half of Needs you, in the order its rows are listed. The rows of
// `approvals.ts` come from the list itself.
import { githubNeeds } from './github.js';
import { machineNeeds } from './machines.js';
import { peopleNeeds } from './people.js';
import { pluginNeeds } from './plugins.js';
import type { NeedsSource } from './reader.js';
import { secretNeeds } from './secrets.js';

export const NEEDS_SOURCES: readonly NeedsSource[] = [secretNeeds, peopleNeeds, machineNeeds, pluginNeeds, githubNeeds];
