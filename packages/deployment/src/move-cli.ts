#!/usr/bin/env bun
import { readFile, stat, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { ed25519 } from '@noble/curves/ed25519.js';
import { defaultReleaseSchema } from '@gitspace/protocol/default-release';
import { platformDeployRequestSchema } from '@gitspace/protocol/deployment';
import { GitCarrier } from './move/git.js';
import { Install } from './move/install.js';
import { Mover } from './move/mover.js';

/**
 * Moves a GitSpace account from one install to another: `bun run --cwd packages/deployment account-move <command>`.
 * Both installs are deployed with the public half of an operator key made for this one move (`ACCOUNT_MOVE_KEY`); this
 * command holds the private half. What it reads goes from one install to the other through memory.
 */

const USAGE = `Usage: account-move key --out <new file>
       account-move source-deploy --key <file> --manifest <release manifest.json> --account <account id>
       account-move <plan|rehearse|move|check|return> --from <address> --to <address> --key <file>

key            Makes the operator key of one move: its private half into a new file only you can read, its public half
               printed, which both installs are deployed with as ACCOUNT_MOVE_KEY.
source-deploy  Prints the platform's deploy request that runs a published release on a hosted account with that key added.
plan           What there is, how much, and what stands in the way. Writes nothing.
rehearse       Copies the account to the new address to look at it. The account works on. --again copies all of it anew.
move           Copies files and repositories, then stops the account and brings the rest. Run it again to go on, and once
               more when the new address is awake. --stop-running stops what still runs; --leave-unsaved goes on although
               files are only on a computer.
check          Compares both addresses: every row, file, ref and commit.
return         Has the account work again where it was, while the new address is still asleep.`;

async function operatorKey(path: string): Promise<Uint8Array> {
  const { mode } = await stat(path);
  if ((mode & 0o077) !== 0) throw new Error(`${path} can be read by others: chmod 600 it, or make a new key`);
  const key = new Uint8Array(Buffer.from((await readFile(path, 'utf8')).trim(), 'base64url'));
  if (key.byteLength !== 32) throw new Error(`${path} holds no operator key`);
  return key;
}
const publicHalf = (key: Uint8Array) => Buffer.from(ed25519.getPublicKey(key)).toString('base64');

export async function runMoveCli(args: string[], say: (line: string) => void = line => console.log(line)): Promise<void> {
  const [command, ...rest] = args;
  const { values } = parseArgs({ args: rest, strict: true, options: {
    out: { type: 'string' }, key: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, manifest: { type: 'string' }, account: { type: 'string' },
    again: { type: 'boolean', default: false }, 'stop-running': { type: 'boolean', default: false }, 'leave-unsaved': { type: 'boolean', default: false }, help: { type: 'boolean' },
  } });
  if (command === undefined || command === '--help' || values.help) return say(USAGE);
  if (command === 'key') {
    if (!values.out) throw new Error('key needs --out <new file>');
    const key = ed25519.utils.randomSecretKey();
    await writeFile(values.out, `${Buffer.from(key).toString('base64url')}\n`, { mode: 0o600, flag: 'wx' });
    return say(`ACCOUNT_MOVE_KEY=${publicHalf(key)}`);
  }
  if (!values.key) throw new Error(`${command} needs --key <file>`);
  const key = await operatorKey(values.key);
  if (command === 'source-deploy') {
    if (!values.manifest || !values.account) throw new Error('source-deploy needs --manifest <release manifest.json> and --account <account id>');
    return say(JSON.stringify(sourceDeploy(JSON.parse(await readFile(values.manifest, 'utf8')), values.account, publicHalf(key)), null, 2));
  }
  if (!values.from || !values.to) throw new Error(`${command} needs --from <address> and --to <address>\n${USAGE}`);
  const git = await GitCarrier.open(say);
  const mover = new Mover({ from: new Install({ url: values.from, operatorKey: key }), to: new Install({ url: values.to, operatorKey: key }), git, say });
  try {
    switch (command) {
      case 'plan': return await mover.plan();
      case 'rehearse': return await mover.rehearse({ again: values.again });
      case 'move': return await mover.move({ stopRunning: values['stop-running'], leaveUnsaved: values['leave-unsaved'] });
      case 'check': if (!await mover.check()) process.exitCode = 1; return;
      case 'return': return await mover.return();
      default: throw new Error(`Unknown command ${command}\n${USAGE}`);
    }
  } finally {
    await git.close();
    key.fill(0);
  }
}

/** The body of the platform's operator deploy (`POST /__platform/operator/tenants/<handle>/deploy`) that runs a published
 * release unchanged, with the operator key's public half as one more variable. */
export function sourceDeploy(manifest: unknown, accountId: string, moveKey: string) {
  const { commit, worker } = defaultReleaseSchema.parse(manifest);
  if (!('manifest' in worker)) throw new Error('This release predates module releases');
  const request = platformDeployRequestSchema.parse({
    sha: commit, manifestKey: `users/${accountId}/channel/${worker.manifest.key}`, manifestHash: `sha256:${worker.manifest.sha256}`,
    metadata: { ...worker.metadata, resources: [...worker.metadata.resources.filter(({ name }) => name !== 'ACCOUNT_MOVE_KEY'), { name: 'ACCOUNT_MOVE_KEY', source: 'literal', value: moveKey }] },
  });
  return { accountId, ...request };
}

if (import.meta.main) await runMoveCli(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
