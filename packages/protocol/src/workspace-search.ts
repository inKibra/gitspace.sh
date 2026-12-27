// Finding the workspace that has the context (`workspace.search`): by what it was for and what it changed, not only by its
// name. Cmd+K, the assistant and MCP clients read the same answer.
import type { InputOf } from 'result-rpc';
import { wire } from './json-wire.js';

/** Characters of a search. */
export const WORKSPACE_SEARCH_MAX = 400;

/** Where a search found its words: the workspace's goal, the first message in it, its Review Guide's headline, the title
 * of a pull request or issue linked to it, or the path of a file it changed. */
export const WORKSPACE_FOUND_IN = ['goal', 'message', 'guide', 'pullRequest', 'issue', 'file'] as const;
export type WorkspaceFoundIn = (typeof WORKSPACE_FOUND_IN)[number];

/** A workspace a search found, archived ones too. `exact`: it is the workspace of the very pull request or issue the
 * search names, and then only such ones are found. `found`: the words around each match, none when its name or branch
 * alone matched. */
export const WorkspaceFoundCodec = wire.object({
  projectId: wire.string, projectName: wire.string, workspaceId: wire.string, name: wire.string, branch: wire.string,
  phase: wire.nullable(wire.string), archived: wire.boolean, pullRequests: wire.array(wire.integer({ min: 0 })), exact: wire.boolean,
  found: wire.array(wire.object({ in: wire.enum(WORKSPACE_FOUND_IN), text: wire.string })),
});
export type WorkspaceFound = InputOf<typeof WorkspaceFoundCodec>;
