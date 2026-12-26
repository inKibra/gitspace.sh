// "Used by": which secret each thing that names one gets. A name resolves in each project as a delivery resolves it
// (`ProjectSecretsDO.effectiveRows`): the project's own secret, else a team secret that is on there; and beside that the
// value the project asks each person for under that name, which its holder's own runs get first.
import type { McpTransport } from '@gitspace/protocol';
import type { SecretUses, SecretUseView } from '@gitspace/protocol/rpc-contract';

/** The secret names a connection's environment or header bindings use; a value kept on the machine and a Composio plugin
 * bind none. */
export function boundSecrets(transport: McpTransport): string[] {
  if (transport.type === 'composio') return [];
  return (transport.type === 'stdio' ? transport.environment : transport.headers).flatMap((binding) => binding.secret.source === 'project' ? [binding.secret.name] : []);
}

/** Something that names secrets, and the projects it runs in. */
export interface NamedUse {
  readonly view: SecretUseView;
  readonly names: readonly string[];
  readonly projects: readonly string[];
  /** A webhook's signature is checked with a secret of the project's or the team's, on in the project or not, and never
   * with a person's own. */
  readonly webhook?: boolean;
}
/** The secrets there are: names by project, each team secret with the projects it is on in, and asks by project. */
export interface HeldSecrets {
  readonly project: ReadonlyMap<string, ReadonlySet<string>>;
  readonly team: ReadonlyMap<string, ReadonlySet<string>>;
  readonly asks: ReadonlyMap<string, ReadonlySet<string>>;
}

/** What uses each secret in `held`, by secret; one nothing uses is left out. */
export function secretUses(uses: readonly NamedUse[], held: HeldSecrets): SecretUses[] {
  const found = new Map<string, Omit<SecretUses, 'uses'> & { uses: SecretUseView[] }>();
  const add = (scope: SecretUses['scope'], projectId: string | null, name: string, view: SecretUseView): void => {
    const key = JSON.stringify([scope, projectId, name]);
    const entry = found.get(key) ?? { scope, projectId, name, uses: [] };
    if (!entry.uses.includes(view)) entry.uses.push(view);
    found.set(key, entry);
  };
  for (const { view, names, projects, webhook = false } of uses) {
    for (const name of new Set(names)) {
      for (const projectId of projects) {
        const on = held.team.get(name);
        if (held.project.get(projectId)?.has(name)) add('project', projectId, name, view);
        else if (on !== undefined && (webhook || on.has(projectId))) add('team', null, name, view);
        if (!webhook && held.asks.get(projectId)?.has(name)) add('ask', projectId, name, view);
      }
    }
  }
  return [...found.values()];
}
