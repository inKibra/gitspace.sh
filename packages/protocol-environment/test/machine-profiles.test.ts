import { describe, expect, test } from 'bun:test';
import { MachineProfileWriteSchema, applyMachineProfiles, executionHash, machineProfileHash, profileReadinessOfRun, type LifecycleExecution, type LifecycleRun, type ProjectMachineProfile } from '../src/index.js';

const content = { checks: [{ label: 'bun', command: 'bun --version', install: 'curl -fsSL https://bun.sh/install | bash' }], setup: 'curl -fsSL https://bun.sh/install | bash\n', teardown: '' };
const web = async (): Promise<ProjectMachineProfile> => ({ id: 'web', name: 'Web', hash: await machineProfileHash(content), ...content });

async function repository(): Promise<LifecycleExecution[]> {
  return [
    { id: 'node', kind: 'check', label: 'node', command: 'node --version', hash: await executionHash({ kind: 'check', command: 'node --version' }), phase: null, fileName: null, content: 'node --version' },
    { id: 'machine/prepare:01.sh', kind: 'script', label: '01.sh', command: '.gitspace/lifecycle/machine/prepare/01.sh', hash: await executionHash({ kind: 'script', command: 'brew bundle' }), phase: 'machine/prepare', fileName: '01.sh', content: 'brew bundle' },
    { id: 'workspace/materialize:01.sh', kind: 'script', label: '01.sh', command: '.gitspace/lifecycle/workspace/materialize/01.sh', hash: await executionHash({ kind: 'script', command: 'bun install' }), phase: 'workspace/materialize', fileName: '01.sh', content: 'bun install' },
  ];
}

const run = (over: Partial<LifecycleRun>): Pick<LifecycleRun, 'phase' | 'status' | 'executionHashes' | 'results'> => ({ phase: 'checks', status: 'succeeded', executionHashes: [], results: [], ...over });

describe('machine profiles', () => {
  test('a project with no revision runs the repository\'s executions; with one, its profiles replace the checks and machine/prepare scripts', async () => {
    const executions = await repository();
    expect(await applyMachineProfiles(executions, null)).toEqual(executions);
    const applied = await applyMachineProfiles(executions, [await web()]);
    expect(applied.map((execution) => execution.id)).toEqual(['profile:web:check:0', 'profile:web:setup', 'workspace/materialize:01.sh']);
    // Hashes are the lifecycle's own, so today's hash approvals apply to profile content unchanged.
    expect(applied[0]!.hash).toBe(await executionHash({ kind: 'check', command: 'bun --version' }));
    expect(applied[1]).toMatchObject({ phase: 'machine/prepare', hash: await executionHash({ kind: 'script', command: content.setup }) });
    // A revision naming no profiles drops the repository's checks and setup too.
    expect((await applyMachineProfiles(executions, [])).map((execution) => execution.id)).toEqual(['workspace/materialize:01.sh']);
  });

  test('a new version\'s content has a new hash; the same content the same hash', async () => {
    expect(await machineProfileHash({ ...content })).toBe(await machineProfileHash(content));
    expect(await machineProfileHash({ ...content, setup: 'mise use -g bun@1.3\n' })).not.toBe(await machineProfileHash(content));
  });

  test('a checks run tells readiness only for a profile whose current checks it ran', async () => {
    const profile = await web();
    const check = (await applyMachineProfiles([], [profile]))[0]!;
    expect(await profileReadinessOfRun(run({ status: 'running', executionHashes: [check.hash] }), [profile])).toEqual([{ profileId: 'web', versionHash: profile.hash, state: 'running', missing: [] }]);
    expect(await profileReadinessOfRun(run({ executionHashes: [check.hash], results: [{ id: check.id, exitCode: 0, output: '' }] }), [profile])).toEqual([{ profileId: 'web', versionHash: profile.hash, state: 'ready', missing: [] }]);
    expect(await profileReadinessOfRun(run({ status: 'failed', executionHashes: [check.hash], results: [{ id: check.id, exitCode: 127, output: '' }] }), [profile])).toEqual([{ profileId: 'web', versionHash: profile.hash, state: 'missing', missing: ['bun'] }]);
    // Checks of other content (an older version) say nothing of this one; nor does a run that never ran its checks.
    expect(await profileReadinessOfRun(run({ executionHashes: [await executionHash({ kind: 'check', command: 'bun --version || true' })] }), [profile])).toEqual([]);
    expect(await profileReadinessOfRun(run({ status: 'cancelled', executionHashes: [check.hash] }), [profile])).toEqual([]);
  });

  test('a profile holds no secret value', () => {
    const write = { name: 'Web', summary: '', image: null, note: '', ...content };
    expect(MachineProfileWriteSchema.safeParse(write).success).toBe(true);
    // Built at run time, so no credential-shaped literal sits in the source.
    expect(MachineProfileWriteSchema.safeParse({ ...write, setup: `curl -H "Authorization: ${['Bearer', 'x'.repeat(16)].join(' ')}" https://example.com` }).success).toBe(false);
  });
});
