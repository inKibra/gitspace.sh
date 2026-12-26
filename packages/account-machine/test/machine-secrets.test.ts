import { expect, test } from 'bun:test';
import { join } from 'node:path';

const program = `
import { machineSecret, machineSecretEnvironment, takeMachineSecrets } from ${JSON.stringify(join(import.meta.dir, '../src/machine-secrets.ts'))};
import { readFileSync } from 'node:fs';
const shown = () => process.platform === 'linux' ? readFileSync('/proc/self/environ', 'latin1') : Bun.spawnSync(['ps', 'eww', '-p', String(process.pid)]).stdout.toString();
const before = shown();
takeMachineSecrets();
Bun.gc(true);
const child = Bun.spawnSync(['env'], { env: process.env }).stdout.toString();
console.log(JSON.stringify({ before, after: shown(), child, key: machineSecret('GITSPACE_MACHINE_SIGNING_PRIVATE_KEY'), handed: machineSecretEnvironment(), other: process.env.OTHER }));
`;

test('a machine process keeps its key and control token out of its environment and its children’s', async () => {
  const child = Bun.spawn([process.execPath, '-e', program], {
    env: { PATH: process.env.PATH, GITSPACE_MACHINE_SIGNING_PRIVATE_KEY: 'invented-signing-key', OTHER: 'kept', GITSPACE_CONTROL_TOKEN: 'invented-control-token' }, stdout: 'pipe', stderr: 'inherit',
  });
  const seen = JSON.parse(await new Response(child.stdout).text());
  expect(seen.before).toContain('invented-signing-key');
  for (const place of [seen.after, seen.child]) {
    expect(place).not.toContain('invented');
    expect(place).toContain('OTHER=kept');
  }
  expect(seen.key).toBe('invented-signing-key');
  expect(seen.handed).toEqual({ GITSPACE_MACHINE_SIGNING_PRIVATE_KEY: 'invented-signing-key', GITSPACE_CONTROL_TOKEN: 'invented-control-token' });
  expect(seen.other).toBe('kept');
});
