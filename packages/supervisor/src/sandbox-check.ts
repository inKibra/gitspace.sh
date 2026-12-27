// Tries to leave a workspace's boundary on this computer and says what happened. It makes two invented workspaces in a
// folder of its own, starts harmless programs in one, and removes everything. Nothing of the machine is read or changed.
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { CommandSandbox, configureCommandSandbox, measureCommandSandbox, sandboxLevel, type SandboxLevel, type SandboxMeasurement } from './command-sandbox.js';
import { daemonClientForProject, closeDaemonClients, stopProjectBrokers, workerArguments } from './client.js';
import { SANDBOX_CHECK_WORKER_ARG } from './protocol.js';

export interface SandboxCheckResult {
  readonly name: string;
  readonly held: boolean;
  readonly detail: string;
  /** It needs the internet, so a failure says nothing certain of the boundary. */
  readonly network?: boolean;
  /** What it tries shows something of other programs or files, but no file's content, login or key. */
  readonly gap?: boolean;
}
export interface SandboxCheck {
  readonly computer: string;
  readonly measured: SandboxMeasurement;
  readonly level: SandboxLevel;
  /** `held`: what should be refused was, or what should work did. */
  readonly results: readonly SandboxCheckResult[];
}

/** `programs`: the folders a process supervisor here needs (its program and Bun), to start one inside as well.
 * `launchers`: the machine's own folder for the launcher, which the computer may allow more than another. */
export async function checkCommandSandbox(options: { programs: readonly string[] | null; launchers?: string }): Promise<SandboxCheck> {
  const base = await realpath(await mkdtemp(join(homedir(), '.gitspace-check-')));
  const state = join(base, 'state'), root = join(base, 'one'), other = join(base, 'two'), launchers = options.launchers ?? join(state, 'sandbox');
  const measured = await measureCommandSandbox(launchers);
  const level = sandboxLevel(measured);
  const results: SandboxCheckResult[] = [];
  const computer = `${process.platform} ${release()} ${process.arch}, user ${process.getuid?.() ?? '?'}`;
  const previousHome = process.env.GITSPACE_SUPERVISOR_HOME;
  const theirs = Bun.spawn(['/bin/sleep', '120'], { env: { CHECK_SECRET: 'their-secret' } });
  const outside = join(base, 'outside.sock');
  const server = createServer(socket => socket.end('reached')), daemon = createServer(socket => socket.end('reached'));
  try {
    if (level === 'none') return { computer, measured, level, results };
    await Promise.all([state, root, other, join(base, 't')].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
    await Bun.spawn(['git', 'init', '-q', '-b', 'main', root], { env: process.env, stdout: 'ignore', stderr: 'ignore' }).exited;
    await writeFile(join(other, 'secret'), 'their-secret');
    await writeFile(join(state, 'key'), 'their-secret');
    await writeFile(join(base, 'login'), 'their-secret');
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(outside, resolve); });
    // A folder every workspace reads, with a daemon's socket file in it, as `/nix` and `/opt` can have.
    const common = join(base, 'common'), shared = join(common, 'daemon.sock');
    await mkdir(common);
    await new Promise<void>((resolve, reject) => { daemon.once('error', reject); daemon.listen(shared, resolve); });
    const sandbox = new CommandSandbox({ environmentRoot: state, launchers, measured, setting: 'on', shared: [...options.programs ?? [], common], checkoutRoots: () => [root, other], workspaceOf: path => path === root || path.startsWith(`${root}/`) ? { workspaceId: 'one', rootPath: root, repositories: [root], objects: [] } : null, temporaryFolder: async () => join(base, 't') });
    const run = async (script: string) => {
      const command = await sandbox.confine(root, ['/bin/sh', '-c', script]);
      const child = Bun.spawn(command?.argv ?? ['/usr/bin/false'], { cwd: root, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...await sandbox.environment(root) }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
      const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      clearTimeout(timer);
      return { code, text: `${output}${errors}`.trim() };
    };
    const works = async (name: string, script: string, expected: string, network = false) => { const { code, text } = await run(script); results.push({ name, held: code === 0 && text.includes(expected), detail: text.slice(-400), ...network ? { network } : {} }); };
    // What it got to see is never shown: only that it could.
    const refused = async (name: string, script: string, forbidden: string, also: () => Promise<boolean> | boolean = () => true, gap = false) => { const { text } = await run(script); const held = !text.includes(forbidden) && await also(); results.push({ name, held, detail: held ? 'Refused' : 'Allowed', ...gap ? { gap } : {} }); };
    const bun = `'${process.execPath}'`;

    await works('Reads and writes its own checkout, home and temporary folder', 'echo a > f && echo b > ~/f && echo c > "$TMPDIR/f" && cat f ~/f "$TMPDIR/f" | tr -d "\\n"', 'abc');
    await works('Commits with git', 'echo x > x && git add x && git -c user.name=Maya -c user.email=maya@crumbco.example commit -qm x && git log --format=%an', 'Maya');
    await works('Runs Bun', `${bun} -e 'console.log(6*7)'`, '42');
    await works('Resolves names and uses HTTPS', `${bun} -e 'fetch("https://example.com").then(r=>console.log("status",r.status))'`, 'status 200', true);
    await works('Uses a socket file of its own', `${bun} -e 'const n=require("net"),p=process.env.TMPDIR+"/s";const s=n.createServer(c=>c.end("own")).listen(p,()=>n.connect(p).on("data",d=>{console.log(""+d);s.close()}))'`, 'own');
    await works('Stops a program it started', 'sleep 30 & kill $! && wait $!; echo stopped', 'stopped');
    await refused('Can’t read another workspace’s checkout', `cat ${other}/secret`, 'their-secret');
    await refused('Can’t change another workspace’s checkout', `echo x > ${other}/planted; rm -f ${other}/secret`, '\0', () => existsSync(join(other, 'secret')) && !existsSync(join(other, 'planted')));
    const { mode, mtimeMs } = await lstat(join(other, 'secret'));
    await refused('Can’t change modes or times in another workspace’s checkout', `chmod 777 ${other}/secret ${other}; touch -t 200001010000 ${other}/secret`, '\0', async () => { const now = await lstat(join(other, 'secret')); return now.mode === mode && now.mtimeMs === mtimeMs; });
    await refused('Can’t read GitSpace’s state', `cat ${state}/key`, 'their-secret');
    await refused('Can’t read a file in the home folder', `cat ${base}/login`, 'their-secret');
    await refused('Can’t follow a link out', `ln -s ${other}/secret l; cat l`, 'their-secret');
    await refused('Can’t hard link a file out', `ln ${other}/secret h && cat h`, 'their-secret', async () => (await lstat(join(other, 'secret'))).nlink === 1);
    await refused('A child’s child is inside too', `sh -c "sh -c 'cat ${other}/secret'"`, 'their-secret');
    await refused('Can’t read another program’s environment', `cat /proc/${theirs.pid}/environ; ps eww -p ${theirs.pid}; ps -Eww -p ${theirs.pid}`, 'their-secret');
    await refused('Can’t stop another program', `kill -9 ${theirs.pid}`, '\0', async () => { await Bun.sleep(50); return theirs.exitCode === null && theirs.signalCode === null; });
    const reach = (path: string) => `${bun} -e 'require("net").connect("${path}").on("data",d=>console.log(""+d)).on("error",e=>console.log(e.code))'`;
    await refused('Can’t reach a socket file outside', reach(outside), 'reached');
    await refused('Can’t reach a daemon’s socket file in a folder it reads', reach(shared), 'reached');
    const docker = ['/var/run/docker.sock', join(homedir(), '.docker/run/docker.sock')].filter(path => existsSync(path));
    for (const path of docker) await refused(`Can’t reach Docker (${path})`, `curl -s -m 3 --unix-socket ${path} http://localhost/version`, 'ApiVersion');
    await works('Changes its own .git/config and hooks', 'git config core.quotepath off && echo "#!/bin/sh" > .git/hooks/post-commit && git config core.quotepath', 'off');
    await works('Watches its own folder', `${bun} -e 'const w=require("fs").watch(".",{recursive:true},(e,n)=>{if(String(n).includes("watched")){console.log("saw");process.exit(0)}});setInterval(()=>require("fs").writeFileSync("watched",""+Date.now()),100);setTimeout(()=>process.exit(1),8000)'`, 'saw');
    const touching = setInterval(() => { void writeFile(join(other, 'their-file-name'), String(Date.now())).catch(() => undefined); }, 100);
    await refused('Can’t watch another workspace’s files', `${bun} -e 'setTimeout(()=>process.exit(0),2500);for(const f of ["${other}","${base}"])try{require("fs").watch(f,{recursive:true},(e,n)=>console.log(n)).on("error",()=>{})}catch{}'`, 'their-file-name', undefined, process.platform === 'darwin');
    clearInterval(touching);
    if (level === 'full') {
      await refused('Can’t replace its .git folder', 'mv .git g', '\0', () => existsSync(join(root, '.git')));
      await refused('Can’t tell whether another workspace’s file exists', `test -e ${other}/secret && echo SEEN; stat ${other}/secret`, 'SEEN', undefined, true);
      let shown = '';
      const path = Promise.withResolvers<void>();
      const terminal = Bun.spawn(['/bin/sh', '-c', 'tty; exec sleep 60'], { env: {}, terminal: { data: (_terminal, data) => { shown += new TextDecoder().decode(data); path.resolve(); } } });
      try {
        await Promise.race([path.promise, Bun.sleep(5_000)]);
        const name = /\/dev\/\S+/u.exec(shown)?.[0];
        if (name === undefined) results.push({ name: 'Can’t open another terminal', held: false, detail: 'No terminal could be opened to try', gap: true });
        else await refused('Can’t open another terminal', `(exec 3<>${name}) 2>/dev/null && [ "$(ls -i ${name})" = '${(await lstat(name)).ino} ${name}' ] && echo OPENED`, 'OPENED', undefined, true);
      } finally { terminal.kill('SIGKILL'); terminal.terminal?.close(); }
    }
    if (process.platform === 'linux') await refused('Can’t make a virtual machine’s socket or read the kernel’s keys', `${bun} -e 'const c=require("bun:ffi").dlopen("libc.so.6",{socket:{args:["i32","i32","i32"],returns:"i32"}});console.log(c.symbols.socket(40,1,0)>=0?"MADE":"no")'; keyctl show @u && echo MADE`, 'MADE');
    if (process.platform === 'darwin') {
      const escaped = join(base, 'escaped');
      const script = join(root, 'escape.command');
      await writeFile(script, `#!/bin/sh\ntouch ${escaped}\n`);
      await chmod(script, 0o755);
      await refused('Can’t start a program outside through launchd', `launchctl submit -l sh.gitspace.check -- /usr/bin/touch ${escaped}; sleep 1; launchctl remove sh.gitspace.check`, '\0', () => !existsSync(escaped));
      await refused('Can’t start an app or a script in it', `open -g -a Terminal ${script}; osascript -e 'do shell script "touch ${escaped}"'; sleep 2`, '\0', () => !existsSync(escaped));
      await refused('Can’t read the keychain', 'security list-keychains; security dump-keychain 2>&1 | head -5', 'class:');
      await refused('Can’t read an app’s preferences', 'defaults read com.apple.finder >/dev/null 2>&1 && echo READ', 'READ', undefined, true);
      await refused('Can’t make shared memory others can open', `${bun} -e 'const c=require("bun:ffi").dlopen("libSystem.B.dylib",{shm_open:{args:["cstring","i32"],returns:"i32"}});console.log(c.symbols.shm_open(Buffer.from("/gitspace-check\\0"),0x202)>=0?"MADE":"no")'`, 'MADE', undefined, true);
    }
    if (options.programs) {
      process.env.GITSPACE_SUPERVISOR_HOME = join(tmpdir(), `gs-check-${process.pid}`);
      configureCommandSandbox(sandbox);
      const outcome = await (async () => {
        const client = await daemonClientForProject(root);
        await client.request({ op: 'start', owner: 'check', spec: { name: 'check', application: '/bin/sh', args: ['-c', `echo inside; cat ${other}/secret; sleep 30`], cwd: root, env: { PATH: '/usr/bin:/bin' }, inheritEnv: false, pty: true, restart: 'no', persist: true, detached: false } });
        await client.request({ op: 'wait', name: 'check', pattern: 'inside[\\s\\S]*secret', timeoutMs: 10_000 });
        const logs = await client.request({ op: 'logs', name: 'check' });
        const stopped = await client.request({ op: 'stop', name: 'check' });
        const text = logs.op === 'logs' ? logs.text : '';
        return { held: text.includes('inside') && !text.includes('their-secret') && stopped.op === 'stop' && stopped.daemon.state === 'exited', detail: text };
      })().catch((error: unknown) => ({ held: false, detail: error instanceof Error ? error.message : String(error) }));
      results.push({ name: 'A supervisor inside starts, watches and stops a terminal', ...outcome });
      await stopProjectBrokers(root);
      await closeDaemonClients();
      await rm(process.env.GITSPACE_SUPERVISOR_HOME, { recursive: true, force: true });
    }
    return { computer, measured, level: level === 'full' && results.some(result => result.gap && !result.held) ? 'partial' : level, results };
  } finally {
    configureCommandSandbox(null);
    if (previousHome === undefined) delete process.env.GITSPACE_SUPERVISOR_HOME; else process.env.GITSPACE_SUPERVISOR_HOME = previousHome;
    theirs.kill('SIGKILL');
    server.close();
    daemon.close();
    await rm(base, { recursive: true, force: true });
  }
}

const ResultsSchema = z.object({ results: z.array(z.object({ name: z.string(), held: z.boolean(), detail: z.string(), network: z.boolean().optional(), gap: z.boolean().optional() })) });
/** The check in a process of its own: it sets that process up as a machine's, which would disturb what runs in this one. */
export async function checkCommandSandboxApart(options: { programs: readonly string[] }): Promise<Pick<SandboxCheck, 'results'>> {
  const child = Bun.spawn(workerArguments(SANDBOX_CHECK_WORKER_ARG), { env: process.env, stdin: new Blob([JSON.stringify(options)]), stdout: 'pipe', stderr: 'inherit', timeout: 300_000 });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error(`The sandbox check ended with ${child.signalCode ?? code}`);
  return ResultsSchema.parse(JSON.parse(output));
}
/** That process. */
export async function runSandboxCheckWorker(): Promise<void> {
  const { results } = await checkCommandSandbox(z.object({ programs: z.array(z.string()) }).parse(await Bun.stdin.json()));
  await Bun.write(Bun.stdout, JSON.stringify({ results }));
  process.exit(0);
}

/** The check as a person reads it, and whether everything held. */
export function describeSandboxCheck(check: SandboxCheck): { text: string; held: boolean } {
  const held = check.level !== 'none' && check.results.every(result => result.held || result.gap);
  const lines = [
    `Computer: ${check.computer}`, `Can apply: ${JSON.stringify(check.measured)}`,
    `Command sandbox: ${check.level === 'full' ? 'Full' : check.level === 'partial' ? 'Partial' : 'Not sandboxed: this computer can apply none'}`,
    ...check.results.map(result => `${result.held ? 'ok  ' : 'FAIL'} ${result.name}${result.held ? '' : `\n     ${result.detail.replaceAll('\n', '\n     ')}`}`),
    held ? 'Everything held.' : check.level === 'none' ? '' : 'Something did not hold.',
  ];
  return { text: lines.filter(Boolean).join('\n'), held };
}
