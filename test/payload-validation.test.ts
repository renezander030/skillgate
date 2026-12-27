import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
test("gate blocks malformed or incomplete structured commands in every host protocol", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "skillgate-payload-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, ".skillgate"));
  fs.writeFileSync(path.join(cwd, ".skillgate/done.yaml"), 'finishLine: ["git push"]\ngates:\n  - id: required\n    type: file-exists\n    file: MISSING\n');
  for (const input of ['{"tool_name":"Bash","tool_input":', '{}', '{"tool_name":"Bash","tool_input":{}}', '{"command":42}', '{"command":["git","push"]}', '{"command":""}']) {
    for (const format of ["json", "cursor", "gemini"]) {
      const p = spawnSync(process.execPath, [cli, "gate", "--format", format], { cwd, input, encoding: "utf8" });
      const response = JSON.parse(p.stdout);
      assert.equal(format === "cursor" ? response.permission : response.decision, format === "json" ? "block" : "deny", `${format}: ${input}`);
      assert.equal(p.status, format === "json" ? 2 : 0);
    }
  }
  for (const input of ['echo "git push"', '{ echo safe; }', '{"tool_name":"Read","tool_input":{}}']) {
    const p = spawnSync(process.execPath, [cli, "gate", "--json"], { cwd, input, encoding: "utf8" });
    assert.equal(JSON.parse(p.stdout).decision, "allow", input);
  }
});
