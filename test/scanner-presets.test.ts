import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { runGates } from "../src/core.js";
import { parseSpec, type Spec } from "../src/spec.js";
import { cacheDisabledReason } from "../src/receipt.js";

const posix = { skip: process.platform === "win32" };

function repo(t: { after: (fn: () => void) => void }): { dir: string; base: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillgate-scanners-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "test");
  fs.writeFileSync(path.join(dir, "old.txt"), "committed before the base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  return { dir, base: git("rev-parse", "HEAD").trim() };
}

/** A fake scanner: records its arguments, prints `stdout`, exits `code`. */
function fake(dir: string, name: string, code: number, stdout = "", stderr = ""): string {
  const bin = path.join(dir, name);
  const out = path.join(dir, `${name}.out`);
  const err = path.join(dir, `${name}.err`);
  fs.writeFileSync(out, stdout);
  fs.writeFileSync(err, stderr);
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > "${bin}.args"\ncat "${out}"\ncat "${err}" >&2\nexit ${code}\n`, { mode: 0o700 });
  return bin;
}

test("osv-scanner maps exit codes: 0 passes, 1 names the packages, 128 is a no-op unless allowed, others block", posix, t => {
  const { dir } = repo(t);
  const gate = (bin: string, extra: object = {}): Spec => ({ gates: [{ id: "deps", type: "osv-scanner", osvScanner: bin, ...extra }] });

  const clean = fake(dir, "osv-clean", 0, '{"results":[]}');
  const ok = runGates(gate(clean), dir);
  assert.equal(ok.passed, true);
  assert.match(ok.results[0].reason, /no known-vulnerable dependencies/);
  assert.deepEqual(fs.readFileSync(`${clean}.args`, "utf8").trim().split("\n"), ["scan", "source", "--recursive", "--format", "json", "."]);

  const report = { results: [{ packages: [
    { package: { name: "lodash", version: "4.17.15" }, vulnerabilities: [{ id: "A" }, { id: "B" }] },
    { package: { name: "minimist", version: "0.0.8" }, vulnerabilities: [{ id: "C" }] },
  ] }] };
  const vuln = runGates(gate(fake(dir, "osv-vuln", 1, JSON.stringify(report))), dir);
  assert.equal(vuln.passed, false);
  assert.match(vuln.results[0].reason, /2 known-vulnerable dependencies: lodash@4\.17\.15 \(2 advisories\), minimist@0\.0\.8 \(1 advisory\)/);
  assert.equal(runGates(gate(fake(dir, "osv-garbled", 1, "not json")), dir).passed, false);

  const empty = fake(dir, "osv-empty", 128);
  assert.equal(runGates(gate(empty), dir).passed, false);
  assert.match(runGates(gate(empty), dir).results[0].reason, /no-op/);
  assert.equal(runGates(gate(empty, { allowEmpty: true }), dir).passed, true);

  const broken = runGates(gate(fake(dir, "osv-broken", 127, "", "network unreachable")), dir);
  assert.equal(broken.passed, false);
  assert.match(broken.results[0].reason, /exit 127: network unreachable/);

  assert.match(runGates(gate(path.join(dir, "missing")), dir).results[0].reason, /not found/);
  const slow = path.join(dir, "osv-slow");
  fs.writeFileSync(slow, "#!/bin/sh\nexec sleep 5\n", { mode: 0o700 });
  assert.match(runGates(gate(slow, { timeout: 200 }), dir).results[0].reason, /timed out/);
});

test("trivy changed: scans only changed files, names file and rule, never the secret, and fails closed without a base", posix, t => {
  const { dir, base } = repo(t);
  fs.writeFileSync(path.join(dir, "new.ts"), "const token = 'value-that-must-not-leak';\n");
  fs.writeFileSync(path.join(dir, "old.txt"), "edited\n");
  const hit = { Results: [{ Target: "new.ts", Secrets: [{ RuleID: "github-pat", StartLine: 1, Match: "value-that-must-not-leak" }] }] };
  // The fake lives outside the repo (it would count as a changed file) and lists the directory it scans.
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), "skillgate-fake-trivy-"));
  t.after(() => fs.rmSync(tools, { recursive: true, force: true }));
  const bin = path.join(tools, "trivy");
  fs.writeFileSync(bin, `#!/bin/sh\nfor last; do :; done\n(cd "$last" && find . -type f | sort) > "${bin}.files"\nif [ -f "${bin}.hit" ]; then cat "${bin}.hit"; exit 1; fi\necho '{}'\n`, { mode: 0o700 });
  const spec: Spec = { gates: [{ id: "diff-secrets", type: "trivy", trivy: bin, scanners: ["secret"], changed: true, sbom: false }] };

  const clean = runGates(spec, dir, { baseRef: base });
  assert.equal(clean.passed, true, clean.results[0].reason);
  assert.match(clean.results[0].reason, /2 changed files clean/);
  assert.deepEqual(fs.readFileSync(`${bin}.files`, "utf8").trim().split("\n"), ["./new.ts", "./old.txt"]);

  fs.writeFileSync(`${bin}.hit`, JSON.stringify(hit));
  const found = runGates(spec, dir, { baseRef: base });
  assert.equal(found.passed, false);
  assert.match(found.results[0].reason, /secret in changed files: new\.ts:1 \(github-pat\) \(value redacted\)/);
  assert.equal(JSON.stringify(found).includes("value-that-must-not-leak"), false);

  assert.match(runGates(spec, dir).results[0].reason, /no git base ref/);

  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "work"], { cwd: dir });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  const none = runGates(spec, dir, { baseRef: head });
  assert.equal(none.passed, true);
  assert.match(none.results[0].reason, /no changed files/);
});

test("before-publish preset writes a valid osv-scanner + diff-secret policy that always re-evaluates", t => {
  const { dir } = repo(t);
  const cli = path.resolve("dist/src/cli.js");
  const run = spawnSync(process.execPath, [cli, "init", "--preset", "before-publish", "--cwd", dir], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const spec = parseSpec(fs.readFileSync(path.join(dir, ".skillgate/done.yaml"), "utf8"), "preset", false);
  assert.deepEqual(spec.gates.map((g) => [g.id, g.type]), [["no-vulnerable-deps", "osv-scanner"], ["no-secrets-in-diff", "trivy"]]);
  assert.match(cacheDisabledReason(spec) ?? "", /osv-scanner, trivy/);
  assert.throws(() => parseSpec("gates:\n  - id: x\n    type: trivy\n    scanners: [vuln]\n    changed: true\n", "bad", false), /add "secret" to scanners/);
  assert.throws(() => parseSpec("gates:\n  - id: x\n    type: osv-scanner\n    severity: [HIGH]\n", "bad", false));
});
