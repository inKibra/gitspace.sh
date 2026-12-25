import { describe, expect, it } from 'bun:test';
import {
  buildTraceBootstrapFiles,
  isSensitiveCommand,
  isSensitivePath,
  parseAndScrubJsonlSlice,
  TRACE_SYNC_SCHEMA_VERSION,
} from '../src/trace-sync.js';

describe('trace-sync 4-layer scrubber & multi-CLI JSONL converter', () => {
  it('redacts secrets, drops file-read bodies and sensitive paths/commands, and scrubs PII while preserving normal IDs', () => {
    const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.signature_secret_value';
    const claudeJsonl = [
      JSON.stringify({
        type: 'user',
        uuid: 'u-1',
        timestamp: '2026-12-23T08:46:00.000Z',
        message: { role: 'user', content: 'Fix retry bug using DATABASE_URL=postgres://admin:supersecret@db.internal:5432/app and check .env.local' },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: `Checking token ghp_1234567890abcdefghij123456 and Bearer ${fakeJwt}` },
            { type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: 'packages/app/CheckoutCard.tsx' } },
            { type: 'tool_use', id: 'c2', name: 'Read', input: { file_path: '.env.local' } },
            { type: 'tool_use', id: 'c3', name: 'Bash', input: { command: 'vault kv get kv/staging/secrets' } },
            { type: 'tool_use', id: 'c4', name: 'Bash', input: { command: 'vitest run CheckoutCard.test.tsx' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'c1', content: 'line1\nline2\nline3\nexport const secretCode = 1;' },
            { type: 'tool_result', tool_use_id: 'c2', content: 'STRIPE_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456' },
            { type: 'tool_result', tool_use_id: 'c3', content: 'hvs.CAESIFakeVaultToken1234567890' },
            { type: 'tool_result', tool_use_id: 'c4', content: 'PASS 24/24 · commit e3a91c2 · ssn=123-45-6789 · card=4111-1111-1111-1111 · nonLuhn=4111-1111-1111-1112' },
          ],
        },
      }),
      '{malformed-json-line-must-fail-closed',
      JSON.stringify({ type: 'summary', summary: 'Compacted: kept order_id across the retry and verified 24/24.' }),
    ].join('\n');

    const { turns, scrubReceipt } = parseAndScrubJsonlSlice(claudeJsonl, 'claude-code');
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;

    // Layer 2: URL password & env secret redacted in user prompt, JWT & GitHub token redacted in thinking
    expect(turn.prompt).not.toContain('supersecret');
    expect(turn.prompt).toContain('[REDACTED:');
    expect(turn.thinking).not.toContain('ghp_');
    expect(turn.thinking).not.toContain(fakeJwt);
    expect(turn.thinking).toContain('[REDACTED:GITHUB_TOKEN]');
    expect(turn.thinking).toContain('[REDACTED:JWT]');

    // Layer 1: Read body dropped, .env.local completely dropped, vault kv get dropped
    const [tRead, tEnv, tVault, tTest] = turn.tools;
    expect(tRead?.output).toContain('omitted: 4 lines read');
    expect(tRead?.output).not.toContain('secretCode');
    expect(tEnv?.output).toContain('sensitive path');
    expect(tEnv?.output).not.toContain('sk-proj');
    expect(tVault?.output).toContain('sensitive command');
    expect(tVault?.output).not.toContain('hvs.');

    // Layer 3: SSN & Luhn-valid PAN redacted, while commit SHA & non-Luhn number remain intact!
    expect(tTest?.output).not.toContain('123-45-6789');
    expect(tTest?.output).toContain('[REDACTED:PII_SSN]');
    expect(tTest?.output).not.toContain('4111-1111-1111-1111');
    expect(tTest?.output).toContain('[REDACTED:PII_PAN]');
    expect(tTest?.output).toContain('e3a91c2');
    expect(tTest?.output).toContain('4111-1111-1111-1112');

    // Layer 4: compaction preserved & malformed line fail-closed
    expect(turn.compaction).toContain('kept order_id');
    expect(scrubReceipt.droppedFileReads).toBe(1);
    expect(scrubReceipt.droppedSensitivePaths).toBe(1);
    expect(scrubReceipt.droppedSensitiveCommands).toBe(1);
    expect(scrubReceipt.failedLinesDropped).toBe(1);
    expect(scrubReceipt.scrubbedCount).toBeGreaterThanOrEqual(5);
  });

  it('parses omp toolCall/toolResult JSONL turns cleanly', () => {
    const ompJsonl = [
      JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-12-23T09:22:00Z', message: { role: 'user', content: 'Fix 400 mapping on /orders/retry' } }),
      JSON.stringify({ type: 'message', id: 'm2', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc1', name: 'edit', arguments: { path: 'retry.route.ts' } }, { type: 'text', text: 'Updated retry.route.ts to return 400.' }] } }),
      JSON.stringify({ type: 'message', id: 'm3', toolCallId: 'tc1', message: { role: 'toolResult', content: [{ type: 'text', text: 'Edited 14 lines' }] } }),
    ].join('\n');

    const { turns } = parseAndScrubJsonlSlice(ompJsonl, 'omp');
    expect(turns).toHaveLength(1);
    expect(turns[0]?.tools[0]?.tool).toBe('edit');
    expect(turns[0]?.tools[0]?.output).toContain('Edited 14 lines');
    expect(turns[0]?.assistant).toContain('return 400');
  });

  it('detects sensitive paths and commands accurately', () => {
    expect(isSensitivePath('.env')).toBe(true);
    expect(isSensitivePath('apps/api/.env.production')).toBe(true);
    expect(isSensitivePath('/Users/alice/.ssh/id_ed25519')).toBe(true);
    expect(isSensitivePath('packages/storefront/src/CheckoutCard.tsx')).toBe(false);
    expect(isSensitiveCommand('printenv')).toBe(true);
    expect(isSensitiveCommand('kubectl -n prod get secret db-creds -o yaml')).toBe(true);
    expect(isSensitiveCommand('bun test src/retry.test.ts')).toBe(false);
  });

  it('builds self-updating thin-shim bootstrap files for claude-code, omp, and codex', () => {
    const out = buildTraceBootstrapFiles({
      client: 'claude-code',
      scope: 'repo',
      token: 'gs_trace_test_token_1234567890',
      accountOrigin: 'https://acme.gitspace.sh',
      projectId: 'project-crumb',
    });
    expect(out.files.map((f) => f.path)).toEqual([
      '~/.gitspace/trace-config.json',
      '~/.gitspace/trace-runner.mjs',
      '.git/hooks/post-commit',
      '.git/hooks/pre-push',
      '.claude/settings.local.json',
    ]);
    expect(out.files[1]?.content).toContain('SHA-256');
    expect(out.files[0]?.content).toContain(`"schemaVersion": ${TRACE_SYNC_SCHEMA_VERSION}`);
    expect(out.verifyCommand).toContain('--verify');
  });
});
