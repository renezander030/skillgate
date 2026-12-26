// A file URL's pathname is not a file path: on Windows it reads /D:/..., and anywhere a space becomes %20. A test
// that starts the CLI through it never runs the gate. A checkout path with a space shows that on every OS.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("the hook payload and SubagentStop tests start the CLI from a checkout path with a space", (t) => {
  // Inside dist, so the copy still resolves this checkout's node_modules.
  const copy = fs.mkdtempSync(path.join(root, "dist", "path with space-"));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  fs.copyFileSync(path.join(root, "package.json"), path.join(copy, "package.json"));
  fs.cpSync(path.join(root, "dist", "src"), path.join(copy, "dist", "src"), { recursive: true });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // set by the outer runner; a nested run reports by exit code only without it
  for (const name of ["payload-validation.test.js", "subagent-stop.test.js"]) {
    const file = path.join(copy, "dist", "test", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(path.join(root, "dist", "test", name), file);
    const run = spawnSync(process.execPath, ["--test", file], { cwd: copy, env, encoding: "utf8" });
    assert.equal(run.status, 0, `${name}\n${run.stdout}${run.stderr}`);
  }
});
