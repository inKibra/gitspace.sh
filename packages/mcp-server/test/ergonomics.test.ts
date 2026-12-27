import { describe, expect, test } from 'bun:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker';
import { contractDigest, ok } from 'result-rpc';
import { createFetchHandler, serverRpc } from 'result-rpc/server';
import { deviceProtocolBase64, encodeApiKey } from '@gitspace/protocol/device-grant';
import { procedureJsonRepresentation } from '@gitspace/protocol/json-representation';
import { DEFAULT_SKILLS } from '@gitspace/protocol/default-skills';
import { gitspaceContract, inspectorGuideRevisionsContract, readSkillContract, runtimeSubmitContract, skillLibraryContract } from '@gitspace/protocol/rpc-contract';
import { buildToolCatalog, normalizeToolInput } from '../src/catalog.js';
import { MERGE_CALLS } from '../src/descriptions/workspaces.js';
import { deriveBranchFromName } from '../src/ergonomics.js';
import { createGitSpaceMcpHandler } from '../src/index.js';

const fullGrant = {
  capabilities: ['rpc.read', 'rpc.write', 'session.prompt', 'operator.decide', 'account.admin', 'fleet.control', 'deployment.control'],
  scope: { kind: 'user' as const },
};

const catalog = buildToolCatalog(fullGrant);
const byName = new Map(catalog.map((entry) => [entry.name, entry]));
const validator = new CfWorkerJsonSchemaValidator();

function collectNestedDefsRefs(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const item of node) collectNestedDefsRefs(item, out); return out; }
  const obj = node as Record<string, unknown>;
  if (typeof obj.$ref === 'string' && obj.$ref.split('/$defs/').length > 2) out.push(obj.$ref);
  for (const value of Object.values(obj)) collectNestedDefsRefs(value, out);
  return out;
}

describe('MCP tool ergonomics & schema hygiene', () => {
  test('every published MCP tool input and output schema has zero nested $defs refs, zero top-level anyOf, and validates cleanly', () => {
    for (const entry of catalog) {
      const inputSchema = entry.tool.inputSchema as Record<string, unknown>;
      expect(inputSchema.type, `${entry.name} root type`).toBe('object');
      expect(inputSchema.properties, `${entry.name} root properties`).toBeDefined();
      expect(Array.isArray(inputSchema.anyOf), `${entry.name} must not emit top-level anyOf`).toBe(false);
      expect(collectNestedDefsRefs(entry.tool.inputSchema), `${entry.name} input`).toEqual([]);
      expect(collectNestedDefsRefs(entry.tool.outputSchema), `${entry.name} output`).toEqual([]);
      // Ensure CfWorkerJsonSchemaValidator compiles and runs on every tool's inputSchema without throwing
      const check = validator.getValidator(entry.tool.inputSchema as never);
      expect(typeof check).toBe('function');
    }
    // Regression check for gitspace_runtime_answer (previously failed with unresolved #/$defs/gitspaceZod_.../$defs/__schema0)
    const answerTool = byName.get('gitspace_runtime_answer')!;
    const checkAnswer = validator.getValidator(answerTool.tool.inputSchema as never);
    const valid = checkAnswer({
      projectId: 'proj-1',
      workspaceId: 'ws-1',
      questionId: 'q-1',
      answer: { kind: 'ask', selected: ['Yes'], text: null },
    });
    expect(valid.valid).toBe(true);
  });

  test('renames gitspace_runtime_submit -> gitspace_workspace_prompt with optional requestId and workspaceId defaulting to projectId', () => {
    expect(byName.has('gitspace_runtime_submit')).toBe(false);
    const prompt = byName.get('gitspace_workspace_prompt');
    expect(prompt).toBeDefined();
    expect(prompt!.path).toBe('runtime.submit');

    const check = validator.getValidator(prompt!.tool.inputSchema as never);
    // Minimal call: projectId + text only (omits workspaceId and requestId)
    expect(check({ projectId: 'proj-1', text: 'Run the tests' }).valid).toBe(true);
    // Legacy spaceId alias also passes
    expect(check({ projectId: 'proj-1', spaceId: 'ws-1', text: 'Run the tests' }).valid).toBe(true);

    const rawSchema = procedureJsonRepresentation('runtime.submit').inputSchema;
    const normalizedMinimal = normalizeToolInput('runtime.submit', { projectId: 'proj-1', text: 'Run the tests' }, rawSchema);
    expect(normalizedMinimal.workspaceId).toBe('proj-1');
    expect(typeof normalizedMinimal.requestId).toBe('string');
    expect((normalizedMinimal.requestId as string).length).toBeGreaterThan(0);
    expect(() => procedureJsonRepresentation('runtime.submit').decodeInput(normalizedMinimal)).not.toThrow();

    const normalizedAlias = normalizeToolInput('runtime.submit', { projectId: 'proj-1', spaceId: 'ws-2', text: 'Hi' }, rawSchema);
    expect(normalizedAlias.workspaceId).toBe('ws-2');
    expect('spaceId' in normalizedAlias).toBe(false);
    expect(() => procedureJsonRepresentation('runtime.submit').decodeInput(normalizedAlias)).not.toThrow();
  });

  test('standardizes spaceId -> workspaceId across inspector and workspace tools while keeping spaceId as a silent alias', () => {
    for (const toolName of [
      'gitspace_inspector_guide_get',
      'gitspace_inspector_guide_revisions',
      'gitspace_inspector_artifacts_list',
      'gitspace_inspector_repository_diff',
      'gitspace_inspector_repository_tree_page',
      'gitspace_workspace_archive',
    ]) {
      const entry = byName.get(toolName)!;
      const props = (entry.tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      expect(Object.hasOwn(props, 'workspaceId'), toolName).toBe(true);
      expect(Object.hasOwn(props, 'spaceId'), toolName).toBe(true);
    }

    // Read-only inspector.guide.get: canonical workspaceId required in flat root schema (no top-level anyOf!)
    const guideEntry = byName.get('gitspace_inspector_guide_get')!;
    const checkGuide = validator.getValidator(guideEntry.tool.inputSchema as never);
    expect(checkGuide({ workspaceId: 'ws-1' }).valid).toBe(true);
    expect(checkGuide({}).valid).toBe(false);

    const guideRawSchema = procedureJsonRepresentation('inspector.guide.get').inputSchema;
    const decodedCanonical = procedureJsonRepresentation('inspector.guide.get').decodeInput(
      normalizeToolInput('inspector.guide.get', { workspaceId: 'ws-1' }, guideRawSchema),
    );
    expect(decodedCanonical).toEqual({ spaceId: 'ws-1' });

    const decodedLegacy = procedureJsonRepresentation('inspector.guide.get').decodeInput(
      normalizeToolInput('inspector.guide.get', { spaceId: 'ws-1' }, guideRawSchema),
    );
    expect(decodedLegacy).toEqual({ spaceId: 'ws-1' });
  });

  test('defaults read-only pagination/filter parameters and raises page limit cap from 16 to 100', () => {
    const treeEntry = byName.get('gitspace_inspector_repository_tree_page')!;
    const checkTree = validator.getValidator(treeEntry.tool.inputSchema as never);
    expect(checkTree({ workspaceId: 'ws-1' }).valid).toBe(true);
    expect(checkTree({ workspaceId: 'ws-1', limit: 50 }).valid).toBe(true);
    expect(checkTree({ workspaceId: 'ws-1', limit: 100 }).valid).toBe(true);
    expect(checkTree({ workspaceId: 'ws-1', limit: 101 }).valid).toBe(false);

    const treeSchema = procedureJsonRepresentation('inspector.repository.treePage').inputSchema;
    const decodedTree = procedureJsonRepresentation('inspector.repository.treePage').decodeInput(
      normalizeToolInput('inspector.repository.treePage', { workspaceId: 'ws-1', path: '', limit: 50 }, treeSchema),
    );
    expect(decodedTree).toEqual({ spaceId: 'ws-1', mode: 'current', path: null, cursor: null, limit: 50 });

    // inspector_transcript_page: projectId alone is enough (defaults workspaceId, generation, before, after, around to null)
    const transcriptEntry = byName.get('gitspace_inspector_transcript_page')!;
    expect(validator.getValidator(transcriptEntry.tool.inputSchema as never)({ projectId: 'proj-1' }).valid).toBe(true);
    const decodedTranscript = procedureJsonRepresentation('inspector.transcriptPage').decodeInput(
      normalizeToolInput('inspector.transcriptPage', { projectId: 'proj-1' }, procedureJsonRepresentation('inspector.transcriptPage').inputSchema),
    );
    expect(decodedTranscript).toEqual({ projectId: 'proj-1', workspaceId: null, generation: null, before: null, after: null, around: null });

    // project_list: empty object defaults lifecycle to 'active'
    const projectsEntry = byName.get('gitspace_project_list')!;
    expect(validator.getValidator(projectsEntry.tool.inputSchema as never)({}).valid).toBe(true);
    const decodedProjects = procedureJsonRepresentation('project.list').decodeInput(
      normalizeToolInput('project.list', {}, procedureJsonRepresentation('project.list').inputSchema),
    );
    expect(decodedProjects).toEqual({ lifecycle: 'active' });
  });

  test('workspace_create defaults sourceKind/sourceRef/branch and normalizes pullRequest alias', () => {
    const createEntry = byName.get('gitspace_workspace_create')!;
    const checkCreate = validator.getValidator(createEntry.tool.inputSchema as never);
    expect(checkCreate({ projectId: 'proj-1', name: 'Fix MCP Ergonomics!' }).valid).toBe(true);

    const createSchema = procedureJsonRepresentation('workspace.create').inputSchema;
    const decodedMinimal = procedureJsonRepresentation('workspace.create').decodeInput(
      normalizeToolInput('workspace.create', { projectId: 'proj-1', name: 'Fix MCP Ergonomics!' }, createSchema),
    );
    expect(decodedMinimal).toEqual({
      projectId: 'proj-1',
      name: 'Fix MCP Ergonomics!',
      branch: 'fix-mcp-ergonomics',
      sourceKind: 'base',
      sourceRef: '',
    });
    const decodedPrAlias = procedureJsonRepresentation('workspace.create').decodeInput(
      normalizeToolInput('workspace.create', { projectId: 'proj-1', name: 'Review PR #42', sourceKind: 'pullRequest', sourceRef: '42' }, createSchema),
    );
    expect(decodedPrAlias).toMatchObject({ sourceKind: 'pull-request', sourceRef: '42', branch: 'review-pr-42' });
    expect(deriveBranchFromName('  !!! ')).toBe('workspace');
  });

  test('end-to-end MCP tools/call normalizes gitspace_workspace_prompt (no requestId/workspaceId) and inspector_guide_revisions (workspaceId & spaceId, no expectedGeneration)', async () => {
    const key = encodeApiKey({
      version: 2, userId: 'mcp-ergonomics', deviceId: crypto.randomUUID(),
      signingPrivateKey: deviceProtocolBase64.encode(new Uint8Array(32).fill(7)),
      rpcUrl: 'https://account.test/rpc', enrollUrl: 'https://account.test/v1/devices/enroll',
    });
    const seen: Array<{ path: string; input: unknown }> = [];
    const server = serverRpc.context<Record<string, never>>();
    const submit = server.implement(runtimeSubmitContract).handler(async ({ input }) => {
      seen.push({ path: 'runtime.submit', input });
      return ok({ accepted: true as const, cursor: 1, conversationId: 'conv-1' });
    });
    const revisions = server.implement(inspectorGuideRevisionsContract).handler(async ({ input }) => {
      seen.push({ path: 'inspector.guide.revisions', input });
      return ok([]);
    });
    const library = server.implement(skillLibraryContract).handler(async ({ input }) => ok(input.scope === 'personal' ? [] : Object.keys(DEFAULT_SKILLS).map((id) => ({
      id, description: id, source: 'gitspace' as const, enabled: true, standard: { projectSpaceEnabled: true, workspacesEnabled: true }, assignments: [], offered: true, revision: 1, written: null,
    }))));
    const read = server.implement(readSkillContract).handler(async ({ input }) => ok({ id: input.id, text: DEFAULT_SKILLS[input.id] ?? '' }));
    const rpc = createFetchHandler({
      router: server.router({ runtime: { submit }, inspector: { guide: { revisions } }, skills: { library, read } }),
      endpoint: '/rpc',
      contractVersion: contractDigest(gitspaceContract),
      createContext: () => ({}),
    });
    const fetchStub = Object.assign(
      async (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => rpc(new Request(input, init)),
      { preconnect: globalThis.fetch.preconnect },
    );
    const handler = createGitSpaceMcpHandler({ key, capabilities: ['rpc.read', 'rpc.write', 'session.prompt'], scope: { kind: 'user' }, fetch: fetchStub });
    const client = new Client({ name: 'ergonomics-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('https://account.test/mcp'), { fetch: (i, init) => handler.fetch(new Request(i, init)) }));
    try {
      const promptRes = await client.callTool({ name: 'gitspace_workspace_prompt', arguments: { projectId: 'proj-base', text: 'Hello base' } });
      expect(promptRes.isError).not.toBe(true);
      expect(seen[0]?.path).toBe('runtime.submit');
      expect(seen[0]?.input).toMatchObject({ projectId: 'proj-base', workspaceId: 'proj-base', text: 'Hello base' });
      expect(typeof (seen[0]?.input as { requestId?: unknown }).requestId).toBe('string');

      const revCanonical = await client.callTool({ name: 'gitspace_inspector_guide_revisions', arguments: { workspaceId: 'ws-canonical' } });
      expect(revCanonical.isError).not.toBe(true);
      expect(seen[1]).toEqual({ path: 'inspector.guide.revisions', input: { spaceId: 'ws-canonical' } });

      const revLegacy = await client.callTool({ name: 'gitspace_inspector_guide_revisions', arguments: { spaceId: 'ws-legacy' } });
      expect(revLegacy.isError).not.toBe(true);
      expect(seen[2]).toEqual({ path: 'inspector.guide.revisions', input: { spaceId: 'ws-legacy' } });

      // Expose gitspace://skills/working-with-workspaces via MCP resources
      const resources = await client.listResources();
      expect(resources.resources.some((r) => r.uri === 'gitspace://skills/working-with-workspaces')).toBe(true);
      const skill = await client.readResource({ uri: 'gitspace://skills/working-with-workspaces' });
      const text = skill.contents[0] && 'text' in skill.contents[0] ? skill.contents[0].text : '';
      expect(text).toContain('1 PR → ≤ 1 active workspace');
      expect(text).toContain('inspector.traces.attach');
      expect(text).toContain('ghost.ask');

      // Every client is told near the front of the instructions who merges, and finds the calls on both tools it needs.
      expect((client.getInstructions() ?? '').slice(0, 500)).toContain('is merged by that workspace, never by you with gh pr merge');
      for (const name of ['gitspace_workspace_prompt', 'gitspace_automations_list']) expect(byName.get(name)?.tool.description).toContain(MERGE_CALLS);
      const subject = { kind: 'pullRequest', number: 214 }, projectId = 'proj-1', workspaceId = 'ws-1';
      const script = '(before, now) => now[0].since !== before[0].since && now[0].state !== \'working\'';
      expect(MERGE_CALLS).toContain(script);
      for (const [name, input] of [
        ['gitspace_automations_list', { projectId }],
        ['gitspace_automations_link', { projectId, workspaceId, subject }],
        ['gitspace_wait_for', { workspaceIds: [workspaceId], timeoutSeconds: 3600, callSeconds: 0, until: { kind: 'script', script } }],
        ['gitspace_workspace_prompt', { projectId, workspaceId, text: 'Get pull request #214 merged. The person said: merge it' }],
        ['gitspace_wait_for', { handle: 'wait-1' }],
        ['gitspace_board', { projectId }],
      ] as const) {
        expect(MERGE_CALLS).toContain(name);
        expect(validator.getValidator(byName.get(name)!.tool.inputSchema as never)(input).valid, name).toBe(true);
      }
      expect(text).toContain('A pull request\'s own workspace gets it merged');
    } finally {
      await client.close();
    }
  });

  test('exposes ghost.ask, inspector.traces.attach, forceDuplicate, and replace with flat schemas', () => {
    const ghostEntry = byName.get('gitspace_ghost_ask')!;
    expect(ghostEntry).toBeDefined();
    expect(ghostEntry.tool.inputSchema.type).toBe('object');
    expect(Array.isArray(ghostEntry.tool.inputSchema.anyOf)).toBe(false);
    expect(validator.getValidator(ghostEntry.tool.inputSchema as never)({ projectId: 'proj-1', question: 'Why did phase 1 switch?' }).valid).toBe(true);
    const decodedGhost = procedureJsonRepresentation('ghost.ask').decodeInput(
      normalizeToolInput('ghost.ask', { projectId: 'proj-1', question: 'Why?' }, procedureJsonRepresentation('ghost.ask').inputSchema),
    );
    expect(decodedGhost).toMatchObject({ projectId: 'proj-1', workspaceId: null, question: 'Why?' });

    const attachEntry = byName.get('gitspace_inspector_traces_attach')!;
    expect(attachEntry).toBeDefined();
    expect(attachEntry.tool.inputSchema.type).toBe('object');
    expect(validator.getValidator(attachEntry.tool.inputSchema as never)({
      projectId: 'proj-1',
      workspaceId: 'ws-1',
      title: 'Design handoff',
      turns: [{ prompt: 'Let us design trace sync', assistant: 'Using SQLite in SpaceContextDO' }],
    }).valid).toBe(true);

    const createProps = (byName.get('gitspace_workspace_create')!.tool.inputSchema.properties ?? {}) as Record<string, unknown>;
    expect(createProps.forceDuplicate).toBeDefined();

    const linkProps = (byName.get('gitspace_automations_link')!.tool.inputSchema.properties ?? {}) as Record<string, unknown>;
    expect(linkProps.replace).toBeDefined();
  });
});
