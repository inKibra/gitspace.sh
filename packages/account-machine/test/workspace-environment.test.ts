import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cloudWorkspaceDefinitionSchema, type CloudWorkspaceDefinition } from '@gitspace/protocol';
import { applyMachineProfiles, executionHash, machineProfileHash, profileApprovalsOn, profileReadinessOfRun, serviceIngressContent, serviceIngressGroupsContent, transitionLifecycle, type EnvironmentLifecycleAuthority, type HostedIngressRegistration, type LifecycleActor, type LifecycleMutation, type LifecycleState, type LifecycleRunRecord, type MachineProfileDecision, type ProfileTeamApproval, type ProjectMachineProfile, type ServiceIngressGroup } from '@gitspace/protocol-environment';
import { RuntimeAttachmentSchema } from '@gitspace/protocol-runtime';
import { WorkspaceEnvironmentManager, type EnvironmentLifecycleRunner } from '../src/workspace-environment.js';
import { WorkspaceServiceManager } from '../src/workspace-services.js';
import type { WorkspaceCheckouts } from '../src/workspace-hub.js';
import type { SecretUse } from '../src/cloud-space-authority.js';
import { HostedRoutesFake } from './hosted-routes-fake.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

class Ledger implements EnvironmentLifecycleAuthority {
  readonly workspaces: CloudWorkspaceDefinition[] = [];
  async listProjectWorkspaces() { return structuredClone(this.workspaces); }
  /** The project's revision's machine profiles; null: the project has no revision. */
  profiles: ProjectMachineProfile[] | null = null;
  async machineProfiles() { return structuredClone(this.profiles); }
  /** `machine-a`'s owner (null: a team machine), its decisions and the team approvals, from which the cloud derives
   * the profile executions a claim may run (`profileApprovalsOn`). */
  owner: string | null = null;
  decisions: MachineProfileDecision[] = [];
  teamApprovals: ProfileTeamApproval[] = [];
  /** The project's revision's Signed callers; null: the project has no revision. */
  revisionSignedCallers: ServiceIngressGroup[] | null = null;
  async signedCallers() { return structuredClone(this.revisionSignedCallers); }
  /** When the project's lifecycle was retired; null: not retired. */
  retiredAt: number | null = null;
  async lifecycleRetiredAt() { return this.retiredAt; }
  /** Each signed-caller registration with its run's status when it arrived. */
  readonly registrations: Array<{ input: HostedIngressRegistration; status: string | undefined }> = [];
  async registerHostedIngress(input: HostedIngressRegistration) {
    this.registrations.push({ input: structuredClone(input), status: this.state.runs.find((run) => run.id === input.runId)?.status });
    return { hostnames: input.registrations.map((registration) => registration.hostname) };
  }
  readonly bindingWritten = Promise.withResolvers<void>();
  private readonly records = new Map<string, LifecycleRunRecord>();
  readonly state: LifecycleState = {
    revision: 0, projectId: 'project-a', spaceId: 'workspace-a', bundleJson: null, selectedProfile: null,
    values: { global: {}, project: {}, workspace: {} }, approvals: [], policy: { automatic: false },
    bindings: {}, provisioned: null, destroyedAt: null, runs: [], claim: null, executions: [], browserOrigins: [],
  };
  async getLifecycleState() { return structuredClone(this.state); }
  async getLifecycleRunLog(_projectId: string, _spaceId: string, runId: string) {
    return { output: this.state.runs.find((run) => run.id === runId)?.output ?? '', nextOffset: null, cursor: 1 };
  }
  async mutateLifecycleState(_projectId: string, _spaceId: string, input: LifecycleMutation) {
    if (input.op === 'value' && input.scope === 'global') {
      if (input.value === null) delete this.state.values.global[input.name]; else this.state.values.global[input.name] = input.value;
      return structuredClone(this.state);
    }
    // The account gateway authenticates attachment admission before forwarding a cache claim.
    const actor: LifecycleActor = { actorId: 'machine-a', machineId: 'machine-a', kind: 'machine', lifecycleControl: false, ...(input.op === 'claim' && input.attachment ? { attachment: input.attachment } : {}) };
    const profileApprovals = input.op === 'claim' ? await profileApprovalsOn({ id: 'machine-a', owner: this.owner }, this.profiles ?? [], this.decisions, this.teamApprovals) : {};
    const transition = transitionLifecycle({ state: this.state, runs: [...this.records.values()], actor, now: new Date().toISOString(), profileApprovals }, input);
    if (transition.record) this.records.set(transition.record.run.id, transition.record);
    Object.assign(this.state, transition.state);
    if (this.state.bindings.resourceId) this.bindingWritten.resolve();
    return structuredClone(this.state);
  }
}

function fixture(script: string, phase = 'cloud/provision') {
  const root = mkdtempSync(join(tmpdir(), 'gitspace-environment-'));
  roots.push(root);
  const checkout = join(root, 'checkout');
  const scriptPath = join(checkout, '.gitspace', 'lifecycle', phase, '01-main.sh');
  mkdirSync(join(checkout, '.gitspace', 'lifecycle', phase), { recursive: true });
  writeFileSync(scriptPath, script);
  writeFileSync(join(checkout, '.gitspace', 'bundle.json'), JSON.stringify({
    version: 1, defaultProfile: 'base', profiles: { base: { secrets: ['TOKEN'], values: ['GATE'] }, ios: {} },
    values: { GATE: { default: join(root, 'gate') } },
  }));
  const checkouts: WorkspaceCheckouts = {
    path: (spaceId) => spaceId === 'workspace-a' ? checkout : null,
    rootFiles: (spaceId) => spaceId === 'workspace-a' ? checkout : null,
    projectId: (spaceId) => spaceId === 'workspace-a' ? 'project-a' : null,
    list: () => ['workspace-a'],
    use: async () => {}, environmentRevision: async () => null, signedCallers: async () => null,
  };
  const ledger = new Ledger();
  ledger.workspaces.push(cloudWorkspaceDefinitionSchema.parse({
    id: 'workspace-a', projectId: 'project-a', kind: 'worktree', name: 'Workspace', branch: 'feature', phase: 'code',
    sourceKind: 'branch', sourceRef: 'main', lifecycle: 'active', goalId: null, revision: 1, archivedAt: null,
    createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
  }));
  const uses: SecretUse[] = [];
  let beforeRun: (() => void) | undefined;
  const runner: EnvironmentLifecycleRunner = {
    async runLifecyclePlan(_spaceId, _phase, steps, env, options) {
      await options?.onStarted?.();
      if (steps.some((step) => step.kind === 'script')) beforeRun?.();
      const results: Array<{ id: string; exitCode: number; output: string }> = [];
      for (const step of steps) {
        await options?.onOutput?.(`__GITSPACE_START__${Buffer.from(step.id).toString('base64url')}\n`);
        const child = Bun.spawn(['/bin/sh', '-c', `exec 2>&1\n${step.content ?? step.command}`], { cwd: options?.directory ?? checkout, env, stdout: 'pipe', stderr: 'pipe' });
        const [exitCode, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
        results.push({ id: step.id, exitCode, output });
        await options?.onOutput?.(output);
        await options?.onOutput?.(`__GITSPACE_END__${Buffer.from(step.id).toString('base64url')}:${exitCode}\n`);
        if (exitCode !== 0) return { terminalName: 'runner', exitCode, output, steps: results };
      }
      return { terminalName: 'runner', exitCode: 0, output: results.map((result) => result.output).join(''), steps: results };
    },
  };
  const services = new WorkspaceServiceManager(checkouts, { list: async () => [], startService: async () => { throw new Error('unused'); }, stop: async () => { throw new Error('unused'); } }, 'machine-a', join(root, 'services'), 'gssh.dev', 'test', new HostedRoutesFake([{ id: 'machine-a', label: 'alpha' }]).authority('machine-a'));
  const manager = new WorkspaceEnvironmentManager(checkouts, {
    async listEffectiveSecrets() { return [{ projectId: 'project-a', name: 'TOKEN', revision: 1, updatedAt: '2026-09-01T00:00:00.000Z', updatedBy: 'human-browser', source: 'project' }]; },
    async materializeProjectSecrets(_projectId, _names, _workspaceId, use) { uses.push(use); return { TOKEN: 'private-provider-credential' }; },
  }, runner, ledger, { machineId: 'machine-a', stateRoot: join(root, 'runs'), services });
  return { root, checkout, scriptPath, ledger, manager, materializations: () => uses.length, uses: () => uses, beforeRun: (callback: () => void) => { beforeRun = callback; } };
}

/** `api` takes signed callers on both of its `http` ports; `web-app` has a workspace URL and no declared routes. */
const SIGNED_SERVICES = {
  services: [
    { name: 'api', command: 'bun', ports: [{ name: 'http' }, { name: 'admin' }, { name: 'db', protocol: 'tcp' }], ingress: [{ method: 'POST', path: '/hooks/*' }, { method: 'GET', path: '/status', port: 'admin' }] },
    { name: 'web-app', command: 'bun', ports: [{ name: 'http' }] },
  ],
};
/** Registers a bearer (by secret name) for `api` and an OIDC issuer for its `admin` port, and records the workspace URLs it was told. */
const REGISTERING_SCRIPT = `cat > "$GITSPACE_LIFECYCLE_INGRESS" <<'EOF'
{"credentials":[{"kind":"bearer","service":"api","secret":"TOKEN"},{"kind":"oidc","service":"api","port":"admin","issuer":"https://issuer.example.com","subjects":["repo:*"]}]}
EOF
printf '%s\\n' "$GITSPACE_SERVICE_URL_API" "$GITSPACE_SERVICE_URL_API_ADMIN" "$GITSPACE_SERVICE_URL_WEB_APP" "$GITSPACE_SERVICE_URLS_JSON" > urls.txt
`;

async function approveActive(manager: WorkspaceEnvironmentManager, ledger: Ledger) {
  ledger.state.approvals = (await manager.view('workspace-a')).executions.map((execution) => ({
    scope: 'workspace', executionHash: execution.hash, approvedBy: 'human-browser', approvedAt: new Date().toISOString(),
  }));
}

/** Each profile's current version approved for team machines by an Admin. */
function teamApprovalsOf(profiles: readonly ProjectMachineProfile[]): ProfileTeamApproval[] {
  return profiles.map((profile) => ({ profileId: profile.id, hash: profile.hash, by: 'p-admin', at: 1 }));
}

describe('WorkspaceEnvironmentManager', () => {
  it.each([false, true])('uses only recorded source provenance despite changed local HEAD and inherited overrides (legacy=%s)', async (legacy) => {
    const context = fixture('printf "%s" "$GITSPACE_WORKSPACE_SOURCE_COMMIT" > source-commit.txt\n', 'workspace/materialize');
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(['git', ...args], { cwd: context.checkout, stdout: 'pipe', stderr: 'pipe' });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    git('init', '-b', 'main');
    git('-c', 'user.name=GitSpace', '-c', 'user.email=gitspace@local.invalid', 'commit', '--allow-empty', '-m', 'source');
    const sourceCommit = git('rev-parse', 'HEAD');
    Object.assign(context.ledger.workspaces[0]!, { sourceKind: 'commit', sourceRef: sourceCommit, sourceCommit: legacy ? null : sourceCommit });
    git('switch', '-c', 'later-branch');
    git('-c', 'user.name=GitSpace', '-c', 'user.email=gitspace@local.invalid', 'commit', '--allow-empty', '-m', 'later work');
    expect(git('rev-parse', 'HEAD')).not.toBe(sourceCommit);
    await approveActive(context.manager, context.ledger);
    const inherited = process.env.GITSPACE_WORKSPACE_SOURCE_COMMIT;
    process.env.GITSPACE_WORKSPACE_SOURCE_COMMIT = 'spoofed-inherited-source';
    try {
      await context.manager.runPhase('workspace-a', 'workspace/materialize');
      expect(readFileSync(join(context.checkout, 'source-commit.txt'), 'utf8')).toBe(legacy ? '' : sourceCommit);
    } finally {
      if (inherited === undefined) delete process.env.GITSPACE_WORKSPACE_SOURCE_COMMIT;
      else process.env.GITSPACE_WORKSPACE_SOURCE_COMMIT = inherited;
    }
  });

  it.each(['values', 'secrets'] as const)('rejects declared %s that try to spoof reserved source provenance before running scripts', async (kind) => {
    const context = fixture('printf "%s" "$GITSPACE_WORKSPACE_SOURCE_COMMIT" > spoofed.txt\n');
    const name = 'GITSPACE_WORKSPACE_SOURCE_COMMIT';
    writeFileSync(join(context.checkout, '.gitspace', 'bundle.json'), JSON.stringify({
      version: 1, profiles: { base: { [kind]: [name] } },
      ...(kind === 'values' ? { values: { [name]: { default: 'spoofed-declared-source' } } } : {}),
    }));
    await approveActive(context.manager, context.ledger);
    await expect(context.manager.runPhase('workspace-a', 'cloud/provision')).rejects.toMatchObject({ code: 'InvalidConfiguration' });
    expect(existsSync(join(context.checkout, 'spoofed.txt'))).toBe(false);
    expect(context.materializations()).toBe(0);
  });


  it('resolves inherited profiles and scoped values while excluding scripts for other profiles', async () => {
    const context = fixture('printf "%s:%s" "$PORT" "$DEVICE"\n');
    writeFileSync(join(context.checkout, '.gitspace', 'bundle.json'), JSON.stringify({
      version: 1, defaultProfile: 'base',
      profiles: { base: { values: ['PORT'] }, ios: { values: ['DEVICE'] }, linux: {} },
      values: { PORT: { default: '1000' }, DEVICE: {} },
    }));
    const directory = join(context.checkout, '.gitspace', 'lifecycle', 'cloud', 'provision');
    writeFileSync(join(directory, '02-ios.ios.sh'), 'echo ios\n');
    writeFileSync(join(directory, '02-linux.linux.sh'), 'echo linux\n');
    context.ledger.state.values = {
      global: { PORT: '1500' }, project: { PORT: '2000' }, workspace: { PORT: '3000', DEVICE: 'simulator' },
    };
    context.ledger.state.selectedProfile = 'ios';
    const view = await context.manager.view('workspace-a');
    expect(view.effective.values).toEqual(['PORT', 'DEVICE']);
    expect(view.executions.map((execution) => execution.fileName)).toEqual(['01-main.sh', '02-ios.ios.sh']);
    await approveActive(context.manager, context.ledger);
    context.ledger.state.approvals.push({ ...context.ledger.state.approvals[0]!, scope: 'project' });
    expect((await context.manager.view('workspace-a')).executions[0]?.approval).toBe('project');
    expect((await context.manager.runPhase('workspace-a', 'cloud/provision')).map((result) => result.stdout.trim())).toEqual(['3000:simulator', 'ios']);
  });

  it('delivers a run’s secrets through the script channel as the person who asked for it, naming its phase, and git in it runs for them; the account’s own run names no one', async () => {
    const context = fixture('echo "$TOKEN" > token.txt\necho "${GITSPACE_GIT_PERSON:-none}" >> person.txt\n');
    await approveActive(context.manager, context.ledger);
    await context.manager.runPhase('workspace-a', 'cloud/provision');
    await context.manager.runPhase('workspace-a', 'cloud/provision', true, { runId: 'run-rina', principalId: 'p-rina', accepted: () => undefined });
    expect(readFileSync(join(context.checkout, 'token.txt'), 'utf8')).toBe('private-provider-credential\n');
    expect(context.uses()).toEqual([
      { principalId: null, channel: 'script', purpose: 'cloud/provision' },
      { principalId: 'p-rina', channel: 'script', purpose: 'cloud/provision' },
    ]);
    // A team machine's push from the run goes as who asked for it (`gitPersonEnvironment`); the account's run, no one's.
    expect(readFileSync(join(context.checkout, 'person.txt'), 'utf8')).toBe('none\nprincipal:p-rina\n');
  });

  it('refuses unapproved content before secret materialization and executes frozen approved bytes', async () => {
    const context = fixture('echo approved > result.txt\n');
    await expect(context.manager.runPhase('workspace-a', 'cloud/provision')).rejects.toThrow('approval');
    expect(context.materializations()).toBe(0);
    await approveActive(context.manager, context.ledger);
    context.beforeRun(() => writeFileSync(context.scriptPath, 'echo unapproved > result.txt\n'));
    await context.manager.runPhase('workspace-a', 'cloud/provision');
    expect(readFileSync(join(context.checkout, 'result.txt'), 'utf8')).toBe('approved\n');
    expect((await context.manager.view('workspace-a')).executions.find((execution) => execution.fileName === '01-main.sh')?.approval).toBeNull();
  });

  it('durably records partial resource bindings while the shell is still running, and preserves them on failure', async () => {
    const context = fixture(`printf '%s' '{"bindings":{"resourceId":"db-123"}}' > "$GITSPACE_LIFECYCLE_OUTPUT"\nwhile [ ! -f "$GATE" ]; do sleep 0.01; done\necho "$TOKEN"\nexit 7\n`);
    await approveActive(context.manager, context.ledger);
    const outcome = context.manager.runPhase('workspace-a', 'cloud/provision').then(() => null, (error: unknown) => error);
    await context.ledger.bindingWritten.promise;
    expect(context.ledger.state.bindings).toEqual({ resourceId: 'db-123' });
    expect(context.ledger.state.runs[0]?.status).toBe('running');
    writeFileSync(join(context.root, 'gate'), 'continue');
    expect(await outcome).toBeInstanceOf(Error);
    expect(context.ledger.state.runs[0]).toMatchObject({ status: 'failed', exitCode: 7 });
    expect(JSON.stringify(context.ledger.state)).not.toContain('private-provider-credential');
    expect(context.ledger.state.bindings).toEqual({ resourceId: 'db-123' });
  });

  it('uses user tools and home configuration while managed tools and declared inputs take precedence, and names the machine\'s platform', async () => {
    const context = fixture(`set -eu
user-only-tool > inherited-tool.txt
preferred-tool > preferred-tool.txt
git config --global user.name > home-config.txt
test "$TOKEN" = private-provider-credential
test "$GATE" = "$DECLARED_GATE"
test "$HOME" != "\${GITSPACE_LIFECYCLE_OUTPUT%/*}"
printf '%s' "$GITSPACE_LIFECYCLE_OUTPUT" > run-output-path.txt
printf '%s|%s|%s|%s' "$GITSPACE_PLATFORM" "$GITSPACE_ARCH" "$GITSPACE_MACHINE_PLATFORM" "\${GITSPACE_MACHINE_TOOLS##*/}" > platform.txt
`, 'workspace/materialize');
    const home = join(context.root, 'user-home');
    const userBin = join(home, 'bin');
    const managedBin = join(context.root, 'runs', 'tools', 'bin');
    mkdirSync(userBin, { recursive: true });
    mkdirSync(managedBin, { recursive: true });
    writeFileSync(join(home, '.gitconfig'), '[user]\n  name = Machine User\n');
    writeFileSync(join(userBin, 'user-only-tool'), '#!/bin/sh\n[ "$INHERITED_CREDENTIAL" = machine-user-credential ] || exit 9\nprintf user-authenticated\n', { mode: 0o755 });
    writeFileSync(join(userBin, 'preferred-tool'), '#!/bin/sh\nprintf user-version\n', { mode: 0o755 });
    writeFileSync(join(managedBin, 'preferred-tool'), '#!/bin/sh\nprintf managed-version\n', { mode: 0o755 });
    await approveActive(context.manager, context.ledger);
    const overrides = {
      HOME: home, PATH: `${userBin}:/usr/bin:/bin`, TOKEN: 'ambient-overridden-token',
      GATE: 'ambient-overridden-value', DECLARED_GATE: join(context.root, 'gate'),
      INHERITED_CREDENTIAL: 'machine-user-credential', GIT_CONFIG_GLOBAL: undefined,
    };
    const previous = Object.fromEntries(Object.keys(overrides).map((name) => [name, process.env[name]]));
    for (const [name, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    try {
      await context.manager.runPhase('workspace-a', 'workspace/materialize');
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
    expect(readFileSync(join(context.checkout, 'inherited-tool.txt'), 'utf8')).toBe('user-authenticated');
    expect(readFileSync(join(context.checkout, 'preferred-tool.txt'), 'utf8')).toBe('managed-version');
    expect(readFileSync(join(context.checkout, 'home-config.txt'), 'utf8')).toBe('Machine User\n');
    expect(readFileSync(join(home, '.gitconfig'), 'utf8')).toBe('[user]\n  name = Machine User\n');
    expect(existsSync(readFileSync(join(context.checkout, 'run-output-path.txt'), 'utf8'))).toBeFalse();
    expect(readFileSync(join(context.checkout, 'platform.txt'), 'utf8')).toBe(`${process.platform}|${process.arch}|${process.platform}-${process.arch}|tools`);
  });

  it('runs cache setup the cloud approved by content hash, without the cache ever configuring the workspace', async () => {
    const script = "printf ready > prepared.txt\n";
    const context = fixture(script, 'machine/prepare');
    // The cloud view lists `.gitspace/lifecycle/...` from its checkpoint; only the content hash binds the approval.
    context.ledger.state.approvals = [{ scope: 'workspace', executionHash: await executionHash({ kind: 'script', command: script }), approvedBy: 'human-browser', approvedAt: new Date().toISOString() }];
    const attachment = RuntimeAttachmentSchema.parse({ projectId: 'project-a', workspaceId: 'workspace-a', attachmentId: 'cache', machineId: 'machine-a', generation: 1, role: 'cache', checkout: { kind: 'shared', branch: 'feature' }, state: 'attaching', capabilities: [], updatedAt: new Date().toISOString() });
    await context.manager.prepareAttachment({ attachment, rootPath: context.checkout, executionSecret: 'secret', prerequisitesComplete: false }, new AbortController().signal);
    expect(readFileSync(join(context.checkout, 'prepared.txt'), 'utf8')).toBe('ready');
    expect(context.ledger.state.bundleJson).toBeNull();
    expect(context.ledger.state.runs.find((run) => run.phase === 'machine/prepare')).toMatchObject({ status: 'succeeded', attachment: { attachmentId: 'cache', generation: 1 } });
  });

  /** Prepares a new attachment of a checkout whose repository has an approved workspace/materialize script; returns
   * the setup steps it recorded, whether the script ran and the signed callers registered. `before` runs after `change`. */
  async function prepareWithMaterialize(change: (ledger: Ledger) => Promise<void> | void, before?: (context: { checkout: string; manager: WorkspaceEnvironmentManager; ledger: Ledger }) => Promise<void>) {
    const script = 'printf ran > materialized.txt\n';
    const context = fixture(script, 'workspace/materialize');
    context.ledger.state.approvals = [{ scope: 'workspace', executionHash: await executionHash({ kind: 'script', command: script }), approvedBy: 'human-browser', approvedAt: new Date().toISOString() }];
    await change(context.ledger);
    await before?.(context);
    const attachment = RuntimeAttachmentSchema.parse({ projectId: 'project-a', workspaceId: 'workspace-a', attachmentId: 'cache', machineId: 'machine-a', generation: 1, role: 'cache', checkout: { kind: 'shared', branch: 'feature' }, state: 'attaching', capabilities: [], updatedAt: new Date().toISOString() });
    const steps: Array<{ phase: string; state: string }> = [];
    await context.manager.prepareAttachment({ attachment, rootPath: context.checkout, executionSecret: 'secret', prerequisitesComplete: false }, new AbortController().signal, async (step) => { steps.push({ phase: step.phase, state: step.state }); });
    return { steps: steps.filter((step) => step.state !== 'running'), materialized: existsSync(join(context.checkout, 'materialized.txt')), runs: context.ledger.state.runs.map((run) => run.phase), registrations: context.ledger.registrations };
  }

  it('runs the repository\'s three setup phases for a project whose lifecycle is not retired', async () => {
    const prepared = await prepareWithMaterialize(() => {});
    expect(prepared.steps.map((step) => step.phase)).toEqual(['machine/prepare', 'checks', 'workspace/materialize']);
    expect(prepared.materialized).toBe(true);
  });

  it('runs no phase and records no setup step for a retired project whose machine profiles supply nothing', async () => {
    const prepared = await prepareWithMaterialize((ledger) => { ledger.retiredAt = 1; ledger.profiles = []; });
    expect(prepared.steps).toEqual([]);
    expect(prepared.runs).toEqual([]);
    expect(prepared.materialized).toBe(false);
  });

  it('registers a retired project\'s revision Signed callers from its machine/prepare run, ignoring services.json', async () => {
    const prepared = await prepareWithMaterialize((ledger) => {
      ledger.retiredAt = 1; ledger.profiles = [];
      ledger.revisionSignedCallers = [{ service: 'api', port: 'http', routes: [{ method: 'POST', path: '/app/*', tokens: true }] }];
    }, async (context) => {
      writeFileSync(join(context.checkout, '.gitspace', 'services.json'), JSON.stringify(SIGNED_SERVICES));
      await approveActive(context.manager, context.ledger);
    });
    expect(prepared.steps).toEqual([{ phase: 'machine/prepare', state: 'succeeded' }]);
    expect(prepared.materialized).toBe(false);
    expect(prepared.registrations).toEqual([{ status: 'running', input: {
      projectId: 'project-a', workspaceId: 'workspace-a', runId: 'attachment:cache:1:machine/prepare',
      ingress: serviceIngressGroupsContent([{ service: 'api', port: 'http', routes: [{ method: 'POST', path: '/app/*', tokens: true }] }]) ?? '',
      registrations: [{ hostname: 'api--workspace-a--test-srv.gssh.dev', service: 'api', port: 'http' }],
    } }]);
  });

  it('runs only its machine profiles\' setup and checks for a retired project, never the repository\'s materialize', async () => {
    const prepared = await prepareWithMaterialize(async (ledger) => {
      const web = { checks: [{ label: 'Tool', command: 'true', install: 'Run setup' }], setup: 'printf yes > tool-installed\n', teardown: '' };
      ledger.retiredAt = 1;
      ledger.profiles = [{ id: 'web', name: 'Web', hash: await machineProfileHash(web), ...web }];
      ledger.teamApprovals = teamApprovalsOf(ledger.profiles);
      // This ledger records no executions, so its claim reads the scripts' hash approvals.
      for (const execution of await applyMachineProfiles([], ledger.profiles)) ledger.state.approvals.push({ scope: 'workspace', executionHash: execution.hash, approvedBy: 'human-browser', approvedAt: new Date().toISOString() });
    });
    expect(prepared.steps).toEqual([{ phase: 'machine/prepare', state: 'succeeded' }, { phase: 'checks', state: 'succeeded' }]);
    expect(prepared.materialized).toBe(false);
  });

  it('keeps the repository lifecycle for a retired project\'s workspace that holds resources cloud/provision recorded', async () => {
    const prepared = await prepareWithMaterialize((ledger) => {
      ledger.retiredAt = 1; ledger.profiles = [];
      ledger.state.provisioned = { runId: 'provision', profile: 'base', executionHashes: [], machineId: 'machine-a', completedAt: new Date().toISOString() };
    });
    expect(prepared.steps.map((step) => step.phase)).toEqual(['machine/prepare', 'checks', 'workspace/materialize']);
    expect(prepared.materialized).toBe(true);
  });

  it('runs a revision\'s machine profiles in place of the repository\'s checks and setup, with the hashes the cloud derives', async () => {
    const context = fixture('printf repository > repository-setup.txt\n', 'machine/prepare');
    const web = { checks: [{ label: 'Tool', command: 'test -f tool-installed', install: 'Run setup' }], setup: 'printf yes > tool-installed\n', teardown: '' };
    const ios = { checks: [{ label: 'Simulator', command: 'exit 3', install: 'Install the simulator runtime' }], setup: '', teardown: '' };
    context.ledger.profiles = [{ id: 'web', name: 'Web', hash: await machineProfileHash(web), ...web }, { id: 'ios', name: 'iOS', hash: await machineProfileHash(ios), ...ios }];
    // A team machine runs the versions approved for team machines.
    context.ledger.teamApprovals = teamApprovalsOf(context.ledger.profiles);
    await approveActive(context.manager, context.ledger);
    const attachment = RuntimeAttachmentSchema.parse({ projectId: 'project-a', workspaceId: 'workspace-a', attachmentId: 'cache', machineId: 'machine-a', generation: 1, role: 'cache', checkout: { kind: 'shared', branch: 'feature' }, state: 'attaching', capabilities: [], updatedAt: new Date().toISOString() });
    await context.manager.prepareAttachment({ attachment, rootPath: context.checkout, executionSecret: 'secret', prerequisitesComplete: false }, new AbortController().signal);
    // The profile's setup ran from the content the cloud sent; the repository's machine/prepare script did not.
    expect(readFileSync(join(context.checkout, 'tool-installed'), 'utf8')).toBe('yes');
    expect(existsSync(join(context.checkout, 'repository-setup.txt'))).toBe(false);
    const cloud = await applyMachineProfiles([], context.ledger.profiles);
    const checks = context.ledger.state.runs.find((run) => run.phase === 'checks');
    if (!checks) throw new Error('No checks run');
    expect(checks.executionHashes).toEqual(cloud.filter((execution) => execution.kind === 'check').map((execution) => execution.hash));
    expect(context.ledger.state.runs.find((run) => run.phase === 'machine/prepare')?.executionHashes).toEqual(cloud.filter((execution) => execution.kind === 'script').map((execution) => execution.hash));
    // What the cloud records from that run: ready for Web, and iOS missing its failed check.
    expect(await profileReadinessOfRun(checks, context.ledger.profiles)).toEqual([
      { profileId: 'web', versionHash: context.ledger.profiles[0]!.hash, state: 'ready', missing: [] },
      { profileId: 'ios', versionHash: context.ledger.profiles[1]!.hash, state: 'missing', missing: ['Simulator'] },
    ]);
    // Run from the machine's own checkout too, the setup runs from the content the cloud sent: no file holds it.
    rmSync(join(context.checkout, 'tool-installed'));
    await context.manager.runPhase('workspace-a', 'machine/prepare', true);
    expect(readFileSync(join(context.checkout, 'tool-installed'), 'utf8')).toBe('yes');
  });

  it('runs a profile\'s setup on a personal machine only once its owner approved that version there', async () => {
    const context = fixture('printf repository > repository-setup.txt\n', 'machine/prepare');
    const web = { checks: [{ label: 'Tool', command: 'test -f tool-installed', install: 'Run setup' }], setup: 'printf yes > tool-installed\n', teardown: '' };
    const profile = { id: 'web', name: 'Web', hash: await machineProfileHash(web), ...web };
    context.ledger.profiles = [profile];
    context.ledger.owner = 'p-ada';
    // Approved for team machines and by the project's hash approvals, but undecided on Ada's machine: refused.
    context.ledger.teamApprovals = teamApprovalsOf([profile]);
    await approveActive(context.manager, context.ledger);
    await expect(context.manager.runPhase('workspace-a', 'machine/prepare', true)).rejects.toThrow();
    expect(existsSync(join(context.checkout, 'tool-installed'))).toBe(false);
    // Ada approves this version on her machine: its setup runs.
    context.ledger.decisions = [{ machineId: 'machine-a', profileId: 'web', decision: 'approved', hash: profile.hash, by: 'p-ada', at: 1 }];
    await context.manager.runPhase('workspace-a', 'machine/prepare', true);
    expect(readFileSync(join(context.checkout, 'tool-installed'), 'utf8')).toBe('yes');
  });

  it('registers the signed callers an approved materialize script wrote, a bearer only as its secret\'s hash, and tells scripts the workspace URLs', async () => {
    const context = fixture(REGISTERING_SCRIPT, 'workspace/materialize');
    writeFileSync(join(context.checkout, '.gitspace', 'services.json'), JSON.stringify(SIGNED_SERVICES));
    await approveActive(context.manager, context.ledger);
    await context.manager.runPhase('workspace-a', 'workspace/materialize');
    const [api, apiAdmin, webApp, all] = readFileSync(join(context.checkout, 'urls.txt'), 'utf8').split('\n');
    expect([api, apiAdmin, webApp]).toEqual(['https://api--workspace-a--test-srv.gssh.dev', 'https://api-admin--workspace-a--test-srv.gssh.dev', 'https://web-app--workspace-a--test-srv.gssh.dev']);
    expect(JSON.parse(all ?? '')).toEqual({ api, 'api-admin': apiAdmin, 'web-app': webApp });
    const run = context.ledger.state.runs.find((entry) => entry.phase === 'workspace/materialize');
    expect(run?.status).toBe('succeeded');
    expect(context.ledger.registrations).toEqual([{
      status: 'running',
      input: {
        projectId: 'project-a', workspaceId: 'workspace-a', runId: run?.id ?? '', ingress: serviceIngressContent(JSON.stringify(SIGNED_SERVICES)) ?? '',
        registrations: [
          { hostname: 'api-admin--workspace-a--test-srv.gssh.dev', service: 'api', port: 'admin', credentials: [{ kind: 'oidc', issuer: 'https://issuer.example.com', subjects: ['repo:*'], forwardAuthorization: false }] },
          { hostname: 'api--workspace-a--test-srv.gssh.dev', service: 'api', port: 'http', credentials: [{ kind: 'bearer', secret: 'TOKEN', sha256: new Bun.CryptoHasher('sha256').update('private-provider-credential').digest('hex') }] },
        ],
      },
    }]);
    expect(JSON.stringify(context.ledger.registrations)).not.toContain('private-provider-credential');
  });

  it.each([
    ['are not approved', false],
    ['were widened by the script after approval', true],
  ])('registers nothing when the signed caller routes %s, and the run fails waiting for approval', async (_label, widen) => {
    const widened = { services: SIGNED_SERVICES.services.map((service) => ({ ...service, ingress: [{ method: '*', path: '/*' }] })) };
    const context = fixture(widen ? `${REGISTERING_SCRIPT}cat > .gitspace/services.json <<'EOF'\n${JSON.stringify(widened)}\nEOF\n` : REGISTERING_SCRIPT, 'workspace/materialize');
    writeFileSync(join(context.checkout, '.gitspace', 'services.json'), JSON.stringify(SIGNED_SERVICES));
    await approveActive(context.manager, context.ledger);
    const ingress = (await context.manager.view('workspace-a')).executions.find((execution) => execution.kind === 'ingress');
    expect(ingress?.approval).toBe('workspace');
    if (!widen) context.ledger.state.approvals = context.ledger.state.approvals.filter((approval) => approval.executionHash !== ingress?.hash);
    await expect(context.manager.runPhase('workspace-a', 'workspace/materialize')).rejects.toMatchObject({ code: 'ApprovalRequired' });
    expect(context.ledger.registrations).toEqual([]);
    expect(context.ledger.state.runs.find((run) => run.phase === 'workspace/materialize')).toMatchObject({ status: 'failed', failure: { code: 'ApprovalRequired' } });
  });

  it('registers approved token routes without credentials when the run writes no ingress.json', async () => {
    const tokenServices = { services: [{ ...SIGNED_SERVICES.services[0], ingress: [{ method: 'POST', path: '/hooks/*', tokens: true }, { method: 'GET', path: '/status', port: 'admin' }] }, SIGNED_SERVICES.services[1]] };
    const context = fixture('printf done > done.txt\n', 'workspace/materialize');
    writeFileSync(join(context.checkout, '.gitspace', 'services.json'), JSON.stringify(tokenServices));
    await approveActive(context.manager, context.ledger);
    await context.manager.runPhase('workspace-a', 'workspace/materialize');
    const run = context.ledger.state.runs.find((entry) => entry.phase === 'workspace/materialize');
    expect(run?.status).toBe('succeeded');
    expect(context.ledger.registrations).toStrictEqual([{
      status: 'running',
      input: {
        projectId: 'project-a', workspaceId: 'workspace-a', runId: run?.id ?? '', ingress: serviceIngressContent(JSON.stringify(tokenServices)) ?? '',
        registrations: [
          { hostname: 'api-admin--workspace-a--test-srv.gssh.dev', service: 'api', port: 'admin' },
          { hostname: 'api--workspace-a--test-srv.gssh.dev', service: 'api', port: 'http' },
        ],
      },
    }]);
  });

  it('registers nothing when the run writes no ingress.json and no approved route takes tokens', async () => {
    const context = fixture('printf done > done.txt\n', 'workspace/materialize');
    writeFileSync(join(context.checkout, '.gitspace', 'services.json'), JSON.stringify(SIGNED_SERVICES));
    await approveActive(context.manager, context.ledger);
    await context.manager.runPhase('workspace-a', 'workspace/materialize');
    expect(context.ledger.state.runs.find((entry) => entry.phase === 'workspace/materialize')?.status).toBe('succeeded');
    expect(context.ledger.registrations).toEqual([]);
  });

  it('with a saved revision, takes the workspace URLs, the routes and their approval from its Signed callers, not services.json', async () => {
    const script = `cat > "$GITSPACE_LIFECYCLE_INGRESS" <<'EOF'
{"credentials":[{"kind":"bearer","service":"api","secret":"TOKEN"}]}
EOF
printf '%s\\n' "$GITSPACE_SERVICE_URL_API" "\${GITSPACE_SERVICE_URL_WEB_APP-unset}" "$GITSPACE_SERVICE_URL_HOOKS" > urls.txt
`;
    const context = fixture(script, 'workspace/materialize');
    writeFileSync(join(context.checkout, '.gitspace', 'services.json'), JSON.stringify(SIGNED_SERVICES));
    const revision = [
      { service: 'api', port: 'http', routes: [{ method: 'POST' as const, path: '/hooks/*' }] },
      { service: 'hooks', port: 'http', routes: [{ method: '*' as const, path: '/*' }] },
    ];
    context.ledger.revisionSignedCallers = revision;
    await approveActive(context.manager, context.ledger);
    const content = serviceIngressGroupsContent(revision) ?? '';
    expect((await context.manager.view('workspace-a')).executions.filter((execution) => execution.kind === 'ingress')).toMatchObject([{ content, approval: 'workspace' }]);
    await context.manager.runPhase('workspace-a', 'workspace/materialize');
    expect(readFileSync(join(context.checkout, 'urls.txt'), 'utf8').split('\n').slice(0, 3)).toEqual(['https://api--workspace-a--test-srv.gssh.dev', 'unset', 'https://hooks--workspace-a--test-srv.gssh.dev']);
    const run = context.ledger.state.runs.find((entry) => entry.phase === 'workspace/materialize');
    expect(context.ledger.registrations).toEqual([{ status: 'running', input: {
      projectId: 'project-a', workspaceId: 'workspace-a', runId: run?.id ?? '', ingress: content,
      registrations: [
        { hostname: 'api--workspace-a--test-srv.gssh.dev', service: 'api', port: 'http', credentials: [{ kind: 'bearer', secret: 'TOKEN', sha256: new Bun.CryptoHasher('sha256').update('private-provider-credential').digest('hex') }] },
        { hostname: 'hooks--workspace-a--test-srv.gssh.dev', service: 'hooks', port: 'http', credentials: [] },
      ],
    } }]);
  });
});
