import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { RuntimeToolDispatchSchema, callMayHaveHappened, type RuntimeToolDispatch, type RuntimeToolResult } from '@gitspace/protocol-runtime';
import { CommandOutcomeUnknown, type CommandStart } from './commands.js';
import type { ExecutorJournal, LocalAttachment } from './journal.js';
import { executeMachineTool, type ExecutorContent, type MachineToolOptions } from './tools.js';

/** An image a tool returned, as the result carries it. */
export type ExecutorImage = Extract<ExecutorContent[number], { type: 'image' }>;
/** `activeChanged` fires when a command starts or ends on an attachment, so its observation can be reported.
 * `announcing` settles once the cloud has answered that an attachment is ready, or that failed; undefined when nothing is
 * announced. The cloud may send a call along with that answer, which then waits for it here.
 * `storeImage` stores an image a tool returned in the dispatch's workspace and answers it named by reference: a result
 * leaves this machine without image bytes. */
export type MachineExecutorOptions = Omit<MachineToolOptions, 'call'> & { machineId: string; journal: ExecutorJournal; activeChanged?: (attachmentId: string) => void; announcing?: (attachmentId: string) => Promise<void> | undefined; storeImage?: (dispatch: RuntimeToolDispatch, image: ExecutorImage) => Promise<ExecutorImage> };
type Run = { attachmentId: string; tool: string; controller: AbortController; done: Promise<RuntimeToolResult> };

/** What a call's handler tells the journal, so a process that starts after this one ended knows how far the call got. */
export interface ExecutorCall extends CommandStart {
  /** The call's result is known; what the handler still does (a sync) is not part of it. */
  finished(content: ExecutorContent): void;
}
/** What a process does with a call an earlier one had started. `attach`: the call runs a process the supervisor keeps,
 * and has started once that process has; it is attached to, never started again (`bash` also reads a process's logs and
 * cancels it, which starts nothing). `repeat`: a lifecycle run is recorded under its id before its scripts start, so
 * asking again answers with that run. Any other call is not made again. */
const AFTER_RESTART: Record<string, 'attach' | 'repeat' | undefined> = { bash: 'attach', script: 'attach', lifecycle: 'repeat' };

/** Runs a signed dispatch on its attachment's checkout and returns the result. A command outlives the request that sent
 * it: it ends when it finishes, at its deadline, or when cancelled (a bash `cancel`, or the attachment draining). The same
 * dispatch sent again (its reply was lost with the relay connection) waits for the running command or answers with the
 * result it finished with. After a machine restart a command attaches to its process, which the supervisor kept; any
 * other call that had started is never made again, and answers that it may have happened. */
export class MachineExecutor {
  private readonly running = new Map<symbol, Run>();
  private readonly attempts = new Map<string, { fingerprint: string; tool: string; done: Promise<RuntimeToolResult> }>();
  constructor(private readonly options: MachineExecutorOptions) {}

  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== '/runtime/execute') return new Response('Not found', { status: 404 });
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const raw = await request.text();
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return new Response('Invalid JSON', { status: 400 }); }
    const parsed = RuntimeToolDispatchSchema.safeParse(value);
    if (!parsed.success) return new Response('Invalid execution dispatch', { status: 400 });
    const dispatch = parsed.data, { journal } = this.options;
    const local = journal.attachment(dispatch.attachmentId);
    if (!local) return new Response('Attachment is not enrolled', { status: 403 });
    const supplied = request.headers.get('x-gitspace-execution-signature');
    const expected = createHmac('sha256', Buffer.from(local.executionSecret, 'base64url')).update(raw).digest();
    const signature = supplied && /^[A-Za-z0-9_-]+$/u.test(supplied) ? Buffer.from(supplied, 'base64url') : Buffer.alloc(0);
    if (signature.byteLength !== expected.byteLength || !timingSafeEqual(signature, expected)) return new Response('Execution authentication failed', { status: 403 });
    // Before anything is read of the attempt, so the same dispatch sent twice still finds the one that runs.
    await this.options.announcing?.(dispatch.attachmentId);
    const fingerprint = createHash('sha256').update(raw).digest('base64url');
    // Attempt ids are unique within a workspace, so an attempt is its attachment's.
    const attemptKey = JSON.stringify([dispatch.attachmentId, dispatch.attemptId]);
    let attempt = this.attempts.get(attemptKey);
    if (attempt && attempt.fingerprint !== fingerprint) return Response.json({ error: 'Another command is running with this attempt id' }, { status: 409 });
    if (!attempt) {
      const finished = journal.executionResult(dispatch.attachmentId, dispatch.attemptId);
      if (finished) return finished.fingerprint === fingerprint ? Response.json(finished.result) : Response.json({ error: 'Another command already ran with this attempt id' }, { status: 409 });
      // Started by a process that has ended: no attempt of this one, and no result.
      const started = journal.startedExecution(dispatch.attachmentId, dispatch.attemptId);
      if (started !== null && started !== fingerprint) return Response.json({ error: 'Another command already started with this attempt id' }, { status: 409 });
      if (started === null) {
        try { this.authorize(dispatch); }
        catch (error) { return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 }); }
      }
      attempt = { fingerprint, tool: dispatch.tool, done: this.attempt(dispatch, fingerprint, started !== null).finally(() => this.attempts.delete(attemptKey)) };
      this.attempts.set(attemptKey, attempt);
    }
    return Response.json(await attempt.done);
  }

  /** Makes the call, or picks it up where an ended process left it (`resume`), and keeps its result. */
  private async attempt(dispatch: RuntimeToolDispatch, fingerprint: string, resume: boolean): Promise<RuntimeToolResult> {
    // A replay-safe read is simply run again; only results a replay must not repeat are kept.
    if (dispatch.replay !== 'unsafe') return this.execute(dispatch);
    const { attachmentId, attemptId, requestId } = dispatch, { journal } = this.options;
    const save = (result: RuntimeToolResult) => { journal.saveExecutionResult(attachmentId, attemptId, fingerprint, result); return result; };
    const after = AFTER_RESTART[dispatch.tool];
    if (resume && !after) return save(this.unknown(dispatch));
    const call: ExecutorCall = {
      resume,
      starting: () => journal.startExecution(attachmentId, attemptId, fingerprint),
      finished: content => { save({ requestId, attemptId, status: 'completed', content }); },
    };
    if (!after) call.starting();
    const result = await this.execute(dispatch, undefined, call);
    // Its process started, so whatever keeps this one from its result says nothing of what it did.
    return save(resume && result.status === 'failed' ? this.unknown(dispatch) : result);
  }

  /** The result of a call that had started when the process running it ended, or whose process left no result. */
  private unknown(dispatch: RuntimeToolDispatch): RuntimeToolResult {
    return { requestId: dispatch.requestId, attemptId: dispatch.attemptId, status: 'interrupted', content: [{ type: 'text', text: callMayHaveHappened(`GitSpace on machine ${this.options.machineId} restarted during this call`) }] };
  }

  /** Before this process stops, once it takes no new calls: waits up to `ms` for the calls the next one could not pick
   * up again. One still running then is answered there as one that may have happened. */
  async settle(ms: number): Promise<void> {
    const calls = [...this.attempts.values()].filter(attempt => AFTER_RESTART[attempt.tool] !== 'attach').map(attempt => attempt.done);
    if (calls.length) await Promise.race([Promise.allSettled(calls), Bun.sleep(ms)]);
  }

  private authorize(dispatch: RuntimeToolDispatch): LocalAttachment {
    const local = this.options.journal.attachment(dispatch.attachmentId);
    if (!local || dispatch.machineId !== this.options.machineId || local.attachment.machineId !== dispatch.machineId || local.attachment.workspaceId !== dispatch.workspaceId || local.attachment.projectId !== dispatch.projectId || local.attachment.generation !== dispatch.generation) throw new Error('Execution attachment is stale or unauthorized');
    // Setup runs are what make a checkout ready, so they run while it is attaching too.
    const setup = dispatch.tool === 'lifecycle' && local.attachment.state === 'attaching';
    if (!setup && (local.attachment.state !== 'ready' || !local.prerequisitesComplete)) throw new Error('Attachment is not ready');
    return local;
  }

  /** Tools of the commands running on an attachment. */
  active(attachmentId: string): string[] {
    return [...this.running.values()].filter(run => run.attachmentId === attachmentId).map(run => run.tool);
  }

  /** Cancels every command running on an attachment and waits for them to stop. */
  async drain(local: LocalAttachment): Promise<void> {
    const runs = [...this.running.values()].filter(run => run.attachmentId === local.attachment.attachmentId);
    for (const run of runs) run.controller.abort();
    await Promise.allSettled(runs.map(run => run.done));
  }

  /** Runs the dispatch; `signal` cancels it. Failures are results, never thrown. */
  async execute(dispatch: RuntimeToolDispatch, signal?: AbortSignal, call?: ExecutorCall): Promise<RuntimeToolResult> {
    const identity = { requestId: dispatch.requestId, attemptId: dispatch.attemptId };
    let local: LocalAttachment;
    try { local = this.authorize(dispatch); }
    catch (error) { return { ...identity, status: 'failed', content: [], error: { code: 'rejected', message: error instanceof Error ? error.message : String(error) } }; }
    const remaining = Date.parse(dispatch.deadlineAt) - Date.now();
    if (remaining <= 0) return { ...identity, status: 'failed', content: [], error: { code: 'deadline', message: 'Execution deadline expired' } };
    const controller = new AbortController();
    const aborted = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.min(remaining, 2_147_483_647)), ...(signal ? [signal] : [])]);
    const storeImage = this.options.storeImage;
    const done = executeMachineTool(dispatch, local, aborted, call ? { ...this.options, call } : this.options).then(content => storeImage
      ? Promise.all(content.map(item => item.type === 'image' ? storeImage(dispatch, item) : item))
      : content).then(
      (content): RuntimeToolResult => ({ ...identity, status: 'completed', content }),
      (error: unknown): RuntimeToolResult => {
        if (error instanceof CommandOutcomeUnknown) return this.unknown(dispatch);
        const message = error instanceof Error ? error.message : String(error);
        return aborted.aborted ? { ...identity, status: 'interrupted', content: [{ type: 'text', text: message }] } : { ...identity, status: 'failed', content: [], error: { code: 'execution', message } };
      });
    const key = Symbol(dispatch.attemptId);
    this.running.set(key, { attachmentId: local.attachment.attachmentId, tool: dispatch.tool, controller, done });
    this.options.activeChanged?.(local.attachment.attachmentId);
    try { return await done; } finally {
      this.running.delete(key);
      this.options.activeChanged?.(local.attachment.attachmentId);
    }
  }
}
