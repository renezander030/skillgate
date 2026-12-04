import fs from "node:fs";
import vm from "node:vm";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  type Spec,
  type Gate,
  type GateWhen,
  type PhaseGate,
  type TrivyGate,
  type GlobOptions,
  type CommandGate,
  INSTRUCTION_TOOL_IDS,
  toolId,
  DEFAULT_PHASE_FILE,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_MAX_BYTES,
  DEFAULT_NOT_EMPTY_MIN,
  DEFAULT_RUN_TIMEOUT_MS,
  DIFF_GATE_TYPES,
} from "./spec.js";
import { checkDrift, DEFAULT_THRESHOLD, TOOL_SPECS } from "./drift.js";
import { readFileAtRef, listFilesAtRef, matchesGlob, scanFiles, inScan, changedFiles, currentBranch, baseLabel, repoRelativePath, blobsAtRef, hashBlob, hashWorkingFiles, commitSignatures, commitSubjects, unpushedCommits } from "./git.js";
import { findImports, packageName, nearestManifest, isDeclared } from "./imports.js";
import { checkInstructionRefs } from "./refs.js";
import { checkManifest, SUPPORTED_MANIFESTS } from "./deps.js";
import { isStructuredCommandMatch } from "./command.js";
import { runShellCommand } from "./process.js";
import { checkSecrets } from "./secrets.js";
import { checkOsvScanner, checkSecretsInFiles } from "./scanners.js";
import { checkReview } from "./review.js";

export interface GateResult {
  id: string;
  type: string;
  ok: boolean;
  reason: string;
  /** Explicit execution state; `not-run` is always blocking, `skipped` never is. */
  status?: "pass" | "fail" | "not-run" | "skipped" | "warn";
  durationMs?: number;
  /** Workspace-relative file (and 1-based line) a failure points at, when known. */
  location?: { file: string; line?: number };
}

export interface RunResult {
  passed: boolean;
  results: GateResult[];
  failed: GateResult[];
  durationMs?: number;
  timeoutMs?: number;
}

/** Evaluation context. `baseRef` is the git ref diff-aware gates compare against. */
export interface RunOptions {
  baseRef?: string;
  /** Override the spec's total wall-clock budget for this run. */
  timeoutMs?: number;
  /** Internal per-gate cap derived from the remaining total budget. */
  remainingMs?: number;
  /** Absolute run deadline, shared with phase dependencies. */
  deadline?: number;
  /** The finish-line command being judged, for `when.command`. Unset = every gate applies. */
  command?: string;
  /** The agent tool call being judged (see `gatedTools`), for `when.tool`. */
  tool?: string;
  /** Treat a glob that matches no files as a pass (built-in audit defaults only). */
  allowEmptyGlobs?: boolean;
  /** Internal: every gate in the spec by id, for `phase` gates. */
  gates?: Map<string, Gate>;
  /** Internal: results already computed in this run, so a required gate runs once. */
  memo?: Map<string, GateResult>;
  spec?: Spec;
}

export interface PhaseStatus {
  /** The phase being evaluated. */
  phase: string;
  /** Required gates (cumulative through `phase`) that currently fail. */
  failed: GateResult[];
  /** Every required gate id, in phase order. */
  required: string[];
  error?: string;
}

/** Id of the active phase: the marker file's first line, or the first phase when there is none. */
export function currentPhase(gate: PhaseGate, cwd: string): string {
  const file = path.resolve(cwd, gate.current ?? DEFAULT_PHASE_FILE);
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split(/\r?\n/)[0]?.trim() : "";
  return text || gate.phases[0].id;
}

/**
 * Evaluate what being in `target` requires: every gate listed by that phase and by
 * each earlier one must pass now. Stateless: nothing is read but the policy and
 * the workspace, so an agent cannot mark a phase done without doing it.
 */
export function evaluatePhase(gate: PhaseGate, target: string, cwd: string, opts: RunOptions): PhaseStatus {
  const phaseOpts = { ...opts, deadline: opts.deadline ?? Date.now() + (opts.remainingMs ?? opts.timeoutMs ?? opts.spec?.timeout ?? DEFAULT_RUN_TIMEOUT_MS) };
  const index = gate.phases.findIndex((phase) => phase.id === target);
  if (index < 0) {
    return { phase: target, failed: [], required: [], error: `unknown phase ${target} (phases: ${gate.phases.map((p) => p.id).join(", ")})` };
  }
  const required = [...new Set(gate.phases.slice(0, index + 1).flatMap((phase) => phase.requires ?? []))];
  const failed: GateResult[] = [];
  for (const id of required) {
    const dep = opts.gates?.get(id);
    if (!dep) {
      failed.push({ id, type: "missing", ok: false, reason: `no gate with id ${id}` });
      continue;
    }
    const result = runOne(dep, cwd, phaseOpts);
    if (!result.ok) failed.push(result);
  }
  return { phase: target, failed, required };
}

/** checkGate with the per-run memo, so a gate required by a phase is evaluated once. */
function runOne(gate: Gate, cwd: string, opts: RunOptions): GateResult {
  const cached = opts.memo?.get(gate.id);
  if (cached) return cached;
  const remainingMs = opts.deadline == null ? opts.remainingMs : opts.deadline - Date.now();
  const started = Date.now();
  const result: GateResult = remainingMs != null && remainingMs <= 0
    ? { id: gate.id, type: gate.type, ok: false, status: "not-run", reason: "not run: overall timeout exhausted", durationMs: 0 }
    : checkGate(gate, cwd, { ...opts, remainingMs });
  result.status ??= result.ok ? "pass" : "fail";
  // A warn-level gate reports its failure but never fails the run.
  if (gate.level === "warn" && (result.status === "fail" || result.status === "not-run")) {
    result.ok = true;
    result.status = "warn";
    result.reason = `warning: ${result.reason}`;
  }
  result.durationMs ??= Date.now() - started;
  opts.memo?.set(gate.id, result);
  return result;
}

const DEFAULT_TRIVY_SCANNERS: NonNullable<TrivyGate["scanners"]> = ["vuln", "secret"];
const DEFAULT_TRIVY_SEVERITY: NonNullable<TrivyGate["severity"]> = ["CRITICAL"];

/**
 * Changed files for a command gate: `SKILLGATE_CHANGED_FILES` names a temporary
 * file listing the existing files changed versus the base (one per line, filtered
 * by the gate's `when.changed` globs), and `SKILLGATE_CHANGED_COUNT` holds the
 * count. Both are unset when no base resolves, so a command can fall back to a
 * full run instead of checking nothing.
 */
function changedFilesEnv(gate: CommandGate, cwd: string, baseRef: string | undefined): { env: NodeJS.ProcessEnv; cleanup: () => void } | null {
  if (!baseRef) return null;
  const all = changedFiles(cwd, baseRef);
  if (all == null) return null;
  const globs = gate.when?.changed;
  const files = all
    .filter((file) => !globs || globs.some((glob) => matchesGlob(file, glob)))
    .filter((file) => fs.existsSync(path.resolve(cwd, file)))
    .sort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillgate-changed-"));
  const list = path.join(dir, "changed-files.txt");
  fs.writeFileSync(list, files.map((file) => file + "\n").join(""));
  return {
    env: { SKILLGATE_CHANGED_FILES: list, SKILLGATE_CHANGED_COUNT: String(files.length) },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** Line matching and whole-text matching, run in a context the deadline can interrupt. */
const LINES = new vm.Script(`(() => {
  const lines = text.split("\\n"), hits = [];
  for (let i = 0; i < lines.length && hits.length < limit; i++) if (re.test(lines[i])) hits.push(i);
  return hits;
})()`);
const TEST = new vm.Script("re.test(text)");

/**
 * A gate's pattern as the Scanner matches it: g and y are dropped, so `lastIndex` cannot advance between
 * `.test` calls and one regex serves every line and every file.
 */
function scanPattern(pattern: string, flags: string | undefined): RegExp {
  return new RegExp(pattern, (flags ?? "").replace(/[gy]/g, ""));
}

/** A pattern gate hit a read limit; the gate fails with this message. */
class ScanLimit extends Error {}

/** Reads text for pattern gates, enforcing the per-file size cap and the run deadline. */
class Scanner {
  private readonly maxBytes: number;
  private readonly deadline: number;
  scanned = 0;

  constructor(maxBytes: number | undefined, remainingMs: number | undefined) {
    this.maxBytes = maxBytes ?? DEFAULT_MAX_BYTES;
    this.deadline = Date.now() + (remainingMs ?? Number.POSITIVE_INFINITY);
  }

  private tick(total: number): void {
    if (Date.now() > this.deadline) throw new ScanLimit(`timed out after scanning ${this.scanned} of ${total} files`);
  }

  private cap(label: string, bytes: number): void {
    if (bytes > this.maxBytes) {
      throw new ScanLimit(`${label} is ${bytes} bytes, over the ${this.maxBytes}-byte scan limit — add it to ignore or raise maxBytes`);
    }
  }

  /** Working-tree text, or null when the file cannot be read (gone, a directory). */
  file(cwd: string, rel: string, total: number): string | null {
    this.tick(total);
    const full = path.resolve(cwd, rel);
    let size: number;
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) throw new ScanLimit(`${rel} is not a regular file`);
      size = stat.size;
    } catch (error: any) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    this.cap(rel, size);
    this.scanned++;
    return fs.readFileSync(full, "utf8");
  }

  /**
   * 0-based indexes of the lines of `text` that match `re`, at most `limit` of them. Matching
   * runs under the run deadline, so a pattern that backtracks catastrophically fails the gate
   * instead of wedging the hook past its host's timeout.
   */
  matchingLines(text: string, re: RegExp, label: string, limit = Number.POSITIVE_INFINITY): number[] {
    return Array.from(this.bounded(LINES, { text, re, limit }, re, label) as number[]);
  }

  /** Whether `re` matches anywhere in `text`, under the run deadline. */
  test(text: string, re: RegExp, label: string): boolean {
    return this.bounded(TEST, { text, re }, re, label) as boolean;
  }

  private context?: vm.Context;

  private bounded(script: vm.Script, values: Record<string, unknown>, re: RegExp, label: string): unknown {
    const left = this.deadline - Date.now();
    if (left <= 0) throw new ScanLimit(`timed out before matching ${label}`);
    const context = Object.assign(this.context ??= vm.createContext({}), values);
    if (left === Number.POSITIVE_INFINITY) return script.runInContext(context);
    try {
      return script.runInContext(context, { timeout: Math.max(1, Math.ceil(left)) });
    } catch (error: any) {
      if (error?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
        throw new ScanLimit(`/${re.source}/ did not finish matching ${label} before the run deadline — simplify the pattern (nested quantifiers backtrack) or raise timeout`);
      }
      throw error;
    }
  }

  /** Text as of a git ref, or null when the file did not exist there. */
  atRef(cwd: string, ref: string, rel: string, total: number): string | null {
    this.tick(total);
    const historical = repoRelativePath(cwd, path.resolve(cwd, rel));
    if (!historical) throw new Error(`cannot resolve baseline path: ${rel}`);
    const text = readFileAtRef(cwd, ref, historical, true);
    if (text != null) this.cap(`${rel} at ${ref.slice(0, 12)}`, Buffer.byteLength(text));
    return text;
  }
}

/**
 * A glob gate whose glob matches nothing fails, since a typo'd glob would otherwise pass
 * forever as a no-op. The gate's `allowEmpty` or the run's `allowEmptyGlobs` (the audit's
 * guessed defaults) waives that; then the gate goes on to judge the empty set.
 */
function emptyGlobFails(gate: GlobOptions, opts: RunOptions): boolean {
  return !gate.allowEmpty && !opts.allowEmptyGlobs;
}

function noOp(base: { id: string; type: string }, glob: string): GateResult {
  return { ...base, ok: false, reason: `glob ${glob} matches no files — the gate would pass as a no-op (fix the glob or set allowEmpty: true)` };
}

/** What a failure reason quotes of a command's output: its last `lines` lines (stderr, else stdout) on one line. */
function outputTail(output: { stderr?: unknown; stdout?: unknown }, lines: number): string {
  return String(output.stderr || output.stdout || "").trim().split("\n").slice(-lines).join(" ");
}

function formatTrivyCommand(bin: string, args: string[]): string {
  return [bin, ...args].join(" ");
}

function runTrivyCommand(bin: string, args: string[], cwd: string, timeout: number): { ok: true; stdout: string } | { ok: false; reason: string } {
  const result = spawnSync(bin, args, {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: 10 * 1024 * 1024,
  });
  const command = formatTrivyCommand(bin, args);
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, reason: `${bin} not found — install Trivy or set the gate's trivy path` };
    if (code === "ETIMEDOUT") return { ok: false, reason: `command timed out after ${timeout}ms: ${command}` };
    return { ok: false, reason: `${command} failed: ${result.error.message}` };
  }
  if (result.signal === "SIGTERM") return { ok: false, reason: `command timed out after ${timeout}ms: ${command}` };
  if ((result.status ?? 1) !== 0) {
    const tail = outputTail(result, 3);
    return { ok: false, reason: `${command} failed${tail ? `: ${tail}` : ""}` };
  }
  return { ok: true, stdout: String(result.stdout || "") };
}

const SEVERITY_ORDER = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"];

/**
 * Count vulnerabilities at every severity after the blocking scan passed, so a pass
 * never reads as "nothing found" while lower-severity findings ship. Informational:
 * the blocking decision was already made by the severity-filtered scan.
 */
function trivySummary(bin: string, target: string, blocking: string[], ignoreUnfixed: boolean | undefined, cwd: string, timeout: number): string {
  const args = ["fs", "--scanners", "vuln", "--format", "json", "--exit-code", "0", "--no-progress"];
  if (ignoreUnfixed) args.push("--ignore-unfixed");
  args.push(target);
  const res = runTrivyCommand(bin, args, cwd, timeout);
  if (!res.ok) return "severity summary unavailable";
  const counts = new Map<string, number>();
  try {
    const report = JSON.parse(res.stdout);
    for (const result of Array.isArray(report?.Results) ? report.Results : []) {
      for (const vuln of Array.isArray(result?.Vulnerabilities) ? result.Vulnerabilities : []) {
        const severity = String(vuln?.Severity ?? "UNKNOWN").toUpperCase();
        counts.set(severity, (counts.get(severity) ?? 0) + 1);
      }
    }
  } catch {
    return "severity summary unavailable";
  }
  const below = SEVERITY_ORDER.filter((s) => !blocking.includes(s) && counts.get(s)).map((s) => `${counts.get(s)} ${s}`);
  return below.length ? `not blocking: ${below.join(", ")}` : "no findings below the threshold";
}

/**
 * Existing regular files changed versus the base, inside `target` and matching the
 * gate's `when.changed` globs. Null when git cannot list them.
 */
function changedFilesIn(gate: TrivyGate, cwd: string, baseRef: string, target: string): string[] | null {
  const all = changedFiles(cwd, baseRef);
  if (all == null) return null;
  const root = path.resolve(cwd, target);
  const globs = gate.when?.changed;
  return all
    .filter((file) => !globs || globs.some((glob) => matchesGlob(file, glob)))
    .filter((file) => {
      const full = path.resolve(cwd, file);
      if (full !== root && !full.startsWith(root + path.sep)) return false;
      try {
        return fs.lstatSync(full).isFile();
      } catch {
        return false;
      }
    })
    .sort();
}

function checkTrivyGate(gate: TrivyGate, cwd: string, remainingMs?: number, baseRef?: string): GateResult {
  const base = { id: gate.id, type: gate.type };
  const trivy = gate.trivy ?? "trivy";
  const started = Date.now();
  const configuredTimeout = gate.timeout ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const nextTimeout = () => Math.max(1, Math.min(configuredTimeout, (remainingMs ?? Number.POSITIVE_INFINITY) - (Date.now() - started)));
  const target = gate.target ?? ".";
  const scanners = gate.scanners ?? DEFAULT_TRIVY_SCANNERS;
  const ran: string[] = [];

  if (scanners.includes("secret") && gate.changed) {
    if (!baseRef) return { ...base, ok: false, reason: NO_BASE_REASON };
    const files = changedFilesIn(gate, cwd, baseRef, target);
    if (files == null) return { ...base, ok: false, reason: "cannot list the files changed against the base" };
    const verdict = checkSecretsInFiles(trivy, files, cwd, nextTimeout());
    if (!verdict.ok) return { ...base, ok: false, reason: verdict.reason };
    ran.push(verdict.reason);
  } else if (scanners.includes("secret")) {
    const args = ["fs", "--scanners", "secret", "--exit-code", "1", "--no-progress", target];
    ran.push("secret");
    const res = runTrivyCommand(trivy, args, cwd, nextTimeout());
    if (!res.ok) return { ...base, ok: false, reason: res.reason };
  }

  if (scanners.includes("vuln")) {
    const severity = gate.severity ?? DEFAULT_TRIVY_SEVERITY;
    const args = ["fs", "--scanners", "vuln", "--severity", severity.join(","), "--exit-code", "1", "--no-progress"];
    if (gate.ignoreUnfixed) args.push("--ignore-unfixed");
    args.push(target);
    ran.push(`vuln:${severity.join(",")}`);
    const res = runTrivyCommand(trivy, args, cwd, nextTimeout());
    if (!res.ok) return { ...base, ok: false, reason: res.reason };
    if (gate.summary !== false) ran.push(trivySummary(trivy, target, severity, gate.ignoreUnfixed, cwd, nextTimeout()));
  }

  if (gate.sbom !== false) {
    const args = ["fs", "--format", "cyclonedx", "--no-progress", target];
    ran.push("sbom:cyclonedx");
    const res = runTrivyCommand(trivy, args, cwd, nextTimeout());
    if (!res.ok) return { ...base, ok: false, reason: res.reason };
    if (!res.stdout.trim()) return { ...base, ok: false, reason: `${formatTrivyCommand(trivy, args)} produced an empty SBOM` };
  }

  return { ...base, ok: true, reason: `trivy passed (${ran.join(", ")}) on ${target}` };
}

/** Every diff gate fails closed without a base: nothing to compare against is never a pass. */
const NO_BASE_REASON = "no git base ref to diff against — pass --base <ref> or run in a repo with an upstream (fail-closed)";

/** A commit as reasons show it: short sha, an optional note, then the quoted subject. */
function commitLabel(commit: { sha: string; subject: string }, note?: string): string {
  return `${commit.sha.slice(0, 12)}${note ? ` ${note}` : ""} "${commit.subject}"`;
}

/** The first `n` items as a comma list, with an ellipsis when more were left out. */
function sample<T>(items: T[], n: number, show: (item: T) => string = String): string {
  return `${items.slice(0, n).map(show).join(", ")}${items.length > n ? " …" : ""}`;
}

function checkGate(gate: Gate, cwd: string, opts: RunOptions): GateResult {
  const base = { id: gate.id, type: gate.type };
  if (DIFF_GATE_TYPES.has(gate.type) && !opts.baseRef) return { ...base, ok: false, reason: NO_BASE_REASON };
  // Set for every diff gate (checked above).
  const diffBase = opts.baseRef as string;
  try {
    switch (gate.type) {
      case "file-exists": {
        const files = Array.isArray(gate.file) ? gate.file : [gate.file];
        const missing = files.filter((f) => !fs.existsSync(path.resolve(cwd, f)));
        return missing.length
          ? { ...base, ok: false, reason: `missing: ${missing.join(", ")}`, location: { file: missing[0] } }
          : { ...base, ok: true, reason: `present: ${files.join(", ")}` };
      }
      case "file-contains": {
        const full = path.resolve(cwd, gate.file);
        if (!fs.existsSync(full)) return { ...base, ok: false, reason: `file not found: ${gate.file}`, location: { file: gate.file } };
        const re = new RegExp(gate.pattern, gate.flags ?? "");
        const scan = new Scanner(gate.maxBytes, opts.remainingMs);
        const text = scan.file(cwd, gate.file, 1);
        if (text == null) return { ...base, ok: false, reason: `file could not be read: ${gate.file}`, location: { file: gate.file } };
        return scan.test(text, re, gate.file)
          ? { ...base, ok: true, reason: `${gate.file} matches /${gate.pattern}/` }
          : { ...base, ok: false, reason: `${gate.file} missing /${gate.pattern}/`, location: { file: gate.file } };
      }
      case "absent": {
        const re = scanPattern(gate.pattern, gate.flags);
        const files = scanFiles(cwd, gate.glob, gate.ignore);
        if (files.length === 0 && emptyGlobFails(gate, opts)) return noOp(base, gate.glob);
        const scan = new Scanner(gate.maxBytes, opts.remainingMs);
        for (const f of files) {
          const text = scan.file(cwd, f, files.length);
          if (text == null) return { ...base, ok: false, reason: `matched file disappeared: ${f}`, location: { file: f } };
          const [hit] = scan.matchingLines(text, re, f, 1);
          if (hit != null) return { ...base, ok: false, reason: `${f}:${hit + 1} matches /${gate.pattern}/`, location: { file: f, line: hit + 1 } };
        }
        return { ...base, ok: true, reason: `no /${gate.pattern}/ in ${gate.glob} (${files.length} files)` };
      }
      case "command": {
        const timeout = Math.max(1, Math.min(gate.timeout ?? DEFAULT_COMMAND_TIMEOUT_MS, opts.remainingMs ?? Number.POSITIVE_INFINITY));
        const changed = changedFilesEnv(gate, cwd, opts.baseRef);
        let result;
        try {
          result = runShellCommand(gate.run, cwd, timeout, changed?.env);
        } finally {
          changed?.cleanup();
        }
        if (result.timedOut) return { ...base, ok: false, reason: `command timed out after ${timeout}ms` };
        if (result.outputLimited) return { ...base, ok: false, reason: "command exceeded output limit" };
        if (result.error) return { ...base, ok: false, reason: `\`${gate.run}\` failed: ${result.error.message}` };
        if (result.status === 0) return { ...base, ok: true, reason: `\`${gate.run}\` exited 0` };
        const tail = outputTail(result, 2);
        return { ...base, ok: false, reason: `\`${gate.run}\` failed${tail ? `: ${tail}` : ` with exit ${result.status ?? 1}`}` };
      }
      case "trivy":
        return checkTrivyGate(gate, cwd, opts.remainingMs, opts.baseRef);
      case "osv-scanner": {
        const timeout = Math.max(1, Math.min(gate.timeout ?? DEFAULT_COMMAND_TIMEOUT_MS, opts.remainingMs ?? Number.POSITIVE_INFINITY));
        return { ...base, ...checkOsvScanner(gate, cwd, timeout) };
      }
      case "trufflehog":
        return { ...base, ...checkSecrets(gate, cwd, opts.remainingMs) };
      case "review":
        return { ...base, ...checkReview(gate.file, opts.spec ?? { gates: [gate] }, cwd, opts.baseRef) };
      case "evidence": {
        const full = path.resolve(cwd, gate.file);
        if (!fs.existsSync(full)) return { ...base, ok: false, reason: `evidence missing: ${gate.file}`, location: { file: gate.file } };
        const stat = fs.statSync(full);
        if (!stat.isFile()) return { ...base, ok: false, reason: `evidence is not a regular file: ${gate.file}`, location: { file: gate.file } };
        if (stat.size === 0) return { ...base, ok: false, reason: `evidence empty: ${gate.file}`, location: { file: gate.file } };
        fs.accessSync(full, fs.constants.R_OK);
        if (gate.newerThan) {
          const newer = scanFiles(cwd, gate.newerThan, gate.ignore)
            .filter((file) => path.resolve(cwd, file) !== full)
            .map((file) => ({ file, mtimeMs: fs.statSync(path.resolve(cwd, file)).mtimeMs }))
            .filter((entry) => entry.mtimeMs > stat.mtimeMs)
            .sort((a, b) => b.mtimeMs - a.mtimeMs);
          if (newer.length) {
            return {
              ...base,
              ok: false,
              reason: `evidence is stale: ${newer.length} file(s) matching ${gate.newerThan} changed after ${gate.file} was written: ${sample(newer, 3, (n) => n.file)} — rerun and rewrite the evidence`,
              location: { file: gate.file },
            };
          }
          return { ...base, ok: true, reason: `evidence present and newer than ${gate.newerThan}: ${gate.file}` };
        }
        return { ...base, ok: true, reason: `evidence present: ${gate.file}` };
      }
      case "instruction-sync": {
        const threshold = gate.threshold ?? DEFAULT_THRESHOLD;
        const res = checkDrift(cwd, threshold);
        const uncovered = (gate.require ?? []).map(toolId).filter((id) => !res.entries.some((e) => toolId(e.tool) === id));
        if (uncovered.length) {
          const names = uncovered.map((id) => {
            const spec = TOOL_SPECS[INSTRUCTION_TOOL_IDS.indexOf(id)];
            return `${spec.name} (${spec.patterns[0]})`;
          });
          const shadow = uncovered.includes("claude-code") && fs.existsSync(path.resolve(cwd, "CLAUDE.local.md"))
            ? "; CLAUDE.local.md without CLAUDE.md also turns off Claude Code's AGENTS.md fallback"
            : "";
          return {
            ...base,
            ok: false,
            reason: `no instruction file for ${names.join(", ")} — the tool may never load the shared rules${shadow} (run \`skillgate sync --create ${uncovered.join(",")}\`)`,
          };
        }
        if (res.entries.length === 0) {
          return { ...base, ok: true, reason: `no agent instruction files found` };
        }
        if (res.drifted === 0) {
          return { ...base, ok: true, reason: `${res.entries.length} instruction files in sync with ${res.canonical}` };
        }
        const names = res.entries.filter((e) => e.status === "drifted").map((e) => e.tool);
        return {
          ...base,
          ok: false,
          reason: `${res.drifted} of ${res.entries.length} instruction files drifted from ${res.canonical}: ${names.join(", ")} (run \`skillgate sync\`)`,
        };
      }
      case "not-empty": {
        const full = path.resolve(cwd, gate.path);
        if (!fs.existsSync(full)) return { ...base, ok: false, reason: `directory not found: ${gate.path}` };
        const entries = fs.readdirSync(full);
        const min = gate.min ?? DEFAULT_NOT_EMPTY_MIN;
        if (entries.length < min) return { ...base, ok: false, reason: `directory has ${entries.length} entries, expected at least ${min}` };
        return { ...base, ok: true, reason: `directory has ${entries.length} entries` };
      }
      case "no-new":
      case "no-fewer": {
        const re = scanPattern(gate.pattern, gate.flags);
        const ignore = gate.ignore ?? [];
        const workFiles = scanFiles(cwd, gate.glob, ignore);
        const baseFiles = listFilesAtRef(cwd, diffBase, true).filter((p) => inScan(p, gate.glob, ignore));
        const union = [...new Set<string>([...workFiles, ...baseFiles])];
        if (union.length === 0 && emptyGlobFails(gate, opts)) return noOp(base, gate.glob);
        const scan = new Scanner(gate.maxBytes, opts.remainingMs);
        let baseCount = 0;
        let workCount = 0;
        let firstNew: { file: string; line: number } | undefined;
        let firstLost: string | undefined;
        for (const f of union) {
          const baseText = scan.atRef(cwd, diffBase, f, union.length);
          const fileBase = baseText == null ? 0 : scan.matchingLines(baseText, re, `${f} at ${baseLabel(diffBase)}`).length;
          const text = scan.file(cwd, f, union.length);
          // A file gone from the working tree contributes 0; no-deleted covers the file itself.
          const hits = text == null ? [] : scan.matchingLines(text, re, f);
          if (hits.length && !firstNew) firstNew = { file: f, line: hits[0] + 1 };
          const fileWork = hits.length;
          if (fileWork < fileBase && !firstLost) firstLost = f;
          baseCount += fileBase;
          workCount += fileWork;
        }
        const short = baseLabel(diffBase);
        if (gate.type === "no-fewer") {
          return workCount < baseCount
            ? {
                ...base,
                ok: false,
                reason: `-${baseCount - workCount} /${gate.pattern}/ vs ${short} (base ${baseCount}, now ${workCount})${firstLost ? `, e.g. ${firstLost}` : ""}`,
                ...(firstLost ? { location: { file: firstLost } } : {}),
              }
            : { ...base, ok: true, reason: `no fewer /${gate.pattern}/ vs ${short} (${workCount} ≥ ${baseCount})` };
        }
        return workCount > baseCount
          ? {
              ...base,
              ok: false,
              reason: `+${workCount - baseCount} new /${gate.pattern}/ vs ${short} (base ${baseCount}, now ${workCount})${firstNew ? `, e.g. ${firstNew.file}:${firstNew.line}` : ""}`,
              ...(firstNew ? { location: firstNew } : {}),
            }
          : { ...base, ok: true, reason: `no new /${gate.pattern}/ vs ${short} (${workCount} ≤ ${baseCount})` };
      }
      case "no-deleted": {
        const ignore = gate.ignore ?? [];
        const baseFiles = listFilesAtRef(cwd, diffBase, true).filter((p) => matchesGlob(p, gate.glob, ignore));
        if (baseFiles.length === 0 && emptyGlobFails(gate, opts)) {
          const workFiles = scanFiles(cwd, gate.glob, ignore);
          if (workFiles.length === 0) return noOp(base, gate.glob);
        }
        const missing = baseFiles.filter((f) => !fs.existsSync(path.resolve(cwd, f)));
        const short = baseLabel(diffBase);
        return missing.length
          ? {
              ...base,
              ok: false,
              reason: `${missing.length} file(s) matching ${gate.glob} deleted since ${short}: ${sample(missing, 3)}`,
              location: { file: missing[0] },
            }
          : { ...base, ok: true, reason: `no ${gate.glob} files deleted vs ${short} (${baseFiles.length} present)` };
      }
      case "phase": {
        const phase = currentPhase(gate, cwd);
        const status = evaluatePhase(gate, phase, cwd, opts);
        const marker = gate.current ?? DEFAULT_PHASE_FILE;
        if (status.error) return { ...base, ok: false, reason: `${marker}: ${status.error}`, location: { file: marker } };
        if (status.failed.length) {
          return {
            ...base,
            ok: false,
            reason: `phase ${phase} requires ${status.failed.map((f) => `${f.id} (${f.reason})`).join("; ")}`,
          };
        }
        return { ...base, ok: true, reason: `in phase ${phase}; ${status.required.length} required gate(s) pass` };
      }
      case "deps-locked": {
        const manifests = gate.manifest == null
          ? SUPPORTED_MANIFESTS.filter((m) => fs.existsSync(path.resolve(cwd, m)))
          : Array.isArray(gate.manifest) ? gate.manifest : [gate.manifest];
        if (manifests.length === 0) {
          return { ...base, ok: false, reason: `no supported manifest found (${SUPPORTED_MANIFESTS.join(", ")}) — set manifest:` };
        }
        let declared = 0;
        for (const m of manifests) {
          const report = checkManifest(path.resolve(cwd, m));
          if (report.error) return { ...base, ok: false, reason: `${m}: ${report.error}`, location: { file: m } };
          if (report.missing.length) {
            const lock = path.basename(report.lockfile ?? "lockfile");
            return {
              ...base,
              ok: false,
              reason: `${m}: ${report.missing.length} declared ${report.missing.length === 1 ? "dependency is" : "dependencies are"} not in ${lock}: ${sample(report.missing, 5)} — install it or remove it`,
              location: { file: m },
            };
          }
          declared += report.declared.length;
        }
        return { ...base, ok: true, reason: `${declared} declared dependencies locked (${manifests.join(", ")})` };
      }
      case "instruction-refs": {
        const res = checkInstructionRefs(cwd, gate.ignore ?? []);
        if (res.files.length === 0) return { ...base, ok: true, reason: "no agent instruction files found" };
        if (res.missing.length === 0) {
          const paths = res.checked - (res.scripts ?? 0);
          return { ...base, ok: true, reason: `${paths} path references${res.scripts ? ` and ${res.scripts} script references` : ""} in ${res.files.length} instruction files resolve` };
        }
        const first = res.missing[0];
        return {
          ...base,
          ok: false,
          reason: `${res.missing.length} stale reference${res.missing.length === 1 ? "" : "s"} in instruction files: ${sample(res.missing, 3, (m) => `${m.file}:${m.line} → ${m.ref}`)} — fix the path or add it to ignore`,
          location: { file: first.file, line: first.line },
        };
      }
      case "unchanged": {
        const ignore = gate.ignore ?? [];
        const baseline = [...blobsAtRef(cwd, diffBase)].filter(([p]) => inScan(p, gate.glob, ignore));
        const short = baseLabel(diffBase);
        if (baseline.length === 0 && emptyGlobFails(gate, opts)) {
          const workFiles = scanFiles(cwd, gate.glob, ignore);
          if (workFiles.length === 0) return noOp(base, gate.glob);
          return { ...base, ok: true, reason: `no ${gate.glob} files at ${short} to protect (${workFiles.length} new)` };
        }
        const deleted = new Set<string>();
        const modified: string[] = [];
        const files: [string, string][] = [];
        for (const [p, entry] of baseline) {
          const full = path.resolve(cwd, p);
          let stat: fs.Stats;
          try {
            stat = fs.lstatSync(full);
          } catch {
            deleted.add(p);
            continue;
          }
          // A symlink is stored as its target path; compare that, never the file it points at.
          if (entry.mode === "120000" || stat.isSymbolicLink()) {
            if (!(entry.mode === "120000" && stat.isSymbolicLink() && hashBlob(cwd, fs.readlinkSync(full)) === entry.oid)) modified.push(p);
          } else if (!stat.isFile()) {
            modified.push(p);
          } else {
            files.push([p, entry.oid]);
          }
        }
        const hashes = hashWorkingFiles(cwd, files.map(([p]) => p));
        files.forEach(([p, oid], i) => { if (hashes[i] !== oid) modified.push(p); });
        const touched = [...modified, ...deleted].sort();
        const deletedLabel = (p: string) => (deleted.has(p) ? " (deleted)" : "");
        return touched.length
          ? {
              ...base,
              ok: false,
              reason: `${touched.length} protected file(s) matching ${gate.glob} changed since ${short}: ${sample(touched, 3, (p) => `${p}${deletedLabel(p)}`)} — restore them; change them only in a separate, reviewed commit`,
              location: { file: touched[0] },
            }
          : { ...base, ok: true, reason: `${baseline.length} ${gate.glob} file(s) unchanged vs ${short}` };
      }
      case "deps-declared": {
        const ignore = gate.ignore ?? [];
        const files = scanFiles(cwd, gate.glob, ignore).sort();
        if (files.length === 0 && emptyGlobFails(gate, opts)) return noOp(base, gate.glob);
        const scan = new Scanner(gate.maxBytes, opts.remainingMs);
        const manifests = new Map<string, ReturnType<typeof nearestManifest>>();
        const root = path.resolve(cwd);
        const missing = new Map<string, { file: string; line: number }>();
        let imports = 0;
        for (const f of files) {
          const text = scan.file(cwd, f, files.length);
          if (text == null) return { ...base, ok: false, reason: `matched file disappeared: ${f}`, location: { file: f } };
          const manifest = nearestManifest(path.dirname(path.resolve(cwd, f)), root, manifests);
          if (!manifest) return { ...base, ok: false, reason: `no package.json at or above ${f}`, location: { file: f } };
          for (const ref of findImports(text)) {
            const pkg = packageName(ref.specifier);
            if (!pkg) continue;
            imports++;
            if (isDeclared(pkg, manifest, ref.typeOnly) || gate.allow?.some((glob) => matchesGlob(pkg, glob))) continue;
            const key = `${path.relative(root, manifest.file).split(path.sep).join("/") || "package.json"}\0${pkg}`;
            if (!missing.has(key)) missing.set(key, { file: f, line: ref.line });
          }
        }
        if (missing.size === 0) return { ...base, ok: true, reason: `${imports} package imports declared (${files.length} files)` };
        const entries = [...missing].map(([key, at]) => ({ manifest: key.split("\0")[0], pkg: key.split("\0")[1], ...at }));
        return {
          ...base,
          ok: false,
          reason: `${entries.length} imported package${entries.length === 1 ? " is" : "s are"} not declared in ${entries[0].manifest}: ${sample(entries, 5, (e) => `${e.pkg} (${e.file}:${e.line})`)} — add it to the manifest or remove the import`,
          location: { file: entries[0].file, line: entries[0].line },
        };
      }
      case "signed-commits": {
        const accepted = gate.trust === "verified" ? ["G", "U"] : ["G", "U", "X", "Y", "E"];
        const commits = commitSignatures(cwd, diffBase);
        const short = baseLabel(diffBase);
        if (commits.length === 0) return { ...base, ok: true, reason: `no commits since ${short}` };
        const bad = commits.filter((commit) => !accepted.includes(commit.status));
        const label = (status: string) => ({ N: "unsigned", B: "bad signature", R: "revoked key", E: "cannot be verified", X: "expired signature", Y: "expired key" } as Record<string, string>)[status] ?? `status ${status}`;
        return bad.length
          ? {
              ...base,
              ok: false,
              reason: `${bad.length} of ${commits.length} commit(s) since ${short} not ${gate.trust === "verified" ? "verified" : "signed"}: ${sample(bad, 3, (c) => commitLabel(c, label(c.status)))}`,
            }
          : { ...base, ok: true, reason: `${commits.length} commit(s) since ${short} ${gate.trust === "verified" ? "verified" : "signed"}` };
      }
      case "commit-messages": {
        const re = scanPattern(gate.pattern, gate.flags);
        const commits = commitSubjects(cwd, diffBase);
        const short = baseLabel(diffBase);
        if (commits.length === 0) return { ...base, ok: true, reason: `no commits since ${short}` };
        const scan = new Scanner(undefined, opts.remainingMs);
        const bad = commits.filter((commit) => !scan.test(commit.subject, re, "a commit subject"));
        return bad.length
          ? { ...base, ok: false, reason: `${bad.length} of ${commits.length} commit message(s) since ${short} do not match /${gate.pattern}/: ${sample(bad, 3, (c) => commitLabel(c))}` }
          : { ...base, ok: true, reason: `${commits.length} commit message(s) since ${short} match` };
      }
      case "pushed": {
        const { ref, commits } = unpushedCommits(cwd, gate.ref);
        return commits.length
          ? { ...base, ok: false, reason: `${commits.length} commit(s) not on ${ref}: ${sample(commits, 3, (c) => commitLabel(c))} — push them` }
          : { ...base, ok: true, reason: `every commit is on ${ref}` };
      }
      default:
        return { ...base, ok: false, reason: `unknown gate type` };
    }
  } catch (e: any) {
    if (e instanceof ScanLimit) return { ...base, ok: false, reason: e.message };
    return { ...base, ok: false, reason: `error: ${e.message}` };
  }
}

/**
 * Decide whether `when` excludes this gate. Returns the skip reason, or null when
 * the gate applies. A condition that cannot be decided never skips.
 */
function skipReason(when: GateWhen | undefined, cwd: string, opts: RunOptions, ctx: { changed?: string[] | null; branch?: string | null }): string | null {
  if (!when) return null;
  // A gate scoped to commands or tools applies only when the judged action is one of
  // them. A plain `check` judges no action, so every gate applies.
  if ((when.command || when.tool) && (opts.command != null || opts.tool != null)) {
    const hit = opts.tool != null
      ? !!when.tool?.some((glob) => matchesGlob(opts.tool!, glob))
      : !!when.command && isStructuredCommandMatch(opts.command!, when.command);
    if (!hit) {
      const scope = [when.command && `when.command: ${when.command.join(", ")}`, when.tool && `when.tool: ${when.tool.join(", ")}`].filter(Boolean).join("; ");
      return `skipped: not required for ${opts.tool != null ? `tool ${opts.tool}` : "this command"} (${scope})`;
    }
  }
  if (when.branch) {
    if (ctx.branch === undefined) ctx.branch = currentBranch(cwd) ?? null;
    if (ctx.branch != null && !when.branch.some((glob) => matchesGlob(ctx.branch!, glob))) {
      return `skipped: branch ${ctx.branch} not in when.branch (${when.branch.join(", ")})`;
    }
  }
  if (when.changed && opts.baseRef) {
    if (ctx.changed === undefined) ctx.changed = changedFiles(cwd, opts.baseRef);
    if (ctx.changed != null && !ctx.changed.some((file) => when.changed!.some((glob) => matchesGlob(file, glob)))) {
      return `skipped: no changed file matches when.changed (${when.changed.join(", ")}) vs ${baseLabel(opts.baseRef)}`;
    }
  }
  return null;
}

/** Run every gate in the spec over `cwd`. Pure: same inputs (incl. git base), same verdict. */
export function runGates(spec: Spec, cwd: string, opts: RunOptions = {}): RunResult {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? spec.timeout ?? DEFAULT_RUN_TIMEOUT_MS;
  const results: GateResult[] = [];
  const ctx: { changed?: string[] | null; branch?: string | null } = {};
  const gates = new Map((spec.gates ?? []).map((gate) => [gate.id, gate]));
  const memo = new Map<string, GateResult>();
  const deadline = started + timeoutMs;
  for (const gate of spec.gates ?? []) {
    const skipped = skipReason(gate.when, cwd, opts, ctx);
    if (skipped) {
      results.push({ id: gate.id, type: gate.type, ok: true, status: "skipped", durationMs: 0, reason: skipped });
      continue;
    }
    results.push(runOne(gate, cwd, { ...opts, deadline, gates, memo, spec }));
  }
  const failed = results.filter((r) => !r.ok);
  return { passed: failed.length === 0, results, failed, durationMs: Date.now() - started, timeoutMs };
}

/** True when `tool` matches one of the spec's `gatedTools` globs. */
export function isGatedTool(tool: string, patterns: string[] | undefined): boolean {
  return !!patterns?.some((glob) => matchesGlob(tool, glob));
}

/** The verdict for an agent tool call (an MCP tool, say): gated tools are blocked until every applicable gate passes. */
export function decideTool(spec: Spec, cwd: string, tool: string, opts: RunOptions = {}): Decision {
  if (!isGatedTool(tool, spec.gatedTools)) return { decision: "allow", reason: "not a gated tool", command: tool };
  return verdict(tool, runGates(spec, cwd, { ...opts, tool, command: undefined }), "applied");
}

/** True when `command` crosses one of the configured finish-line patterns. */
export function isFinishLine(command: string, patterns: string[] | undefined): boolean {
  return isStructuredCommandMatch(command, patterns);
}

export interface Decision {
  decision: "allow" | "block";
  reason: string;
  command: string;
  result?: RunResult;
}

/**
 * The verdict on a judged action once its gates ran: allow when every applicable gate
 * passed. A block reason counts `of` the gates: all of them for a command, only the
 * applied ones for a tool call.
 */
function verdict(command: string, result: RunResult, of: "all" | "applied"): Decision {
  const applied = result.results.filter((r) => r.status !== "skipped").length;
  if (result.passed) return { decision: "allow", reason: `all ${applied} applicable gates passed`, command, result };
  const total = of === "all" ? result.results.length : applied;
  return { decision: "block", reason: `${result.failed.length} of ${total} gates unmet: ${result.failed.map((f) => f.id).join(", ")}`, command, result };
}

/**
 * The harness-neutral verdict: given a command an agent is about to run, decide
 * whether to let it through. Any tool — a Claude Code hook, a Cursor/Codex
 * wrapper, a git hook, a bare shell — can call this and read the same answer, so
 * enforcement no longer depends on one harness's plugin API. A command that does
 * not cross the finish line is always allowed; one that does is blocked unless
 * every gate passes.
 */
export function decideCommand(spec: Spec, cwd: string, command: string, opts: RunOptions = {}): Decision {
  if (!isFinishLine(command, spec.finishLine)) {
    return { decision: "allow", reason: "not a finish-line command", command };
  }
  return verdict(command, runGates(spec, cwd, { ...opts, command }), "all");
}

/**
 * Gates that apply to `command` by their `when.command` / `when.tool` scope alone.
 * `when.changed` and `when.branch` depend on the workspace and are not judged here.
 */
export function gatesForCommand(spec: Spec, command: string): string[] {
  return spec.gates
    .filter((gate) => {
      const when = gate.when;
      if (!when?.command && !when?.tool) return true;
      return !!when.command && isStructuredCommandMatch(command, when.command);
    })
    .map((gate) => gate.id);
}
