import { env, runInDurableObject } from 'cloudflare:test';
import type { Models } from '@earendil-works/pi-ai';
import { inferenceProfileSchema, type InferenceProfile } from '@gitspace/protocol/inference';
import { RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import type { AttemptRunner, CredentialAccount, InferenceAttempt } from '@gitspace/runtime-core/inference';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AdmissionActor } from '../src/acting-person.js';
import { CredentialVaultDO } from '../src/application.js';
import { createCloudRuntimeInference } from '../src/runtime-inference.js';
import { noTurns } from './admissions.js';

const stamp = '2026-11-01T08:00:00.000Z';
const identity = RuntimeIdentitySchema.parse({ projectId: 'oven-ops', workspaceId: 'belt-alarms' });
const key = (...parts: string[]) => `runtime-inference:${JSON.stringify(parts)}`;
/** What the release before the four providers reads of a kept admission: it knows no other field, and one company name. */
const FormerAdmission = z.object({ requestId: z.string(), conversationId: z.string(), profile: inferenceProfileSchema, model: z.looseObject({ provider: z.string(), id: z.string() }), selection: z.looseObject({ kind: z.string() }) });
/** The profile as the vault gives it to a workspace of that release. */
const profile: InferenceProfile = { version: 1, id: 'default', name: 'Default', revision: 7, settings: { modelRoles: { default: 'anthropic/claude-opus-5-5' } }, createdAt: stamp, updatedAt: stamp };
const account = (provider: string, type: CredentialAccount['type'], more: Partial<CredentialAccount> = {}): CredentialAccount => ({ id: `${provider}-${type}`, provider, type, revision: 1, expiresAt: type === 'oauth' ? Date.now() + 3_600_000 : null, identity: null, ...more });

/** Makes up the vault's answers. `chosen`: the models people chose, by principal. */
function vaultAnswers(input: { accounts: CredentialAccount[]; settings: InferenceProfile['settings']; chosen?: Record<string, Record<string, string>> }): void {
  vi.spyOn(CredentialVaultDO.prototype, 'resolveCloudInference').mockImplementation(async (projectId, _profile, principal = null) => ({ projectId, profile, assignmentRevision: 1, form: { settings: input.settings, roleNotes: {}, ownModels: true }, choices: principal === null ? {} : input.chosen?.[principal] ?? {} }));
  vi.spyOn(CredentialVaultDO.prototype, 'cloudCredentialAccounts').mockImplementation(async (_profile, provider) => input.accounts.filter(entry => provider === undefined || entry.provider === provider));
  vi.spyOn(CredentialVaultDO.prototype, 'cloudResolveCredential').mockImplementation(async ({ credentialId }) => {
    const held = input.accounts.find(entry => entry.id === credentialId);
    if (!held) throw new Error('Credential is unavailable');
    return { id: held.id, provider: held.provider, revision: 1, credential: held.type === 'oauth' ? { type: 'oauth', access: 'access', expires: Date.now() + 3_600_000 } : { type: 'api_key', key: 'key' } };
  });
  vi.spyOn(CredentialVaultDO.prototype, 'cloudProfileCatalog').mockResolvedValue('{}');
}
/** Every request sent, in order; none is answered. */
const attempts: InferenceAttempt[] = [];
const run: AttemptRunner = async function* (attempt) { attempts.push(attempt); throw new Error('sent'); };
const open = (ctx: DurableObjectState, retrying: string[] = [], actor: (requestId: string) => AdmissionActor | null = () => null) =>
  createCloudRuntimeInference(ctx, env, identity, retrying, run, { ...noTurns, admitted: async ({ requestId }) => { const found = actor(requestId); return found && { actor: found }; } }, { hold: async () => {}, flush: async () => {} });
const inWorkspace = (act: (ctx: DurableObjectState) => Promise<void>) => runInDurableObject(env.SPACE_AUTHORITY.getByName(`inference-releases:${crypto.randomUUID()}`), (_instance, ctx) => act(ctx));
/** What pi calls of a workspace's inference. */
type Runtime = { models: Models; bindInferenceConversation(conversationId: string, signal: AbortSignal, submissionIds: readonly string[], requestIds: readonly string[], serving: { fastMode: boolean }): Promise<void> };
/** Runs `requestIds` as pi does: by the model name its conversation keeps. Answers pi's message. */
async function send(runtime: Runtime, conversationId: string, requestIds: string[], model: { provider: string; modelId: string }) {
  const signal = new AbortController().signal;
  await runtime.bindInferenceConversation(conversationId, signal, [], requestIds, { fastMode: false });
  const known = runtime.models.getModel(model.provider, model.modelId);
  if (!known) throw new Error(`Model ${model.provider}/${model.modelId} is not available`);
  return runtime.models.streamSimple(known, { messages: [{ role: 'user', content: 'Go', timestamp: 0 }] }, { signal }).result();
}
afterEach(() => { vi.restoreAllMocks(); attempts.length = 0; });

const subscription = { enabledModels: ['claude-subscription/*', 'anthropic/*'], modelRoles: { default: 'claude-subscription/claude-opus-5-5' } };

it('goes on with a turn a former release admitted, on the account it ran on', () => inWorkspace(async (ctx) => {
  vaultAnswers({ accounts: [account('anthropic', 'oauth')], settings: subscription });
  const first = await open(ctx), admitted = await first.admitInference({ conversationId: 'seed', requestId: 'seed' });
  // The record as that release kept it: the company's name, and nothing beside it.
  await ctx.storage.put(key('active', 'interrupted'), JSON.parse(JSON.stringify({ requestId: 'turn', conversationId: 'interrupted', profile, assignmentRevision: 1, selection: { kind: 'default' }, model: first.models.getModel(admitted.provider, admitted.modelId), role: 'default' })));
  const reopened = await open(ctx, ['interrupted']);
  // pi checks the model before any hook binds the request.
  expect(reopened.models.getModel('anthropic', 'claude-opus-5-5')).toBeDefined();
  await send(reopened, 'interrupted', [], { provider: 'anthropic', modelId: 'claude-opus-5-5' });
  expect(attempts.at(-1)).toMatchObject({ model: { provider: 'claude-subscription', id: 'claude-opus-5-5' }, credential: { id: 'anthropic-oauth' } });
}));

it('keeps each admission so a former release goes on with it, and tells the two providers apart here', () => inWorkspace(async (ctx) => {
  vaultAnswers({ accounts: [account('anthropic', 'oauth'), account('anthropic', 'api_key')], settings: subscription });
  const runtime = await open(ctx);
  const onKey = await runtime.admitInference({ conversationId: 'c', requestId: 'r', selection: { kind: 'explicit', provider: 'anthropic', modelId: 'claude-opus-5-5', connection: 'anthropic' } });
  expect(onKey).toMatchObject({ provider: 'anthropic', connection: 'anthropic' });
  const answer = await send(runtime, 'c', ['r'], onKey);
  expect(attempts.at(-1)).toMatchObject({ model: { provider: 'anthropic' }, credential: { id: 'anthropic-api_key' } });
  const main = await runtime.admitInference({ conversationId: 'c', requestId: 'r2' });
  expect(main).toMatchObject({ provider: 'anthropic', connection: 'claude-subscription' });
  const onPlan = await send(runtime, 'c', ['r2'], main);
  expect(attempts.at(-1)).toMatchObject({ model: { provider: 'claude-subscription' }, credential: { id: 'anthropic-oauth' } });
  // The transcript names the company, as it always did.
  expect([answer.provider, onPlan.provider]).toEqual(['anthropic', 'anthropic']);
  const kept = FormerAdmission.parse(await ctx.storage.get(key('active', 'c')));
  expect(kept).toMatchObject({ model: { provider: 'anthropic', id: 'claude-opus-5-5' }, profile: { revision: 7, settings: { modelRoles: { default: 'anthropic/claude-opus-5-5' } } } });
  expect(JSON.stringify(kept)).not.toContain('claude-subscription');
  // A model picked before the two were told apart runs on the subscription first, as its requests did, and is held to neither.
  const before = await runtime.admitInference({ conversationId: 'c', requestId: 'r3', selection: { kind: 'explicit', provider: 'anthropic', modelId: 'claude-opus-5-5' } });
  expect(before.connection).toBeUndefined();
  await send(runtime, 'c', ['r3'], before);
  expect(attempts.at(-1)).toMatchObject({ credential: { id: 'anthropic-oauth' } });
}));

it('uses what a role falls back to while its first model’s account is out or refused, and never what the list leaves out', () => inWorkspace(async (ctx) => {
  const settings = { enabledModels: ['claude-subscription/claude-opus-5-5', 'anthropic/claude-opus-5-5'], modelRoles: { default: ['claude-subscription/claude-opus-5-5:high', 'anthropic/claude-opus-5-5'], fast: 'claude-subscription/claude-haiku-4-5' } };
  const signedIn = (more: Partial<CredentialAccount>) => vaultAnswers({ accounts: [account('anthropic', 'oauth', more), account('anthropic', 'api_key')], settings });
  signedIn({});
  const runtime = await open(ctx);
  /** The thinking a turn is admitted with, and the account it asks. */
  const turn = async (requestId: string) => { const admitted = await runtime.admitInference({ conversationId: 'c', requestId }); await send(runtime, 'c', [requestId], admitted); return [admitted.thinking, attempts.at(-1)?.credential.id]; };
  expect(await turn('usable')).toEqual(['high', 'anthropic-oauth']);
  signedIn({ cooldownUntil: Date.now() + 60_000 });
  expect(await turn('at its limit')).toEqual([null, 'anthropic-api_key']);
  signedIn({ signIn: 'HTTP 401' });
  expect(await turn('signed out')).toEqual([null, 'anthropic-api_key']);
  await expect(runtime.admitInference({ conversationId: 'c', requestId: 'fast', selection: { kind: 'role', role: 'fast' } })).rejects.toThrow('no admitted model for role fast');
  await expect(runtime.admitInference({ conversationId: 'c', requestId: 'picked', selection: { kind: 'explicit', provider: 'anthropic', modelId: 'claude-haiku-4-5' } })).rejects.toThrow('is not available in this inference profile');
}));

it('runs nothing on a profile that allows nothing, whatever is connected', () => inWorkspace(async (ctx) => {
  vaultAnswers({ accounts: [account('anthropic', 'oauth')], settings: { enabledModels: [], modelRoles: { default: 'claude-subscription/claude-opus-5-5' } } });
  await expect((await open(ctx)).admitInference({ conversationId: 'c', requestId: 'r' })).rejects.toThrow('no admitted model');
}));

it('runs a person’s own model for their turn and its agents, only from the allowed ones, and never for an automation', () => inWorkspace(async (ctx) => {
  const settings = { enabledModels: ['claude-subscription/claude-*'], modelRoles: { default: 'claude-subscription/claude-opus-5-5:high' } };
  vaultAnswers({ accounts: [account('anthropic', 'oauth')], settings, chosen: { maya: { default: 'claude-subscription/claude-haiku-4-5' }, theo: { default: 'openai/gpt-5' } } });
  const runtime = await open(ctx, [], requestId => requestId.startsWith('scheduled') ? null : { principalId: requestId.split('-')[0] ?? '', via: null, deviceId: null, turnId: requestId });
  const mayas = await runtime.admitInference({ conversationId: 'maya', requestId: 'maya-1' });
  expect(mayas).toMatchObject({ modelId: 'claude-haiku-4-5', thinking: 'high' });
  await send(runtime, 'maya', ['maya-1'], mayas);
  expect(await runtime.admitInference({ conversationId: 'helper', requestId: 'scheduled-child', parentConversationId: 'maya', selection: { kind: 'role', role: 'fast', fallback: ['default'] } })).toMatchObject({ modelId: 'claude-haiku-4-5' });
  expect(await runtime.admitInference({ conversationId: 'theo', requestId: 'theo-1' })).toMatchObject({ modelId: 'claude-opus-5-5' });
  expect(await runtime.admitInference({ conversationId: 'nightly', requestId: 'scheduled-1' })).toMatchObject({ modelId: 'claude-opus-5-5' });
}));
