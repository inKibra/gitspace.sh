// `mcp.tools.*`: the tools of a person's plugins for an app of theirs that works straight with the tools over MCP, each by
// a name of its own (`linear_create_issue`). Which plugins, and whether it may change anything there, is what the
// connection gets (`mcp-way.ts`), read on every call. The app never gets a plugin's login: GitSpace makes the call, as a
// workspace's agents' are made, and records it as the person's.
import { err, ok } from 'result-rpc';
import { serverRpc } from 'result-rpc/server';
import type { GitSpaceRpcContext, VerifiedDevice } from '@gitspace/protocol';
import { callPluginToolContract, listPluginToolsContract } from '@gitspace/protocol/rpc-contract';
import { accountObject } from './account-objects.js';
import type { AssistantActor } from './assistant-caller.js';
import { AssistantPlugins } from './assistant-plugins.js';
import { pluginsOf } from './assistant-tools.js';
import { acrossRelease } from './release-worker.js';

export function pluginToolCloudProcedures(env: Env, deviceId: string, currentDevice: () => Promise<VerifiedDevice>) {
  const server = serverRpc.context<GitSpaceRpcContext>();
  const plugins = async (): Promise<AssistantPlugins> => {
    const actor: AssistantActor = { surface: 'mcp', deviceId };
    const [{ capabilities, scope }, way] = await Promise.all([currentDevice(), acrossRelease(async () => accountObject(env.CREDENTIALS, env.ACCOUNT_ID).mcpWay(deviceId))]);
    return new AssistantPlugins(env, actor, scope, pluginsOf(actor, { capabilities, scope, way }));
  };
  const list = server.implement(listPluginToolsContract).handler(async ({ errors }) => {
    try { return ok(await (await plugins()).named()); }
    catch (error) { return err(errors.OperationFailed({ operation: 'list your plugins’ tools', message: error instanceof Error ? error.message : String(error) })); }
  });
  const call = server.implement(callPluginToolContract).handler(async ({ input, errors }) => {
    try { return ok({ result: await (await plugins()).call(input.name, input.arguments ?? {}) }); }
    catch (error) { return err(errors.OperationFailed({ operation: `use ${input.name}`, message: error instanceof Error ? error.message : String(error) })); }
  });
  return { list, call };
}
