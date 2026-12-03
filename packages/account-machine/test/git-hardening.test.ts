import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hardenedGitEnvironment } from '../src/git-hardening.js';

function gitConfig(cwd: string, env: Record<string, string>, key: string): string {
  const result = Bun.spawnSync(['git', 'config', '--get', key], { cwd, env });
  return result.stdout.toString().trim();
}

test('GitSpace\'s own git reads its hardening over the repository\'s config and keeps the GIT_CONFIG_* entries it was given, which win', () => {
  const root = mkdtempSync(join(tmpdir(), 'git-hardening-'));
  try {
    const repo = join(root, 'repo');
    Bun.spawnSync(['git', 'init', '-q', repo]);
    Bun.spawnSync(['git', 'config', 'core.hooksPath', join(root, 'planted-hooks')], { cwd: repo });
    Bun.spawnSync(['git', 'config', 'core.fsmonitor', join(root, 'planted-fsmonitor')], { cwd: repo });
    Bun.spawnSync(['git', 'config', 'core.pager', join(root, 'planted-pager')], { cwd: repo });
    Bun.spawnSync(['git', 'config', 'protocol.ext.allow', 'always'], { cwd: repo });
    const base = { PATH: Bun.env.PATH ?? '', HOME: root };
    const env = hardenedGitEnvironment({ ...base, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '!given-helper' });
    expect(env).toMatchObject({ GIT_CONFIG_COUNT: '5', GIT_CONFIG_KEY_4: 'credential.helper', GIT_CONFIG_VALUE_4: '!given-helper' });
    expect(gitConfig(repo, env, 'credential.helper')).toBe('!given-helper');
    expect(gitConfig(repo, env, 'core.hooksPath')).toBe('/dev/null');
    expect(gitConfig(repo, env, 'core.fsmonitor')).toBe('false');
    expect(gitConfig(repo, env, 'core.pager')).toBe('cat');
    expect(gitConfig(repo, env, 'protocol.ext.allow')).toBe('never');
    // An entry GitSpace passes on purpose comes after the hardening and wins.
    const allowed = hardenedGitEnvironment({ ...base, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.ext.allow', GIT_CONFIG_VALUE_0: 'always' });
    expect(gitConfig(repo, allowed, 'protocol.ext.allow')).toBe('always');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
