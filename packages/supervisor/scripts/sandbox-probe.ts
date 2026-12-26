#!/usr/bin/env bun
// One file a cloud machine can run to say which command sandbox it can apply and that it holds:
//   bun build --target=bun --outfile sandbox-probe.js packages/supervisor/scripts/sandbox-probe.ts
//   bun sandbox-probe.js
// It works in a folder of its own, starts no GitSpace service and leaves nothing behind.
import { checkCommandSandbox, describeSandboxCheck } from '../src/sandbox-check.js';

const { text, held } = describeSandboxCheck(await checkCommandSandbox({ programs: null }));
console.log(text);
process.exit(held ? 0 : 1);
