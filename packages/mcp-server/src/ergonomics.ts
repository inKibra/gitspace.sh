/**
 * MCP ergonomics layer:
 * 1. Friendly MCP tool names where internal RPC paths leak DO internals (`runtime.submit` -> `gitspace_workspace_prompt`).
 * 2. Canonical `workspaceId` everywhere on the MCP surface, silently accepting `spaceId` as a backward-compatible alias
 *    and defaulting `workspaceId` to the project's base space (`projectId` / `null`) on base-space-capable calls.
 * 3. Sensible defaults for read-only and high-friction parameters (`expectedGeneration`, `generation`, `cursor`, `before`,
 *    `after`, `around`, `hash`, `mode`, `path`, `baseRef`, `sessionId`, `limit`, `lifecycle`, `requestId`, and
 *    `workspace.create` `branch`/`sourceKind`/`sourceRef`).
 */

type JsonSchema = Record<string, unknown>;

export const TOOL_NAME_OVERRIDES: Readonly<Record<string, string>> = {
  'runtime.submit': 'gitspace_workspace_prompt',
  'assistant.ask': 'gitspace_ask',
  'assistant.wait': 'gitspace_wait',
  'assistant.browse': 'gitspace_browse',
  // What clients have called to list skills since before a person could write one.
  'skills.library': 'gitspace_skills_list',
};

export const TOOL_TITLE_OVERRIDES: Readonly<Record<string, string>> = {
  'runtime.submit': 'workspace prompt',
  'assistant.ask': 'ask GitSpace',
  'assistant.wait': 'wait for GitSpace',
  'assistant.browse': 'cloud browser',
  'skills.library': 'skills list',
};

/** Procedures whose nullable `workspaceId` selects the project base space when `null` / omitted. */
const NULLABLE_BASE_SPACE_PATHS = new Set([
  'ghost.ask',
  'inspector.view',
  'inspector.transcriptPage',
  'inspector.transcriptContent',
  'inspector.availability',
  'space.view',
]);

/** Procedures whose `workspaceId` / `spaceId` defaults to `projectId` (the base space) when omitted. */
function defaultsWorkspaceToProject(path: string): boolean {
  return path.startsWith('runtime.') || path.startsWith('spaceApi.');
}

/** Per-procedure default values filled in by the MCP adapter when a caller omits them. */
const OPTIONAL_DEFAULTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'project.list': { lifecycle: 'active' },
  'inspector.transcriptPage': { generation: null, before: null, after: null, around: null },
  'inspector.repository.treePage': { mode: 'current', path: null, cursor: null, limit: 16 },
  'inspector.repository.status': { mode: 'current', path: null },
  'inspector.repository.file': { mode: 'current' },
  'inspector.repository.diff': { mode: 'current', path: null, baseRef: null },
  'inspector.resources.readPage': { sessionId: null, cursor: null, limit: 16 },
  'inspector.artifacts.readPage': { hash: null, cursor: null, limit: 16 },
  'inspector.artifacts.file': { hash: null },
  'inspector.artifacts.versions': { before: null, limit: 10 },
  'terminals.read': { cursor: null },
};

const AUTO_REQUEST_ID_PATHS = new Set(['runtime.submit', 'mcp.discover']);

const SOURCE_KIND_ALIASES: Readonly<Record<string, string>> = {
  pullRequest: 'pull-request',
  pull_request: 'pull-request',
  pr: 'pull-request',
};

/** Turns a workspace name into a valid fallback Git branch name when `workspace.create` omits `branch`. */
export function deriveBranchFromName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/gu, '-')
    .replace(/\/+/gu, '/')
    .replace(/^[-./]+|[-./]+$/gu, '')
    .replace(/-{2,}/gu, '-')
    .slice(0, 60)
    .replace(/[-./]+$/gu, '');
  return slug.length > 0 ? slug : 'workspace';
}

/** Locates the top-level object schema (either directly on `schema`, or `anyOf[0]` for Zod `runtimeWire` schemas). */
function locateObjectSchema(schema: JsonSchema): { target: JsonSchema; wrapped: boolean } | null {
  if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) return { target: schema, wrapped: false };
  const first = Array.isArray(schema.anyOf) ? schema.anyOf[0] : undefined;
  if (first && typeof first === 'object' && !Array.isArray(first) && 'properties' in first && first.properties && typeof first.properties === 'object' && !Array.isArray(first.properties)) {
    return { target: first as JsonSchema, wrapped: true };
  }
  return null;
}

function withHint(prop: unknown, hint: string): JsonSchema {
  const base: JsonSchema = prop && typeof prop === 'object' && !Array.isArray(prop) ? { ...(prop as JsonSchema) } : {};
  const existing = typeof base.description === 'string' && base.description.length > 0 ? base.description : '';
  base.description = existing.includes(hint) ? existing : existing ? `${existing} ${hint}` : hint;
  return base;
}

/**
 * Publishes an ergonomic MCP `inputSchema` while keeping the underlying RPC contract untouched:
 * - Standardizes `spaceId` -> `workspaceId` (with optional `spaceId` alias).
 * - Removes defaulted/optional fields from `required` so strict MCP validators accept concise calls.
 */
export function ergonomicInputSchema(path: string, rawSchema: JsonSchema, readOnly: boolean): JsonSchema {
  const located = locateObjectSchema(rawSchema);
  if (!located) return rawSchema;

  const original = located.target;
  const props: Record<string, unknown> = { ...(original.properties as Record<string, unknown>) };
  let required = Array.isArray(original.required) ? [...(original.required as string[])] : [];
  let changed = located.wrapped;

  const hasSpaceId = Object.hasOwn(props, 'spaceId');
  const hasWorkspaceId = Object.hasOwn(props, 'workspaceId');
  const hasProjectId = Object.hasOwn(props, 'projectId');
  const baseSpaceDefault = hasProjectId && (NULLABLE_BASE_SPACE_PATHS.has(path) || defaultsWorkspaceToProject(path));

  // 1. Standardize on canonical `workspaceId` (no top-level anyOf, which breaks MCP/TS schema renderers into `unknown`).
  //    `normalizeToolInput` continues to accept legacy `spaceId` aliases silently at runtime.
  if (hasSpaceId && !hasWorkspaceId) {
    const spaceSchema = props.spaceId;
    const wasRequired = required.includes('spaceId');
    delete props.spaceId;
    const ordered: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(original.properties as Record<string, unknown>)) {
      if (key === 'spaceId') {
        ordered.workspaceId = withHint(
          spaceSchema,
          baseSpaceDefault
            ? 'Workspace ID (defaults to projectId for the project base space).'
            : 'Workspace ID (slug-hex, or projectId for the project base space).',
        );
      } else {
        ordered[key] = value;
      }
    }
    ordered.spaceId = { type: 'string', description: 'Deprecated alias for workspaceId.' };
    for (const key of Object.keys(props)) delete props[key];
    Object.assign(props, ordered);
    required = required.filter((field) => field !== 'spaceId');
    if (wasRequired && !baseSpaceDefault && !required.includes('workspaceId')) required.push('workspaceId');
    changed = true;
  } else if (hasWorkspaceId && !hasSpaceId) {
    const wasRequired = required.includes('workspaceId');
    props.workspaceId = withHint(
      props.workspaceId,
      baseSpaceDefault
        ? 'Workspace ID (optional: defaults to the project base space when omitted).'
        : 'Workspace ID (slug-hex).',
    );
    props.spaceId = { type: 'string', description: 'Deprecated alias for workspaceId.' };
    if (wasRequired && baseSpaceDefault) {
      required = required.filter((field) => field !== 'workspaceId');
    }
    changed = true;
  }

  // 2. Make read-only `expectedGeneration` optional in published schema.
  if (readOnly && Object.hasOwn(props, 'expectedGeneration') && required.includes('expectedGeneration')) {
    required = required.filter((field) => field !== 'expectedGeneration');
    props.expectedGeneration = withHint(props.expectedGeneration, 'Optional on read-only calls; defaults to the current placement generation when omitted.');
    changed = true;
  }

  // 3. Make per-procedure defaulted fields optional in published schema.
  const defaults = OPTIONAL_DEFAULTS[path];
  if (defaults) {
    for (const [field, fallback] of Object.entries(defaults)) {
      if (!Object.hasOwn(props, field)) continue;
      if (required.includes(field)) {
        required = required.filter((item) => item !== field);
        changed = true;
      }
      props[field] = withHint(props[field], `Optional; defaults to ${JSON.stringify(fallback)} when omitted.`);
      changed = true;
    }
  }

  // 4. Make `requestId` optional where the MCP server can mint an idempotency key.
  if (AUTO_REQUEST_ID_PATHS.has(path) && Object.hasOwn(props, 'requestId')) {
    if (required.includes('requestId')) required = required.filter((item) => item !== 'requestId');
    props.requestId = withHint(props.requestId, 'Optional idempotency key; auto-generated when omitted.');
    changed = true;
  }

  // 5. Make `workspace.create` ergonomic (`sourceKind`, `sourceRef`, `branch` optional).
  if (path === 'workspace.create') {
    for (const [field, hint] of [
      ['branch', 'Optional; derived from name when omitted.'],
      ['sourceKind', 'Optional; defaults to "base" when omitted ("pullRequest" accepted as alias for "pull-request").'],
      ['sourceRef', 'Optional; defaults to "" for sourceKind "base" when omitted.'],
    ] as const) {
      if (Object.hasOwn(props, field)) {
        required = required.filter((item) => item !== field);
        props[field] = withHint(props[field], hint);
        changed = true;
      }
    }
  }

  if (!changed) return rawSchema;

  const updatedObject: JsonSchema = { ...original, type: 'object', properties: props, required };
  delete updatedObject.$ref;

  // Unwrap top-level Zod `$gitspace: "wire"` union envelopes so every published MCP tool exposes a clean root
  // `{ type: "object", properties, required }` schema without top-level `anyOf` (which clients render as `unknown`).
  if (!located.wrapped) return updatedObject;
  const defs = rawSchema.$defs && typeof rawSchema.$defs === 'object' ? { $defs: rawSchema.$defs } : {};
  return { ...updatedObject, ...defs };
}

/**
 * Normalizes ergonomic MCP arguments into the strict shape expected by the underlying RPC codec:
 * - Resolves `workspaceId` / `spaceId` aliases and base-space defaults.
 * - Fills defaulted read-only / boilerplate fields.
 * - Auto-generates `requestId` where optional.
 */
export function normalizeToolInput(path: string, rawPayload: Record<string, unknown>, rawSchema: JsonSchema): Record<string, unknown> {
  const located = locateObjectSchema(rawSchema);
  if (!located) return rawPayload;
  const props = located.target.properties as Record<string, unknown>;
  const payload: Record<string, unknown> = { ...rawPayload };

  const expectsSpaceId = Object.hasOwn(props, 'spaceId');
  const expectsWorkspaceId = Object.hasOwn(props, 'workspaceId');
  const hasProjectId = Object.hasOwn(props, 'projectId');
  // 1. Canonicalize `workspaceId` <-> `spaceId` at top level and strip the non-wire alias key.
  if (expectsSpaceId && !expectsWorkspaceId) {
    if (payload.spaceId === undefined && payload.workspaceId !== undefined) {
      payload.spaceId = payload.workspaceId;
    }
    delete payload.workspaceId;
    if ((payload.spaceId === undefined || payload.spaceId === null) && hasProjectId && defaultsWorkspaceToProject(path) && typeof payload.projectId === 'string') {
      payload.spaceId = payload.projectId;
    }
  } else if (expectsWorkspaceId && !expectsSpaceId) {
    if (payload.workspaceId === undefined && payload.spaceId !== undefined) {
      payload.workspaceId = payload.spaceId;
    }
    delete payload.spaceId;
    if (payload.workspaceId === undefined && hasProjectId && typeof payload.projectId === 'string') {
      if (NULLABLE_BASE_SPACE_PATHS.has(path)) payload.workspaceId = null;
      else if (defaultsWorkspaceToProject(path)) payload.workspaceId = payload.projectId;
    }
  }

  // Also normalize nested `input.workspaceId` -> `input.spaceId` on inspector mutation envelopes (`inspector.goal.put`, etc.).
  if (Object.hasOwn(props, 'input') && payload.input && typeof payload.input === 'object' && !Array.isArray(payload.input)) {
    const rawNested = payload.input as Record<string, unknown>;
    if (rawNested.spaceId === undefined && rawNested.workspaceId !== undefined) {
      const nested: Record<string, unknown> = { ...rawNested, spaceId: rawNested.workspaceId };
      delete nested.workspaceId;
      payload.input = nested;
    }
  }

  // 2. Apply per-procedure defaults.
  const defaults = OPTIONAL_DEFAULTS[path];
  if (defaults) {
    for (const [field, fallback] of Object.entries(defaults)) {
      if (payload[field] === undefined) payload[field] = fallback;
    }
    // Treat empty string `path: ""` on nullable-path repository reads as repo root (`null`).
    if (Object.hasOwn(defaults, 'path') && defaults.path === null && payload.path === '') {
      payload.path = null;
    }
  }

  // 3. Drop null `expectedGeneration` on read-only tools where the codec expects omitted (`undefined`) or an integer.
  if (payload.expectedGeneration === null && Object.hasOwn(props, 'expectedGeneration')) {
    delete payload.expectedGeneration;
  }

  // 4. Auto-generate `requestId` when omitted.
  if (AUTO_REQUEST_ID_PATHS.has(path) && (payload.requestId === undefined || payload.requestId === null || payload.requestId === '')) {
    payload.requestId = crypto.randomUUID();
  }

  // 5. Ergonomic defaults for `workspace.create`.
  if (path === 'workspace.create') {
    if (typeof payload.sourceKind === 'string' && SOURCE_KIND_ALIASES[payload.sourceKind]) {
      payload.sourceKind = SOURCE_KIND_ALIASES[payload.sourceKind];
    }
    if (payload.sourceKind === undefined || payload.sourceKind === null) {
      payload.sourceKind = 'base';
    }
    if (payload.sourceRef === undefined || payload.sourceRef === null) {
      payload.sourceRef = '';
    }
    if ((payload.branch === undefined || payload.branch === null || payload.branch === '') && typeof payload.name === 'string') {
      payload.branch = deriveBranchFromName(payload.name);
    }
  }

  return payload;
}
