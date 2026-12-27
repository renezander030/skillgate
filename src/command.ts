/** Structural command matching for finish-line enforcement. */

export interface CommandSegment {
  raw: string;
  tokens: string[];
  normalized: string[];
}

export interface CommandMatch {
  matched: boolean;
  patterns: string[];
  segments: CommandSegment[];
}

const WRAPPERS = new Set(["command", "env", "exec", "nohup", "sudo", "time", "timeout", "nice", "ionice", "stdbuf", "xargs", "watch", "doas"]);
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "pwsh", "powershell", "cmd", "eval"]);
const WRAPPER_OPTIONS_WITH_VALUES = new Set(["-u", "-g", "-h", "-p", "-C", "-T", "-r", "-t", "-f", "-o", "-S"]);
/** Options that take a separate value, per wrapper whose own options differ from sudo/env. */
const WRAPPER_OPTION_VALUES: Record<string, Set<string>> = {
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  nice: new Set(["-n", "--adjustment"]),
  ionice: new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"]),
  stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
  xargs: new Set(["-a", "--arg-file", "-d", "--delimiter", "-E", "-e", "-I", "-i", "-L", "-l", "-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars", "--process-slot-var"]),
  watch: new Set(["-n", "--interval", "-d", "--differences", "-q", "--equexit"]),
  doas: new Set(["-u", "-C"]),
};
/** `find` actions whose arguments, up to `;` or `+`, are a command. */
const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** A word without the grouping a shell puts around it: `(git`, `{ npm`, `push)`. */
function ungrouped(word: string): string {
  return word.replace(/^[({]+|[)}]+$/g, "");
}

function executableName(value: string): string {
  const portable = value.replace(/\\/g, "/");
  const base = ungrouped(portable.slice(portable.lastIndexOf("/") + 1).toLowerCase());
  return base.replace(/\.(exe|cmd|bat)$/i, "");
}

/** A here-document's body: data for the command that reads it, unless a shell reads it. */
export interface Heredoc {
  body: string;
  /** A quoted delimiter (`<<'EOF'`) turns off expansion, so the body runs nothing. */
  quoted: boolean;
}

/** The here-document operator at `start` (`<<EOF`, `<<-'EOF'`), or null for `<<<` and a bare `<<`. */
function heredocAt(command: string, start: number): { end: number; delimiter: string; strip: boolean; quoted: boolean } | null {
  if (!command.startsWith("<<", start) || command[start + 2] === "<") return null;
  let j = start + 2;
  const strip = command[j] === "-";
  if (strip) j++;
  while (command[j] === " " || command[j] === "\t") j++;
  let word = "";
  let quoted = false;
  for (; j < command.length && !/[\s;&|<>()]/.test(command[j]); j++) {
    const ch = command[j];
    if (ch === "'" || ch === '"') {
      quoted = true;
      const close = command.indexOf(ch, j + 1);
      if (close < 0) return null;
      word += command.slice(j + 1, close);
      j = close;
    } else if (ch === "\\") {
      quoted = true;
      word += command[++j] ?? "";
    } else word += ch;
  }
  return word ? { end: j, delimiter: word, strip, quoted } : null;
}

/** Read one here-document body from `pos` up to its delimiter line into `heredocs`; returns where the body ends. */
function readHeredoc(command: string, pos: number, doc: { delimiter: string; strip: boolean; quoted: boolean }, heredocs: Heredoc[]): number {
  const lines: string[] = [];
  while (pos < command.length) {
    const eol = command.indexOf("\n", pos);
    const line = command.slice(pos, eol < 0 ? command.length : eol).replace(/\r$/, "");
    pos = eol < 0 ? command.length : eol + 1;
    if ((doc.strip ? line.replace(/^\t+/, "") : line) === doc.delimiter) break;
    lines.push(line);
  }
  heredocs.push({ body: lines.join("\n"), quoted: doc.quoted });
  return pos;
}

/**
 * Split only on unquoted shell control operators. Here-document bodies are not
 * commands of the line that opens them: they are collected into `heredocs` and
 * left out of the segments.
 */
export function splitCommand(command: string, heredocs: Heredoc[] = []): string[] {
  const out: string[] = [];
  let current = "";
  let quote = "";
  let escaped = false;
  const open: { delimiter: string; strip: boolean; quoted: boolean }[] = [];
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (!escaped && !quote && ch === "<") {
      const doc = heredocAt(command, i);
      if (doc) {
        open.push(doc);
        current += command.slice(i, doc.end);
        i = doc.end - 1;
        continue;
      }
    }
    if (!escaped && !quote && ch === "\n" && open.length) {
      if (current.trim()) out.push(current.trim());
      current = "";
      let pos = i + 1;
      for (const doc of open) pos = readHeredoc(command, pos, doc, heredocs);
      open.length = 0;
      i = pos - 1;
      continue;
    }
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      const next = command[i + 1] ?? "";
      current += ch;
      if (/['"`\\;&|\s]/.test(next)) escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    const pair = command.slice(i, i + 2);
    if (pair === "&&" || pair === "||") {
      if (current.trim()) out.push(current.trim());
      current = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r" || ch === "|") {
      if (current.trim()) out.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** Small cross-shell tokenizer. Quotes group arguments but are not retained. */
export function tokenizeCommand(segment: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote = "";
  let escaped = false;
  const flush = () => {
    if (current) out.push(current);
    current = "";
  };
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      const next = segment[i + 1] ?? "";
      if (/['"`\\\s]/.test(next)) escaped = true;
      else current += ch;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    current += ch;
  }
  flush();
  return out;
}

/** Shell words that open or continue a control structure; the command follows them. */
const CONTROL_WORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{", "}"]);

/**
 * Where the command starts after a segment's control-structure syntax: `if`/`then`/`do`/`while`/`until`/`!`,
 * a brace, a `case WORD in` header, a case arm's `pattern)` and a function header (`f()`, `function f`).
 */
function commandStart(tokens: string[]): number {
  let i = 0;
  for (;;) {
    const word = tokens[i];
    if (word == null) return i;
    if (CONTROL_WORDS.has(word)) i++;
    else if (word === "case" && tokens[i + 2] === "in") i += 3;
    else if (word === "function" && tokens[i + 1]) i += tokens[i + 2] === "()" ? 3 : 2;
    else if (/^[A-Za-z_][\w.:-]*\(\)\{?$/.test(word)) i++;
    else if (i + 1 < tokens.length && /^\(?[^()\s]*\)$/.test(word)) i++;
    else return i;
  }
}

/**
 * The bodies of unquoted `{ ... }` blocks: a group or function body in POSIX shells, a script block in
 * PowerShell (`& { }`, `if (...) { }`, `Invoke-Command { }`). `${NAME}` and empty `{}` are not blocks.
 */
function braceBodies(command: string): string[] {
  const out: string[] = [];
  const opens: number[] = [];
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'") {
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "{" && command[i - 1] !== "$") opens.push(i);
    else if (ch === "}" && opens.length) {
      const body = command.slice(opens.pop()! + 1, i).trim();
      if (body) out.push(body);
    }
  }
  return out;
}

function unwrap(tokens: string[]): string[] {
  let i = commandStart(tokens);
  while (i < tokens.length) {
    while (i < tokens.length && ASSIGNMENT.test(tokens[i])) i++;
    if (i >= tokens.length) break;
    const name = executableName(tokens[i]);
    if (!WRAPPERS.has(name)) break;
    i++;
    if (WRAPPER_OPTION_VALUES[name]) {
      const withValues = WRAPPER_OPTION_VALUES[name];
      while (i < tokens.length && tokens[i].startsWith("-") && tokens[i] !== "--") {
        const option = tokens[i++];
        if (withValues.has(option) && i < tokens.length) i++;
      }
      if (tokens[i] === "--") i++;
      // `timeout DURATION cmd`: the duration is the first operand.
      if (name === "timeout" && i < tokens.length) i++;
    } else if (name === "env") {
      while (i < tokens.length && (tokens[i].startsWith("-") || ASSIGNMENT.test(tokens[i]))) {
        const option = tokens[i++];
        if (WRAPPER_OPTIONS_WITH_VALUES.has(option) && i < tokens.length) i++;
      }
    } else if (name === "sudo" || name === "time") {
      while (i < tokens.length && tokens[i].startsWith("-")) {
        const option = tokens[i++];
        if (WRAPPER_OPTIONS_WITH_VALUES.has(option) && i < tokens.length) i++;
      }
    } else if (name === "command") {
      while (i < tokens.length && ["--", "-p"].includes(tokens[i])) i++;
    } else if (["exec", "nohup"].includes(name) && tokens[i] === "--") {
      i++;
    }
  }
  const rest = tokens.slice(i);
  while (["&", "."].includes(rest[0])) rest.shift();
  if (rest.length) rest[0] = executableName(rest[0]);
  return rest;
}

const OPTIONS_WITH_VALUES = new Set([
  "-c", "-C", "--git-dir", "--work-tree", "--namespace",
  "--prefix", "--cache", "--registry", "--cwd", "--dir",
]);

function canonicalize(tokens: string[]): string[] {
  if (tokens.length < 2) return tokens;
  const result = [tokens[0]];
  let i = 1;
  while (i < tokens.length && tokens[i].startsWith("-")) {
    const option = tokens[i];
    i++;
    if (!option.includes("=") && OPTIONS_WITH_VALUES.has(option) && i < tokens.length) i++;
  }
  return [...result, ...tokens.slice(i)];
}

function orderedMatch(tokens: string[], pattern: string[]): boolean {
  if (!tokens.length || !pattern.length || pattern.length > tokens.length) return false;
  return pattern.every((wanted, index) => {
    // A value the shell decides at run time could be this word: fail closed. A dynamic
    // program only stands in for one when the rest of a multi-word pattern matches.
    if (isDynamic(tokens[index]) && (index > 0 || pattern.length > 1)) return true;
    const actual = index === 0 ? executableName(tokens[index]) : tokens[index].toLowerCase();
    const expected = index === 0 ? executableName(wanted) : wanted.toLowerCase();
    return ungrouped(actual) === ungrouped(expected);
  });
}

/**
 * A dry run changes nothing, so it does not reach the finish line: `--dry-run` before any
 * `--` (`npm publish --dry-run`, `git push --dry-run`, `cargo publish --dry-run`), and
 * `git push -n`. Elsewhere `-n` means something else (`git commit -n` skips hooks).
 */
function isDryRun(tokens: string[]): boolean {
  const end = tokens.indexOf("--");
  const options = (end < 0 ? tokens : tokens.slice(0, end)).slice(1).map((token) => token.toLowerCase());
  if (options.includes("--dry-run")) return true;
  return executableName(tokens[0] ?? "") === "git" && options[0] === "push" && options.includes("-n");
}

/** Commands `find` runs through -exec/-execdir/-ok/-okdir. */
function findExecCommands(tokens: string[]): string[] {
  if (!tokens.length || executableName(tokens[0]) !== "find") return [];
  const out: string[] = [];
  for (let i = 1; i < tokens.length; i++) {
    if (!FIND_EXEC.has(tokens[i])) continue;
    const start = i + 1;
    let end = start;
    while (end < tokens.length && ![";", "\\;", "+"].includes(tokens[end])) end++;
    if (end > start) out.push(tokens.slice(start, end).join(" "));
    i = end;
  }
  return out;
}

/** A token whose value is only known when the shell runs: a variable or a command substitution. */
function isDynamic(token: string): boolean {
  return /\$[A-Za-z_{(]|`/.test(token);
}

/** `$(which git)`, `$(command -v git)` and their backtick forms name the program they print. */
function resolveLookups(raw: string): string {
  return raw
    .replace(/\$\(\s*(?:which|command\s+-v|type\s+-p)\s+([A-Za-z0-9_.\/-]+)\s*\)/g, "$1")
    .replace(/`\s*(?:which|command\s+-v|type\s+-p)\s+([A-Za-z0-9_.\/-]+)\s*`/g, "$1");
}

/** Replace `$NAME` / `${NAME}` tokens with values assigned earlier in the same command. */
function substitute(tokens: string[], vars: Map<string, string>): string[] {
  return tokens.map((token) => {
    const ref = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(token);
    const name = ref?.[1] ?? ref?.[2];
    return name != null && vars.has(name) ? vars.get(name)! : token;
  });
}

/** PowerShell's eval: `Invoke-Expression` and its alias `iex`. */
const INVOKE_EXPRESSION = new Set(["invoke-expression", "iex"]);
/** `Start-Process` (aliases `start`, `saps`) options that take a value; the rest are switches. */
const START_PROCESS_VALUES = new Set(["-filepath", "-argumentlist", "-workingdirectory", "-verb", "-windowstyle", "-credential",
  "-redirectstandardinput", "-redirectstandardoutput", "-redirectstandarderror", "-environment"]);

/** `-EncodedCommand` and the prefixes PowerShell accepts for it (`-e`, `-ec`, `-enc`, ...). */
function isEncodedCommandFlag(token: string): boolean {
  const value = token.toLowerCase();
  return value === "-ec" || (value.length >= 2 && "-encodedcommand".startsWith(value));
}

/** The script of `powershell -EncodedCommand <base64>`: UTF-16LE text, or null when it does not decode. */
function decodedScript(value: string | undefined): string | null {
  if (!value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const text = Buffer.from(value, "base64").toString("utf16le");
  return text.trim() ? text : null;
}

/** The program and arguments `Start-Process` starts: `-FilePath`/first operand, `-ArgumentList`/second operand. */
function startedProcess(tokens: string[]): string[] {
  if (!tokens.length || !["start-process", "start", "saps"].includes(executableName(tokens[0]))) return [];
  const operands: string[] = [];
  let file: string | undefined;
  let list: string | undefined;
  for (let i = 1; i < tokens.length; i++) {
    const option = tokens[i].toLowerCase();
    if (option.startsWith("-") && option.length > 1) {
      const value = START_PROCESS_VALUES.has(option) ? tokens[++i] : undefined;
      if (option === "-filepath") file = value;
      if (option === "-argumentlist") list = value;
    } else operands.push(tokens[i]);
  }
  file ??= operands.shift();
  list ??= operands.length ? operands.join(" ") : undefined;
  return file ? [[file, ...(list ? [list.split(",").join(" ")] : [])].join(" ")] : [];
}

function nestedShellCommands(tokens: string[]): string[] {
  if (!tokens.length) return [];
  const program = executableName(tokens[0]);
  if (INVOKE_EXPRESSION.has(program)) {
    const script = tokens.slice(1).filter((token) => token.toLowerCase() !== "-command");
    return script.length ? [script.join(" ")] : [];
  }
  if (!SHELLS.has(program)) return [];
  if (program === "eval") return tokens.length > 1 ? [tokens.slice(1).join(" ")] : [];
  if (program === "powershell" || program === "pwsh") {
    const flag = tokens.findIndex(isEncodedCommandFlag);
    const script = flag >= 0 ? decodedScript(tokens[flag + 1]) : null;
    if (script) return [script];
  }
  const flag = tokens.findIndex((token) => {
    const value = token.toLowerCase();
    return value === "-command" || value === "/c" || /^-[a-z]*c[a-z]*$/.test(value);
  });
  return flag >= 0 && tokens[flag + 1] ? [tokens.slice(flag + 1).join(" ")] : [];
}

function commandSubstitutions(raw: string): string[] {
  const out: string[] = [];
  let quote = "";
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (ch === "'") {
      if (!quote) quote = ch;
      else if (quote === ch) quote = "";
      continue;
    }
    if (ch === '"') {
      if (!quote) quote = ch;
      else if (quote === ch) quote = "";
      continue;
    }
    if (quote === "'") continue;
    if (ch === "`") {
      const end = raw.indexOf("`", i + 1);
      if (end > i + 1) out.push(raw.slice(i + 1, end).trim());
      if (end >= 0) i = end;
      continue;
    }
    if (ch === "$" && raw[i + 1] === "(") {
      let depth = 1;
      let nestedQuote = "";
      let j = i + 2;
      for (; j < raw.length && depth > 0; j++) {
        const next = raw[j];
        if ((next === "'" || next === '"') && (!nestedQuote || nestedQuote === next)) {
          nestedQuote = nestedQuote ? "" : next;
        } else if (!nestedQuote && next === "(") depth++;
        else if (!nestedQuote && next === ")") depth--;
      }
      if (depth === 0) {
        const value = raw.slice(i + 2, j - 1).trim();
        if (value) out.push(value);
        i = j - 1;
      }
    }
  }
  return out;
}

/**
 * True when a shell (or a remote one, through ssh) may be reading commands from stdin,
 * so a here-document fed to the line could run: `bash <<EOF`, `cat <<EOF | sh`,
 * `ssh host <<EOF`. A shell given its commands with `-c` reads none from stdin.
 */
function shellReadsStdin(segments: string[]): boolean {
  return segments.some((raw) => {
    const tokens = tokenizeCommand(raw);
    return tokens.some((token, i) => {
      const name = executableName(token);
      if (name === "ssh") return true;
      if (INVOKE_EXPRESSION.has(name)) return nestedShellCommands(tokens.slice(i)).length === 0;
      if (!SHELLS.has(name) || name === "eval") return false;
      return nestedShellCommands(tokens.slice(i)).length === 0;
    });
  });
}

/** Commands an unquoted here-document still runs: its `$(...)` and backtick substitutions. Quotes are literal there. */
function heredocCommands(heredocs: Heredoc[], segments: string[]): string[] {
  if (shellReadsStdin(segments)) return heredocs.flatMap((doc) => splitCommand(doc.body));
  return heredocs.filter((doc) => !doc.quoted).flatMap((doc) => commandSubstitutions(doc.body.replace(/['"]/g, " ")));
}

/** What `echo` or `printf` writes, as text: `printf`'s `\n` escapes become lines, a `%s` format prints its arguments. */
function printedText(tokens: string[]): string | null {
  const name = executableName(tokens[0] ?? "");
  if (name === "write-output") return tokens.slice(1).join("\n");
  if (name === "echo") return tokens.slice(1).filter((token, i, all) => !(/^-[neE]+$/.test(token) && all.slice(0, i).every((t) => /^-[neE]+$/.test(t)))).join(" ").replace(/\\n/g, "\n");
  if (name !== "printf" || tokens.length < 2) return null;
  const [format, ...args] = tokens.slice(1);
  return (format.includes("%") ? args.join("\n") : format).replace(/\\n/g, "\n");
}

/**
 * Commands a shell reads on stdin: what `echo`/`printf` pipes into it (`echo git push | sh`) and a here-string
 * (`bash <<< 'git push'`). Like a here-document, the text counts only when a shell may read it.
 */
function stdinCommands(segments: string[]): string[] {
  if (!shellReadsStdin(segments)) return [];
  return segments.flatMap((raw) => {
    const tokens = tokenizeCommand(raw);
    // PowerShell writes a bare string to the pipeline: `'git push' | iex`.
    const printed = /^['"]/.test(raw) && tokens.length === 1 ? tokens[0] : printedText(tokens);
    if (printed != null) return splitCommand(printed);
    if (!shellReadsStdin([raw])) return [];
    const at = tokens.findIndex((token) => token.startsWith("<<<"));
    if (at < 0) return [];
    const text = tokens[at] === "<<<" ? tokens[at + 1] : tokens[at].slice(3);
    return text ? splitCommand(text.replace(/\\n/g, "\n")) : [];
  });
}

/**
 * Commands the whole line hands to something that runs them, beyond its own segments: here-document bodies and
 * text a shell reads on stdin, and the bodies of `{ ... }` groups, functions and script blocks.
 */
function linesRun(command: string, segments: string[], heredocs: Heredoc[]): string[] {
  return [...heredocCommands(heredocs, segments), ...stdinCommands(segments), ...braceBodies(command)];
}

/**
 * Commands one segment runs through another program: a shell's `-c` script, `eval`/`Invoke-Expression`, an
 * encoded PowerShell script, `find -exec`, `Start-Process`, and `$(...)` or backtick substitutions.
 */
/** Commands package runners execute; package selection flags are not executable arguments. */
function packageRunnerCommands(tokens: string[]): string[] {
  const name = executableName(tokens[0] ?? "");
  const words = ["npx", "bunx"].includes(name) ? tokens : canonicalize(tokens);
  let i = 1;
  if (["npm", "pnpm", "yarn", "bun"].includes(name)) {
    const verbs = name === "npm" ? ["exec", "x"] : name === "bun" ? ["x"] : ["dlx"];
    if (!verbs.includes(words[i])) return [];
    i++;
  } else if (name !== "npx" && name !== "bunx") return [];
  const values = new Set(["--package", "-p", "--cache", "--registry", "--userconfig", "--prefix", "--cwd", "--dir", "--shell", "--script-shell"]);
  while (i < words.length) {
    const word = words[i++];
    if (word === "--") break;
    if (word === "-c" || word === "--call") return words[i] ? splitCommand(words[i]) : [];
    if (word.startsWith("--call=")) return splitCommand(word.slice(7));
    if (["--help", "-h", "--version", "-v"].includes(word)) return [];
    if (!word.startsWith("-")) { i--; break; }
    if (values.has(word)) i++;
  }
  if (i >= words.length) return [];
  const command = words.slice(i);
  // The documented package-name executable convention, with a pinned version removed.
  const packageName = command[0].replace(/^(@[^/]+\/[^@]+|[^@]+)@.+$/, "$1");
  command[0] = packageName.startsWith("@") ? packageName.slice(packageName.indexOf("/") + 1) : packageName;
  return [command.join(" ")];
}

function commandsRunBy(unwrapped: string[], raw: string): string[] {
  return [...nestedShellCommands(unwrapped), ...findExecCommands(unwrapped), ...startedProcess(unwrapped), ...commandSubstitutions(raw), ...packageRunnerCommands(unwrapped)];
}

/**
 * A segment as a POSIX shell reads its backslashes: unquoted, `\x` is `x` (`git pu\sh` runs `git push`); in
 * double quotes only `\$`, `` \` ``, `\"` and `\\` lose the backslash; in single quotes nothing changes.
 * PowerShell and cmd.exe keep backslashes (Windows paths), so the segment is judged both ways.
 */
function posixUnescaped(raw: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === "'") {
      if (ch === "'") quote = "";
      out += ch;
    } else if (ch === "\\" && i + 1 < raw.length && (!quote || /[$`"\\]/.test(raw[i + 1]))) {
      out += raw[++i];
    } else {
      if (ch === quote) quote = "";
      else if (!quote && (ch === "'" || ch === '"')) quote = ch;
      out += ch;
    }
  }
  return out;
}

export function analyzeCommand(command: string, patterns: string[] = []): CommandMatch {
  const segments: CommandSegment[] = [];
  const vars = new Map<string, string>();
  const heredocs: Heredoc[] = [];
  const pending = splitCommand(command, heredocs);
  pending.push(...linesRun(command, pending, heredocs));
  const seen = new Set(pending);
  for (let i = 0; i < pending.length; i++) {
    const raw = pending[i];
    const unescaped = raw.includes("\\") ? posixUnescaped(raw) : raw;
    if (!seen.has(unescaped)) {
      seen.add(unescaped);
      pending.push(unescaped);
    }
    const tokens = tokenizeCommand(raw);
    if (tokens.length && tokens.every((token) => ASSIGNMENT.test(token))) {
      for (const token of tokens) {
        const at = token.indexOf("=");
        vars.set(token.slice(0, at), token.slice(at + 1));
      }
    }
    const unwrapped = unwrap(substitute(tokenizeCommand(resolveLookups(raw)), vars));
    const normalized = canonicalize(unwrapped);
    segments.push({ raw, tokens, normalized });
    pending.push(...commandsRunBy(unwrapped, raw));
  }

  const matchedPatterns: string[] = [];
  for (const pattern of patterns) {
    const wanted = canonicalize(unwrap(tokenizeCommand(pattern)));
    if (segments.some((segment) => !isDryRun(segment.normalized) && orderedMatch(segment.normalized, wanted))) matchedPatterns.push(pattern);
  }
  return { matched: matchedPatterns.length > 0, patterns: matchedPatterns, segments };
}

export function isStructuredCommandMatch(command: string, patterns: string[] | undefined): boolean {
  return !!patterns?.length && analyzeCommand(command, patterns).matched;
}
