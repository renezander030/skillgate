import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { repoRoot } from "./git.js";

/**
 * Conditions under which a gate applies. Every listed condition must hold; within
 * a list, any entry may match. A gate whose condition is not met is reported as
 * `skipped`. When a condition cannot be decided (no command, no git base, no
 * branch), the gate runs: an unknown never skips enforcement.
 */
export interface GateWhen {
  /** Finish-line command prefixes this gate is required for (structural match). */
  command?: string[];
  /** Tool-name globs (see `gatedTools`) this gate is required for. */
  tool?: string[];
  /** Globs; the gate runs only if a file matching one changed versus the base ref. */
  changed?: string[];
  /** Branch globs (`main`, `release/*`); the gate runs only on a matching branch. */
  branch?: string[];
}

/** A gate is one deterministic, machine-checkable condition over the workspace. */
export interface BaseGate {
  id: string;
  description?: string;
  when?: GateWhen;
  /** `warn` reports a failure without failing the run or blocking. Default `block`. */
  level?: "block" | "warn";
}

/** One step of a `phase` gate. */
export interface Phase {
  id: string;
  /** Ids of other gates that must pass to be in this phase (and every later one). */
  requires?: string[];
}

/**
 * Phases run in order. To be in a phase, every gate required by that phase and by
 * every earlier phase must pass right now. Evaluated live, so nothing is recorded
 * and nothing can be self-attested: `current` only names the active phase.
 */
export interface PhaseGate extends BaseGate {
  type: "phase";
  phases: Phase[];
  /** Plain-text marker naming the active phase. Default `.skillgate/phase`. Missing = the first phase. */
  current?: string;
}

/** Shared options for gates that read file contents with a regex. */
export interface ScanOptions {
  /** Largest file (bytes) a pattern gate will read. Larger files fail the gate. Default 10 MiB. */
  maxBytes?: number;
}

/** Shared option for glob-driven gates. */
export interface GlobOptions {
  /**
   * Allow the glob to match no files. Default false: a glob that matches nothing
   * fails the gate, because a typo'd glob would otherwise pass forever as a no-op.
   */
  allowEmpty?: boolean;
}

/** Every listed path must exist. */
export interface FileExistsGate extends BaseGate {
  type: "file-exists";
  file: string | string[];
}

/** A file must contain a regex match (required section, exact phrase, ...). */
export interface FileContainsGate extends BaseGate, ScanOptions {
  type: "file-contains";
  file: string;
  pattern: string;
  flags?: string;
}

/** A regex must NOT appear in any matched file (secret scrub, stray TODOs, ...). */
export interface AbsentGate extends BaseGate, ScanOptions, GlobOptions {
  type: "absent";
  glob: string;
  pattern: string;
  flags?: string;
  /** Extra globs to exclude (fixtures, examples, the spec file itself). */
  ignore?: string[];
}

/** A command must exit 0. Only as deterministic as the command itself. */
export interface CommandGate extends BaseGate {
  type: "command";
  run: string;
  /** Timeout in milliseconds. Default 30000 (30s). */
  timeout?: number;
}

/** Optional external credential scanner, plus a local literal-name denylist. */
export interface TrufflehogGate extends BaseGate {
  type: "trufflehog";
  trufflehog?: string;
  namesFile?: string;
  timeout?: number;
  maxBytes?: number;
}

/** A completed OCR/delegated review bound to the current workspace snapshot. */
export interface ReviewGate extends BaseGate {
  type: "review";
  file: string;
}

/** Trivy must find no leaked secrets and no vulnerabilities at or above severity. */
export interface TrivyGate extends BaseGate {
  type: "trivy";
  /** Path to scan. Default ".". */
  target?: string;
  /** Trivy binary to execute. Default "trivy". */
  trivy?: string;
  /** Scanners to run. Default ["vuln", "secret"]. */
  scanners?: ("vuln" | "secret")[];
  /** Vulnerability severities that block. Default ["CRITICAL"]. */
  severity?: ("UNKNOWN" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL")[];
  /**
   * After a passing vulnerability scan, count findings at every severity and report
   * the ones below the blocking threshold. Informational only. Default true.
   */
  summary?: boolean;
  /** Also require Trivy to generate a CycloneDX SBOM. Default true. */
  sbom?: boolean;
  /** Pass --ignore-unfixed to the vulnerability scan. Default false. */
  ignoreUnfixed?: boolean;
  /**
   * Scan for secrets only in the files changed versus the base ref (committed,
   * staged, unstaged and untracked), not the whole target. Needs a base and fails
   * closed without one. The vulnerability scan and SBOM still cover the target.
   * Default false.
   */
  changed?: boolean;
  /** Timeout in milliseconds per Trivy invocation. Default 30000 (30s). */
  timeout?: number;
}

/** OSV-Scanner must find no dependency with a known vulnerability. */
export interface OsvScannerGate extends BaseGate {
  type: "osv-scanner";
  /** Directory to scan recursively for lockfiles and manifests. Default ".". */
  target?: string;
  /** OSV-Scanner binary to execute. Default "osv-scanner". */
  osvScanner?: string;
  /** Pass when the target holds no lockfile or manifest OSV-Scanner reads. Default false (fail closed). */
  allowEmpty?: boolean;
  /** Timeout in milliseconds. Default 30000 (30s). */
  timeout?: number;
}

/**
 * A named evidence file must exist and be non-empty. The escape hatch for steps
 * that aren't machine-observable ("research X first"): the agent writes the file
 * as it works, the gate verifies the file is there.
 */
export interface EvidenceGate extends BaseGate {
  type: "evidence";
  file: string;
  /** Files the evidence must be newer than: written after the last change to any of them. */
  newerThan?: string;
  ignore?: string[];
}

/**
 * Every AI agent instruction file in the repo (CLAUDE.md, AGENTS.md,
 * .cursor/rules, copilot-instructions.md, ...) must still agree with the
 * canonical one. Drift means your agents are reading different rulebooks.
 * Ported from adrift.
 */
export interface InstructionSyncGate extends BaseGate {
  type: "instruction-sync";
  /** Similarity ratio required to count as in sync (0..1). Default 0.95. */
  threshold?: number;
  /**
   * Tools that must have their own instruction file, in sync or linked to the
   * canonical one (`claude-code`, `gemini-cli`, `cursor`, ...). A tool that only
   * finds AGENTS.md through a fallback may not load it at all.
   */
  require?: string[];
}

/**
 * Every repository path an instruction file points at — `@imports`, relative
 * Markdown links, and code spans such as `src/cli.ts` — must exist. Stale
 * references mean agents follow rules about files that are gone.
 */
export interface InstructionRefsGate extends BaseGate {
  type: "instruction-refs";
  /** Globs of referenced paths to skip (generated output, examples). */
  ignore?: string[];
}

/** A directory must contain at least `min` entries. Default 1. */
export interface NotEmptyGate extends BaseGate {
  type: "not-empty";
  path: string;
  /** Minimum number of entries. Default 1. */
  min?: number;
}

/**
 * The count of lines matching `pattern` across `glob` must not INCREASE versus
 * the base ref. Catches an agent that games a green gate by adding skips, `xit`,
 * `// eslint-disable`, TODOs or debug artifacts — a passing suite can still hide
 * a regression. Deterministic and diff-aware: it compares the working tree to the
 * commit the change forked from, so it needs a resolvable git base (else it fails
 * closed). See `no-deleted` for the removal side.
 */
export interface NoNewGate extends BaseGate, ScanOptions, GlobOptions {
  type: "no-new";
  glob: string;
  pattern: string;
  flags?: string;
  /** Extra globs to exclude (fixtures, the spec file itself). */
  ignore?: string[];
}

/**
 * Every file matching `glob` that existed at the base ref must still exist. Catches
 * an agent that makes a gate pass by deleting the tests (or docs, or migrations)
 * that were holding it. Diff-aware; fails closed without a resolvable git base.
 */
export interface NoDeletedGate extends BaseGate, GlobOptions {
  type: "no-deleted";
  glob: string;
  /** Extra globs to exclude from the "must still exist" set. */
  ignore?: string[];
}

/**
 * The count of lines matching `pattern` across `glob` must not DECREASE versus the
 * base ref. The removal side of `no-new`: catches an agent that makes a suite pass
 * by deleting test cases inside files that still exist (`it(`, `test(`,
 * `def test_`). Diff-aware; fails closed without a resolvable git base.
 */
export interface NoFewerGate extends BaseGate, ScanOptions, GlobOptions {
  type: "no-fewer";
  glob: string;
  pattern: string;
  flags?: string;
  ignore?: string[];
}

/**
 * Every file matching `glob` that existed at the base ref must still exist with
 * identical content. Protects the files that define "correct" — snapshots,
 * golden outputs, applied migrations, CI workflows — from an agent that edits
 * them to make a check pass. Diff-aware; fails closed without a resolvable base.
 */
export interface UnchangedGate extends BaseGate, GlobOptions {
  type: "unchanged";
  glob: string;
  /** Extra globs that may change. */
  ignore?: string[];
}

/**
 * Every package a JavaScript/TypeScript source file imports must be declared in
 * the nearest package.json. Catches imports that only resolve through hoisting
 * or a global install, which break for the next user.
 */
export interface DepsDeclaredGate extends BaseGate, ScanOptions, GlobOptions {
  type: "deps-declared";
  /** Source files to scan, e.g. "src/**\/*.{ts,tsx,js,mjs}". */
  glob: string;
  /** Extra globs to exclude. */
  ignore?: string[];
  /** Package names (globs) treated as declared: path aliases, virtual modules. */
  allow?: string[];
}

/**
 * Every commit between the base and HEAD must carry a signature. `signed`
 * (default) accepts any signature git did not reject; `verified` requires a good
 * signature git can check.
 */
export interface SignedCommitsGate extends BaseGate {
  type: "signed-commits";
  trust?: "signed" | "verified";
}

/** Every non-merge commit between the base and HEAD must have a subject matching `pattern`. */
export interface CommitMessagesGate extends BaseGate {
  type: "commit-messages";
  pattern: string;
  flags?: string;
}

/**
 * Every local commit must be on the remote: HEAD is contained in `ref` (default:
 * the branch's upstream). Reads the local remote-tracking ref, so fetch first in CI.
 */
export interface PushedGate extends BaseGate {
  type: "pushed";
  ref?: string;
}

/**
 * Every dependency declared in a manifest must be present in its lockfile. A
 * package an agent invented (or never installed) cannot have resolved into the
 * lockfile, so this catches hallucinated dependencies offline. Supports
 * package.json (package-lock.json, npm-shrinkwrap.json, pnpm-lock.yaml,
 * yarn.lock, bun.lock) and pyproject.toml (uv.lock, poetry.lock, pdm.lock).
 */
export interface DepsLockedGate extends BaseGate {
  type: "deps-locked";
  /** Manifest path(s). Default: every supported manifest at the workspace root. */
  manifest?: string | string[];
}

export type Gate =
  | FileExistsGate
  | FileContainsGate
  | AbsentGate
  | CommandGate
  | TrivyGate
  | OsvScannerGate
  | TrufflehogGate
  | ReviewGate
  | EvidenceGate
  | InstructionSyncGate
  | NotEmptyGate
  | NoNewGate
  | NoDeletedGate
  | NoFewerGate
  | DepsLockedGate
  | DepsDeclaredGate
  | InstructionRefsGate
  | UnchangedGate
  | SignedCommitsGate
  | CommitMessagesGate
  | PushedGate
  | PhaseGate;

/** Gate types that compare the working tree to a git base ref. */
export const DIFF_GATE_TYPES = new Set(["no-new", "no-deleted", "no-fewer", "unchanged", "signed-commits", "commit-messages"]);

export interface Spec {
  /**
   * Spec format version. Optional and backward-compatible: an omitted version is
   * treated as the current format. Bump only on a breaking change to the schema;
   * skillgate fails closed when a spec declares a newer version, so an older CLI
   * cannot silently skip enforcement it does not understand.
   */
  version?: number;
  name?: string;
  /** Commands that count as crossing the finish line (structural shell matching). */
  finishLine?: string[];
  /**
   * Agent tool names (globs) that also cross the finish line, e.g. MCP tools like
   * `mcp__course__publish_*`. Shell tools are judged by `finishLine` instead.
   */
  gatedTools?: string[];
  /** Maximum wall-clock budget for one complete gate run. */
  timeout?: number;
  gates: Gate[];
}

/** The spec format version this build understands. See docs/compatibility.md. */
export const SPEC_VERSION = 1;

/** Default minimum entries for `not-empty` gate. */
export const DEFAULT_NOT_EMPTY_MIN = 1;

/** Default timeout for command gates (30 seconds). */
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

/** Default wall-clock budget for a complete run (5 minutes). */
export const DEFAULT_RUN_TIMEOUT_MS = 300_000;

/** Default marker file for `phase` gates. */
export const DEFAULT_PHASE_FILE = ".skillgate/phase";

/** Default per-file read cap for pattern gates (10 MiB). */
export const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

export const DEFAULT_SPEC_PATHS = [
  ".skillgate/done.yaml",
  ".skillgate/done.yml",
  ".skillgate.yaml",
  ".skillgate.yml",
  ".skillgate.json",
];

/** Workspace root implied by a spec path. */
export function specRoot(specPath: string): string {
  const parent = path.dirname(specPath);
  return path.basename(parent) === ".skillgate" ? path.dirname(parent) : parent;
}

/** Workspace gates run in: the policy's root, else the enclosing Git worktree, else `cwd`. */
export function workspaceRoot(specPath: string | null | undefined, cwd: string): string {
  return specPath ? specRoot(specPath) : (repoRoot(cwd) ?? cwd);
}

/**
 * Find the nearest policy from `dir` upward. Discovery stops at the current Git
 * worktree root, so a nested checkout can never inherit policy from its parent.
 */
export function findSpecPath(dir: string): string | null {
  let current = path.resolve(dir);
  try {
    if (fs.statSync(current).isFile()) current = path.dirname(current);
  } catch {
    return null;
  }
  while (true) {
    for (const p of DEFAULT_SPEC_PATHS) {
      const full = path.join(current, p);
      if (fs.existsSync(full)) return full;
    }
    const parent = path.dirname(current);
    if (fs.existsSync(path.join(current, ".git")) || parent === current) return null;
    current = parent;
  }
}

/** Tool ids accepted by `instruction-sync.require` (see drift.ts TOOL_SPECS). */
export const INSTRUCTION_TOOL_IDS = ["agents-md", "claude-code", "cursor", "github-copilot", "gemini-cli", "cline", "windsurf", "jetbrains-junie"];

/** Normalize a tool name ("Claude Code", "claude-code", "AGENTS.md") to its id. */
export function toolId(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown, where: string): UnknownRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${where} must be an object`);
  return value as UnknownRecord;
}

function noUnknown(value: UnknownRecord, allowed: string[], where: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new Error(`${where} has unknown field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`);
}

function nonEmptyString(value: unknown, where: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${where} must be a non-empty string`);
}

function stringArray(value: unknown, where: string, allowEmpty = false): asserts value is string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`${where} must be ${allowEmpty ? "an" : "a non-empty"} array of strings`);
  }
}

function positiveInteger(value: unknown, where: string): asserts value is number {
  if (!Number.isInteger(value) || Number(value) < 1) throw new Error(`${where} must be a positive integer`);
}

function optionalString(value: unknown, where: string): void {
  if (value != null && typeof value !== "string") throw new Error(`${where} must be a string`);
}

function optionalNonEmptyString(value: unknown, where: string): void {
  if (value != null) nonEmptyString(value, where);
}

function optionalStringArray(value: unknown, where: string): void {
  if (value != null) stringArray(value, where, true);
}

function validateRegex(pattern: unknown, flags: unknown, where: string): void {
  nonEmptyString(pattern, `${where}.pattern`);
  optionalString(flags, `${where}.flags`);
  try {
    new RegExp(pattern, typeof flags === "string" ? flags : "");
  } catch (error: any) {
    throw new Error(`${where} has invalid regex: ${error.message}`);
  }
}

function validateWhen(value: unknown, where: string): void {
  if (value == null) return;
  const when = asRecord(value, where);
  noUnknown(when, ["command", "tool", "changed", "branch"], where);
  if (Object.keys(when).length === 0) throw new Error(`${where} must set at least one of command, tool, changed, branch`);
  for (const key of ["command", "tool", "changed", "branch"]) {
    if (when[key] != null) stringArray(when[key], `${where}.${key}`);
  }
}

function validateGate(value: unknown, index: number): void {
  const where = `gates[${index}]`;
  const gate = asRecord(value, where);
  nonEmptyString(gate.id, `${where}.id`);
  nonEmptyString(gate.type, `${where}.type`);
  optionalString(gate.description, `${where}.description`);
  validateWhen(gate.when, `${where}.when`);
  if (gate.level != null && gate.level !== "block" && gate.level !== "warn") throw new Error(`${where}.level must be block or warn`);
  const base = ["id", "type", "description", "when", "level"];
  const allow = (...fields: string[]) => noUnknown(gate, [...base, ...fields], where);
  const timeout = () => { if (gate.timeout != null) positiveInteger(gate.timeout, `${where}.timeout`); };
  const maxBytes = () => { if (gate.maxBytes != null) positiveInteger(gate.maxBytes, `${where}.maxBytes`); };
  const allowEmpty = () => {
    if (gate.allowEmpty != null && typeof gate.allowEmpty !== "boolean") throw new Error(`${where}.allowEmpty must be a boolean`);
  };
  switch (gate.type) {
    case "file-exists":
      allow("file");
      if (typeof gate.file !== "string") stringArray(gate.file, `${where}.file`);
      else nonEmptyString(gate.file, `${where}.file`);
      break;
    case "file-contains":
      allow("file", "pattern", "flags", "maxBytes");
      nonEmptyString(gate.file, `${where}.file`);
      validateRegex(gate.pattern, gate.flags, where);
      maxBytes();
      break;
    case "absent":
    case "no-new":
    case "no-fewer":
      allow("glob", "pattern", "flags", "ignore", "maxBytes", "allowEmpty");
      nonEmptyString(gate.glob, `${where}.glob`);
      validateRegex(gate.pattern, gate.flags, where);
      optionalStringArray(gate.ignore, `${where}.ignore`);
      maxBytes();
      allowEmpty();
      break;
    case "command":
      allow("run", "timeout");
      nonEmptyString(gate.run, `${where}.run`);
      timeout();
      break;
    case "trivy": {
      allow("target", "trivy", "scanners", "severity", "sbom", "summary", "ignoreUnfixed", "changed", "timeout");
      optionalNonEmptyString(gate.target, `${where}.target`);
      optionalNonEmptyString(gate.trivy, `${where}.trivy`);
      if (gate.scanners != null) {
        stringArray(gate.scanners, `${where}.scanners`);
        if (gate.scanners.some((item) => !["vuln", "secret"].includes(item))) throw new Error(`${where}.scanners contains an unsupported scanner`);
      }
      if (gate.severity != null) {
        stringArray(gate.severity, `${where}.severity`);
        if (gate.severity.some((item) => !["UNKNOWN", "LOW", "MEDIUM", "HIGH", "CRITICAL"].includes(item))) {
          throw new Error(`${where}.severity contains an unsupported severity`);
        }
      }
      for (const field of ["sbom", "summary", "ignoreUnfixed", "changed"]) {
        if (gate[field] != null && typeof gate[field] !== "boolean") throw new Error(`${where}.${field} must be a boolean`);
      }
      if (gate.changed === true && Array.isArray(gate.scanners) && !gate.scanners.includes("secret")) {
        throw new Error(`${where}.changed limits the secret scan; add "secret" to scanners`);
      }
      timeout();
      break;
    }
    case "osv-scanner":
      allow("target", "osvScanner", "allowEmpty", "timeout");
      optionalNonEmptyString(gate.target, `${where}.target`);
      optionalNonEmptyString(gate.osvScanner, `${where}.osvScanner`);
      allowEmpty();
      timeout();
      break;
    case "trufflehog":
      allow("trufflehog", "namesFile", "timeout", "maxBytes");
      optionalNonEmptyString(gate.trufflehog, `${where}.trufflehog`);
      optionalNonEmptyString(gate.namesFile, `${where}.namesFile`);
      timeout();
      maxBytes();
      break;
    case "review":
      allow("file");
      nonEmptyString(gate.file, `${where}.file`);
      break;
    case "evidence":
      allow("file", "newerThan", "ignore");
      nonEmptyString(gate.file, `${where}.file`);
      if (gate.newerThan != null) nonEmptyString(gate.newerThan, `${where}.newerThan`);
      if (gate.ignore != null) stringArray(gate.ignore, `${where}.ignore`);
      break;
    case "instruction-sync":
      allow("threshold", "require");
      if (gate.threshold != null && (typeof gate.threshold !== "number" || !Number.isFinite(gate.threshold) || gate.threshold < 0 || gate.threshold > 1)) {
        throw new Error(`${where}.threshold must be between 0 and 1`);
      }
      if (gate.require != null) {
        stringArray(gate.require, `${where}.require`);
        const unknown = gate.require.filter((name) => !INSTRUCTION_TOOL_IDS.includes(toolId(name)));
        if (unknown.length) throw new Error(`${where}.require has unknown tool${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")} (known: ${INSTRUCTION_TOOL_IDS.join(", ")})`);
      }
      break;
    case "instruction-refs":
      allow("ignore");
      optionalStringArray(gate.ignore, `${where}.ignore`);
      break;
    case "unchanged":
      allow("glob", "ignore", "allowEmpty");
      nonEmptyString(gate.glob, `${where}.glob`);
      optionalStringArray(gate.ignore, `${where}.ignore`);
      allowEmpty();
      break;
    case "deps-declared":
      allow("glob", "ignore", "allow", "maxBytes", "allowEmpty");
      nonEmptyString(gate.glob, `${where}.glob`);
      optionalStringArray(gate.ignore, `${where}.ignore`);
      optionalStringArray(gate.allow, `${where}.allow`);
      maxBytes();
      allowEmpty();
      break;
    case "signed-commits":
      allow("trust");
      if (gate.trust != null && gate.trust !== "signed" && gate.trust !== "verified") throw new Error(`${where}.trust must be signed or verified`);
      break;
    case "commit-messages":
      allow("pattern", "flags");
      validateRegex(gate.pattern, gate.flags, where);
      break;
    case "pushed":
      allow("ref");
      if (gate.ref != null) nonEmptyString(gate.ref, `${where}.ref`);
      break;
    case "not-empty":
      allow("path", "min");
      nonEmptyString(gate.path, `${where}.path`);
      if (gate.min != null) positiveInteger(gate.min, `${where}.min`);
      break;
    case "no-deleted":
      allow("glob", "ignore", "allowEmpty");
      nonEmptyString(gate.glob, `${where}.glob`);
      optionalStringArray(gate.ignore, `${where}.ignore`);
      allowEmpty();
      break;
    case "phase": {
      allow("phases", "current");
      optionalNonEmptyString(gate.current, `${where}.current`);
      if (!Array.isArray(gate.phases) || gate.phases.length === 0) throw new Error(`${where}.phases must be a non-empty array`);
      const seen = new Set<string>();
      gate.phases.forEach((value, i) => {
        const phase = asRecord(value, `${where}.phases[${i}]`);
        noUnknown(phase, ["id", "requires"], `${where}.phases[${i}]`);
        nonEmptyString(phase.id, `${where}.phases[${i}].id`);
        if (seen.has(phase.id)) throw new Error(`${where}.phases contains duplicate id: ${phase.id}`);
        seen.add(phase.id);
        if (phase.requires != null) stringArray(phase.requires, `${where}.phases[${i}].requires`);
      });
      break;
    }
    case "deps-locked":
      allow("manifest");
      if (gate.manifest != null) {
        if (typeof gate.manifest === "string") nonEmptyString(gate.manifest, `${where}.manifest`);
        else stringArray(gate.manifest, `${where}.manifest`);
      }
      break;
    default:
      throw new Error(`${where}.type is unsupported: ${gate.type}`);
  }
}

function validateSpec(value: unknown): asserts value is Spec {
  const spec = asRecord(value, "spec");
  noUnknown(spec, ["version", "name", "finishLine", "gatedTools", "timeout", "gates"], "spec");
  if (spec.version != null && (!Number.isInteger(spec.version) || Number(spec.version) < 1)) {
    throw new Error(`spec.version must be a positive integer`);
  }
  optionalString(spec.name, "spec.name");
  if (spec.finishLine != null) stringArray(spec.finishLine, "spec.finishLine", true);
  if (spec.gatedTools != null) stringArray(spec.gatedTools, "spec.gatedTools", true);
  if (spec.timeout != null) positiveInteger(spec.timeout, "spec.timeout");
  if (!Array.isArray(spec.gates) || spec.gates.length === 0) throw new Error(`spec.gates must be a non-empty array`);
  spec.gates.forEach(validateGate);
  const ids = spec.gates.map((gate: any) => gate.id);
  const duplicate = ids.find((id, index) => ids.indexOf(id) !== index);
  if (duplicate) throw new Error(`spec.gates contains duplicate id: ${duplicate}`);
  // A phase may only require plain gates that exist, so evaluation cannot recurse.
  const types = new Map(spec.gates.map((gate: any) => [gate.id, gate.type]));
  spec.gates.forEach((gate: any, index: number) => {
    if (gate.type !== "phase") return;
    for (const phase of gate.phases) {
      for (const id of phase.requires ?? []) {
        if (!types.has(id)) throw new Error(`gates[${index}].phases.${phase.id} requires unknown gate: ${id}`);
        if (types.get(id) === "phase") throw new Error(`gates[${index}].phases.${phase.id} cannot require another phase gate: ${id}`);
      }
    }
  });
}

/**
 * Parse and validate spec text. Split out from {@link loadSpec} so a base-pinned
 * spec read straight from git (never touching disk) goes through the exact same
 * validation. `label` names the source in errors (a path, or `<ref>:<path>`).
 */
export function parseSpec(raw: string, label: string, isJson: boolean): Spec {
  let data: unknown;
  try {
    data = isJson ? JSON.parse(raw) : parseYaml(raw);
    validateSpec(data);
    if (data.version != null && data.version > SPEC_VERSION) {
      throw new Error(`spec.version ${data.version} is newer than supported version ${SPEC_VERSION}; upgrade skillgate`);
    }
  } catch (error: any) {
    throw new Error(`invalid spec ${label}: ${error.message}`);
  }
  return data;
}

export function loadSpec(specPath: string): Spec {
  return parseSpec(fs.readFileSync(specPath, "utf8"), specPath, specPath.endsWith(".json"));
}
