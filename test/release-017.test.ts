// Tests for 0.17.0: finish-line commands inside shell control structures, piped scripts, PowerShell runners and
// escaped words; the Antigravity CLI, Factory Droid and Qwen Code targets; Claude Code's PowerShell tool; Codex
// hooks on Windows. Fixtures are real throwaway directories.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { analyzeCommand } from "../src/command.js";
import { installIntegration } from "../src/integrations.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function project(t: { after: (fn: () => void) => void }, files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skillgate-017-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const all = { ".skillgate/done.yaml": "finishLine: [\"git push\"]\ngates:\n  - id: readme\n    type: file-exists\n    file: README.md\n", ...files };
  for (const [rel, content] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  spawnSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

function gate(cwd: string, args: string[], input = "") {
  return spawnSync(process.execPath, [CLI, "gate", ...args], { cwd, input, encoding: "utf8" });
}

const matches = (command: string, pattern = "git push") => analyzeCommand(command, [pattern]).matched;

test("a finish-line command inside a shell control structure, group or function body is matched", () => {
  for (const command of [
    "if true; then git push; fi",
    "if false; then :; elif true; then git push; else git push; fi",
    "for r in origin; do git push $r; done",
    "while true; do git push && break; done",
    "until git push; do sleep 1; done",
    "! git push",
    "{ git push; }",
    "{ cd x; git push; }",
    "case x in x) git push;; esac",
    "case $b in main) echo; ;; *) git push origin $b;; esac",
    "f() { git push; }; f",
    "f(){ git push; }; f",
    "function f { git push; }; f",
    "if ($true) { git push }",
    "foreach ($r in 1) { git push }",
    "& { git push }",
    ". { git push }",
    "Invoke-Command { git push }",
  ]) assert.equal(matches(command), true, command);
});

test("control-structure words and quoted braces alone still cross no finish line", () => {
  for (const command of [
    "if true; then git status; fi",
    "for f in *.ts; do echo $f; done",
    "echo '{ git push; }'",
    "echo \"if true; then git push; fi\"",
    "echo ${HOME}",
    "find . -name x -exec ls {} +",
    "case x in push) echo git;; esac",
  ]) assert.equal(matches(command), false, command);
});

test("gate blocks git push wrapped in an if block, exit 2", t => {
  const dir = project(t);
  const r = gate(dir, ["--command", "if git diff --quiet; then git push; fi"]);
  assert.equal(r.status, 2, r.stderr);
});

const agyPayload = (dir: string, name: string, args: Record<string, unknown>) =>
  JSON.stringify({ hookEventName: "PreToolUse", cwd: dir, workspacePaths: [dir], toolCall: { name, args } });

test("install antigravity registers a fail-closed PreToolUse hook in .agents/hooks.json, idempotently", t => {
  const dir = project(t, { ".agents/hooks.json": JSON.stringify({ mine: { PreToolUse: [{ matcher: "*", hooks: [{ command: "true" }] }] } }) });
  const first = installIntegration("antigravity", dir);
  assert.equal(first.changed, true);
  const data = JSON.parse(fs.readFileSync(path.join(dir, ".agents", "hooks.json"), "utf8"));
  assert.deepEqual(data.mine, { PreToolUse: [{ matcher: "*", hooks: [{ command: "true" }] }] }, "other definitions are kept");
  const [entry] = data.skillgate.PreToolUse;
  assert.equal(entry.matcher, "*");
  assert.match(entry.hooks[0].command, /@reneza\/skillgate@[^ ]+ gate --timeout 540000 --format gemini \|\| exit 2$/);
  assert.equal(entry.hooks[0].timeout, 600);
  assert.equal(installIntegration("antigravity", dir).changed, false);
  const doctor = spawnSync(process.execPath, [CLI, "doctor", "antigravity"], { cwd: dir, encoding: "utf8" });
  assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
});

test("gate judges an Antigravity run_command call as a shell command and answers in its JSON protocol", t => {
  const dir = project(t);
  const push = gate(dir, ["--format", "gemini"], agyPayload(dir, "run_command", { CommandLine: "git push origin main", Cwd: dir }));
  assert.equal(push.status, 0);
  assert.equal(JSON.parse(push.stdout).decision, "deny");
  const status = gate(dir, ["--format", "gemini"], agyPayload(dir, "run_command", { CommandLine: "git status" }));
  assert.deepEqual(JSON.parse(status.stdout), { decision: "allow" });
  const write = gate(dir, ["--format", "gemini"], agyPayload(dir, "write_file", { Path: "x", Content: "y" }));
  assert.deepEqual(JSON.parse(write.stdout), { decision: "allow" }, "a non-shell tool outside gatedTools is allowed");
});
