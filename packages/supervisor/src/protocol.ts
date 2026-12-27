import { z } from 'zod';

export const DAEMON_BROKER_WORKER_ARG = '--gitspace-supervisor';
export const TERMINAL_OUTPUT_WORKER_ARG = '--gitspace-terminal-output';
/** A process's pass to ask its person to sign in, in its environment, and in a broker's the socket where the machine
 * that started it takes such asks (`printed-links.ts`). */
export const SIGN_IN_ENV = 'GITSPACE_SIGN_IN';
export const SIGN_IN_SOCKET_ENV = 'GITSPACE_SIGN_IN_SOCKET';
/** A broker's shutdown still running after this (a process whose output never closes) ends the broker anyway: the
 * records stay on disk and the next broker recovers them. */
export const SHUTDOWN_DEADLINE_MS = 30_000;
/** `ENVIRONMENT_UNAVAILABLE`: a `restart` without `env` of a process whose start environment the supervisor no longer
 * holds (it was recovered after a supervisor restart); it was refused before anything stopped. */
export const SupervisorErrorCodeSchema = z.enum(['DETACHED_REQUIRES_PERSISTENCE', 'ENVIRONMENT_UNAVAILABLE', 'SUPERVISOR_FAILURE']);
export class SupervisorRequestError extends Error {
  constructor(readonly code: z.infer<typeof SupervisorErrorCodeSchema>, message: string) {
    super(message);
    this.name = 'SupervisorRequestError';
  }
}
/** A describe or stop of an execution whose name now runs another instance or restart, and whose exit record is gone
 * (kept 24 hours, and only on disk for persisted processes). The supervisor runs one execution per name and replaces
 * only a finished one, so the requested execution is certainly not running. */
export const PROCESS_INSTANCE_REPLACED = 'Process instance no longer matches the requested execution';
/** An address on this computer that a program listens at. */
export const LoopbackAddressSchema = z.object({ host: z.enum(['127.0.0.1', 'localhost', '[::1]']), port: z.number().int().min(1).max(65535) });
export type LoopbackAddress = z.infer<typeof LoopbackAddressSchema>;
export const DaemonStateSchema = z.enum(['starting', 'running', 'ready', 'restarting', 'stopping', 'exited', 'failed']);
export type DaemonState = z.infer<typeof DaemonStateSchema>;
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/);
const timeout = z.number().int().positive().max(2_147_483_647);
export const DaemonSpecSchema = z.object({
  name, application: z.string().min(1), args: z.array(z.string()), envNames: z.array(z.string()), cwd: z.string().min(1),
  inheritEnv: z.boolean().optional(),
  /** The caller's record that it can build this start's whole `env` again, so it may bring it to a `restart` (`env`).
   * The supervisor keeps no environment value across its own restart. */
  rebuildableEnv: z.boolean().optional(),
  visibility: z.enum(['public', 'private']).optional(),
  pty: z.boolean(), restart: z.enum(['no', 'on-failure', 'always']), persist: z.boolean(), detached: z.boolean(),
  ready: z.object({ log: z.string().optional(), port: z.number().int().min(1).max(65535).optional(), host: z.string().optional(), timeoutMs: timeout.optional() }).optional(),
  /** The process's whole output, to `maxBytes` UTF-8 bytes, is written to `path` as it arrives (each launch starts it
   * empty); output past that is dropped. The caller owns the file. Not for detached processes. */
  keepOutput: z.object({ path: z.string().min(1), maxBytes: z.number().int().positive() }).optional(),
});
export type DaemonSpec = z.infer<typeof DaemonSpecSchema>;
/** Environment values exist only in a caller's transient start request. */
export const DaemonStartSpecSchema = DaemonSpecSchema.omit({ envNames: true }).extend({ env: z.record(z.string(), z.string()) });
export type DaemonStartSpec = z.infer<typeof DaemonStartSpecSchema>;
export const ProcessIdentitySchema = z.object({ pid: z.number().int().positive(), boot: z.string(), started: z.string() });
export type ProcessIdentity = z.infer<typeof ProcessIdentitySchema>;
export const DaemonSnapshotSchema = z.object({
  id: z.string(), name, state: DaemonStateSchema, owner: z.string().optional(), createdAt: z.string(),
  /** When the process last became `exited` or `failed`; cleared when it starts again. */
  finishedAt: z.string().optional(),
  pid: z.number().int().positive().nullable(), exitCode: z.number().int().nullable(),
  failure: z.string().optional(), restartCount: z.number().int().nonnegative(),
  nextRestartCount: z.number().int().nonnegative().optional(),
  readiness: z.object({ timedOut: z.boolean(), matched: z.string().optional() }).optional(),
  /** For a process started with `keepOutput`, set when it exits: the bytes its file holds and the bytes it dropped. */
  keptOutput: z.object({ bytes: z.number().int().nonnegative(), droppedBytes: z.number().int().nonnegative() }).optional(),
});
export type DaemonSnapshot = z.infer<typeof DaemonSnapshotSchema>;
export const DaemonRequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('start'), spec: DaemonStartSpecSchema, owner: z.string().optional() }),
  z.object({ op: z.literal('list') }),
  z.object({ op: z.literal('describe'), name, instanceId: z.string().uuid().optional(), restartCount: z.number().int().nonnegative().optional() }),
  z.object({ op: z.literal('stop'), name, instanceId: z.string().uuid().optional(), restartCount: z.number().int().nonnegative().optional(), timeoutMs: timeout.optional() }),
  /** `env`: the environment the process launches with from now on, built again by a caller that started it with
   * `rebuildableEnv`. Without it a restart launches with the environment the supervisor holds, and is refused
   * (`ENVIRONMENT_UNAVAILABLE`) when a supervisor restart has lost it. */
  z.object({ op: z.literal('restart'), name, timeoutMs: timeout.optional(), env: z.record(z.string(), z.string()).optional() }),
  z.object({ op: z.literal('send'), name, data: z.string().optional(), text: z.string().optional(), enter: z.boolean().optional(), keys: z.array(z.enum(['ENTER', 'TAB', 'ESCAPE', 'CTRL_C', 'CTRL_D', 'UP', 'DOWN', 'LEFT', 'RIGHT'])).optional(), signal: z.enum(['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGKILL']).optional(), cols: z.number().int().positive().optional(), rows: z.number().int().positive().optional() }),
  z.object({ op: z.literal('wait'), name, for: z.enum(['ready', 'exit']).optional(), pattern: z.string().optional(), timeoutMs: timeout.optional() }),
  z.object({ op: z.literal('logs'), name, lines: z.number().int().positive().max(10000).optional(), head: z.boolean().optional(), grep: z.string().optional(), follow: z.boolean().optional(), cursor: z.number().int().nonnegative().optional(), renderTerminalRows: z.boolean().optional(), timeoutMs: timeout.optional() }),
  /** Long-poll until the inventory revision differs from `revision` (absent: answer at once) or the named process's output cursor differs from `cursor`. */
  z.object({ op: z.literal('watch'), revision: z.number().int().nonnegative().optional(), name: name.optional(), cursor: z.number().int().nonnegative().optional(), timeoutMs: timeout.optional() }),
  /** Whether one of this broker's programs listens on this computer's own address (`loopback.ts`); with `path`, that
   * program is sent one `GET` of it, or a `POST` of `form` (URL-encoded) to it. */
  LoopbackAddressSchema.extend({ op: z.literal('loopback'), path: z.string().regex(/^\/[\x21-\x7e]*$/u).max(8192).optional(), form: z.string().max(16_384).optional() }),
  z.object({ op: z.literal('shutdown') }),
]);
export type DaemonRequest = z.infer<typeof DaemonRequestSchema>;
export const DaemonResponseSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('start'), daemon: DaemonSnapshotSchema }),
  z.object({ op: z.literal('list'), daemons: z.array(DaemonSnapshotSchema) }),
  z.object({ op: z.literal('describe'), daemon: DaemonSnapshotSchema, spec: DaemonSpecSchema }),
  z.object({ op: z.literal('stop'), daemon: DaemonSnapshotSchema }),
  z.object({ op: z.literal('restart'), daemon: DaemonSnapshotSchema }),
  z.object({ op: z.literal('send'), daemon: DaemonSnapshotSchema }),
  z.object({ op: z.literal('wait'), daemon: DaemonSnapshotSchema, timedOut: z.boolean(), matched: z.string().optional() }),
  z.object({ op: z.literal('logs'), state: DaemonStateSchema, text: z.string(), terminalText: z.string().optional(), cursor: z.number().int().nonnegative(), resync: z.enum(['cursor-expired', 'cursor-ahead']).optional() }),
  /** `revision` changes on every process start and state transition; `cursor` is the named process's output cursor, null when it is unknown. */
  z.object({ op: z.literal('watch'), revision: z.number().int().nonnegative(), cursor: z.number().int().nonnegative().nullable() }),
  /** `listening`: one of this broker's programs would take it (asked without `path`); `nobody` listens; `elsewhere`: a
   * program that isn't this broker's could take it, so nothing was sent; `taken`: sent and answered with `status`;
   * `silent`: sent, without an answer. */
  z.object({ op: z.literal('loopback'), outcome: z.enum(['listening', 'nobody', 'elsewhere', 'taken', 'silent']), status: z.number().int().nullable() }),
  z.object({ op: z.literal('shutdown') }),
]);
export type DaemonResponse = z.infer<typeof DaemonResponseSchema>;
export const BrokerReplySchema = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), value: DaemonResponseSchema }), z.object({ ok: z.literal(false), code: SupervisorErrorCodeSchema, error: z.string() })]);
export const StoredDaemonSchema = z.object({ daemon: DaemonSnapshotSchema, spec: DaemonSpecSchema, identity: ProcessIdentitySchema.nullable(), claimBoot: z.string().min(1).nullable().optional(), cursor: z.number().int().nonnegative(), base: z.number().int().nonnegative() });
