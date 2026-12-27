import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkManifest } from "../src/deps.js";

test("Node dependency manifests reject invalid structures and non-string declarations", t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "skillgate-node-manifest-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, "package.json");
  const invalid: unknown[] = [null, [], 42, "bad"];
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
    invalid.push(...[null, [], 42, "bad"].map(value => ({ [section]: value })));
    invalid.push(...[null, [], 42, {}].map(value => ({ [section]: { yaml: value } })));
  }
  for (const value of invalid) {
    fs.writeFileSync(file, JSON.stringify(value));
    assert.match(checkManifest(file).error ?? "", /cannot parse manifest/, JSON.stringify(value));
  }
  for (const value of [{}, { dependencies: {} }, { dependencies: { local: "file:../local" } }]) {
    fs.writeFileSync(file, JSON.stringify(value));
    assert.equal(checkManifest(file).error, undefined);
  }
});
