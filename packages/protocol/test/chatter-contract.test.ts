import { describe, expect, it } from 'bun:test';
import { chatterDigestText, normalizeChatterTool, normalizeChatterTopic, runtimeFailureChatterTopic, similarChatterTopic, suggestChatterTopic, toolingChatterTopic, type ChatterPost } from '../src/chatter-contract.js';
import { scopeAllowsProject } from '../src/device-grant.js';

describe('Chatter topics', () => {
  it('normalizes case, punctuation and whitespace into one key', () => {
    expect(normalizeChatterTopic('  SQLite: 2 MB cap! ')).toBe('sqlite 2 mb cap');
    expect(normalizeChatterTopic('report_issue — `tool`')).toBe('report issue tool');
    expect(normalizeChatterTopic('?!')).toBe('');
  });

  it('suggests the first words of the first sentence', () => {
    expect(suggestChatterTopic('`bun test` hangs on the watcher. Seen in CI.')).toBe('bun test hangs on the');
    expect(suggestChatterTopic('Deploy works!')).toBe('Deploy works');
  });

  it('finds the active topic a new one is close to, and none for an unrelated one', () => {
    const active = [{ key: 'bun test hang', posts: 6 }, { key: 'sqlite 2 mb cap', posts: 2 }, { key: 'deploy dry run size', posts: 1 }];
    expect(similarChatterTopic('bun test hangs', active)?.key).toBe('bun test hang');
    expect(similarChatterTopic('bun test hanging in ci', active)?.key).toBe('bun test hang');
    expect(similarChatterTopic('sqllite 2 mb cap', active)?.key).toBe('sqlite 2 mb cap');
    expect(similarChatterTopic('wrangler login loop', active)).toBeNull();
    // Two shared words that make up all of one topic: similar though most words differ.
    expect(similarChatterTopic('bun test watcher ci rebase flake', [{ key: 'bun test', posts: 1 }])?.key).toBe('bun test');
    expect(similarChatterTopic('bun test hang', active)).toBeNull();
  });
});

describe('scopeAllowsProject', () => {
  it('reaches a project from the account, that project, or several including it; never from a workspace', () => {
    expect(scopeAllowsProject({ kind: 'user' }, 'a')).toBe(true);
    expect(scopeAllowsProject({ kind: 'project', projectId: 'a' }, 'a')).toBe(true);
    expect(scopeAllowsProject({ kind: 'project', projectId: 'a' }, 'b')).toBe(false);
    expect(scopeAllowsProject({ kind: 'projects', projectIds: ['a', 'b'] }, 'b')).toBe(true);
    expect(scopeAllowsProject({ kind: 'projects', projectIds: ['a', 'b'] }, 'c')).toBe(false);
    expect(scopeAllowsProject({ kind: 'workspace', workspaceId: 'a' }, 'a')).toBe(false);
  });
});

describe('a digest', () => {
  it('names the MCP client a person\'s post came through, and only then', () => {
    const post = (offset: number, via: string | null): ChatterPost => ({ type: 'post', offset, id: `p-${offset}`, at: new Date('2026-12-01T10:00:00Z'), topicKey: 'rye loaf', topic: 'rye loaf', author: { kind: 'person', id: 'p-maya', name: 'Maya' }, via, phase: null, kind: 'status', text: 'Proofed.', spot: null, link: null });
    const digest = chatterDigestText({ entries: [post(1, 'Claude Code'), post(2, null)].map(entry => ({ post: entry, heard: { offset: entry.offset, via: 'newest', reason: '', strong: false } })), others: 0, otherTopics: 0, during: false });
    expect(digest?.split('\n').slice(-2)).toEqual(['  10:00 Maya via Claude Code (person, status): Proofed.', '  10:00 Maya (person, status): Proofed.']);
  });
});

describe('issue topics', () => {
  it('folds tool names written another way into one', () => {
    for (const tool of ['Bash', 'bash tool', 'shell', 'mcp__machine__bash']) expect(normalizeChatterTool(tool)).toBe('bash');
    expect(normalizeChatterTool('web_browser')).toBe('web browser');
  });

  it('names a tooling post\'s topic by its title and tool, cut so the tool fits', () => {
    expect(toolingChatterTopic('Bun test hangs!', 'Bash tool')).toBe('bun test hangs · bash');
    expect(toolingChatterTopic('Bun test hangs', null)).toBe('bun test hangs');
    const long = toolingChatterTopic('word '.repeat(40), 'sync');
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.endsWith(' · sync')).toBe(true);
  });

  it('gives every occurrence of a runtime failure one topic, whatever ids and counts it carries', () => {
    expect(runtimeFailureChatterTopic('model request', 'Network connection lost.\nstack')).toBe('model request: Network connection lost.');
    const topic = runtimeFailureChatterTopic('conversation', 'Conversation 1 could not resume: tree 0fea5eaeb2ba7d9f for machine m-021d0c06 in 3f2504e0-4f89-11d3-9a0c-0305e82c3301');
    expect(runtimeFailureChatterTopic('conversation', 'Conversation 12 could not resume: tree 77aa00cc11dd for machine m-99bb88aa in 9b2504e0-4f89-11d3-9a0c-0305e82c3302')).toBe(topic);
    expect(normalizeChatterTopic(topic)).not.toMatch(/\d/u);
  });
});
