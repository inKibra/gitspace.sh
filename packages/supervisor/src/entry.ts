import { startDaemonBrokerFromEnvironment } from './broker.js';
import { startTerminalOutputWorker } from './terminal-output.js';
import { DAEMON_BROKER_WORKER_ARG, SANDBOX_CHECK_WORKER_ARG, TERMINAL_OUTPUT_WORKER_ARG } from './protocol.js';
import { runSandboxCheckWorker } from './sandbox-check.js';
if (process.argv[2] === DAEMON_BROKER_WORKER_ARG) {
  await startDaemonBrokerFromEnvironment();
} else if (process.argv[2] === TERMINAL_OUTPUT_WORKER_ARG) {
  startTerminalOutputWorker();
} else if (process.argv[2] === SANDBOX_CHECK_WORKER_ARG) {
  await runSandboxCheckWorker();
} else throw new Error('Unknown GitSpace supervisor worker selector');
