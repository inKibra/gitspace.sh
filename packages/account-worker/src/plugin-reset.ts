// Takes back what plugins sign in with, all at once (`people.disconnectApps`). Each plugin stays where it is, with its
// tools and projects, and does nothing until somebody signs in to it again.
import type { McpConnection, McpConnectionScope } from '@gitspace/protocol/mcp-contract';
import { accountObject, principalObject } from './account-objects.js';
import type { TeamActor } from './application.js';
import { ComposioPluginGateway } from './composio-plugins.js';
import { forgetMcpSignIn } from './mcp-oauth.js';
import { acrossRelease } from './release-worker.js';

/** `off`: the names of those that use a stored key, which has no sign-in to end: they are turned off. `failed`: of those
 * turned off because Composio, which holds their sign-in, didn't end it. `kept`: whose plugins `actor` may not revoke. */
export interface PluginsReset { plugins: number; off: string[]; failed: string[]; kept: string[] }

type Outcome = 'signed out' | 'off' | 'failed' | 'nothing to end';

async function resetPlugin(env: Env, composio: ComposioPluginGateway, plugin: McpConnection): Promise<Outcome> {
  const { principalId, id, transport } = plugin, store = principalObject(env.USER_MCP_CONNECTIONS, principalId);
  const ended = (how: 'sign-in' | 'off') => acrossRelease(() => store.takeBack(principalId, id, how));
  if (transport.type === 'composio') {
    if (plugin.status === 'sign-in-required') return 'nothing to end';
    try { await composio.disconnect(transport.connectedAccountId); } catch (error) {
      console.error(JSON.stringify({ event: 'plugin_sign_out_failed', connectionId: id, message: error instanceof Error ? error.message : String(error) }));
      await ended('off');
      return 'failed';
    }
    await ended('sign-in');
    return 'signed out';
  }
  const signedIn = transport.type !== 'stdio' && await forgetMcpSignIn(env, id);
  if (signedIn) await ended('sign-in');
  if (plugin.enabled && (transport.type === 'stdio' ? transport.environment : transport.headers).length > 0) {
    await ended('off');
    return 'off';
  }
  return signedIn ? 'signed out' : 'nothing to end';
}

/** Resets `actor`'s own plugins, or with `everyone` the team's and everybody's own, the bots' with `bots`. Each one ended
 * is audited, and its person gets the notice a single revocation leaves. */
export async function resetPlugins(env: Env, actor: TeamActor, { everyone, bots }: { everyone: boolean; bots: boolean }): Promise<PluginsReset> {
  const vault = accountObject(env.CREDENTIALS, env.ACCOUNT_ID);
  const composio = new ComposioPluginGateway(env, await vault.getProviderSecret('composio'));
  const by = { actor: actor.principalId, confirmedWith: actor.confirmedWith ?? null, via: actor.via ?? null, viaDevice: actor.viaDevice ?? null };
  const reset: PluginsReset = { plugins: 0, off: [], failed: [], kept: [] };
  const resetOf = async (principalId: string, scope: McpConnectionScope, guarded: boolean): Promise<void> => {
    const plugins = await principalObject(env.USER_MCP_CONNECTIONS, principalId).list(principalId, scope);
    if (plugins.length === 0) return;
    if (guarded && await vault.credentialRevokeRefusal(actor.principalId, principalId) !== null) { reset.kept.push(principalId); return; }
    await Promise.all(plugins.map(async (plugin) => {
      const outcome = await resetPlugin(env, composio, plugin);
      if (outcome === 'nothing to end') return;
      reset.plugins += 1;
      if (outcome !== 'signed out') reset[outcome].push(plugin.label);
      if (scope === 'personal') await vault.recordCredentialRevocation({ ...by, principalId, kind: 'plugin', id: plugin.id, label: plugin.label });
      else await vault.appendAccountAudit({ ...by, action: 'plugin.disconnect', subject: null, detail: { connectionId: plugin.id, label: plugin.label } });
    }));
  };
  const others = everyone ? (await vault.teamPeople()).filter(({ principalId, status, kind }) => principalId !== actor.principalId && status === 'active' && (kind === 'person' || bots)) : [];
  await Promise.all([
    resetOf(actor.principalId, 'personal', false),
    ...(everyone ? [resetOf(env.ACCOUNT_ID, 'team', false)] : []),
    ...others.map(({ principalId, kind }) => resetOf(principalId, 'personal', kind === 'person')),
  ]);
  return { ...reset, off: reset.off.toSorted(), failed: reset.failed.toSorted() };
}
