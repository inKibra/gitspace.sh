#!/usr/bin/env bun
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { buildInstall } from './install/build.js';
import { readInstallConfig } from './install/config.js';
import { generateKeys } from './install/keygen.js';

/**
 * GitSpace's direct-install kit: an account on the operator's own Workers, with no GitSpace platform.
 * `bun run --cwd packages/deployment gitspace-install <command>`.
 */

const USAGE = `Usage: bun packages/deployment/src/install-cli.ts keygen --out <recovery-key-file>
       bun packages/deployment/src/install-cli.ts build --config <gitspace.install.json> --out <directory> [--root <checkout>]

keygen  Makes the account's root key. Writes its recovery key (gsr_…) to a new file only you can read, and prints the
        rootPublicKey and account id for the config. Keep the file: it bootstraps and recovers the account.
build   From a clean checkout (default: this one), builds the release of its commit and writes three wrangler projects
        (account/, sandbox/, channel/), the release's objects (release/) and install.json (commit, pin, image).`;

export async function runInstallCli(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  const { values } = parseArgs({ args: rest, options: { out: { type: 'string' }, config: { type: 'string' }, root: { type: 'string' }, help: { type: 'boolean' } }, strict: true });
  if (command === undefined || command === '--help' || values.help) {
    console.log(USAGE);
    return;
  }
  if (command === 'keygen') {
    if (!values.out) throw new Error('keygen needs --out <recovery-key-file>');
    console.log(JSON.stringify(await generateKeys(resolve(values.out)), null, 2));
    return;
  }
  if (command === 'build') {
    if (!values.config || !values.out) throw new Error('build needs --config <gitspace.install.json> and --out <directory>');
    const config = await readInstallConfig(resolve(values.config));
    const out = resolve(values.out);
    const built = await buildInstall({ root: resolve(values.root ?? resolve(import.meta.dir, '../../..')), config, out });
    console.log(JSON.stringify({ out, ...built }, null, 2));
    return;
  }
  throw new Error(`Unknown command ${command}\n${USAGE}`);
}

if (import.meta.main) await runInstallCli(process.argv.slice(2));
