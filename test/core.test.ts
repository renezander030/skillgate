import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGates, isFinishLine, decideCommand, decideTool } from "../src/core.js";
import type { Spec } from "../src/spec.js";

function tmpProject(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillgate-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

test("file-exists: passes when present, fails when missing", () => {
  const dir = tmpProject({ "README.md": "hi" });
  const spec: Spec = {
    gates: [
      { id: "have-readme", type: "file-exists", file: "README.md" },
      { id: "have-license", type: "file-exists", file: "LICENSE" },
    ],
  };
  const r = runGates(spec, dir);
  assert.equal(r.passed, false);
  assert.equal(r.results.find((x) => x.id === "have-readme")?.ok, true);
  assert.equal(r.results.find((x) => x.id === "have-license")?.ok, false);
});

test("file-contains: regex with flags", () => {
  const dir = tmpProject({ "CHANGELOG.md": "## Unreleased\n- thing" });
  const spec: Spec = {
    gates: [{ id: "changelog", type: "file-contains", file: "CHANGELOG.md", pattern: "unreleased", flags: "i" }],
  };
  assert.equal(runGates(spec, dir).passed, true);
});

test("absent: catches a secret and reports file:line", () => {
  const dir = tmpProject({ "src/a.ts": "const ok = 1\n", "src/b.ts": "const k = 'sk_live_abc'\n" });
  const spec: Spec = {
    gates: [{ id: "no-secrets", type: "absent", glob: "src/**/*.ts", pattern: "sk_live_" }],
  };
  const r = runGates(spec, dir);
  assert.equal(r.passed, false);
  assert.match(r.failed[0].reason, /b\.ts:1/);
});

test("absent: passes when clean", () => {
  const dir = tmpProject({ "src/a.ts": "const ok = 1\n" });
  const spec: Spec = {
    gates: [{ id: "no-todo", type: "absent", glob: "src/**/*.ts", pattern: "TODO" }],
  };
  assert.equal(runGates(spec, dir).passed, true);
});

test("command: pass on exit 0, fail on nonzero", () => {
  const dir = tmpProject({});
  assert.equal(runGates({ gates: [{ id: "ok", type: "command", run: 'node -e "process.exit(0)"' }] }, dir).passed, true);
  assert.equal(runGates({ gates: [{ id: "bad", type: "command", run: 'node -e "process.exit(1)"' }] }, dir).passed, false);
});

test("command: timeout kills a hanging command", () => {
  const dir = tmpProject({});
  const r = runGates({ gates: [{ id: "hang", type: "command", run: 'node -e "setTimeout(()=>{},10000)"', timeout: 100 }] }, dir);
  assert.equal(r.passed, false);
  const gate = r.results.find((x) => x.id === "hang")!;
  assert.equal(gate.ok, false);
  assert.equal(gate.reason, "command timed out after 100ms");
});

test("run timeout accounts for every configured gate and marks the rest not-run", () => {
  const dir = tmpProject({});
  const r = runGates({
    timeout: 80,
    gates: [
      { id: "hang", type: "command", run: 'node -e "setTimeout(()=>{},10000)"' },
      { id: "after", type: "command", run: 'node -e "process.exit(0)"' },
    ],
  }, dir);
  assert.equal(r.passed, false);
  assert.equal(r.results.length, 2);
  assert.match(r.results[0].reason, /timed out/);
  assert.equal(r.results[1].status, "not-run");
  assert.match(r.results[1].reason, /overall timeout exhausted/);
});

test("trivy: runs secret, critical vuln, and sbom checks", { skip: process.platform === "win32" }, () => {
  const dir = tmpProject({});
  const trivy = path.join(dir, "fake-trivy.sh");
  fs.writeFileSync(
    trivy,
    `#!/bin/sh
printf '%s\\n' "$*" >> invocations.txt
if [ "$2" = "--format" ]; then
  printf '{"bomFormat":"CycloneDX"}\\n'
fi
exit 0
`,
  );
  fs.chmodSync(trivy, 0o755);

  const r = runGates({ gates: [{ id: "trivy-clean", type: "trivy", trivy }] }, dir);
  assert.equal(r.passed, true);
  assert.match(r.results[0].reason, /secret, vuln:CRITICAL, severity summary unavailable, sbom:cyclonedx/);
  const invocations = fs.readFileSync(path.join(dir, "invocations.txt"), "utf8");
  assert.match(invocations, /fs --scanners secret --exit-code 1 --no-progress \./);
  assert.match(invocations, /fs --scanners vuln --severity CRITICAL --exit-code 1 --no-progress \./);
  assert.match(invocations, /fs --scanners vuln --format json --exit-code 0 --no-progress \./);
  assert.match(invocations, /fs --format cyclonedx --no-progress \./);
});

test("trivy: blocks leaked secrets without applying CVE severity filtering", { skip: process.platform === "win32" }, () => {
  const dir = tmpProject({});
  const trivy = path.join(dir, "fake-trivy.sh");
  fs.writeFileSync(
    trivy,
    `#!/bin/sh
if [ "$3" = "secret" ]; then
  echo "SECRET_KEY leaked" >&2
  exit 1
fi
printf '{"bomFormat":"CycloneDX"}\\n'
exit 0
`,
  );
  fs.chmodSync(trivy, 0o755);

  const r = runGates({ gates: [{ id: "trivy-clean", type: "trivy", trivy }] }, dir);
  assert.equal(r.passed, false);
  assert.equal(r.failed[0].ok, false);
  assert.match(r.failed[0].reason, /--scanners secret/);
  assert.match(r.failed[0].reason, /SECRET_KEY leaked/);
});

test("trivy: supports custom vulnerability severity and skipping sbom", { skip: process.platform === "win32" }, () => {
  const dir = tmpProject({});
  const trivy = path.join(dir, "fake-trivy.sh");
  fs.writeFileSync(
    trivy,
    `#!/bin/sh
printf '%s\\n' "$*" >> invocations.txt
exit 0
`,
  );
  fs.chmodSync(trivy, 0o755);

  const spec: Spec = {
    gates: [
      {
        id: "trivy-high",
        type: "trivy",
        trivy,
        scanners: ["vuln"],
        severity: ["HIGH", "CRITICAL"],
        ignoreUnfixed: true,
        sbom: false,
      },
    ],
  };
  const r = runGates(spec, dir);
  assert.equal(r.passed, true);
  const invocations = fs.readFileSync(path.join(dir, "invocations.txt"), "utf8");
  assert.match(invocations, /--severity HIGH,CRITICAL --exit-code 1 --no-progress --ignore-unfixed \./);
  assert.doesNotMatch(invocations, /--format cyclonedx/);
});

test("evidence: requires a non-empty file", () => {
  const dir = tmpProject({ "notes.md": "found it" });
  assert.equal(runGates({ gates: [{ id: "e", type: "evidence", file: "notes.md" }] }, dir).passed, true);
  assert.equal(runGates({ gates: [{ id: "e", type: "evidence", file: "missing.md" }] }, dir).passed, false);
});

test("not-empty: passes when directory has entries", () => {
  const dir = tmpProject({ "docs/api/readme.md": "hello", "docs/api/guide.md": "world" });
  const r = runGates({ gates: [{ id: "ne", type: "not-empty", path: "docs/api" }] }, dir);
  assert.equal(r.passed, true);
  assert.equal(r.results[0].ok, true);
});

test("not-empty: fails on empty directory", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillgate-"));
  try {
    const r = runGates({ gates: [{ id: "ne", type: "not-empty", path: "." }] }, dir);
    assert.equal(r.passed, false);
    assert.equal(r.results[0].ok, false);
    assert.match(r.results[0].reason, /expected at least 1/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("not-empty: fails on missing directory", () => {
  const dir = tmpProject({});
  const r = runGates({ gates: [{ id: "ne", type: "not-empty", path: "nosuchdir" }] }, dir);
  assert.equal(r.passed, false);
  assert.equal(r.results[0].ok, false);
  assert.match(r.results[0].reason, /directory not found/);
});

test("not-empty: respects min option", () => {
  const dir = tmpProject({ "stuff/a.txt": "a", "stuff/b.txt": "b" });
  // min: 3 → fail
  const r1 = runGates({ gates: [{ id: "ne", type: "not-empty", path: "stuff", min: 3 }] }, dir);
  assert.equal(r1.passed, false);
  assert.match(r1.results[0].reason, /expected at least 3/);
  // min: 2 → pass
  const r2 = runGates({ gates: [{ id: "ne", type: "not-empty", path: "stuff", min: 2 }] }, dir);
  assert.equal(r2.passed, true);
});

test("isFinishLine: structural match against patterns", () => {
  assert.equal(isFinishLine("git commit -m x", ["git commit", "git push"]), true);
  assert.equal(isFinishLine("ls -la", ["git commit"]), false);
  assert.equal(isFinishLine("anything", undefined), false);
});

test("every diff gate fails closed with the same reason when no base ref resolves", () => {
  const gates = [
    { id: "a", type: "no-new" as const, glob: "**/*", pattern: "x" },
    { id: "b", type: "no-fewer" as const, glob: "**/*", pattern: "x" },
    { id: "c", type: "no-deleted" as const, glob: "**/*" },
    { id: "d", type: "unchanged" as const, glob: "**/*" },
    { id: "e", type: "signed-commits" as const },
  ];
  const result = runGates({ gates }, process.cwd());
  assert.equal(result.failed.length, 5);
  for (const r of result.results) {
    assert.equal(r.reason, "no git base ref to diff against — pass --base <ref> or run in a repo with an upstream (fail-closed)");
    assert.equal(r.status, "fail");
  }
});

test("decideCommand and decideTool: verdict reasons, each with its own block denominator", () => {
  const dir = tmpProject({ "README.md": "hi" });
  const spec: Spec = {
    finishLine: ["git commit"],
    gatedTools: ["mcp__shop__*"],
    gates: [
      { id: "readme", type: "file-exists", file: "README.md" },
      { id: "license", type: "file-exists", file: "LICENSE" },
      { id: "push-only", type: "file-exists", file: "README.md", when: { command: ["git push"] } },
    ],
  };
  assert.deepEqual(
    [decideCommand(spec, dir, "ls").reason, decideTool(spec, dir, "mcp__docs__read").reason],
    ["not a finish-line command", "not a gated tool"],
  );
  // A command block counts every gate; a tool block counts the gates that applied.
  assert.equal(decideCommand(spec, dir, "git commit -m x").reason, "1 of 3 gates unmet: license");
  assert.equal(decideTool(spec, dir, "mcp__shop__publish").reason, "1 of 2 gates unmet: license");
  fs.writeFileSync(path.join(dir, "LICENSE"), "MIT");
  const allowed = [decideCommand(spec, dir, "git commit -m x"), decideTool(spec, dir, "mcp__shop__publish")];
  assert.deepEqual(allowed.map((d) => [d.decision, d.reason, d.command]), [
    ["allow", "all 2 applicable gates passed", "git commit -m x"],
    ["allow", "all 2 applicable gates passed", "mcp__shop__publish"],
  ]);
});

test("command gate failure quotes the last two lines of stderr, else stdout", () => {
  const dir = tmpProject({ "fail.cjs": "console.log('out1\\nout2\\nout3'); if (process.argv[2]) console.error('e1\\ne2\\ne3'); process.exit(3);\n" });
  const run = (arg: string) => runGates({ gates: [{ id: "c", type: "command", run: `node fail.cjs ${arg}` }] }, dir).results[0].reason;
  assert.equal(run("err"), "`node fail.cjs err` failed: e2 e3");
  assert.equal(run(""), "`node fail.cjs ` failed: out2 out3");
});

test("absent: a g or y flag still finds a match on every line of every file", () => {
  const dir = tmpProject({ "src/a.ts": "TODO one\n", "src/b.ts": "TODO two\n" });
  for (const flags of ["g", "y", "gi"]) {
    const spec: Spec = { gates: [{ id: "no-todo", type: "absent", glob: "src/**/*.ts", pattern: "TODO", flags, ignore: ["src/a.ts"] }] };
    const r = runGates(spec, dir);
    assert.equal(r.passed, false, flags);
    assert.match(r.results[0].reason, /src\/b\.ts:1/, flags);
  }
});
