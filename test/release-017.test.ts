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

test("install droid writes a fail-closed Execute hook to .factory/settings.json, or into an existing .factory/hooks.json", t => {
  const dir = project(t, { ".factory/settings.json": JSON.stringify({ model: "x" }) });
  assert.equal(installIntegration("droid", dir).file, path.join(dir, ".factory", "settings.json"));
  const settings = JSON.parse(fs.readFileSync(path.join(dir, ".factory", "settings.json"), "utf8"));
  assert.equal(settings.model, "x");
  const [entry] = settings.hooks.PreToolUse;
  assert.equal(entry.matcher, "Execute");
  assert.match(entry.hooks[0].command, /@reneza\/skillgate@[^ ]+ gate --timeout 540000 \|\| exit 2$/);
  assert.equal(installIntegration("droid", dir).changed, false);
  assert.equal(spawnSync(process.execPath, [CLI, "doctor", "droid"], { cwd: dir, encoding: "utf8" }).status, 0);

  // Droid reads hooks.json in place of settings.json: doctor says the settings hook no longer runs, install moves in.
  fs.writeFileSync(path.join(dir, ".factory", "hooks.json"), JSON.stringify({ PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "fmt" }] }] }));
  const shadowed = spawnSync(process.execPath, [CLI, "doctor", "droid"], { cwd: dir, encoding: "utf8" });
  assert.equal(shadowed.status, 1);
  assert.match(shadowed.stdout, /hooks\.json/);
  assert.equal(installIntegration("droid", dir).file, path.join(dir, ".factory", "hooks.json"));
  const hooks = JSON.parse(fs.readFileSync(path.join(dir, ".factory", "hooks.json"), "utf8"));
  assert.equal(hooks.PostToolUse[0].hooks[0].command, "fmt", "the file's own shape and hooks are kept");
  assert.equal(hooks.PreToolUse[0].matcher, "Execute");
  assert.equal(spawnSync(process.execPath, [CLI, "doctor", "droid"], { cwd: dir, encoding: "utf8" }).status, 0);
});

test("gate judges a Droid Execute call as a shell command", t => {
  const dir = project(t);
  const payload = (command: string) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Execute", tool_input: { command } });
  assert.equal(gate(dir, [], payload("git push origin main")).status, 2);
  assert.equal(gate(dir, [], payload("git status")).status, 0);
});

test("install qwen-code registers a fail-closed run_shell_command hook in .qwen/settings.json", t => {
  const dir = project(t, { ".qwen/settings.json": JSON.stringify({ model: { name: "x" } }) });
  const result = installIntegration("qwen-code", dir);
  assert.equal(result.changed, true);
  assert.match(result.detail, /approve/);
  const data = JSON.parse(fs.readFileSync(path.join(dir, ".qwen", "settings.json"), "utf8"));
  assert.deepEqual(data.model, { name: "x" });
  const [entry] = data.hooks.PreToolUse;
  assert.equal(entry.matcher, "run_shell_command");
  assert.equal(entry.hooks[0].type, "command");
  assert.match(entry.hooks[0].command, /@reneza\/skillgate@[^ ]+ gate --timeout 540000 \|\| exit 2$/);
  assert.equal(entry.hooks[0].timeout, 600, "seconds: Qwen reads a command timeout under 1000 as seconds");
  assert.equal(installIntegration("qwen-code", dir).changed, false);
  assert.equal(spawnSync(process.execPath, [CLI, "doctor", "qwen-code"], { cwd: dir, encoding: "utf8" }).status, 0);
});

test("install claude-code covers Claude Code's PowerShell tool, and doctor flags a Bash-only hook", t => {
  const dir = project(t);
  installIntegration("claude-code", dir);
  const file = path.join(dir, ".claude", "settings.json");
  const matcher: string = JSON.parse(fs.readFileSync(file, "utf8")).hooks.PreToolUse[0].matcher;
  for (const tool of ["Bash", "PowerShell"]) assert.equal(new RegExp(`^(?:${matcher})$`).test(tool), true, tool);
  assert.equal(new RegExp(`^(?:${matcher})$`).test("Read"), false);
  assert.equal(spawnSync(process.execPath, [CLI, "doctor", "claude-code"], { cwd: dir, encoding: "utf8" }).status, 0);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(matcher, "Bash"));
  const doctor = spawnSync(process.execPath, [CLI, "doctor", "claude-code"], { cwd: dir, encoding: "utf8" });
  assert.equal(doctor.status, 1);
  assert.match(doctor.stdout, /PowerShell/);
  assert.equal(installIntegration("claude-code", dir).detail, "updated PreToolUse hook to the fail-closed form");
});

test("gate judges a Claude Code PowerShell call as a shell command", t => {
  const dir = project(t);
  const payload = (command: string) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "PowerShell", tool_input: { command } });
  assert.equal(gate(dir, [], payload("git push origin main")).status, 2);
  assert.equal(gate(dir, [], payload("Get-ChildItem")).status, 0);
});

test("text a shell reads on stdin is matched: echo or printf piped into a shell, and a here-string", () => {
  for (const command of [
    "echo git push | sh",
    "echo 'git push origin main' | bash",
    "printf 'git add -A\\ngit push\\n' | bash -s",
    "printf '%s\\n' 'git push' | sh",
    "bash <<< 'git push'",
    "sh <<<\"git push origin main\"",
  ]) assert.equal(matches(command), true, command);
  for (const command of ["echo git push | grep push", "echo 'git push' > notes.txt", "cat <<< 'git push'", "grep -c x <<< 'git push'"]) {
    assert.equal(matches(command), false, command);
  }
});

test("install codex gives every hook a commandWindows that Windows PowerShell 5.1 and cmd.exe both parse", t => {
  const dir = project(t);
  installIntegration("codex", dir, { stop: true });
  const file = path.join(dir, ".codex", "hooks.json");
  const hooks = JSON.parse(fs.readFileSync(file, "utf8")).hooks;
  for (const event of ["PreToolUse", "Stop"]) {
    const hook = hooks[event][0].hooks[0];
    assert.match(hook.command, /\|\| /, "the POSIX command is kept");
    const windows: string = hook.commandWindows;
    const body = /^cmd\.exe \/d \/s \/c "(.*)"$/.exec(windows)?.[1];
    assert.ok(body, `${event}: ${windows}`);
    assert.doesNotMatch(body!, /["$`]/, "PowerShell passes the quoted body to cmd.exe unchanged");
    assert.match(body!, /^npx --yes @reneza\/skillgate@[^ ]+ gate --timeout 540000.* \|\| exit 2$/);
  }
  assert.match(hooks.Stop[0].hooks[0].commandWindows, /--event stop --format claude-stop \|\| exit 2"$/);
  assert.equal(spawnSync(process.execPath, [CLI, "doctor", "codex"], { cwd: dir, encoding: "utf8" }).status, 0);
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  delete data.hooks.PreToolUse[0].hooks[0].commandWindows;
  fs.writeFileSync(file, JSON.stringify(data));
  const doctor = spawnSync(process.execPath, [CLI, "doctor", "codex"], { cwd: dir, encoding: "utf8" });
  assert.equal(doctor.status, 1);
  assert.match(doctor.stdout, /Windows/);
});

test("the Windows hook body exits 2 when the gate cannot run and passes the gate's own exit code through", t => {
  const dir = project(t);
  installIntegration("codex", dir);
  const windows: string = JSON.parse(fs.readFileSync(path.join(dir, ".codex", "hooks.json"), "utf8")).hooks.PreToolUse[0].hooks[0].commandWindows;
  const body = /^cmd\.exe \/d \/s \/c "(.*)"$/.exec(windows)![1];
  // cmd.exe and POSIX sh read `a || exit 2` alike; run the body with the package call swapped for stand-ins.
  const run = (program: string) => spawnSync("sh", ["-c", body.replace(/^npx --yes \S+ gate/, program)], { encoding: "utf8" }).status;
  assert.equal(run("false"), 2);
  assert.equal(run("true"), 0);
});

const encoded = (script: string) => Buffer.from(script, "utf16le").toString("base64");

test("PowerShell's own ways to run a command are matched: Invoke-Expression, -EncodedCommand, Start-Process", () => {
  for (const command of [
    "Invoke-Expression 'git push'",
    "iex \"git push origin main\"",
    "Invoke-Expression -Command 'git push'",
    "'git push' | iex",
    "echo 'git push' | Invoke-Expression",
    "Write-Output 'git push' | iex",
    `powershell -EncodedCommand ${encoded("git push origin main")}`,
    `pwsh -NoProfile -enc ${encoded("git push")}`,
    `powershell.exe -e ${encoded("git push")}`,
    "Start-Process git -ArgumentList push",
    "Start-Process -FilePath git -ArgumentList 'push origin main' -Wait",
    "Start-Process git -ArgumentList 'push','origin','main'",
    "start git push",
    "saps -NoNewWindow git push",
  ]) assert.equal(matches(command), true, command);
  for (const command of ["Start-Process notepad", "iex 'git status'", `powershell -EncodedCommand ${encoded("git status")}`, "'git push' | Out-File notes.txt"]) {
    assert.equal(matches(command), false, command);
  }
});

test("a backslash a POSIX shell drops does not hide a finish line, and Windows paths still match", () => {
  for (const [command, pattern] of [
    ["git pu\\sh", "git push"],
    ["g\\it push", "git push"],
    ["gi\\t push origin main", "git push"],
    ["n\\pm publish", "npm publish"],
    ["npm pub\\lish --access public", "npm publish"],
    ["s\\udo git push", "git push"],
    ["\\git push", "git push"],
    ["C:\\tools\\git.exe push", "git push"],
    ["& C:\\Git\\cmd\\git.exe push", "git push"],
  ]) assert.equal(matches(command, pattern), true, command);
  for (const command of ["git status", "echo pu\\sh", "git p\\ull"]) assert.equal(matches(command), false, command);
});
