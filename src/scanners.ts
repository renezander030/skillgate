import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { OsvScannerGate } from "./spec.js";

/** A scanner's JSON report can be large; anything above this fails closed. */
const SCAN_OUTPUT_LIMIT = 64 * 1024 * 1024;

export interface ScanVerdict {
  ok: boolean;
  reason: string;
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Set when the scanner could not run to completion: missing, timed out, output too large. */
  failure?: string;
}

function runScanner(bin: string, args: string[], cwd: string, timeout: number, name: string, setting: string): Run {
  const result = spawnSync(bin, args, { cwd, encoding: "utf8", timeout, maxBuffer: SCAN_OUTPUT_LIMIT });
  const run: Run = { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") run.failure = `${bin} not found — install ${name} or set the gate's ${setting} path`;
    else if (code === "ETIMEDOUT") run.failure = `${name} timed out after ${timeout}ms`;
    else if (code === "ENOBUFS") run.failure = `${name} output exceeded ${SCAN_OUTPUT_LIMIT} bytes`;
    else run.failure = `${name} failed: ${result.error.message}`;
  } else if (result.signal) {
    run.failure = result.signal === "SIGTERM" ? `${name} timed out after ${timeout}ms` : `${name} was killed by ${result.signal}`;
  }
  return run;
}

/** The last non-empty line a scanner printed on stderr, for a failure reason. */
function lastLine(text: string): string {
  return text.trim().split("\n").filter(Boolean).slice(-1)[0] ?? "";
}

function sample(items: string[], n: number): string {
  return `${items.slice(0, n).join(", ")}${items.length > n ? ` and ${items.length - n} more` : ""}`;
}

/**
 * OSV-Scanner exit codes (v2): 0 no known vulnerabilities, 1 vulnerabilities found,
 * 128 no lockfile or manifest found, 127 and anything else a scan error.
 * Every code except 0 (and 128 with allowEmpty) blocks.
 */
export function checkOsvScanner(gate: OsvScannerGate, cwd: string, timeout: number): ScanVerdict {
  const bin = gate.osvScanner ?? "osv-scanner";
  const target = gate.target ?? ".";
  const run = runScanner(bin, ["scan", "source", "--recursive", "--format", "json", target], cwd, timeout, "OSV-Scanner", "osvScanner");
  if (run.failure) return { ok: false, reason: run.failure };
  switch (run.status) {
    case 0:
      return { ok: true, reason: `osv-scanner found no known-vulnerable dependencies in ${target}` };
    case 1: {
      const found: string[] = [];
      try {
        const report = JSON.parse(run.stdout);
        for (const result of Array.isArray(report?.results) ? report.results : []) {
          for (const entry of Array.isArray(result?.packages) ? result.packages : []) {
            const count = Array.isArray(entry?.vulnerabilities) ? entry.vulnerabilities.length : 0;
            if (count) found.push(`${entry.package?.name}@${entry.package?.version} (${count} ${count === 1 ? "advisory" : "advisories"})`);
          }
        }
      } catch {
        return { ok: false, reason: "osv-scanner reported vulnerable dependencies (report unreadable)" };
      }
      return { ok: false, reason: `${found.length} known-vulnerable ${found.length === 1 ? "dependency" : "dependencies"}: ${sample(found, 3)} — upgrade, or run \`osv-scanner scan source -r ${target}\` for the advisories` };
    }
    case 128:
      return gate.allowEmpty
        ? { ok: true, reason: `osv-scanner found no lockfile or manifest in ${target} (allowEmpty)` }
        : { ok: false, reason: `osv-scanner found no lockfile or manifest in ${target} — the gate would pass as a no-op (fix target or set allowEmpty: true)` };
    default: {
      const tail = lastLine(run.stderr);
      return { ok: false, reason: `osv-scanner failed with exit ${run.status ?? "unknown"}${tail ? `: ${tail}` : ""}` };
    }
  }
}

/**
 * Trivy's secret scan over only the given files. They are copied, at their
 * repository paths, into a temporary directory so Trivy's path-based allow rules
 * behave as in a full scan. Exit 1 means a secret was found; the reason names the
 * file, line and rule and never the matched text.
 */
export function checkSecretsInFiles(bin: string, files: string[], cwd: string, timeout: number): ScanVerdict {
  if (!files.length) return { ok: true, reason: "secret: no changed files" };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillgate-secret-diff-"));
  try {
    for (const file of files) {
      const dest = path.join(dir, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.resolve(cwd, file), dest);
    }
    const args = ["fs", "--scanners", "secret", "--exit-code", "1", "--format", "json", "--no-progress", "--quiet", dir];
    const run = runScanner(bin, args, cwd, timeout, "Trivy", "trivy");
    if (run.failure) return { ok: false, reason: run.failure };
    if (run.status === 0) return { ok: true, reason: `secret: ${files.length} changed ${files.length === 1 ? "file" : "files"} clean` };
    if (run.status !== 1) {
      return { ok: false, reason: `trivy secret scan failed with exit ${run.status ?? "unknown"} (scanner output redacted)` };
    }
    const hits: string[] = [];
    try {
      const report = JSON.parse(run.stdout);
      for (const result of Array.isArray(report?.Results) ? report.Results : []) {
        for (const secret of Array.isArray(result?.Secrets) ? result.Secrets : []) {
          hits.push(`${String(result.Target).split(path.sep).join("/")}:${secret?.StartLine} (${secret?.RuleID})`);
        }
      }
    } catch {
      // The location is a convenience; the exit code already decided.
    }
    return { ok: false, reason: `secret in changed files: ${hits.length ? sample(hits, 3) : "location unreadable"} (value redacted)` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
