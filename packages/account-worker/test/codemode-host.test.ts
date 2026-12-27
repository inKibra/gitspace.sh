import { SELF, env, runInDurableObject } from 'cloudflare:test';
import { expect, test } from 'vitest';
import { CodemodeAllowSchema, CodemodeAutomationStepResultSchema, codemodeVersionHash } from '@gitspace/protocol/codemode-unit';
import { CodemodeStateStore, executeCodemodeUnit, type CodemodeHostServices } from '../src/codemode-host.js';
import { SpaceApiController, buildOpenIdConfiguration, spaceApiAudience } from '../src/space-api.js';

const REVIEW_REDUCER = `
export async function onEvent(event, state = {}, ctx) {
  return {
    state: { ...state, pendingSha: event.headSha, buffered: (state.buffered ?? 0) + 1 },
    timer: { key: 'settle', delayMs: 90_000, payload: { sha: event.headSha } },
    action: null,
    summary: 'Debouncing 90s on ' + event.headSha.slice(0, 7),
  };
}

export async function onTimer(timer, state = {}, ctx) {
  const pr = await ctx.github.prSnapshot();
  if (!pr.allGreen || pr.headSha === state.lastReviewedSha) {
    return { state: { ...state, buffered: 0 }, action: null, summary: 'Skipped: already reviewed ' + pr.headSha.slice(0, 7) };
  }
  const verdict = await ctx.judge({
    state: 'diff for ' + pr.headSha,
    questions: { addressed: { type: 'bool', instructions: 'Did author address open blockers?' } },
  });
  const next = { lastReviewedSha: pr.headSha, buffered: 0, lastScore: verdict.addressed.bool };
  if (verdict.addressed.bool > 0.7) {
    const focus = await ctx.completion({ prompt: 'Summarize focus' });
    return {
      state: next,
      action: { kind: 'sendToLinked', instruction: 'Re-review ' + pr.headSha.slice(0, 7) + ': ' + focus, wake: true, when: 'steer' },
      summary: 'Woke reviewer (' + verdict.addressed.bool + ')',
      branchNodeId: 'wake',
    };
  }
  return { state: next, action: null, summary: 'Judge skipped (' + verdict.addressed.bool + ')', branchNodeId: 'skip' };
}
`;

test('CodemodeStateStore + executeCodemodeUnit runs debounce, SHA dedupe, judge, and fast completion in a real isolate', async () => {
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`codemode-host:${crypto.randomUUID()}`), async (_instance, ctx) => {
    const store = new CodemodeStateStore(ctx.storage);
    store.initTables();
    const manifest = {
      code: REVIEW_REDUCER,
      allow: CodemodeAllowSchema.parse({ models: 'completion-and-judge', github: 'read', workspaces: 'wake' }),
      maxModelCalls: 4,
      timeoutMs: 10_000,
    };

    let judgeCalls = 0;
    const completionModels: string[] = [];
    const services: CodemodeHostServices = {
      github: {
        prSnapshot: async () => ({ headSha: '1adffc700000', allGreen: true }),
        listCommits: async () => [],
        listCheckRuns: async () => [],
      },
      judge: async () => { judgeCalls += 1; return { addressed: { bool: 0.92 } }; },
      completion: async (args) => {
        completionModels.push(String((args as { model?: string }).model ?? ''));
        return 'verify UAT KAP fix';
      },
    };

    // 1. Two pushes debounce cleanly on the same timer key ('settle'), 0 model calls
    const t0 = 1_700_000_000_000;
    for (const [i, ts] of [t0, t0 + 15_000].entries()) {
      const state = store.getState('auto-1', 'pr:161');
      const run = await executeCodemodeUnit({
        loader: env.CODEMODE_LOADER,
        manifest,
        entry: 'onEvent',
        input: { kind: 'github', headSha: '1adffc700000' },
        state,
        meta: { projectId: 'proj-1', unitId: 'auto-1', channel: 'pr:161' },
        services,
      });
      expect(run.ok).toBe(true);
      if (!run.ok) throw new Error(run.error);
      const step = CodemodeAutomationStepResultSchema.parse(run.value);
      expect(step.action).toBeNull();
      store.setState('auto-1', 'pr:161', step.state, step.summary ?? null, ts);
      store.applyTimers('auto-1', 'pr:161', step.timer ? [step.timer] : [], ts);
      expect(judgeCalls).toBe(0);
      expect((store.getState('auto-1', 'pr:161') as { buffered: number }).buffered).toBe(i + 1);
    }

    // Timer was reset by second push -> fires at t0 + 15_000 + 90_000
    expect(store.nextTimerAt('auto-1')).toBe(t0 + 105_000);
    const due = store.dueTimers(t0 + 105_000, 'auto-1');
    expect(due).toHaveLength(1);

    // 2. Timer fires -> judge + fast completion -> returns sendToLinked wake action
    const timerRun = await executeCodemodeUnit({
      loader: env.CODEMODE_LOADER,
      manifest,
      entry: 'onTimer',
      input: { kind: 'timer', key: due[0]!.key, payload: due[0]!.payload },
      state: store.getState('auto-1', 'pr:161'),
      meta: { projectId: 'proj-1', unitId: 'auto-1', channel: 'pr:161' },
      services,
    });
    expect(timerRun.ok).toBe(true);
    if (!timerRun.ok) throw new Error(timerRun.error);
    const timerStep = CodemodeAutomationStepResultSchema.parse(timerRun.value);
    expect(timerStep.action).toMatchObject({ kind: 'sendToLinked', wake: true, instruction: 'Re-review 1adffc7: verify UAT KAP fix' });
    expect(judgeCalls).toBe(1);
    expect(completionModels).toEqual(['fast']);
    store.setState('auto-1', 'pr:161', timerStep.state, timerStep.summary ?? null, t0 + 105_000);
    store.deleteTimer('auto-1', 'pr:161', 'settle');

    // 3. Re-running onTimer for the exact same SHA skips with 0 additional model calls
    const repeatRun = await executeCodemodeUnit({
      loader: env.CODEMODE_LOADER,
      manifest,
      entry: 'onTimer',
      input: { kind: 'timer', key: 'settle', payload: null },
      state: store.getState('auto-1', 'pr:161'),
      meta: { projectId: 'proj-1', unitId: 'auto-1', channel: 'pr:161' },
      services,
    });
    expect(repeatRun.ok).toBe(true);
    if (!repeatRun.ok) throw new Error(repeatRun.error);
    const repeatStep = CodemodeAutomationStepResultSchema.parse(repeatRun.value);
    expect(repeatStep.action).toBeNull();
    expect(repeatStep.summary).toContain('already reviewed 1adffc7');
    expect(judgeCalls).toBe(1);
  });
});

test('executeCodemodeUnit enforces maxModelCalls cap inside isolate', async () => {
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`codemode-cap:${crypto.randomUUID()}`), async () => {
    const run = await executeCodemodeUnit({
      loader: env.CODEMODE_LOADER,
      manifest: {
        code: `export async function onEvent(e, s, ctx) {
          await ctx.judge({ state: '1', questions: {} });
          await ctx.judge({ state: '2', questions: {} });
          return { action: null };
        }`,
        allow: CodemodeAllowSchema.parse({ models: 'judge' }),
        maxModelCalls: 1,
        timeoutMs: 5_000,
      },
      entry: 'onEvent',
      input: {},
      state: {},
      meta: { projectId: 'proj-1', unitId: 'cap-test', channel: 'default' },
      services: { judge: async () => ({ ok: { bool: 1 } }) },
    });
    expect(run.ok).toBe(false);
    if (!run.ok) expect(run.error).toContain('model call limit (1) exceeded');
  });
});

test('SpaceApiController enforces versionHash approval, bearer tokens, multi-tenant state, dry-run isolation, and timers', async () => {
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`space-api:${crypto.randomUUID()}`), async (_instance, ctx) => {
    const api = new SpaceApiController(ctx.storage, env.CODEMODE_LOADER, {
      projectId: 'riverbend-bakery',
      workspaceId: 'labs-maya-orders',
    });
    api.initTables();

    const draft = {
      description: 'Multi-tenant Orders scoring and certification mini-API',
      routes: ['/score-source', '/tenants/:id/status'],
      visibility: 'workspace' as const,
      enabled: true,
      allow: CodemodeAllowSchema.parse({ models: 'completion-and-judge', artifacts: 'read-write' }),
      maxModelCalls: 4,
      timeoutMs: 10_000,
      code: `
        export async function onRequest(req, state = { runs: 0 }, ctx) {
          if (req.matchedRoute === '/tenants/:id/status') {
            return { state, response: { tenant: req.params.id, runs: state.runs }, summary: 'Status for ' + req.params.id };
          }
          const scores = await ctx.judgeBatch(req.body.items);
          const note = await ctx.completion({ prompt: 'summarize' });
          await ctx.artifacts.write('orders/' + req.channel + '.json', JSON.stringify({ scores, note }));
          const next = { runs: state.runs + 1, lastNote: note, lastCount: scores.length };
          return {
            state: next,
            timer: { key: 'recert', delayMs: 60_000, payload: { tenant: req.channel } },
            response: { ok: true, runs: next.runs, note },
            summary: 'Scored ' + scores.length + ' items for ' + req.channel,
          };
        }
        export async function onTimer(timer, state = {}) {
          return { state: { ...state, lastRecertAt: timer.firedAt }, summary: 'Recertified ' + timer.channel };
        }
      `,
    };

    const writtenArtifacts: Array<{ path: string; content: string }> = [];
    const services: CodemodeHostServices = {
      judge: async () => ({ match: { bool: 0.95 } }),
      completion: async () => 'all sources verified',
      artifacts: {
        read: async () => null,
        write: async (path, content) => { writtenArtifacts.push({ path, content }); return { ok: true }; },
      },
    };

    // 1. Dry-run before approval: returns output, NEVER writes artifacts or live channel state
    const dry = await api.testDraft({
      draft,
      request: { route: '/score-source', method: 'POST', channel: 'riverbend', body: { items: [{ a: 1 }, { a: 2 }] } },
      services,
    });
    expect(dry.ok).toBe(true);
    expect(dry.response).toEqual({ ok: true, runs: 1, note: 'all sources verified' });
    expect(dry.timerKey).toBe('recert');
    expect(writtenArtifacts).toHaveLength(0);
    expect(api.channels()).toHaveLength(0);

    // 2. Propose & approve gated by exact versionHash
    const proposed = await api.propose({ draft, proposedBy: 'workspace:labs-maya-orders', reason: 'Host Orders scorer' });
    expect(proposed.enabled).toBe(false);
    expect(proposed.proposal?.versionHash).toBe(await codemodeVersionHash({ ...draft, allow: draft.allow, maxModelCalls: 4, timeoutMs: 10_000 }));
    await expect(api.approve({ versionHash: 'sha256:wrong', approvedBy: 'maya' })).rejects.toThrow('mismatch');
    for (const allow of [{ board: 'read' }, { gitspace: { machines: 'read' } }] as const) {
      await expect(api.propose({ draft: { ...draft, allow: { ...draft.allow, ...allow } }, proposedBy: 'workspace:labs-maya-orders', reason: 'Read more' })).rejects.toThrow('allow.board and allow.gitspace.machines are an automation\'s');
    }
    const approved = await api.approve({ versionHash: proposed.proposal!.versionHash, approvedBy: 'maya' });
    // 3. ES256 OIDC JWT mint, JWKS verification, audience isolation, jti revocation, and key rotation
    const issuer = 'https://studio.crumbco.example';
    expect(buildOpenIdConfiguration(issuer)).toMatchObject({
      issuer,
      jwks_uri: 'https://studio.crumbco.example/.well-known/jwks.json',
      id_token_signing_alg_values_supported: ['ES256'],
    });
    const keySet = await api.jwks();
    expect(keySet.keys).toHaveLength(1);
    expect(keySet.keys[0]?.alg).toBe('ES256');

    const grant = await api.mintOidcToken({ issuer, subject: 'workspace:labs-maya-orders:service:orders-riverbend-console', ttlSeconds: 900 });
    expect(grant.audience).toBe(spaceApiAudience('labs-maya-orders'));
    const verified = await api.verifyOidcBearer(`Bearer ${grant.token}`, { issuer });
    expect(verified).toMatchObject({
      kind: 'oidc',
      jti: grant.jti,
      sub: 'workspace:labs-maya-orders:service:orders-riverbend-console',
      aud: 'space-api:labs-maya-orders',
      projectId: 'riverbend-bakery',
      workspaceId: 'labs-maya-orders',
    });
    // Wrong audience / cross-workspace token is cryptographically rejected
    const wrongAud = await api.mintOidcToken({ issuer, subject: 'other', audience: spaceApiAudience('other-workspace') });
    expect(await api.verifyOidcBearer(`Bearer ${wrongAud.token}`, { issuer })).toBeNull();
    expect(await api.verifyOidcBearer('Bearer invalid.jwt.here', { issuer })).toBeNull();
    // 4. Live multi-tenant requests isolate channel state per tenant ('riverbend' vs 'harbor')
    const res1 = await api.handleRequest({
      request: { route: '/score-source', method: 'POST', channel: 'riverbend', body: { items: [{ a: 1 }] } },
      services,
    });
    expect(res1.status).toBe(200);
    expect(res1.body).toEqual({ ok: true, runs: 1, note: 'all sources verified' });
    expect(writtenArtifacts).toHaveLength(1);
    expect(writtenArtifacts[0]!.path).toBe('orders/riverbend.json');

    const statusRiverbend = await api.handleRequest({
      request: { route: '/tenants/riverbend/status', method: 'GET', channel: 'riverbend' },
      services,
    });
    expect(statusRiverbend.body).toEqual({ tenant: 'riverbend', runs: 1 });

    const statusHarbor = await api.handleRequest({
      request: { route: '/tenants/harbor/status', method: 'GET', channel: 'harbor' },
      services,
    });
    expect(statusHarbor.body).toEqual({ tenant: 'harbor', runs: 0 });

    // 5. Due timer fires onTimer and updates riverbend state + records receipt
    const nextAt = api.nextTimerAt();
    expect(nextAt).not.toBeNull();
    const timerReceipts = await api.fireDueTimers(() => services, nextAt! + 1);
    expect(timerReceipts).toHaveLength(1);
    // 6. jti revocation and key rotation immediately invalidate existing OIDC tokens
    api.revokeOidcJti(grant.jti, grant.expiresAt);
    expect(await api.verifyOidcBearer(`Bearer ${grant.token}`, { issuer })).toBeNull();
    const fresh = await api.mintOidcToken({ issuer, subject: 'workspace:labs-maya-orders:service:orders-riverbend-console' });
    expect(await api.verifyOidcBearer(`Bearer ${fresh.token}`, { issuer })).not.toBeNull();
    await api.rotateOidcKeys();
    expect(await api.verifyOidcBearer(`Bearer ${fresh.token}`, { issuer })).toBeNull();
  });
});

test('a Space API timer whose run fails is tried again, later each time, and goes on by itself once it works', async () => {
  await runInDurableObject(env.SPACE_AUTHORITY.getByName(`space-api:${crypto.randomUUID()}`), async (_instance, ctx) => {
    const api = new SpaceApiController(ctx.storage, env.CODEMODE_LOADER, { projectId: 'riverbend-bakery', workspaceId: 'ovens' });
    api.initTables();
    const five = 5 * 60_000;
    await api.saveDirect({ approvedBy: 'maya', draft: { description: 'Looks after the ovens', routes: ['/start', '/mend'], allow: { models: 'none' }, code: `
      const again = { key: 'check', delayMs: ${five} };
      export async function onRequest({ route }, state = {}) { return route === '/start' ? { state: { checks: 0, broken: 'throws' }, timer: again } : { state: { ...state, broken: state.broken === 'throws' ? 'answers nonsense' : null } }; }
      export async function onTimer(timer, state) {
        if (state.broken === 'throws') throw new Error('The gateway did not answer');
        if (state.broken) return { status: 'fine' };
        return { state: { ...state, checks: state.checks + 1 }, timer: again };
      }` } });
    await api.handleRequest({ request: { route: '/start', method: 'POST' }, services: {} });
    /** Runs the next timer when it is due: what came of it, and how long until the one after. */
    const next = async (): Promise<[string | undefined, number]> => {
      const at = api.nextTimerAt() ?? 0;
      const [receipt] = await api.fireDueTimers(() => ({}), at);
      return [receipt?.outcome, (api.nextTimerAt() ?? 0) - at];
    };
    const [failed, twice] = await next();
    expect(failed).toBe('failed');
    expect(Math.round(twice / 60_000)).toBe(10);
    await api.handleRequest({ request: { route: '/mend', method: 'POST' }, services: {} });
    expect(await next()).toEqual(['failed', 2 * twice]);
    expect(await next()).toEqual(['failed', 4 * twice]);
    expect(await next()).toEqual(['failed', 60 * 60_000]);
    await api.handleRequest({ request: { route: '/mend', method: 'POST' }, services: {} });
    expect((await next())[0]).toBe('debounced');
    expect(api.channels()).toMatchObject([{ state: { checks: 1 }, timers: [{ key: 'check' }] }]);
  });
});

test('HTTP routes serve /.well-known/openid-configuration, per-space JWKS, and OIDC-authenticated /api/spaces/:id/api/*', async () => {
  const workspaceId = `space-http-${crypto.randomUUID().slice(0, 8)}`;
  const space = env.SPACE_AUTHORITY.getByName(`${env.ACCOUNT_ID}:${workspaceId}`);
  const id = { projectId: 'riverbend-bakery', workspaceId };

  // Activate a simple Space API on this workspace
  await space.spaceApiSaveDirect(id, {
    approvedBy: 'maya',
    draft: {
      description: 'HTTP OIDC echo + counter API',
      routes: ['/ping'],
      visibility: 'workspace',
      enabled: true,
      allow: CodemodeAllowSchema.parse({ models: 'none' }),
      maxModelCalls: 0,
      timeoutMs: 5_000,
      code: `export async function onRequest(req, state = { hits: 0 }) {
        const hits = state.hits + 1;
        return { state: { hits }, response: { pong: true, hits, sub: req.caller.sub, tenant: req.channel, msg: req.body?.msg }, summary: 'Ping #' + hits };
      }`,
    },
  });

  const origin = 'https://studio.crumbco.example';
  // 1. Account-level and workspace-level OIDC discovery + JWKS
  const disc = await SELF.fetch(`${origin}/.well-known/openid-configuration`);
  expect(disc.status).toBe(200);
  expect(await disc.json()).toMatchObject({ issuer: origin, id_token_signing_alg_values_supported: ['ES256'] });

  const wsDisc = await SELF.fetch(`${origin}/api/spaces/${workspaceId}/.well-known/openid-configuration`);
  expect(wsDisc.status).toBe(200);
  expect(await wsDisc.json()).toMatchObject({ jwks_uri: `${origin}/api/spaces/${workspaceId}/.well-known/jwks.json` });

  // 2. Unauthenticated request is rejected with 401
  const unauth = await SELF.fetch(`${origin}/api/spaces/${workspaceId}/api/ping`, { method: 'POST', body: JSON.stringify({ msg: 'hi' }) });
  expect(unauth.status).toBe(401);

  // 3. Mint short-lived ES256 OIDC JWT and call /api/spaces/:id/api/ping
  const grant = await space.spaceApiMintOidcToken(id, { issuer: origin, subject: `workspace:${workspaceId}:service:console` });
  const ok1 = await SELF.fetch(`${origin}/api/spaces/${workspaceId}/api/ping?channel=riverbend`, {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ msg: 'hello' }),
  });
  expect(ok1.status).toBe(200);
  expect(await ok1.json()).toEqual({ pong: true, hits: 1, sub: `workspace:${workspaceId}:service:console`, tenant: 'riverbend', msg: 'hello' });

  // 4. Second request increments durable DO SQLite state on channel 'riverbend'
  const ok2 = await SELF.fetch(`${origin}/api/spaces/${workspaceId}/api/ping`, {
    method: 'POST',
    headers: { authorization: `Bearer ${grant.token}`, 'x-gitspace-channel': 'riverbend', 'content-type': 'application/json' },
    body: JSON.stringify({ msg: 'again' }),
  });
  expect(ok2.status).toBe(200);
  expect(await ok2.json()).toMatchObject({ pong: true, hits: 2, tenant: 'riverbend', msg: 'again' });
});

test('CodemodeStateStore 4-layer loop guard blocks hopDepth>1, cooldown, 3-wake breaker, and resets on human interaction', async () => {
  const { CodemodeStateStore } = await import('../src/codemode-host.js');
  const stub = env.PROJECT_AUTOMATIONS.get(env.PROJECT_AUTOMATIONS.idFromName(`loop-guard-test-${crypto.randomUUID()}`));
  const results = await runInDurableObject(stub, async (_instance, state) => {
    const store = new CodemodeStateStore(state.storage);
    store.initTables();
    const t0 = 1_700_000_000_000;
    const rHop = store.checkAndRecordWake('u1', 'ch', { hopDepth: 2, now: t0 });
    const r1 = store.checkAndRecordWake('u1', 'ch', { hopDepth: 0, now: t0, cooldownMs: 30_000, maxPerHour: 10, maxUnattendedStreak: 3 });
    const rCooldown = store.checkAndRecordWake('u1', 'ch', { hopDepth: 0, now: t0 + 5_000, cooldownMs: 30_000, maxPerHour: 10, maxUnattendedStreak: 3 });
    const r2 = store.checkAndRecordWake('u1', 'ch', { hopDepth: 0, now: t0 + 35_000, cooldownMs: 30_000, maxPerHour: 10, maxUnattendedStreak: 3 });
    const r3 = store.checkAndRecordWake('u1', 'ch', { hopDepth: 0, now: t0 + 70_000, cooldownMs: 30_000, maxPerHour: 10, maxUnattendedStreak: 3 });
    const rBreaker = store.checkAndRecordWake('u1', 'ch', { hopDepth: 0, now: t0 + 105_000, cooldownMs: 30_000, maxPerHour: 10, maxUnattendedStreak: 3 });
    store.recordHumanInteraction('u1', 'ch');
    const rAfterHuman = store.checkAndRecordWake('u1', 'ch', { hopDepth: 0, now: t0 + 140_000, cooldownMs: 30_000, maxPerHour: 10, maxUnattendedStreak: 3 });
    const d1 = store.checkAndRecordWebhookDedupe('u1', 'deliv-1', t0);
    const d2 = store.checkAndRecordWebhookDedupe('u1', 'deliv-1', t0 + 10_000);
    const d3 = store.checkAndRecordWebhookDedupe('u1', 'deliv-1', t0 + 6 * 60_000);
    return { rHop, r1, rCooldown, r2, r3, rBreaker, rAfterHuman, d1, d2, d3 };
  });
  expect(results.rHop).toMatchObject({ allowed: false, code: 'LOOP_DEPTH_EXCEEDED' });
  expect(results.r1).toMatchObject({ allowed: true, unattendedStreak: 1 });
  expect(results.rCooldown).toMatchObject({ allowed: false, code: 'COOLDOWN_ACTIVE' });
  expect(results.r2).toMatchObject({ allowed: true, unattendedStreak: 2 });
  expect(results.r3).toMatchObject({ allowed: true, unattendedStreak: 3 });
  expect(results.rBreaker).toMatchObject({ allowed: false, code: 'CIRCUIT_BREAKER_TRIPPED' });
  expect(results.rAfterHuman).toMatchObject({ allowed: true, unattendedStreak: 1 });
  expect(results.d1).toBe(false);
  expect(results.d2).toBe(true);
  expect(results.d3).toBe(false);
});

test('HTTP POST /api/projects/:projectId/webhooks/:automationId enforces HMAC-SHA256 edge auth, dedupe, and synchronous handshake response', async () => {
  const projectId = `proj-wh-${crypto.randomUUID().slice(0, 8)}`;
  const origin = 'https://studio.crumbco.example';
  const secretName = 'RATE_WEBHOOK_SECRET';
  const secretValue = 'super-secret-signing-key-2026';

  // Seed project secret in ProjectSecretsDO
  const secrets = env.PROJECT_SECRETS.get(env.PROJECT_SECRETS.idFromName(env.ACCOUNT_ID));
  await secrets.bootstrap({ userId: env.ACCOUNT_ID, vaultKey: btoa(String.fromCharCode(...new Uint8Array(32).fill(9))) });
  await secrets.put({ projectId, name: secretName, value: secretValue, updatedBy: 'u-admin' });

  // Create enabled webhook codemode automation in ProjectAutomationsDO
  const automations = env.PROJECT_AUTOMATIONS.get(env.PROJECT_AUTOMATIONS.idFromName(`${env.ACCOUNT_ID}:${projectId}`));
  const created = await automations.create({
    projectId,
    draft: {
      name: 'Rate sheet webhook',
      trigger: { kind: 'webhook', auth: 'hmac-sha256', secretName, signatureHeader: 'x-gitspace-signature-256' },
      conditions: [],
      action: {
        kind: 'codemode',
        code: `export async function onEvent(evt, state = { count: 0 }) {
          if (evt.body?.challenge) {
            return { status: 200, response: { challenge: evt.body.challenge }, summary: 'Handshake challenge answered' };
          }
          return { state: { count: state.count + 1 }, response: { accepted: true, count: state.count + 1 }, summary: 'Recorded webhook #' + (state.count + 1) };
        }`,
        allow: CodemodeAllowSchema.parse({ models: 'none', workspaces: 'wake' }),
        maxModelCalls: 0,
        timeoutMs: 10_000,
      },
      enabled: true,
    },
    by: { principalId: 'u-admin', name: 'Maya' },
  });
  expect(created.status).toBe('ok');
  if (created.status !== 'ok') return;
  const webhookUrl = `${origin}/api/projects/${projectId}/webhooks/${created.value.id}`;

  const sign = async (body: string) => {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secretValue), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
    return 'sha256=' + [...mac].map(b => b.toString(16).padStart(2, '0')).join('');
  };

  // 1. Unsigned or bad signature rejected at edge with 401
  const bad = await SELF.fetch(webhookUrl, { method: 'POST', body: JSON.stringify({ challenge: 'abc' }) });
  expect(bad.status).toBe(401);

  // 2. Valid HMAC handshake returns synchronous response
  const challengeBody = JSON.stringify({ challenge: 'slack-verify-xyz' });
  const hs = await SELF.fetch(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gitspace-signature-256': await sign(challengeBody), 'x-gitspace-delivery': 'd-hs-1' },
    body: challengeBody,
  });
  expect(hs.status).toBe(200);
  expect(await hs.json()).toEqual({ challenge: 'slack-verify-xyz' });

  // 3. Replaying same deliveryId within 5 min returns deduplicated: true without incrementing state
  const dup = await SELF.fetch(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gitspace-signature-256': await sign(challengeBody), 'x-gitspace-delivery': 'd-hs-1' },
    body: challengeBody,
  });
  expect(dup.status).toBe(200);
  expect(await dup.json()).toMatchObject({ ok: true, deduplicated: true });

  // 4. Stale timestamp (>5 min) rejected with 401
  const staleBody = JSON.stringify({ event: 'rates_updated' });
  const stale = await SELF.fetch(webhookUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-gitspace-signature-256': await sign(staleBody),
      'x-gitspace-timestamp': String(Math.floor((Date.now() - 10 * 60_000) / 1000)),
    },
    body: staleBody,
  });
  expect(stale.status).toBe(401);
});
