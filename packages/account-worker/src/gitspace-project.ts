import { gitSpaceSourceProvenanceSchema, type CloudProjectSummary, type GitSpaceSourceProvenance } from '@gitspace/protocol';
import { accountObject } from './account-objects.js';
import { releaseFile } from './channel.js';

/** Cloud-only account invariant. The index reserves identity synchronously before any cross-DO writes. */
export async function ensureAccountGitSpaceProject(
  env: Env,
  userId: string,
  fallback: { sourceBranch?: string; sourceCommit?: string } = {},
): Promise<CloudProjectSummary> {
  const index = accountObject(env.USER_PROJECTS, userId);
  const existing = (await index.list()).find((project) => project.role === 'gitspace-source');
  const ensure = async (reserved: CloudProjectSummary): Promise<CloudProjectSummary> => {
    const project = await accountObject(env.PROJECT_AUTHORITY, `${userId}:${reserved.id}`).ensureGitSpaceProject(reserved);
    await index.putWorkspaceLocation(project.id, project.id);
    // Its release automation, once: GitSpace's releases reach its project agent (docs/TENANT-RELEASES-DESIGN.md §5).
    await accountObject(env.PROJECT_AUTOMATIONS, `${userId}:${project.id}`).addGitSpaceReleases({ projectId: project.id });
    return index.put(project);
  };
  if (existing && existing.lifecycle !== 'cloud-only') return ensure(existing);
  const [frontend, account] = await Promise.all([
    accountObject(env.TENANT_RELEASES, userId).frontend(),
    accountObject(env.ACCOUNT_STATE, 'account').get(userId),
  ]);
  const release = frontend?.sha ?? account?.tenantRelease ?? null;
  let source: GitSpaceSourceProvenance = gitSpaceSourceProvenanceSchema.parse({
    release,
    branch: fallback.sourceBranch?.trim() || null,
    commit: release && /^[a-f0-9]{40,64}$/iu.test(release) ? release : fallback.sourceCommit?.trim() || null,
  });
  // Channel assets carry the same metadata injected into the served frontend. Do not
  // apply channel metadata to a tenant-selected frontend built from another release.
  if (!frontend && env.ASSETS) {
    const response = await env.ASSETS.fetch(new Request('https://gitspace.invalid/__account/gitspace-source.json'));
    if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
      const metadata = gitSpaceSourceProvenanceSchema.parse(await response.json());
      source = { ...metadata, release: metadata.release ?? release };
    }
  }
  if (frontend) {
    const file = await releaseFile(env, userId, `${frontend.keyPrefix}/gitspace-source.json`, 'GET');
    if (file?.body) {
      const metadata = gitSpaceSourceProvenanceSchema.parse(await new Response(file.body).json());
      source = { ...metadata, release: frontend.sha, commit: /^[a-f0-9]{40,64}$/iu.test(frontend.sha) ? frontend.sha : metadata.commit };
    } else {
      const status = await accountObject(env.TENANT_RELEASES, userId).status(userId, { sha: null, version: null, startupTimeMs: null });
      const record = status.releases.find((candidate) => candidate.sha === frontend.sha);
      const origin = record?.source ?? null;
      if (origin?.kind === 'canonical') source = { ...source, branch: origin.branch ?? source.branch, commit: origin.commit };
      if (origin?.kind === 'workspace') {
        const projectId = await index.locateWorkspace(origin.workspaceId, { principalId: userId, accountRole: 'owner' });
        if (projectId) {
          const workspaces = await accountObject(env.PROJECT_AUTHORITY, `${userId}:${projectId}`).listWorkspaces();
          source.branch = workspaces.find((workspace) => workspace.id === origin.workspaceId)?.branch ?? source.branch;
        }
      }
    }
  }
  return ensure(await index.ensureGitSpaceProject(source));
}
