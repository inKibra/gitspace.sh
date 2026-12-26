import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceGateway } from '../src/workspace-gateway.js';

const root = await mkdtemp(join(tmpdir(), 'gitspace-test-gateway-'));
/** A gateway for a test's machine; each workspace's folder is made as it is asked for. */
export const testGateway = await WorkspaceGateway.open(join(root, 'key'), async workspaceId => {
  const folder = join(root, Bun.hash(workspaceId).toString(16));
  await mkdir(folder, { recursive: true });
  return folder;
});
