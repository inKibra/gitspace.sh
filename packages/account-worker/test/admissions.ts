import { env } from 'cloudflare:test';
import { vi } from 'vitest';
import type { InferenceProfile } from '@gitspace/protocol/inference';
import { RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { createAttemptRunner } from '@gitspace/runtime-core/inference';
import { CredentialVaultDO } from '../src/application.js';
import { createCloudRuntimeInference } from '../src/runtime-inference.js';
import { turnActors, type TurnActors } from '../src/turn-starters.js';

const stamp = '2026-01-01T00:00:00.000Z';

/** The turns of a runtime where no prompt was recorded: every request runs as the system. */
export const noTurns: TurnActors = { admitted: async () => null, started: async (_conversation, _request, actor) => actor, entered: () => {} };
/** `turns` in a workspace all their people hold. */
export const heldByAll = (turns: TurnActors): TurnActors => ({ ...turns, started: noTurns.started });

/** A workspace object's inference admissions as the runtime host makes them, each prompt's actor read from its turn
 * records (`as`: those of the test's own), over a vault whose one profile admits an OpenAI model with no credential
 * resolved. `run` admits a request and binds it as its model call runs; a request only admitted waits in the queue.
 * Restore with `vi.restoreAllMocks`. */
export async function workspaceAdmissions(ctx: DurableObjectState, identity: { projectId: string; workspaceId: string }, as: (turns: TurnActors) => TurnActors = turns => turns) {
  let profile: InferenceProfile = { version: 1, id: 'profile', name: 'Profile', revision: 1, settings: {}, createdAt: stamp, updatedAt: stamp };
  /** What the profile holds: every model allowed, and its settings. */
  const held = () => ({ form: { settings: { enabledModels: ['*'], ...profile.settings }, roleNotes: {}, ownModels: true }, choices: {} });
  vi.spyOn(CredentialVaultDO.prototype, 'resolveCloudInference').mockImplementation(async projectId => ({ projectId, assignmentRevision: 1, profile, ...held() }));
  vi.spyOn(CredentialVaultDO.prototype, 'cloudCredentialAccounts').mockResolvedValue([{ id: 'key', provider: 'openai', type: 'api_key', revision: 1, expiresAt: null, identity: 'test' }]);
  vi.spyOn(CredentialVaultDO.prototype, 'cloudProfileCatalog').mockResolvedValue('{}');
  vi.spyOn(CredentialVaultDO.prototype, 'cloudInferenceCatalog').mockImplementation(() => ({ profile, ...held(), assignmentRevision: 1, catalogJson: null, accounts: [{ id: 'key', provider: 'openai', type: 'api_key', revision: 1, expiresAt: null, identity: null }] }));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json([], { headers: { etag: 'catalog-1' } }));
  // No admission here sends a GitSpace request, so none holds a settle.
  const open = () => createCloudRuntimeInference(ctx, env, RuntimeIdentitySchema.parse(identity), [], createAttemptRunner(), as(turnActors(env, ctx.storage, identity, audit => ctx.waitUntil(audit))), { hold: async () => {}, flush: async () => {} });
  const inference = await open();
  const model = (await inference.session.catalog()).models[0];
  if (!model) throw new Error('The fixture catalog lists no model');
  profile = { ...profile, settings: { 'modelRoles.default': `openai/${model.id}` } };
  /** Admits and binds `requestId` on `runtime`: the model call of a running turn. */
  const run = async (conversationId: string, requestId: string, runtime = inference, parentConversationId?: string) => {
    await runtime.admitInference({ conversationId, requestId, ...(parentConversationId === undefined ? {} : { parentConversationId }) });
    await runtime.bindInferenceConversation(conversationId, new AbortController().signal, [], [requestId], { fastMode: false });
  };
  return { inference, open, run };
}
