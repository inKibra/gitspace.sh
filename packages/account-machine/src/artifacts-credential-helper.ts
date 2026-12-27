import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { LocalAttachment } from '@gitspace/runtime-machine';
import type { CloudRuntimeClient } from './cloud-runtime-client.js';
import type { WorkspaceGateway } from './workspace-gateway.js';

const leaseSchema = z.object({ remote: z.url(), plaintext: z.string().min(1), expiresAt: z.iso.datetime() });
/** A lease is renewed this long before it expires, so no git operation starts with a token about to lapse. */
const LEASE_RENEWAL_MS = 60_000;
/** Checkouts only ever read from Artifacts. */
const SCOPE = 'read';

// From its own folder: `curl` takes no socket path over 107 characters, and a home folder can be long.
const SCRIPT = '#!/bin/sh\ncase "$1" in get) method=GET ;; erase) method=DELETE ;; *) exit 0 ;; esac\nwhile IFS= read -r line; do [ -n "$line" ] || break; done\ncd "${0%/*}" || exit 1\ntoken=$(curl --fail --silent --show-error --request "$method" --header @authorization --unix-socket gateway.sock "http://localhost/artifacts/$GITSPACE_ARTIFACTS_GRANT") || exit 1\n[ "$method" = GET ] || exit 0\nprintf "username=x\\npassword=%s\\n\\n" "$token"\n';

/** Artifacts credentials on each workspace's gateway, for its own repositories alone. A cloud lease is reused, in
 * memory, until a minute before it expires (each lease wakes the workspace in the cloud); git's `erase`, sent when the
 * remote refuses it, drops it so the next authentication mints a fresh one. */
export function createArtifactsCredentialHelper(gateway: WorkspaceGateway, cloud: CloudRuntimeClient) {
  const grants = new Map<string, { local: LocalAttachment; remote: string; repository?: string }>();
  const leases = new Map<string, z.infer<typeof leaseSchema>>();
  gateway.serve('artifacts', async ({ workspaceId, path: id, request, response }) => {
    const named = grants.get(id);
    const grant = named?.local.attachment.workspaceId === workspaceId ? named : undefined;
    const key = `${id}:${SCOPE}`;
    if (request.method === 'DELETE' && grant) { leases.delete(key); response.writeHead(204).end(); return; }
    if (request.method !== 'GET' || !grant) { response.writeHead(403).end(); return; }
    let lease = leases.get(key);
    if (!lease || lease.remote !== grant.remote || Date.parse(lease.expiresAt) <= Date.now() + LEASE_RENEWAL_MS) {
      const attachment = grant.local.attachment;
      lease = await cloud.call('runtime.repository.credentials', {
        projectId: attachment.projectId, workspaceId: attachment.workspaceId, machineId: attachment.machineId,
        attachmentId: attachment.attachmentId, generation: attachment.generation, scope: SCOPE,
        ...(grant.repository === undefined ? {} : { repository: grant.repository }),
      }, leaseSchema);
      if (lease.remote !== grant.remote || Date.parse(lease.expiresAt) <= Date.now() + LEASE_RENEWAL_MS || /[\r\n]/u.test(lease.plaintext)) throw new Error('Invalid repository lease');
      leases.set(key, lease);
    }
    response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end(lease.plaintext.split('?')[0]);
  });
  return {
    /** `repository`: the Artifacts repository of a workspace repository after the first (`artifactsRepositoryOf`);
     * absent for the first, which the lease names by its workspace. */
    async environment(local: LocalAttachment, remote: string, repository?: string): Promise<Record<string, string>> {
      const helper = join(await gateway.directory(local.attachment.workspaceId), 'git-credential-artifacts');
      await writeFile(helper, SCRIPT, { mode: 0o700 });
      await chmod(helper, 0o700);
      const id = Buffer.from([local.attachment.attachmentId, local.attachment.generation, ...(repository === undefined ? [] : [repository])].join(':')).toString('base64url');
      grants.set(id, { local, remote, repository });
      return {
        GITSPACE_ARTIFACTS_GRANT: id,
        GIT_CONFIG_COUNT: '4', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
        GIT_CONFIG_KEY_1: `credential.${remote}.helper`, GIT_CONFIG_VALUE_1: `!"${helper.replaceAll('"', '\\"')}"`,
        GIT_CONFIG_KEY_2: 'credential.useHttpPath', GIT_CONFIG_VALUE_2: 'true',
        GIT_CONFIG_KEY_3: 'http.followRedirects', GIT_CONFIG_VALUE_3: 'false', GIT_TERMINAL_PROMPT: '0',
      };
    },
    close(): void { grants.clear(); leases.clear(); },
  };
}
