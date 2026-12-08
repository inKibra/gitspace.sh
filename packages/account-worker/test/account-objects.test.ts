import { describe, expect, it } from 'vitest';
import { browserSessionName, compactObjectName, spaceContextName } from '../src/account-objects.js';

const CELL_PLAIN = /^[A-Za-z0-9_.-]+$/u;
const CELL_MAX_KEY = 160;

/** Mirrors inkibra-cell's cloudflare/workers.ts `objectKey()` length check. */
function cellKeyLength(name: string): number {
  if (CELL_PLAIN.test(name) && !name.startsWith('b.') && !name.startsWith('u.')) return name.length;
  return 2 + Buffer.from(name, 'utf8').toString('base64url').length;
}

describe('account-objects Cell-safe Durable Object naming', () => {
  const userId = 'u-5c614c339d9033fb27da1066b5f7a4ba';

  it('preserves legacy keys for existing workspaces within 118 bytes', () => {
    const projectId = 'banking-ai-core-63b74aeb';
    const spaceId = 'preview-smoke-9ebf19c4';
    expect(spaceContextName(userId, projectId, spaceId)).toBe(JSON.stringify([userId, projectId, spaceId]));
    expect(browserSessionName(userId, projectId, spaceId)).toBe(`${userId}:${projectId}:${spaceId}`);
    expect(cellKeyLength(spaceContextName(userId, projectId, spaceId))).toBeLessThanOrEqual(CELL_MAX_KEY);
    expect(cellKeyLength(browserSessionName(userId, projectId, spaceId))).toBeLessThanOrEqual(CELL_MAX_KEY);
  });

  it('compacts >118-byte SPACE_CONTEXT and BROWSER_SESSION names to plain Cell keys <= 160 chars', () => {
    const longWorkspace = spaceContextName(userId, 'banking-ai-core-63b74aeb', 'sso-incorrect-group-object-mapping-in-records-10a1504e');
    expect(CELL_PLAIN.test(longWorkspace)).toBe(true);
    expect(cellKeyLength(longWorkspace)).toBeLessThanOrEqual(CELL_MAX_KEY);

    const gitspaceSource = 'gitspace-source-dc980e4a-c586-4070-9eb9-f7c30fe97a84';
    const sourceCtx = spaceContextName(userId, gitspaceSource, gitspaceSource);
    const sourceBrowser = browserSessionName(userId, gitspaceSource, gitspaceSource);
    expect(CELL_PLAIN.test(sourceCtx)).toBe(true);
    expect(CELL_PLAIN.test(sourceBrowser)).toBe(true);
    expect(cellKeyLength(sourceCtx)).toBeLessThanOrEqual(CELL_MAX_KEY);
    expect(cellKeyLength(sourceBrowser)).toBeLessThanOrEqual(CELL_MAX_KEY);
  });

  it('falls back to a deterministic sha256 key when even the plain fallback exceeds 160 chars', () => {
    const huge = 'w'.repeat(180);
    const a = spaceContextName(userId, huge, `${huge}-1`);
    const b = spaceContextName(userId, huge, `${huge}-2`);
    expect(a).toMatch(/^h\.[0-9a-f]{64}$/u);
    expect(b).toMatch(/^h\.[0-9a-f]{64}$/u);
    expect(a).not.toBe(b);
    expect(a).toBe(spaceContextName(userId, huge, `${huge}-1`));
    expect(cellKeyLength(a)).toBe(66);
  });

  it('never strips plain fallback characters when legacy is already a short plain key', () => {
    expect(compactObjectName('simple-id', 'fallback')).toBe('simple-id');
  });
});
