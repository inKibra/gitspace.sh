import { gitSpaceSkill } from './default-skills.js';

/** The GitSpace assistant's built-in playbooks, keyed `assistant-<topic>`. They are separate from `DEFAULT_SKILLS`,
 * which are installed on machines and listed on a workspace's Skills page. Each names the GitSpace MCP tools it uses;
 * every one is a read-only tool. A change is found with `find_changes` and suggested with `suggest_change`, never
 * named here. */
export const ASSISTANT_SKILLS: Readonly<Record<string, string>> = {
  'assistant-waiting': gitSpaceSkill('assistant-waiting', 'Answer what is waiting on the asker or blocked: questions, approvals, failing automations and notices.', `
1. Call \`gitspace_needs_you_list\` for what no one workspace owns: failing automations, blocked bots and the asker's notices.
2. For each project in question, call \`gitspace_inspector_view\` with \`workspaceId: null\` to list its workspaces, then \`gitspace_space_view\` for one workspace's agent state when the asker names it.
3. For an automation that failed, call \`gitspace_automations_runs\` with the project id; each run says why it failed or was skipped.

Lead with what needs the asker, newest first, one line each, then what is blocked on someone else. Say "Nothing is waiting on you" when the reads return nothing.`),
  'assistant-workspace-status': gitSpaceSkill('assistant-workspace-status', 'Report one workspace\'s status: its agent, phase, branch position and who holds it.', `
1. Find the workspace: \`gitspace_project_list\` with \`lifecycle: 'active'\`, then \`gitspace_inspector_view\` with \`workspaceId: null\` for the project's workspaces.
2. \`gitspace_space_view\` with the project and workspace ids gives its metadata, relations and stack position.
3. \`gitspace_inspector_view\` with the workspace id gives its definition, placement generation and Inspector records; \`gitspace_inspector_overview\` with that generation gives its goal, journal summary and review counts.
4. For a stacked workspace, \`gitspace_workspace_stack_status\` says how far its parent is ahead and whether the parent merged.
5. \`gitspace_workspace_handle_read\` says who holds it.

Answer in a few lines: what the agent is doing or waiting on, the phase, and anything that needs a person.`),
  'assistant-pull-request': gitSpaceSkill('assistant-pull-request', 'Say where a pull request stands: its linked workspace, recent automation runs and the workspace\'s branch position.', `
1. \`gitspace_automations_list\` with the project id lists the project's linked pull requests, issues and branches, each with its workspace.
2. \`gitspace_automations_runs\` with the project id shows the recent runs for the pull request's events (opened, reviews, checks) and what each did.
3. With the linked workspace, \`gitspace_inspector_view\` and \`gitspace_inspector_overview\` give its review counts and Change Guide; \`gitspace_workspace_stack_status\` gives its branch position.

Say which workspace owns the pull request and what happened last. Never suggest creating a second workspace for a PR that already has an active or archived workspace: prompt the active workspace directly or reopen the archived one (\`workspace.restore\`). When no workspace is linked, say so; GitSpace does not read the pull request's review state from GitHub here.`),
  'assistant-find-workspace': gitSpaceSkill('assistant-find-workspace', 'Find which workspace is doing something: match the asker\'s words against workspace names, branches and goals.', `
1. \`gitspace_project_list\` with \`lifecycle: 'active'\` lists the projects the asker can see.
2. For each project, \`gitspace_inspector_view\` with \`workspaceId: null\` lists its workspaces with names and branches.
3. For the likely matches, \`gitspace_inspector_overview\` gives each one's goal, and \`gitspace_workspace_notes_list\` its notes: what people who don't hold it left for its holders on each turn, with their threads.

Name every workspace that matches, with its project, and say why it matched. When none matches, say which projects were searched.`),
  'assistant-suggest-change': gitSpaceSkill('assistant-suggest-change', 'Suggest a change the asker asks for: find the tool that makes it, read the values its arguments need, and keep it for the asker to make.', `
1. \`find_changes\` with the asker's words ("archive workspace", "rename project") lists the tools that make such a change, each with its inputSchema; search a tool's exact name for one listed without its schema.
2. Read every value its arguments need with \`call_tool\`, never guessing one: \`gitspace_project_list\` with \`lifecycle: 'active'\` gives project ids and each project's \`revision\` (an \`expectedRevision\`); \`gitspace_inspector_view\` with \`workspaceId: null\` lists a project's workspaces, and with a workspace id gives its definition's \`revision\` and \`placement\`, whose \`generation\` is an \`expectedGeneration\` (0 when \`placement\` is null).
3. \`suggest_change\` with the tool, those arguments and one sentence why. For work on an existing PR or follow-up on a prior effort, prefer prompting or reopening (\`workspace.restore\`) the existing workspace over \`workspace.create\`; never create a duplicate workspace for an already-linked PR. A refusal says what to fix. A secret value never goes in a suggestion: the asker enters it in GitSpace.

Say what you suggested and that the asker makes it; never say it was done.`),
};

/** The `name` and `description` of a skill's front matter, or null when it has none. */
export function skillFrontMatter(text: string): { name: string; description: string } | null {
  const match = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(text);
  return match ? { name: match[1]!, description: match[2]! } : null;
}

/** Each assistant skill's id and description, for a system prompt's index and MCP `prompts/list`. */
export const ASSISTANT_SKILL_INDEX: ReadonlyArray<{ id: string; description: string }> = Object.entries(ASSISTANT_SKILLS).map(([id, text]) => {
  const front = skillFrontMatter(text);
  if (front?.name !== id) throw new Error(`Assistant skill front matter does not name ${id}`);
  return { id, description: front.description };
});

/** The questions Slack's Agents & AI Apps surface offers a person who opens an assistant thread: one per playbook it
 * leads to (`skill`), with the button's `title` and the `message` it sends. */
export const ASSISTANT_STARTER_PROMPTS: ReadonlyArray<{ skill: string; title: string; message: string }> = [
  { skill: 'assistant-waiting', title: 'What is waiting on me?', message: 'What is waiting on me?' },
  { skill: 'assistant-workspace-status', title: 'How are my workspaces going?', message: 'How are my workspaces going?' },
  { skill: 'assistant-pull-request', title: 'Where do my pull requests stand?', message: 'Where do my open pull requests stand, and which workspaces own them?' },
];
