import { composioToolGroup, type ComposioToolGroup, type ComposioToolPolicy } from '@gitspace/protocol/mcp-contract';

type Tool = { slug: string; readOnly: boolean; destructive: boolean };

export const COMPOSIO_TOOL_GROUPS: readonly { group: ComposioToolGroup; label: string }[] = [
  { group: 'readOnly', label: 'Read-only' },
  { group: 'write', label: 'Write' },
  { group: 'destructive', label: 'Destructive' },
];

/** Setting a group decides every tool in it, so the group's exceptions are cleared. */
export function setComposioToolGroup(policy: ComposioToolPolicy, tools: readonly Tool[], group: ComposioToolGroup, allowed: boolean): ComposioToolPolicy {
  const members = tools.filter((tool) => composioToolGroup(tool) === group).map((tool) => tool.slug);
  return {
    groups: { ...policy.groups, [group]: allowed },
    allow: policy.allow.filter((slug) => !members.includes(slug)),
    deny: policy.deny.filter((slug) => !members.includes(slug)),
  };
}

/** A tool records an exception only while it differs from its group's setting. */
export function setComposioTool(policy: ComposioToolPolicy, tool: Tool, allowed: boolean): ComposioToolPolicy {
  const allow = policy.allow.filter((slug) => slug !== tool.slug);
  const deny = policy.deny.filter((slug) => slug !== tool.slug);
  if (allowed !== policy.groups[composioToolGroup(tool)]) (allowed ? allow : deny).push(tool.slug);
  return { groups: { ...policy.groups }, allow, deny };
}

/** Exceptions for tools Composio no longer offers would fail validation, so they are dropped before saving. */
export function pruneComposioToolPolicy(policy: ComposioToolPolicy, tools: readonly Tool[]): ComposioToolPolicy {
  const offered = tools.map((tool) => tool.slug);
  return { groups: { ...policy.groups }, allow: policy.allow.filter((slug) => offered.includes(slug)), deny: policy.deny.filter((slug) => offered.includes(slug)) };
}
