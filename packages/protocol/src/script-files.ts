// The files of the working copy an approved script runs (TEAMS-DESIGN §14). An approval covers what these files hold as
// much as the body: they are read when the script is submitted, the person approving opens each, and a machine runs the
// version only while each still holds the same. `captureScriptFiles` finds them from the body, then from each file it
// found: a command's own path, what an interpreter, `source` or `-f` is given, imports by a relative path, and the
// package or Make task a runner names. Installed packages and programs are not files of the working copy. What it can't
// tell or can't read refuses the submission, so nobody is asked to approve a file they can't open.
import type { ScriptInput } from './approved-scripts.js';

/** The most files one version runs, and the most bytes of one and of all. */
export const SCRIPT_FILES_MAX = 64;
export const SCRIPT_FILE_MAX_BYTES = 256 * 1024;
export const SCRIPT_FILES_MAX_BYTES = 1024 * 1024;

/** A file a version runs: its path from the directory the script was submitted in, its hash (`scriptFileHash`) and what
 * it holds. */
export interface ScriptFileContent { readonly path: string; readonly hash: string; readonly text: string }

/** The hash of a file's bytes, which the machine takes again before a run. */
export async function scriptFileHash(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

// ── Shell ──

/** Stands in a word for an expansion: `GAP NAME GAP_END` for a variable, `GAP GAP_END` for anything else. */
const GAP = '\u0000';
const GAP_END = '\u0001';
const HAS_GAP = /\u0000/u;

interface Command { words: string[]; outputs: string[]; inputs: string[]; texts: string[] }

/** `source`'s simple commands, those inside its substitutions included, with expansions as gaps. A reader of commands,
 * not a shell: enough to say which files they name. */
function commandsIn(source: string): Command[] {
  const commands: Command[] = [];
  const heredocs: { end: string; command: Command }[] = [];
  let command: Command = { words: [], outputs: [], inputs: [], texts: [] };
  let word: string | null = null;
  let into: 'words' | 'outputs' | 'inputs' | 'heredoc' = 'words';
  let at = 0;
  const add = (text: string) => { word = (word ?? '') + text; };
  const endWord = () => {
    if (word === null) return;
    if (into === 'heredoc') heredocs.push({ end: word, command });
    else command[into].push(word);
    word = null;
    into = 'words';
  };
  const endCommand = () => {
    endWord();
    if (command.words.length || command.inputs.length || command.outputs.length) commands.push(command);
    command = { words: [], outputs: [], inputs: [], texts: [] };
  };
  /** The text from `at` to the `close` that ends it, nesting `open`s, and past it. */
  const enclosed = (open: string, close: string): string => {
    const from = at;
    let depth = 1;
    let quote: string | null = null;
    for (; at < source.length; at++) {
      const char = source[at];
      if (char === '\\') { at++; continue; }
      if (quote !== null) { if (char === quote) quote = null; continue; }
      if (char === '\'' || char === '"') { quote = char; continue; }
      if (char === open) depth++;
      else if (char === close && --depth === 0) break;
    }
    const text = source.slice(from, at);
    at++;
    return text;
  };
  /** Reads the expansion at `at`, a `$` or a backtick. */
  const expansion = () => {
    if (source[at] === '`') {
      const end = source.indexOf('`', at + 1);
      const text = source.slice(at + 1, end < 0 ? source.length : end);
      at = end < 0 ? source.length : end + 1;
      commands.push(...commandsIn(text));
      add(GAP + GAP_END);
      return;
    }
    const next = source[at + 1];
    if (next === '(') {
      at += 2;
      const text = enclosed('(', ')');
      if (!text.startsWith('(')) commands.push(...commandsIn(text));
      add(GAP + GAP_END);
      return;
    }
    const braced = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/u.exec(source.slice(at, at + 160)) ?? /^\$([A-Za-z_][A-Za-z0-9_]*)/u.exec(source.slice(at, at + 160));
    if (braced) { at += braced[0].length; add(`${GAP}${braced[1] ?? ''}${GAP_END}`); return; }
    if (next === '{') { at += 2; enclosed('{', '}'); add(GAP + GAP_END); return; }
    if (next !== undefined && /[0-9@*#?$!-]/u.test(next)) { at += 2; add(GAP + GAP_END); return; }
    add('$');
    at++;
  };
  while (at < source.length) {
    const char = source.charAt(at);
    if (char === '\\') {
      if (source[at + 1] !== '\n') add(source[at + 1] ?? '');
      at += 2;
    } else if (char === '\'') {
      const end = source.indexOf('\'', at + 1);
      const text = source.slice(at + 1, end < 0 ? source.length : end);
      add(text);
      command.texts.push(text);
      at = end < 0 ? source.length : end + 1;
    } else if (char === '"') {
      at++;
      const before: string | null = word;
      word = '';
      while (at < source.length && source[at] !== '"') {
        if (source[at] === '\\') { add(source[at + 1] ?? ''); at += 2; }
        else if (source[at] === '$' || source[at] === '`') expansion();
        else { add(source.charAt(at)); at++; }
      }
      at++;
      command.texts.push(word);
      word = (before ?? '') + word;
    } else if (char === '$' || char === '`') expansion();
    else if (char === '#' && word === null) { while (at < source.length && source[at] !== '\n') at++; }
    else if (char === '\n') {
      endCommand();
      at++;
      for (const { end, command: reader } of heredocs.splice(0)) {
        const from = at;
        for (;;) {
          const line = source.indexOf('\n', at);
          const text = source.slice(at, line < 0 ? source.length : line);
          const past = line < 0 ? source.length : line + 1;
          if (text.trim() === end || line < 0) { reader.texts.push(source.slice(from, text.trim() === end ? at : source.length)); at = past; break; }
          at = past;
        }
      }
    } else if (/\s/u.test(char)) { endWord(); at++; }
    else if (char === '<' || char === '>') {
      const operator = /^(?:<<<|<<-?|<\(|>\(|>>|>\||>&|<&|<>|<|>)/u.exec(source.slice(at, at + 3))?.[0] ?? char;
      if (word !== null && /^\d+$/u.test(word)) word = null;
      endWord();
      at += operator.length;
      if (operator === '<(' || operator === '>(') { commands.push(...commandsIn(enclosed('(', ')'))); add(GAP + GAP_END); }
      else if (operator === '<<' || operator === '<<-') into = 'heredoc';
      else if (operator === '<') into = 'inputs';
      else if (operator.startsWith('>')) into = 'outputs';
    } else if (char === ';' || char === '&' || char === '|' || char === '(' || char === ')') {
      if (char === '&' && source[at + 1] === '>') { endWord(); at++; continue; }
      endCommand();
      at++;
    } else { add(char); at++; }
  }
  endCommand();
  return commands;
}

const CODE = /\.(?:sh|bash|zsh|[cm]?js|jsx|[cm]?ts|tsx|py|rb|pl|php|lua|sql|awk|sed|jq|ps1)$/u;
const INTERPRETER = /^(?:sh|bash|zsh|dash|ksh|bun|bunx|node|deno|tsx|ts-node|python[0-9.]*|ruby|perl|php|lua|pwsh)$/u;
/** Words before the command they start. */
const PREFIX = /^(?:if|then|else|elif|do|while|until|!|\{|time|exec|env|sudo|nohup|command|xargs|nice|builtin)$/u;
/** Commands whose `-f` names a file they run. */
const RUNS_FILE_OPTION = /^(?:psql|make|gmake|awk|gawk|sed|jq|just)$/u;
/** Commands whose arguments are files they read, move or test, never run. */
const NEVER_RUNS = /^(?:echo|printf|rm|test|\[|\[\[|cp|mv|ln|cat|head|tail|grep|cut|touch|mkdir|chmod|ls|find|git|diff|wc|sort|zip|tar)$/u;

/** A file something names. `path`: as written, or what follows its last expansion (`gap`). `certain`: it is run, so it
 * has to be there. `bases`: directories a `cd` moved to before it. `module`: written as an import, so its extension may
 * be missing. */
interface Reference { readonly path: string; readonly written: string; readonly certain: boolean; readonly gap: boolean; readonly module: boolean; readonly bases: readonly string[] }
interface Named { readonly references: Reference[]; readonly tasks: { name: string; bases: readonly string[] }[]; readonly unknown: string[] }

const written = (word: string): string => word.replace(/\u0000([A-Za-z0-9_]*)\u0001/gu, (_, name: string) => name ? `$${name}` : '$(…)');
/** Paths outside the working copy, or installed there. */
const elsewhere = (path: string): boolean => /^(?:\/|~)/u.test(path) || /(?:^|\/)(?:node_modules|\.venv|venv|site-packages)(?:\/|$)/u.test(path) || /^[a-z][a-z0-9+.-]*:/iu.test(path);
const HOME = /^\u0000(?:HOME|TMPDIR|PATH|XDG_[A-Z_]+)\u0001/u;

/** Each word `word` can be, with an enum input's name replaced by each of its values. */
function spread(word: string, inputs: readonly ScriptInput[]): string[] {
  let words = [word];
  for (const input of inputs) {
    const gap = `${GAP}${input.name}${GAP_END}`;
    if (input.kind === 'enum' && words.some((entry) => entry.includes(gap))) words = words.flatMap((entry) => input.values.map((value) => entry.replaceAll(gap, value))).slice(0, 256);
  }
  return words;
}

/** The files, tasks and untellable words of the shell in `source`. */
function shellNames(source: string, inputs: readonly ScriptInput[]): Named {
  const named: Named = { references: [], tasks: [], unknown: [] };
  const made = new Set<string>();
  let bases: string[] = [];
  const refer = (raw: string, certain: boolean) => {
    for (const word of spread(raw, inputs)) {
      if (HOME.test(word) || word === '' || word === '-') continue;
      const gap = HAS_GAP.test(word);
      const tail = gap ? word.slice(word.lastIndexOf(GAP_END) + 1) : word;
      if (gap && !/^\/[^/]/u.test(tail)) { if (certain) named.unknown.push(written(word)); continue; }
      const path = gap ? tail.slice(1) : word;
      if (!gap && elsewhere(path)) continue;
      if (made.has(path) || made.has(path.replace(/^\.\//u, ''))) continue;
      named.references.push({ path, written: written(word), certain, gap, module: false, bases: [...bases] });
    }
  };
  for (const command of commandsIn(source)) {
    const words = [...command.words];
    while (words[0] !== undefined && (PREFIX.test(words[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[0]))) words.shift();
    if (words[0] === 'timeout') { words.shift(); while (words[0]?.startsWith('-')) words.shift(); words.shift(); }
    const [head, ...rest] = words;
    if (head === undefined) continue;
    const name = head.replace(/^.*\//u, '');
    const never = NEVER_RUNS.test(name);
    if (head === 'cd') {
      const to = rest[0];
      if (to !== undefined && !HAS_GAP.test(to) && !elsewhere(to)) bases = [joined(bases[0] ?? '.', to), ...bases];
      continue;
    }
    if (head === 'source' || head === '.') { if (rest[0] !== undefined) refer(rest[0], true); }
    else if (INTERPRETER.test(name)) {
      let index = 0;
      let inline = false;
      while (index < rest.length) {
        const flag = rest[index] ?? '';
        if (flag === 'run' && index === 0) { index++; continue; }
        if (!flag.startsWith('-') || flag === '-') break;
        if (/^(?:-c|-e|-p|--eval|--print|-lc|-ec)$/u.test(flag)) inline = true;
        if (flag === '-m' && /^python/u.test(name)) { const module = rest[index + 1]; if (module !== undefined && !HAS_GAP.test(module)) named.references.push({ path: module.replaceAll('.', '/'), written: module, certain: false, gap: false, module: true, bases: [...bases] }); inline = true; }
        if (/^(?:-r|--require|--import|--loader|--preload)$/u.test(flag)) { const loaded = rest[index + 1]; if (loaded !== undefined && /[./]/u.test(loaded)) refer(loaded, false); index++; }
        index++;
      }
      const target = rest[index];
      if (inline) { for (const text of /^(?:sh|bash|zsh|dash|ksh)$/u.test(name) ? command.texts : []) { const inner = shellNames(text, inputs); named.references.push(...inner.references); named.tasks.push(...inner.tasks); named.unknown.push(...inner.unknown); } }
      else if (target !== undefined && name !== 'bunx') {
        const file = CODE.test(target) || target.includes('/') || HAS_GAP.test(target);
        if (file) refer(target, true);
        else if (name === 'bun' || name === 'deno') named.tasks.push({ name: target, bases: [...bases] });
        else if (/^(?:sh|bash|zsh|dash|ksh)$/u.test(name)) refer(target, true);
        else named.references.push({ path: target, written: target, certain: false, gap: false, module: true, bases: [...bases] });
      }
      for (const input of command.inputs) refer(input, true);
    } else if (/^(?:npm|pnpm|yarn)$/u.test(name)) {
      const task = rest.filter((word) => !word.startsWith('-') && word !== 'run' && word !== 'run-script')[0];
      if (task !== undefined && !HAS_GAP.test(task)) named.tasks.push({ name: task, bases: [...bases] });
    } else if (head.includes('/')) refer(head, true);
    else if (/^(?:make|gmake|just)$/u.test(name) && !rest.some((word) => /^-f/u.test(word))) {
      for (const path of name === 'just' ? ['justfile', 'Justfile', '.justfile'] : ['GNUmakefile', 'makefile', 'Makefile']) named.references.push({ path, written: path, certain: false, gap: false, module: false, bases: [...bases] });
    }
    const outputs = new Set(command.outputs);
    rest.forEach((word, index) => {
      const before = rest[index - 1] ?? '';
      if (/^(?:-o|--output|--out|--outfile|-O)$/u.test(before) || name === 'tee') { outputs.add(word); return; }
      const option = /^--?(?:f|file)(?:=(.+))?$/u.exec(word);
      if (option && RUNS_FILE_OPTION.test(name)) { const file = option[1] ?? rest[index + 1]; if (file !== undefined) refer(file, true); return; }
      const value = word.replace(/^--?[A-Za-z][\w-]*=/u, '');
      if (!never && CODE.test(value) && !/^(?:-f|--file)$/u.test(before)) refer(value, false);
    });
    if (name === 'psql' || name === 'sqlite3' || name === 'mysql') for (const input of command.inputs) refer(input, true);
    // A program another language is given inline imports as its files do.
    if (INTERPRETER.test(name)) for (const text of command.texts) named.references.push(...importsIn(text, /^python/u.test(name) ? '.py' : '.js').map((entry) => ({ ...entry, bases: [...bases] })));
    for (const output of outputs) if (!HAS_GAP.test(output)) made.add(output.replace(/^\.\//u, ''));
  }
  return named;
}

// ── Other languages ──

const plain = (path: string, certain: boolean, module: boolean): Reference => ({ path, written: path, certain, gap: false, module, bases: [] });
/** What a file of `extension` imports by a relative path, runs or loads. */
function importsIn(text: string, extension: string): Reference[] {
  if (/^\.(?:[cm]?[jt]s|[jt]sx)$/u.test(extension)) {
    const imports = Array.from(text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"`])(\.{1,2}\/[^'"`\n$]+)\1/gu), (match) => plain(match[2] ?? '', false, true));
    const strings = Array.from(text.matchAll(/(['"`])((?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*\.(?:sh|bash|py|rb|pl|sql|[cm]?js|[cm]?ts))\1/gu), (match) => plain(match[2] ?? '', false, false));
    return [...imports, ...strings.filter((entry) => !elsewhere(entry.path))];
  }
  if (extension === '.py') {
    const modules = Array.from(text.matchAll(/^\s*(?:from\s+(\.*[\w.]*)\s+import\s+([\w, ]+)|import\s+([\w., ]+))/gmu), (match): string[] => {
      if (match[3] !== undefined) return match[3].split(',').map((entry) => entry.trim().split(/\s/u)[0] ?? '');
      const from = match[1] ?? '';
      return [from, ...(match[2] ?? '').split(',').map((entry) => `${from}${from.endsWith('.') ? '' : '.'}${entry.trim().split(/\s/u)[0] ?? ''}`)];
    }).flat().filter((entry) => /\w/u.test(entry));
    const paths = modules.map((entry) => { const dots = /^\.*/u.exec(entry)?.[0].length ?? 0; return `${dots > 1 ? '../'.repeat(dots - 1) : dots === 1 ? './' : ''}${entry.slice(dots).replaceAll('.', '/')}`; });
    const strings = Array.from(text.matchAll(/(['"])((?:\.{0,2}\/)?[\w.-]+(?:\/[\w.-]+)*\.(?:sh|bash|py|sql))\1/gu), (match) => plain(match[2] ?? '', false, false));
    return [...paths.map((path) => plain(path, false, true)), ...strings.filter((entry) => !elsewhere(entry.path))];
  }
  if (extension === '.sql') return Array.from(text.matchAll(/^\s*\\ir?\s+([^\s;]+)/gmu), (match) => plain(match[1] ?? '', true, false));
  if (extension === '.rb') return Array.from(text.matchAll(/^\s*(?:require_relative|load)\s*\(?\s*['"]([^'"\n]+)['"]/gmu), (match) => plain(match[1] ?? '', false, true));
  return [];
}

/** What the file at `path` runs. */
function fileNames(path: string, text: string, inputs: readonly ScriptInput[]): Named {
  const file = path.replace(/^.*\//u, '');
  const extension = /\.[^.]+$/u.exec(file)?.[0] ?? '';
  const shebang = /^#!.*?\b(sh|bash|zsh|dash|ksh|node|bun|deno|python[0-9.]*|ruby)\b/u.exec(text.slice(0, 200))?.[1];
  // Make's own expansions look like the shell's, so what it can't tell there says nothing.
  if (/^(?:GNUmakefile|[Mm]akefile|\.?[Jj]ustfile)$/u.test(file)) return { ...shellNames(text.replaceAll('$$', '$'), []), unknown: [] };
  if (/^\.(?:sh|bash|zsh)$/u.test(extension) || (extension === '' && (shebang === undefined || /sh$/u.test(shebang)))) return shellNames(text, inputs);
  const language = extension !== '' ? extension : shebang?.startsWith('python') ? '.py' : shebang === 'ruby' ? '.rb' : '.js';
  return { references: importsIn(text, language), tasks: [], unknown: [] };
}

// ── Reading them ──

/** `path` from `base`, its `.` and `..` resolved; it keeps leading `..`s. */
function joined(base: string, path: string): string {
  const parts: string[] = [];
  for (const part of `${base}/${path}`.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..' && parts.length > 0 && parts.at(-1) !== '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/') || '.';
}
const folderOf = (path: string): string => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';
/** `path` as written from the directory `cwd`, both from the working copy's root. */
function relativeTo(cwd: string, path: string): string {
  const from = cwd === '.' ? [] : cwd.split('/');
  const to = path.split('/');
  let shared = 0;
  while (shared < from.length && shared < to.length - 1 && from[shared] === to[shared]) shared++;
  return [...from.slice(shared).map(() => '..'), ...to.slice(shared)].join('/');
}

/** Import paths written without their extension, or with the one they are built to. */
function moduleVariants(path: string): string[] {
  const bare = path.replace(/\.(?:[cm]?js|jsx)$/u, '');
  return [path, ...['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.py', '.rb'].flatMap((extension) => [`${bare}${extension}`, ...(bare === path ? [] : [`${path}${extension}`])]),
    ...['index.ts', 'index.tsx', 'index.js', 'index.mjs', '__init__.py'].map((file) => `${path}/${file}`)];
}

/** The working copy as it was saved last: every file's path from its root, and a file's bytes. */
export interface ScriptFileSource { readonly paths: ReadonlySet<string>; read(path: string): Promise<Uint8Array<ArrayBuffer> | null> }

/** The files a script with `body` runs, submitted in `cwd` (from the working copy's root; null when it is outside), with
 * what each holds: those named in `files`, and those found (see above). Sorted by path. Throws the sentence that
 * refuses the submission when one can't be told or read, or there is too much to read. */
export async function captureScriptFiles(input: { readonly body: string; readonly inputs: readonly ScriptInput[]; readonly cwd: string | null; readonly files: readonly string[]; readonly source: ScriptFileSource }): Promise<ScriptFileContent[]> {
  const { source, files, inputs } = input;
  const cwd = input.cwd === null ? null : joined('.', input.cwd);
  const kept = new Map<string, ScriptFileContent>();
  const queued = new Set<string>();
  let total = 0;
  const unreadable = (what: string) => new Error(`The script runs ${what}, which GitSpace can’t read: it isn’t among the workspace’s saved files (one Git ignores isn’t saved). Whoever approves the script reads every file it runs, so run a saved file, or put what it does in the body`);
  const find = (reference: Reference, folder: string | null): string | null => {
    if (cwd === null) return null;
    const bases = [...(reference.module && folder !== null ? [folder] : []), ...reference.bases.map((base) => joined(cwd, base)), cwd, ...(folder === null ? [] : [folder])];
    for (const base of bases) for (const path of reference.module ? moduleVariants(joined(base, reference.path)) : [joined(base, reference.path)]) if (source.paths.has(path)) return path;
    return null;
  };
  /** The files `named` in the file in `folder` (null: the body) that aren't read yet. */
  const next = (named: Named, folder: string | null): string[] => {
    if (named.unknown.length > 0 && files.length === 0) throw new Error(`GitSpace can’t tell which file ${named.unknown[0]} is. Name every file the script may run in files, so whoever approves it can read them`);
    const found = named.references.flatMap((reference) => {
      const path = find(reference, folder);
      if (path !== null) return [path];
      if (!reference.certain || (reference.gap && files.length > 0)) return [];
      throw unreadable(reference.written);
    });
    const packages = cwd === null ? [] : named.tasks.flatMap(({ bases }) => [...bases.map((base) => joined(cwd, base)), cwd].map((base) => joined(base, 'package.json')).find((path) => source.paths.has(path)) ?? []);
    return [...found, ...packages].filter((path) => !queued.has(path));
  };
  const read = async (path: string): Promise<string> => {
    const shown = cwd === null ? path : relativeTo(cwd, path);
    if (queued.size > SCRIPT_FILES_MAX) throw new Error(`The script runs more than ${SCRIPT_FILES_MAX} files, more than a person can check. Run a smaller script, or put what it does in the body`);
    const bytes = await source.read(path);
    if (bytes === null) throw unreadable(shown);
    total += bytes.byteLength;
    if (bytes.byteLength > SCRIPT_FILE_MAX_BYTES || total > SCRIPT_FILES_MAX_BYTES) throw new Error(`The script runs ${shown}, and with it more than a person can check: a file is at most ${SCRIPT_FILE_MAX_BYTES / 1024} KB, and all of them ${SCRIPT_FILES_MAX_BYTES / 1024} KB`);
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = '\u0000'; }
    if (text.includes('\u0000')) throw new Error(`The script runs ${shown}, which isn’t text, so nobody can read it before approving. Run its source instead`);
    if (text.startsWith('version https://git-lfs.github.com/spec/')) throw new Error(`The script runs ${shown}, which is kept with Git LFS, so GitSpace can’t show it. Run a file kept in Git itself`);
    kept.set(path, { path: shown, hash: await scriptFileHash(bytes), text });
    return text;
  };
  const body = shellNames(input.body, inputs);
  const listed = files.map((file): Reference => ({ path: file, written: file, certain: true, gap: false, module: false, bases: [] }));
  // The package scripts still to follow, by name: a task runs others.
  const tasks = new Set(body.tasks.map((task) => task.name));
  let level = [...new Set(next({ ...body, references: [...listed, ...body.references] }, null))];
  while (level.length > 0) {
    for (const path of level) queued.add(path);
    const texts = [];
    for (const path of level) texts.push({ path, text: await read(path) });
    level = [...new Set(texts.flatMap(({ path, text }) => {
      if (!path.endsWith('package.json')) {
        const named = fileNames(path, text, inputs);
        for (const task of named.tasks) tasks.add(task.name);
        return next(named, folderOf(path));
      }
      return packageCommands(text, tasks).flatMap((command) => next(shellNames(command, inputs), folderOf(path)));
    }))];
  }
  return [...kept.values()].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

/** The commands of the package scripts `names` starts in a `package.json`, those they run in turn included. */
function packageCommands(text: string, names: ReadonlySet<string>): string[] {
  let scripts: Map<string, string>;
  try {
    const parsed: unknown = JSON.parse(text);
    const listed = parsed !== null && typeof parsed === 'object' && 'scripts' in parsed ? parsed.scripts : null;
    scripts = new Map(listed !== null && typeof listed === 'object' ? Object.entries(listed).filter((entry): entry is [string, string] => typeof entry[1] === 'string') : []);
  } catch { return []; }
  const commands: string[] = [];
  const seen = new Set<string>();
  const waiting = [...names];
  for (let name = waiting.pop(); name !== undefined; name = waiting.pop()) {
    for (const key of [`pre${name}`, name, `post${name}`]) {
      const command = scripts.get(key);
      if (command === undefined || seen.has(key)) continue;
      seen.add(key);
      commands.push(command);
      waiting.push(...shellNames(command, []).tasks.map((task) => task.name));
    }
  }
  return commands;
}

/** Whether a script with `body` runs files of the working copy at all: those it names, a package or Make task, or one
 * GitSpace can't tell. For a version saved before GitSpace kept the files, and for an edit, where they can't be read. */
export function filesNamed(body: string, inputs: readonly ScriptInput[]): string[] {
  const named = shellNames(body, inputs);
  return [...new Set([...named.references.filter((entry) => entry.certain || CODE.test(entry.path)).map((entry) => joined('.', entry.path)), ...named.tasks.map(() => 'package.json'), ...named.unknown])];
}
