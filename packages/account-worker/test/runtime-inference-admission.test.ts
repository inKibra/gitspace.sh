import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InferenceProfile } from '@gitspace/protocol/inference';
import { RuntimeIdentitySchema } from '@gitspace/protocol-runtime';
import { createCloudRuntimeInference } from '../src/runtime-inference.js';
import { CredentialVaultDO } from '../src/application.js';
import { UserProjectIndexDO } from '../src/project-authority.js';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Harness, MemoryStorage, createRegistry } from '@earendil-works/pi-durable';
import { createModels } from '@earendil-works/pi-ai';
import { createConversationLifecycle } from '@gitspace/runtime-core';
import { createSessionControls, type SessionControlServices } from '@gitspace/runtime-core/session-controls';
import { createAttemptRunner } from '@gitspace/runtime-core/inference';
import type { RuntimeTurn } from '@gitspace/runtime-workspace-do';
import { recordPrompt, type TurnActor } from '../src/turn-starters.js';
import { actingFor } from '../src/acting-person.js';
import { workspaceAdmissions } from './admissions.js';

/** No test here sends a model request; attempts would run in this isolate. */
const noImages = createAttemptRunner();
/** No prompt was recorded: every admission here runs as the system. */
const noPrompts = () => null;
/** No test here sends a GitSpace request, so none holds a settle. */
const noHeldSettles = { hold: async () => {}, flush: async () => {} };

async function sessionFixture(runtime: Pick<SessionControlServices, 'admitInference'> & { session: Pick<SessionControlServices, 'catalog' | 'reload'> }) {
  const storage = new MemoryStorage();
  const harness = await Harness.open(storage, { registry: createRegistry(), models: createModels() }, BACKGROUND_CONTEXT);
  const root = await harness.root(BACKGROUND_CONTEXT);
  const configureModel: SessionControlServices['configureModel'] = async (id, model) => {
    const conversation = await harness.conversation(id, BACKGROUND_CONTEXT);
    if (!conversation) throw new Error('Conversation missing');
    await conversation.configure({ model }, BACKGROUND_CONTEXT);
  };
  const lifecycle = createConversationLifecycle({ harness, storage, configureModel, admitInference: runtime.admitInference, report: error => { throw error; } });
  const unavailable = async (): Promise<never> => { throw new Error('Unused history operation'); };
  const controls = createSessionControls({
    harness, storage, root, lifecycle, configureModel, admitInference: runtime.admitInference, ...runtime.session,
    history: {
      conversation: unavailable, resolve: unavailable, usage: unavailable,
      recent: async () => ({ anchorId: null, prompts: [], tokens: null }),
      page: async () => ({ entries: [], anchorId: null, beforeCursor: null, afterCursor: null }),
      transcriptPage: async () => ({ generation: 'history', revision: 0, rows: [], hasBefore: false, hasAfter: false, total: 0 }),
      transcriptContent: async () => ({ text: 'Saved history', offset: 0, nextOffset: null, totalCharacters: 13 }),
    },
  });
  return { harness, root, controls };
}

const stamp = '2026-01-01T00:00:00.000Z';
afterEach(() => { vi.restoreAllMocks(); });

describe('durable inference selection intent', () => {
  it('resolves new admissions with current revisions, refuses a removed model, and retains admitted models across recovery', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const bodies = new Map<string, unknown>();
    const state = { storage: {
      get: async (key: string) => bodies.get(key),
      put: async (key: string, value: unknown) => { bodies.set(key, structuredClone(value)); },
      delete: async (key: string) => bodies.delete(key),
      list: async ({ prefix }: { prefix: string }) => new Map([...bodies].filter(([key]) => key.startsWith(prefix))),
    } } as unknown as DurableObjectState;
    let profile: InferenceProfile = { version: 1, id: 'profile', name: 'Profile', revision: 1, settings: {}, createdAt: stamp, updatedAt: stamp };
    let assignmentRevision = 1;
    const vault = {
      resolveCloudInference: async () => ({ profile, assignmentRevision }),
      cloudInferenceCatalog: async () => ({ profile, assignmentRevision, catalogJson: null, accounts: [{ id: 'key', provider: 'openai', type: 'api_key', revision: 1, expiresAt: null, identity: null }] }),
      cloudCredentialAccounts: async () => [{ id: 'key', provider: 'openai', type: 'api_key', revision: 1, identity: 'test' }],
      cloudResolveCredential: async () => { throw new Error('Catalog/admission must not resolve provider credentials'); },
      cloudProfileCatalog: async (_profileId: string, refresh: boolean) => { catalogReads.push(refresh); return '{}'; },
    };
    /** Each read of the vault's catalog this object made, and whether it asked the vault to read providers again. */
    const catalogReads: boolean[] = [];
    const environment = { ACCOUNT_ID: 'account', CREDENTIALS: { idFromName: (name: string) => name, get: () => vault } } as unknown as Env;
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('A workspace runtime reads its models from the vault, never from the network'); });
    const identity = RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'workspace' });
    const runtime = await createCloudRuntimeInference(state, environment, identity, [], noImages, noPrompts, noHeldSettles);
    const catalog = await runtime.session.catalog();
    const first = catalog.models[0]!;
    const second = catalog.models.find(model => model.id !== first.id)!;
    expect(second).toBeDefined();
    profile = { ...profile, settings: { 'modelRoles.default': `openai/${first.id}:high`, 'modelRoles.fast': [`other/${first.id}:high`, 'pi/selected'], 'modelRoles.selected': `openai/${first.id}:low` } };
    const admitted = await runtime.admitInference({ conversationId: 'conversation', requestId: 'first', selection: { kind: 'role', role: 'fast' } });
    expect(admitted).toEqual({ provider: 'openai', connection: 'openai', modelId: first.id, thinking: 'low', role: 'fast', withoutTools: [] });
    expect((await runtime.session.catalog()).roles.find(role => role.id === 'fast')).toMatchObject({ provider: 'openai', model: first.id, thinking: 'low' });
    await runtime.bindInferenceConversation('conversation', new AbortController().signal, [], ['first'], { fastMode: false });
    profile = { ...profile, revision: 2, settings: { 'modelRoles.default': `openai/${second.id}:high`, 'modelRoles.fast': `openai/${second.id}:medium` } };
    assignmentRevision = 2;
    const next = await runtime.admitInference({ conversationId: 'conversation', requestId: 'second', selection: { kind: 'role', role: 'fast' } });
    expect(next).toEqual({ provider: 'openai', connection: 'openai', modelId: second.id, thinking: 'medium', role: 'fast', withoutTools: [] });
    expect(await runtime.admitInference({ conversationId: 'child', requestId: 'child', parentConversationId: 'conversation' })).toEqual(admitted);
    expect(await runtime.admitInference({ conversationId: 'conversation', requestId: 'first' })).toEqual(admitted);
    await expect(runtime.admitInference({ conversationId: 'conversation', requestId: 'removed', selection: { kind: 'explicit', provider: 'openai', modelId: 'removed' } })).rejects.toThrow('openai/removed is not available');
    // A reopened instance knows a conversation's admitted model before any hook binds it only when it restored the
    // conversation as retrying: pi checks the model of a request a reset interrupted first.
    expect((await createCloudRuntimeInference(state, environment, identity, [], noImages, noPrompts, noHeldSettles)).models.getModel('openai', first.id)).toBeUndefined();
    const recovered = await createCloudRuntimeInference(state, environment, identity, ['conversation'], noImages, noPrompts, noHeldSettles);
    expect(recovered.models.getModel('openai', first.id)).toMatchObject({ provider: 'openai', id: first.id });
    expect(await recovered.admitInference({ conversationId: 'conversation', requestId: 'first' })).toEqual(admitted);
    const recoveredCatalog = await recovered.session.catalog();
    expect('inference' in recoveredCatalog ? recoveredCatalog.inference?.profileRevision : undefined).toBe(2);
    expect(fetcher).not.toHaveBeenCalled();
    // Admissions read the vault's catalog as it stands; a passive catalog reads none; a reload asks it to read providers.
    expect(catalogReads.length).toBeGreaterThan(0);
    expect(catalogReads.every(refresh => !refresh)).toBe(true);
    const reads = catalogReads.length;
    await recovered.session.catalog();
    expect(catalogReads.length).toBe(reads);
    await recovered.session.reload('inference');
    expect(catalogReads.at(-1)).toBe(true);
  });
  it('rejects an unsupported default instead of falling back to another authenticated provider, then admits the reselected OpenAI model', async () => {
    const bodies = new Map<string, unknown>();
    const state = { storage: {
      get: async (key: string) => bodies.get(key),
      put: async (key: string, value: unknown) => { bodies.set(key, structuredClone(value)); },
      delete: async (key: string) => bodies.delete(key),
      list: async ({ prefix }: { prefix: string }) => new Map([...bodies].filter(([key]) => key.startsWith(prefix))),
    } } as unknown as DurableObjectState;
    let profile: InferenceProfile = { version: 1, id: 'profile', name: 'Profile', revision: 1, settings: { modelRoles: { default: 'openai-codex/retired' } }, createdAt: stamp, updatedAt: stamp };
    const accounts = [{ id: 'other', provider: 'anthropic', type: 'oauth', revision: 1, expiresAt: 1, identity: null }];
    const resolveCredential = vi.fn(async (): Promise<never> => { throw new Error('Admission must not resolve credentials'); });
    const vault = {
      resolveCloudInference: async () => ({ profile, assignmentRevision: 1 }),
      cloudInferenceCatalog: async () => ({ profile, assignmentRevision: 1, catalogJson: null, accounts }),
      cloudCredentialAccounts: async () => accounts,
      cloudResolveCredential: resolveCredential,
      cloudProfileCatalog: async () => '{}',
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json([]));
    const runtime = await createCloudRuntimeInference(state, { ACCOUNT_ID: 'account', CREDENTIALS: { idFromName: (name: string) => name, get: () => vault } } as unknown as Env, RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'workspace' }), [], noImages, noPrompts, noHeldSettles);
    const historical = await runtime.session.catalog();
    expect(historical.models.some(model => model.provider === 'claude-subscription')).toBe(true);
    expect(historical.roles).toEqual([]);
    await expect(runtime.admitInference({ conversationId: 'conversation', requestId: 'unsupported' })).rejects.toThrow('Inference profile has no admitted model for role default');
    await expect(runtime.admitInference({ conversationId: 'conversation', requestId: 'unsupported-default-role', selection: { kind: 'role', role: 'default' } })).rejects.toThrow('Inference profile has no admitted model for role default');
    expect(bodies.has(`runtime-inference:${JSON.stringify(['admission', 'conversation', 'unsupported'])}`)).toBe(false);
    accounts.push({ id: 'fresh', provider: 'openai', type: 'oauth', revision: 1, expiresAt: Date.now() + 3600000, identity: null });
    const supported = (await runtime.session.catalog()).models.find(model => model.provider === 'chatgpt-subscription')!;
    profile = { ...profile, revision: 2, settings: { modelRoles: { default: `openai/${supported.id}:medium` } } };
    expect(await runtime.admitInference({ conversationId: 'conversation', requestId: 'reselected' })).toEqual({ provider: 'openai', connection: 'chatgpt-subscription', modelId: supported.id, thinking: 'medium', role: 'default', withoutTools: [] });
    expect(resolveCredential).not.toHaveBeenCalled();
  });

  it('keeps passive catalogs read-only with unsupported legacy roles and preserves configured custom model metadata', async () => {
    const rejectMutation = vi.fn(async (): Promise<never> => { throw new Error('Passive read crossed a mutation or credential boundary'); });
    const state = { storage: { get: async () => undefined, put: rejectMutation, delete: rejectMutation, list: async () => new Map() } } as unknown as DurableObjectState;
    const profile: InferenceProfile = {
      version: 1, id: 'configured', name: 'Configured', revision: 3, createdAt: stamp, updatedAt: stamp,
      settings: {
        modelRoles: { default: 'openai-codex/retired', custom: 'studio/custom-chat:0:high' },
        providers: { models: { studio: { name: 'Studio', models: [{
          id: 'custom-chat:0', name: 'Custom Chat', api: 'openai-responses', baseUrl: 'https://studio.example/v1',
          reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 4096,
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        }] } } },
      },
    };
    let configured = true;
    const vault = {
      cloudInferenceCatalog: async () => configured ? { profile, assignmentRevision: 4, catalogJson: null, accounts: [
        { id: 'key', provider: 'studio', type: 'api_key', revision: 1, expiresAt: null, identity: null },
        { id: 'legacy', provider: 'openai-codex', type: 'oauth', revision: 1, expiresAt: 1, identity: null },
      ] } : null,
      resolveCloudInference: rejectMutation, cloudCredentialAccounts: rejectMutation,
      cloudResolveCredential: rejectMutation, cloudCredentialFailure: rejectMutation,
    };
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(rejectMutation);
    const runtime = await createCloudRuntimeInference(state, { ACCOUNT_ID: 'account', CREDENTIALS: { idFromName: (name: string) => name, get: () => vault } } as unknown as Env, RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'workspace' }), [], noImages, noPrompts, noHeldSettles);
    const catalog = await runtime.session.catalog();
    expect(catalog).toEqual({
      models: [{ provider: 'studio', id: 'custom-chat:0', name: 'Custom Chat', contextWindow: 32768, unavailable: null }],
      roles: [{ id: 'custom', label: 'Custom', provider: 'studio', model: 'custom-chat:0', thinking: 'high', current: false }],
      inference: { profileId: 'configured', profileName: 'Configured', profileRevision: 3, assignmentRevision: 4 },
    });
    expect(runtime.models.getModel('studio', 'custom-chat:0')).toMatchObject({ name: 'Custom Chat', contextWindow: 32768 });
    expect(runtime.models.getModels('studio').map(model => model.id)).toEqual(['custom-chat:0']);
    configured = false;
    expect(await runtime.session.catalog()).toEqual({ models: [], roles: [] });
    expect(runtime.models.getModel('studio', 'custom-chat:0')).toBeUndefined();
    expect(rejectMutation).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reads control and history with no migrated vault snapshot without resolving inference', async () => {
    const rejectMutation = vi.fn(async (): Promise<never> => { throw new Error('Vault requires explicit inference admission'); });
    const vault = {
      cloudInferenceCatalog: async () => null,
      resolveCloudInference: rejectMutation, cloudCredentialAccounts: rejectMutation,
      cloudResolveCredential: rejectMutation, cloudCredentialFailure: rejectMutation,
    };
    const runtime = await createCloudRuntimeInference(
      { storage: { get: async () => undefined, put: rejectMutation, delete: rejectMutation, list: async () => new Map() } } as unknown as DurableObjectState,
      { ACCOUNT_ID: 'account', CREDENTIALS: { idFromName: (name: string) => name, get: () => vault } } as unknown as Env,
      RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'workspace' }),
      [],
      noImages,
      noPrompts,
      noHeldSettles,
    );
    const f = await sessionFixture(runtime);
    try {
      const commands = [
        { type: 'control' },
        { type: 'historyPage', request: { anchorId: null, direction: 'around', cursor: null } },
        { type: 'transcriptPage', request: { generation: null, before: null, after: null, around: null } },
        { type: 'transcriptContent', request: { generation: 'history', rowId: 'saved', offset: 0 } },
      ] as const;
      for (const command of commands) {
        const result = await f.controls.execute(String(f.root.id), command);
        expect(result.control).toMatchObject({ sessionId: String(f.root.id), models: [], roles: [] });
        if (command.type !== 'control') expect(result[command.type]).toBeDefined();
      }
      expect(rejectMutation).not.toHaveBeenCalled();
      await expect(f.controls.execute(String(f.root.id), { type: 'prompt', text: 'Explicit admission' })).rejects.toThrow('Vault requires explicit inference admission');
      expect(rejectMutation).toHaveBeenCalledTimes(1);
    } finally { await f.harness.close(BACKGROUND_CONTEXT); }
  });

  it('lists one admitted view per conversation however many admissions it had, and keeps a superseded one only while its request runs', async () => {
    const bodies = new Map<string, unknown>();
    const state = { storage: {
      get: async (key: string) => bodies.get(key),
      put: async (key: string, value: unknown) => { bodies.set(key, structuredClone(value)); },
      delete: async (key: string) => bodies.delete(key),
      list: async ({ prefix }: { prefix: string }) => new Map([...bodies].filter(([key]) => key.startsWith(prefix))),
    } } as unknown as DurableObjectState;
    let profile: InferenceProfile = { version: 1, id: 'profile', name: 'Profile', revision: 1, settings: {}, createdAt: stamp, updatedAt: stamp };
    const accounts = vi.fn(async () => [{ id: 'key', provider: 'openai', type: 'api_key', revision: 1, expiresAt: null, identity: 'test' }]);
    const vault = {
      resolveCloudInference: async () => ({ profile, assignmentRevision: 1 }),
      cloudInferenceCatalog: async () => ({ profile, assignmentRevision: 1, catalogJson: null, accounts: [{ id: 'key', provider: 'openai', type: 'api_key', revision: 1, expiresAt: null, identity: null }] }),
      cloudCredentialAccounts: accounts,
      cloudResolveCredential: async () => { throw new Error('Admission must not resolve provider credentials'); },
      cloudProfileCatalog: async () => '{}',
    };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json([], { headers: { etag: 'catalog-1' } }));
    const runtime = await createCloudRuntimeInference(state, { ACCOUNT_ID: 'account', CREDENTIALS: { idFromName: (name: string) => name, get: () => vault } } as unknown as Env, RuntimeIdentitySchema.parse({ projectId: 'project', workspaceId: 'workspace' }), [], noImages, noPrompts, noHeldSettles);
    const model = (await runtime.session.catalog()).models[0]!;
    profile = { ...profile, settings: { 'modelRoles.default': `openai/${model.id}` } };
    // Each listed view asks the vault for its accounts once when the router lists available models.
    const listedViews = async () => {
      accounts.mockClear();
      await runtime.models.getAvailable();
      return accounts.mock.calls.length;
    };
    const conversations = ['root', 'child-1', 'child-2', 'child-3'];
    for (let index = 0; index < 200; index++) {
      expect(await runtime.admitInference({ conversationId: conversations[index % conversations.length]!, requestId: `request-${index}` })).toMatchObject({ provider: 'openai', modelId: model.id });
    }
    expect(await listedViews()).toBe(conversations.length);
    await runtime.admitInference({ conversationId: 'root', requestId: 'running' });
    const running = new AbortController();
    await runtime.bindInferenceConversation('root', running.signal, [], ['running'], { fastMode: false });
    await runtime.admitInference({ conversationId: 'root', requestId: 'queued' });
    expect(await listedViews()).toBe(conversations.length + 1);
    expect(runtime.models.getModel('openai', model.id)).toMatchObject({ provider: 'openai', id: model.id });
    running.abort();
    expect(await listedViews()).toBe(conversations.length);
    expect(runtime.models.getModel('openai', model.id)).toMatchObject({ provider: 'openai', id: model.id });
  });

});

describe('the person an admission runs as', () => {
  const identity = { projectId: 'project', workspaceId: 'workspace' };
  const maya: TurnActor = { principalId: 'person-maya', via: null, deviceId: 'device-maya' };
  const jules: TurnActor = { principalId: 'person-jules', via: 'Claude Code', deviceId: 'device-jules' };
  /** The runtime's turns: Maya's is running, no other is. */
  const runningTurn: RuntimeTurn = { state: 'running' };
  const turns = { turn: async (requestId: string) => requestId === 'turn-maya' ? runningTurn : null };

  it('a prompt runs as the person who started its turn, a steer as the starter of the turn it joins, and a retried request as it was first admitted', async () => {
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`admission-actor:${crypto.randomUUID()}`), async (_instance, ctx) => {
      const { open, run } = await workspaceAdmissions(ctx, identity);
      const prompt = (requestId: string, actor: TurnActor, steer: boolean) => recordPrompt(ctx.storage, turns, { requestId, text: 'Go on', steer, actor, ...identity }, () => run('root', requestId));
      expect(await actingFor(ctx.storage, 'root')).toEqual({ principalId: 'system', via: null, deviceId: null, turnId: null, system: true });
      await prompt('turn-maya', maya, false);
      expect(await actingFor(ctx.storage, 'root')).toEqual({ ...maya, turnId: 'turn-maya', system: false });
      await prompt('steer-jules', jules, true);
      expect(await actingFor(ctx.storage, 'root')).toEqual({ ...maya, turnId: 'turn-maya', system: false });
      await prompt('turn-jules', jules, false);
      expect(await actingFor(ctx.storage, 'root')).toEqual({ ...jules, turnId: 'turn-jules', system: false });
      // A retry of the steer after a reset reads its admission, not the turn records or the conversation's latest
      // turn: with the records gone and Jules's turn last, it still runs as Maya.
      ctx.storage.sql.exec('DELETE FROM turn_prompts');
      ctx.storage.sql.exec('DELETE FROM turn_starters');
      await run('root', 'steer-jules', await open());
      expect(await actingFor(ctx.storage, 'root')).toEqual({ ...maya, turnId: 'turn-maya', system: false });
    });
  });

  it('a child runs as its parent, a queued turn does not answer for the running one, and two conversations keep their own starters', async () => {
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`admission-actor:${crypto.randomUUID()}`), async (_instance, ctx) => {
      const { inference, run } = await workspaceAdmissions(ctx, identity);
      await recordPrompt(ctx.storage, turns, { requestId: 'turn-maya', text: 'Build it', steer: false, actor: maya, ...identity }, () => run('root', 'turn-maya'));
      await run('child', 'spawn', inference, 'root');
      expect(await actingFor(ctx.storage, 'child')).toEqual({ ...maya, turnId: 'turn-maya', system: false });
      // Jules's prompt waits behind Maya's turn: admitted, not yet running.
      await recordPrompt(ctx.storage, turns, { requestId: 'turn-jules', text: 'Then test it', steer: false, actor: jules, ...identity }, () => inference.admitInference({ conversationId: 'root', requestId: 'turn-jules' }));
      expect(await actingFor(ctx.storage, 'root')).toEqual({ ...maya, turnId: 'turn-maya', system: false });
      await recordPrompt(ctx.storage, turns, { requestId: 'turn-side', text: 'Look at this', steer: false, actor: jules, ...identity }, () => run('side', 'turn-side'));
      expect(await actingFor(ctx.storage, 'side')).toEqual({ ...jules, turnId: 'turn-side', system: false });
      expect(await actingFor(ctx.storage, 'root')).toEqual({ ...maya, turnId: 'turn-maya', system: false });
      await run('root', 'turn-jules');
      expect(await actingFor(ctx.storage, 'root')).toEqual({ ...jules, turnId: 'turn-jules', system: false });
    });
  });

  it('a refused prompt leaves no turn records', async () => {
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`admission-actor:${crypto.randomUUID()}`), async (_instance, ctx) => {
      await expect(recordPrompt(ctx.storage, turns, { requestId: 'turn-refused', text: 'Go', steer: false, actor: maya, ...identity }, async () => { throw new Error('Refused'); })).rejects.toThrow('Refused');
      expect(ctx.storage.sql.exec('SELECT request_id FROM turn_prompts UNION ALL SELECT request_id FROM turn_starters').toArray()).toEqual([]);
    });
  });

  it('a model request offers the vault its turn starter and the workspace\'s holders as payers, the system\'s no one', async () => {
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`admission-actor:${crypto.randomUUID()}`), async (_instance, ctx) => {
      const { inference } = await workspaceAdmissions(ctx, identity);
      vi.spyOn(UserProjectIndexDO.prototype, 'drivingHandle').mockReturnValue({ projectId: 'project', access: { status: 'refused', reason: 'not asked' }, holders: ['person-rina', 'person-maya'], seeded: true });
      // No account resolves: each request stops after choosing its accounts, which it lists again to learn why.
      vi.spyOn(CredentialVaultDO.prototype, 'cloudResolveCredential').mockImplementation(async () => { throw new Error('No credential in this test'); });
      const listed = vi.spyOn(CredentialVaultDO.prototype, 'cloudCredentialAccounts');
      const request = async (conversationId: string, requestId: string) => {
        const admitted = await inference.admitInference({ conversationId, requestId });
        const signal = new AbortController().signal;
        await inference.bindInferenceConversation(conversationId, signal, [], [requestId], { fastMode: false });
        const model = inference.models.getModel(admitted.provider, admitted.modelId);
        if (!model) throw new Error('Admitted model missing');
        listed.mockClear();
        await inference.models.streamSimple(model, { messages: [{ role: 'user', content: 'Go', timestamp: 0 }] }, { signal }).result();
        return [...new Set(listed.mock.calls.map(call => JSON.stringify(call[2])))];
      };
      await recordPrompt(ctx.storage, turns, { requestId: 'turn-maya', text: 'Build it', steer: false, actor: maya, ...identity }, async () => {});
      expect(await request('root', 'turn-maya')).toEqual([JSON.stringify(['person-maya', 'person-rina'])]);
      expect(await request('automation', 'scheduled')).toEqual([JSON.stringify([])]);
    });
  });

  it('a model request\'s spend names its turn\'s starter, project and workspace; a child\'s its parent\'s starter; the system\'s `system`', async () => {
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`admission-actor:${crypto.randomUUID()}`), async (_instance, ctx) => {
      const { inference } = await workspaceAdmissions(ctx, identity);
      vi.spyOn(UserProjectIndexDO.prototype, 'drivingHandle').mockReturnValue({ projectId: 'project', access: { status: 'refused', reason: 'not asked' }, holders: [], seeded: true });
      vi.spyOn(CredentialVaultDO.prototype, 'cloudResolveCredential').mockResolvedValue({ id: 'key', provider: 'openai', revision: 1, credential: { type: 'api_key', key: 'sk-test' } });
      const recorded: unknown[] = [];
      vi.spyOn(CredentialVaultDO.prototype, 'recordSpend').mockImplementation(spend => { recorded.push(spend); });
      // OpenAI's Responses API answers each model request with one text reply.
      const events = [
        { type: 'response.created', response: { id: 'resp', status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg', role: 'assistant', status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg', delta: 'Done' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Done', annotations: [] }] } },
        { type: 'response.completed', response: { id: 'resp', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
      ];
      const catalogFetch = globalThis.fetch;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => String(input instanceof Request ? input.url : input).startsWith('https://api.openai.com/')
        ? new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
        : catalogFetch(input, init));
      const request = async (conversationId: string, requestId: string, parentConversationId?: string) => {
        const admitted = await inference.admitInference({ conversationId, requestId, ...(parentConversationId === undefined ? {} : { parentConversationId }) });
        const signal = new AbortController().signal;
        await inference.bindInferenceConversation(conversationId, signal, [], [requestId], { fastMode: false });
        const model = inference.models.getModel(admitted.provider, admitted.modelId);
        if (!model) throw new Error('Admitted model missing');
        const before = recorded.length;
        await inference.models.streamSimple(model, { messages: [{ role: 'user', content: 'Go', timestamp: 0 }] }, { signal }).result();
        await vi.waitFor(() => { if (recorded.length === before) throw new Error('No spend recorded yet'); });
        return recorded.at(-1);
      };
      await recordPrompt(ctx.storage, turns, { requestId: 'turn-maya', text: 'Build it', steer: false, actor: maya, ...identity }, async () => {});
      expect(await request('root', 'turn-maya')).toMatchObject({ attribution: { principalId: 'person-maya', projectId: 'project', workspaceId: 'workspace' } });
      expect(await request('child', 'spawn', 'root')).toMatchObject({ attribution: { principalId: 'person-maya', projectId: 'project', workspaceId: 'workspace' } });
      expect(await request('automation', 'scheduled')).toMatchObject({ attribution: { principalId: 'system', projectId: 'project', workspaceId: 'workspace' } });
    });
  });
  it('session.catalog(viewer) passes the signed-in viewer alongside workspace holders so unheld spaces (such as the project agent) show personal models', async () => {
    await runInDurableObject(env.SPACE_AUTHORITY.getByName(`admission-viewer-catalog:${crypto.randomUUID()}`), async (_instance, ctx) => {
      const { inference } = await workspaceAdmissions(ctx, identity);
      vi.spyOn(UserProjectIndexDO.prototype, 'drivingHandle').mockReturnValue({ projectId: 'project', access: { status: 'refused', reason: 'not asked' }, holders: [], seeded: true });
      const seenPeople: string[][] = [];
      vi.spyOn(CredentialVaultDO.prototype, 'cloudInferenceCatalog').mockImplementation((_projectId, people = []) => {
        seenPeople.push([...people]);
        return {
          profile: { version: 1, id: 'default', name: 'Default', settings: { providers: { personal: ['anthropic:subscription'] } }, revision: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
          form: { settings: { enabledModels: ['claude-subscription/*'] }, roleNotes: {}, ownModels: true }, choices: {},
          assignmentRevision: 1,
          catalogJson: null,
          accounts: people.includes('person-maya') ? [{ id: 'maya-anth', provider: 'anthropic', type: 'oauth', revision: 1, expiresAt: null, identity: null, label: 'Maya' }] : [],
        };
      });
      const withoutViewer = await inference.session.catalog();
      const withViewer = await inference.session.catalog('person-maya');
      expect(seenPeople).toEqual([[], ['person-maya']]);
      expect(withoutViewer.models.some(m => m.provider === 'claude-subscription')).toBe(false);
      expect(withViewer.models.some(m => m.provider === 'claude-subscription')).toBe(true);
    });
  });
});
