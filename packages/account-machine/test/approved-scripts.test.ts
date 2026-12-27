// Approvals map V5 and V6 on the machine: a `script` dispatch runs only the approved body, in the session's working
// directory, from a run directory outside the working copy, with its typed inputs and its run's secrets in that one
// process; it asks a person only the prompts its version declares, and an answer reaches only the asking command.
import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scriptContentHash } from '@gitspace/protocol/approved-scripts';
import { scriptFileHash } from '@gitspace/protocol/script-files';
import { RuntimeAttachmentSchema, RuntimeToolDispatchSchema, type RuntimeScriptInput } from '@gitspace/protocol-runtime';
import { daemonClientForProject } from '@gitspace/supervisor';
import { ScriptInputInbox, scriptPromptInput, serveScriptInput, SCRIPT_SHIM_REFUSAL, type ScriptPromptEvent } from '../src/approved-scripts.js';
import { machineOperationalTools, type CommandSignIns } from '../src/runtime-operations.js';
import { CommitHooks } from '../src/commit-attribution.js';

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(['git', ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}
const unexpected = (): never => { throw new Error('Unexpected dependency access'); };

/** What the fake account answers a step a run asks: an answer for the step (`{ value }` or `{ declined }`), or null to
 * leave it unanswered. */
type Answering = (event: ScriptPromptEvent) => RuntimeScriptInput['answer'] | null;

/** A checkout with a `sub` folder, the machine's operations whose script secrets answer `secrets` and record each pull,
 * whose prompts are told to the fake account (`runtime.script.prompt`'s input in `sent`; `reported`, tokens left out)
 * and answered by `answering` through `/runtime/script-input` as the relay carries it (each push's status in `pushes`),
 * and `send(tool, attemptId, args)` dispatching one operation to it. A step waits `ttlMs` for its answer. With
 * `refusal`, the account refuses every ask with it; `signIns`: how sign-ins get their own cards. */
async function machine(secrets: Record<string, string>, answering: Answering = () => null, ttlMs = 30_000, refusal: string | null = null, signIns?: CommandSignIns) {
  const root = mkdtempSync(join(tmpdir(), 'approved-script-'));
  const repo = join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', repo);
  mkdirSync(join(repo, 'sub'));
  const pulled: string[] = [];
  const reported: object[] = [];
  const sent: object[] = [];
  const unlocked: object[] = [];
  let unlockRefused: string | null = null;
  const pushes: number[] = [];
  const inbox = new ScriptInputInbox();
  const push = async (body: object) => {
    const response = await serveScriptInput(new Request('http://machine/runtime/script-input', { method: 'POST', body: JSON.stringify(body) }), inbox);
    pushes.push(response.status);
  };
  // Its commands' turns have a principal, so their environments name the hooks.
  const hooks = await CommitHooks.install(join(root, 'commit-hooks'));
  const operations = machineOperationalTools({
    get environments() { return unexpected(); }, get services() { return unexpected(); }, get reportProcessExit() { return unexpected(); }, get authority() { return unexpected(); }, environmentRevision: async () => null, get mcp() { return unexpected(); },
    get gitRemote() { return unexpected(); }, get originEnvironment() { return unexpected(); }, get github() { return unexpected(); }, get shells() { return unexpected(); }, commitHooks: hooks, signIns,
    // The account's answer for the run's attempt.
    async scriptSecrets(attachment, attemptId) { pulled.push(`${attachment.attachmentId}:${attachment.generation}:${attemptId}`); return secrets; },
    // The account keeps a login; `redacted`: its values are blacked out here by the time it does.
    async scriptUnlock(_attachment, attemptId, login) {
      if (unlockRefused !== null) throw new Error(unlockRefused);
      const printed = await operations.bash?.(RuntimeToolDispatchSchema.parse({ version: 1, projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'cache', generation: 1, conversationId: 'conversation', conversationKind: 'main', taskId: 't', requestId: `${attemptId}-check`, attemptId: `${attemptId}-check`, tool: 'bash', args: { command: `echo ${Object.values(login.values).join(' ')}` }, deadlineAt: new Date(Date.now() + 30_000).toISOString(), replay: 'unsafe' }), local, new AbortController().signal);
      const shown = printed?.map((part) => part.type === 'text' ? part.text : '').join('') ?? '';
      unlocked.push({ attemptId, ...login, redacted: !Object.values(login.values).some((value) => shown.includes(value)) });
      return { person: 'Maya', expiresAt: login.expiresAt };
    },
    scriptPrompts: {
      inbox, ttlMs,
      async report(attachment, attemptId, event) {
        sent.push(scriptPromptInput(attachment, attemptId, event));
        if (event.event !== 'ask') { reported.push(event); return; }
        if (refusal !== null) throw new Error(refusal);
        const { token, ...shown } = event;
        reported.push(shown);
        const answer = answering(event);
        if (answer === null) return;
        // A body with another token is dropped; the account's, carrying the step's token, reaches the step (which waits
        // from before it was reported).
        void push({ runId: 'run-1', step: event.step, token: 'x'.repeat(43), answer }).then(() => push({ runId: 'run-1', step: event.step, token, answer }));
      },
    },
  });
  const attachment = RuntimeAttachmentSchema.parse({ projectId: 'project', workspaceId: 'workspace', attachmentId: 'cache', machineId: 'machine', generation: 1, checkout: { kind: 'shared', branch: 'main' }, state: 'ready', capabilities: [], updatedAt: new Date().toISOString() });
  const local = { attachment, rootPath: repo, executionSecret: 'secret', prerequisitesComplete: true };
  const send = async (tool: 'script' | 'bash', attemptId: string, args: object): Promise<string> => {
    const dispatch = RuntimeToolDispatchSchema.parse({
      version: 1, projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'cache', generation: 1, conversationId: 'conversation', conversationKind: 'main',
      taskId: 't', requestId: attemptId, attemptId, principal: { principalId: 'p-rina', git: null }, tool, args, deadlineAt: new Date(Date.now() + 30_000).toISOString(), replay: 'unsafe',
    });
    const operation = operations[tool];
    if (!operation) throw new Error(`No ${tool} operation`);
    const [result] = await operation(dispatch, local, new AbortController().signal);
    return result?.type === 'text' ? result.text : '';
  };
  const close = async () => {
    await (await daemonClientForProject(repo)).request({ op: 'shutdown' }).catch(() => undefined);
    chmodSync(hooks.directory, 0o755);
    rmSync(root, { recursive: true, force: true });
  };
  return { repo, pulled, reported, sent, pushes, unlocked, refuseUnlock: (why: string) => { unlockRefused = why; }, send, close };
}

const run = async (body: string, inputs: Record<string, string> = {}, contentHash?: string, prompts?: ReadonlyArray<{ name: string; kind: string }>) => ({
  runId: 'run-1', scriptId: 'script-1', name: 'seed-staging-db', n: 2, contentHash: contentHash ?? await scriptContentHash(body), body, inputs, cwd: 'sub', ...(prompts === undefined ? {} : { prompts }),
});

const AWS = { name: 'AWS', variables: ['AWS_ACCESS_KEY_ID', 'AWS_SESSION_TOKEN'], until: 'AWS_CREDENTIAL_EXPIRATION' };
test('a long-term key and the code from a phone become a login, as the setup skill writes it; the key and the code reach nothing else', async () => {
  const m = await machine({ AWS_KEY_ID: 'made-up-key-id', AWS_KEY_SECRET: 'made-up-key-secret' }, () => ({ value: '123456' }));
  try {
    // `aws` stands for the AWS CLI: it answers only that key with that code.
    const body = `aws() { [ "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY:$6" = 'made-up-key-id:made-up-key-secret:123456' ] && printf 'made-up-session-id\\tmade/up+secret=\\tmade-up/token==\\t2099-01-01T00:00:00+00:00\\n'; }
export AWS_ACCESS_KEY_ID="$AWS_KEY_ID" AWS_SECRET_ACCESS_KEY="$AWS_KEY_SECRET"
aws sts get-session-token --serial-number made-up-device --token-code "$(gitspace prompt AWS_CODE)" --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken,Expiration]' --output text | awk -F'\\t' '{print "AWS_ACCESS_KEY_ID="$1"\\nAWS_SECRET_ACCESS_KEY="$2"\\nAWS_SESSION_TOKEN="$3"\\nAWS_CREDENTIAL_EXPIRATION="$4}' | gitspace unlock AWS`;
    const output = await m.send('script', 'attempt-aws', { ...await run(body, {}, undefined, [{ name: 'AWS_CODE', kind: 'code' }]), unlocks: [{ ...AWS, variables: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'] }] });
    expect(output).toMatch(/^Ran .*\nExit code: 0\nAWS is unlocked for Maya until \S+ \S+\s*$/u);
    expect(m.unlocked).toMatchObject([{ values: { AWS_ACCESS_KEY_ID: 'made-up-session-id', AWS_SECRET_ACCESS_KEY: 'made/up+secret=', AWS_SESSION_TOKEN: 'made-up/token==' }, expiresAt: '2099-01-01T00:00:00.000Z', redacted: true }]);
  } finally { await m.close(); }
}, 30_000);

test('a login piped into gitspace unlock goes to the account with its declared variables only, is redacted before that, and no value reaches the run’s output; what is not declared, missing or without an end is refused by name', async () => {
  const token = `token-${randomUUID()}`, key = `key-${randomUUID()}`, ends = new Date(Date.now() + 3_600_000).toISOString();
  const m = await machine({});
  try {
    const script = async (body: string) => ({ ...await run(body), unlocks: [AWS] });
    const lines = `printf '%s\\n' "export AWS_ACCESS_KEY_ID=${key}" 'AWS_SESSION_TOKEN="${token}"' 'AWS_REGION=eu-west-1' 'AWS_CREDENTIAL_EXPIRATION=${ends}'`;
    const output = await m.send('script', 'attempt-unlock', await script(`${lines} | gitspace unlock AWS\necho "again ${token} ${key}"`));
    expect(m.unlocked).toEqual([{ attemptId: 'attempt-unlock', name: 'AWS', values: { AWS_ACCESS_KEY_ID: key, AWS_SESSION_TOKEN: token }, expiresAt: ends, redacted: true }]);
    expect(output).toMatch(/AWS is unlocked for Maya until \d\d:\d\d \S+\nagain \[redacted\] \[redacted\]/u);
    // Another command of this machine that prints it has it redacted too.
    expect(await m.send('bash', 'attempt-print', { command: `echo ${token}` })).not.toContain(token);
    const refused = async (attemptId: string, body: string) => (await m.send('script', attemptId, await script(`${body}; echo "exit $?"`)));
    expect(await refused('attempt-other', 'echo CLOUDFLARE_API_TOKEN=made-up-token | gitspace unlock CLOUDFLARE')).toContain('seed-staging-db v2 doesn’t say it unlocks CLOUDFLARE, so GitSpace won’t\nexit 2');
    expect(await refused('attempt-half', `echo 'AWS_ACCESS_KEY_ID=${key}' | gitspace unlock AWS`)).toContain('AWS isn’t unlocked: what was piped into gitspace unlock has no AWS_SESSION_TOKEN, AWS_CREDENTIAL_EXPIRATION\nexit 2');
    expect(await refused('attempt-end', `printf '%s\\n' AWS_ACCESS_KEY_ID=${key} AWS_SESSION_TOKEN=${token} AWS_CREDENTIAL_EXPIRATION=tomorrow | gitspace unlock AWS`)).toContain('AWS isn’t unlocked: AWS_CREDENTIAL_EXPIRATION isn’t a time GitSpace can read\nexit 2');
    m.refuseUnlock('AWS isn’t unlocked: Maya answered nothing in this run, and only their own answer unlocks it');
    expect(await refused('attempt-refused', `${lines} | gitspace unlock AWS`)).toContain('gitspace: AWS isn’t unlocked: Maya answered nothing in this run, and only their own answer unlocks it\nexit 1');
    expect(m.unlocked).toHaveLength(1);
  } finally { await m.close(); }
}, 30_000);

test('a run gets its secrets and inputs in its own process only, in the session’s directory, from a run directory outside the working copy, its output redacted', async () => {
  const value = `value-${randomUUID()}`;
  const m = await machine({ DATABASE_URL: value });
  try {
    const body = 'echo "target=$TARGET dir=${PWD##*/} script=$0"\necho "url=$DATABASE_URL"\necho "git-person=$GITSPACE_GIT_PERSON"';
    const output = await m.send('script', 'attempt-run', await run(body, { TARGET: 'staging' }));
    expect(output).toStartWith(`Ran seed-staging-db v2 #${(await scriptContentHash(body)).slice(7, 14)}\nExit code: 0\n`);
    expect(output).toContain('target=staging dir=sub');
    expect(output).toContain('url=[redacted]');
    // Git in the run pushes as the person it runs as, on a team machine.
    expect(output).toContain('git-person=principal:p-rina');
    expect(output).not.toContain(value);
    expect(m.pulled).toEqual(['cache:1:attempt-run']);
    // The body ran from a file outside the working copy, removed once it ended.
    const file = /script=(\S+)/u.exec(output)?.[1] ?? '';
    expect(file).toEndWith('/seed-staging-db.sh');
    expect(file.startsWith(m.repo)).toBe(false);
    expect(existsSync(file)).toBe(false);
    // The agent's next command has no secret in its environment, and a value it prints is redacted.
    const next = await m.send('bash', 'attempt-next', { command: `echo "url=\${DATABASE_URL:-none}"; echo ${value}` });
    expect(next).toContain('url=none');
    expect(next).not.toContain(value);
  } finally { await m.close(); }
}, 30_000);

test('a body that differs from the approved version’s hash is refused before its secrets are pulled or anything runs', async () => {
  const m = await machine({ DATABASE_URL: `value-${randomUUID()}` });
  try {
    const approved = 'echo approved';
    const tampered = await run('touch ran-anyway', {}, await scriptContentHash(approved));
    await expect(m.send('script', 'attempt-tampered', tampered)).rejects.toThrow('seed-staging-db v2 did not run: its body is not the approved version\'s');
    expect(m.pulled).toEqual([]);
    expect(existsSync(join(m.repo, 'sub', 'ran-anyway'))).toBe(false);
  } finally { await m.close(); }
}, 30_000);

test('a file the script runs that changed or went since a person approved it is refused by name before the secrets are pulled; the approved ones run', async () => {
  const m = await machine({ DATABASE_URL: `value-${randomUUID()}` });
  try {
    const file = join(m.repo, 'sub', 'load.sh');
    const approved = 'echo loaded the menu';
    const args = { ...await run('bash load.sh'), files: [{ path: 'load.sh', hash: await scriptFileHash(new TextEncoder().encode(approved)) }] };
    await expect(m.send('script', 'attempt-gone', args)).rejects.toThrow('seed-staging-db v2 did not run: load.sh isn’t in sub');
    writeFileSync(file, 'touch ran-anyway');
    await expect(m.send('script', 'attempt-changed', args)).rejects.toThrow('load.sh changed since a person approved the script');
    expect(m.pulled).toEqual([]);
    expect(existsSync(join(m.repo, 'sub', 'ran-anyway'))).toBe(false);
    writeFileSync(file, approved);
    expect(await m.send('script', 'attempt-same', args)).toContain('loaded the menu');
  } finally { await m.close(); }
}, 30_000);

test('a declared prompt’s answer reaches only the command that asked: `$(gitspace prompt OTP)` gets it, the run’s output never shows it; an undeclared prompt and any other gitspace command are refused', async () => {
  const code = `code-${randomUUID()}`;
  const m = await machine({}, event => event.event === 'ask' && event.name === 'OTP' ? { value: code } : null);
  try {
    const body = [
      'V=$(gitspace prompt OTP)',
      'echo "sha=$(printf %s "$V" | sha256sum | cut -c1-16)"',
      'echo "echoed=$V"',
      'gitspace prompt OTHER; echo "other-exit=$?"',
      'echo "https://example.test/device" | gitspace prompt-link OTP; echo "wrong-way-exit=$?"',
      'gitspace login; echo "cli-exit=$?"',
    ].join('\n');
    const output = await m.send('script', 'attempt-prompt', await run(body, {}, undefined, [{ name: 'OTP', kind: 'code' }]));
    expect(output).toContain(`sha=${createHash('sha256').update(code).digest('hex').slice(0, 16)}`);
    expect(output).toContain('echoed=[redacted]');
    expect(output).not.toContain(code);
    expect(output).toContain('OTHER is not a prompt seed-staging-db v2 declares, so GitSpace won’t ask it');
    expect(output).toContain('other-exit=2');
    expect(output).toContain('OTP is asked with gitspace prompt OTP');
    expect(output).toContain(SCRIPT_SHIM_REFUSAL);
    expect(output).toContain('cli-exit=2');
    // Only the declared prompt reached the account; an answer with another token was dropped.
    expect(m.reported).toEqual([{ event: 'ask', step: 0, name: 'OTP', link: null }]);
    expect(m.pushes).toEqual([409, 200]);
  } finally { await m.close(); }
}, 30_000);

test('a link prompt asks with the page and code its command printed, and finishes when the command ends', async () => {
  const m = await machine({});
  try {
    const body = 'printf "Open https://example.test/device and enter code ABCD-1234\\n" | gitspace prompt-link LOGIN; echo "link-exit=$?"';
    const output = await m.send('script', 'attempt-link', await run(body, {}, undefined, [{ name: 'LOGIN', kind: 'link' }]));
    expect(output).toContain('link-exit=0');
    expect(m.reported).toEqual([{ event: 'ask', step: 0, name: 'LOGIN', link: { url: 'https://example.test/device', code: 'ABCD-1234' } }, { event: 'done', step: 0 }]);
  } finally { await m.close(); }
}, 30_000);

test('a link prompt asks nobody for a sign-in whose own card stands, and still waits for the command; without one it asks', async () => {
  const link = 'https://login.example/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A8976%2Fcallback&state=s';
  for (const stands of [true, false]) {
    const asked: string[] = [], scripts: string[][] = [], linkPrompts = new Set<string>();
    const m = await machine({}, () => null, 30_000, null, {
      delivered: new Set(), pass: () => ({}), ended: async () => [], linkPrompts,
      async promptLink(_local, attemptId, url) { asked.push(`${attemptId} ${url}`); scripts.push([...linkPrompts]); return stands; },
    });
    try {
      const output = await m.send('script', 'attempt-sign-in', await run(`{ echo "Open ${link}"; sleep 1; echo "over" >&2; } | gitspace prompt-link LOGIN; echo "link-exit=$?"`, {}, undefined, [{ name: 'LOGIN', kind: 'link' }]));
      expect(output).toMatch(/over\nlink-exit=0/u);
      expect(asked).toEqual([`attempt-sign-in ${link}`]);
      expect(m.reported).toEqual(stands ? [] : [{ event: 'ask', step: 0, name: 'LOGIN', link: { url: link, code: null } }, { event: 'done', step: 0 }]);
      // The run is known to ask for pages itself for as long as it runs.
      expect([scripts, [...linkPrompts]]).toEqual([[['attempt-sign-in']], []]);
    } finally { await m.close(); }
  }
}, 30_000);

test('a declined prompt stops the run with why; an unanswered one reaches its deadline, is reported expired and stops the run', async () => {
  const declined = await machine({}, () => ({ declined: 'declined by Theo Park' }));
  const body = 'V=$(gitspace prompt OTP) || exit 3\necho "finished=$V"';
  try {
    await expect(declined.send('script', 'attempt-declined', await run(body, {}, undefined, [{ name: 'OTP', kind: 'code' }]))).rejects.toThrow('seed-staging-db v2 stopped: OTP: declined by Theo Park');
  } finally { await declined.close(); }
  const unanswered = await machine({}, () => null, 300);
  try {
    await expect(unanswered.send('script', 'attempt-expired', await run(body, {}, undefined, [{ name: 'OTP', kind: 'password' }]))).rejects.toThrow('seed-staging-db v2 stopped: nobody answered OTP in time');
    expect(unanswered.reported).toEqual([{ event: 'ask', step: 0, name: 'OTP', link: null }, { event: 'expired', step: 0 }]);
  } finally { await unanswered.close(); }
}, 30_000);

test('an ask reaches the account with exactly runtime.script.prompt’s fields, though the machine holds the whole attachment; an ask the account refuses fails the run with why instead of answering empty', async () => {
  const code = `code-${randomUUID()}`;
  const m = await machine({}, () => ({ value: code }));
  try {
    const output = await m.send('script', 'attempt-ask', await run('V=$(gitspace prompt OTP)\necho "got=$V"', {}, undefined, [{ name: 'OTP', kind: 'code' }]));
    expect(output).toContain('got=[redacted]');
    expect(m.sent).toEqual([{ projectId: 'project', workspaceId: 'workspace', machineId: 'machine', attachmentId: 'cache', generation: 1, attemptId: 'attempt-ask', event: 'ask', step: 0, name: 'OTP', link: null, token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u) }]);
  } finally { await m.close(); }
  const refused = await machine({}, () => ({ value: code }), 30_000, 'seed-staging-db v2 is no longer approved');
  try {
    // The script ignores the command's exit status, as the rc.90 run's did.
    const body = 'V=$(gitspace prompt OTP)\necho "got code $V"';
    await expect(refused.send('script', 'attempt-refused', await run(body, {}, undefined, [{ name: 'OTP', kind: 'code' }]))).rejects.toThrow('seed-staging-db v2 stopped: GitSpace could not ask for OTP: seed-staging-db v2 is no longer approved');
  } finally { await refused.close(); }
}, 30_000);
