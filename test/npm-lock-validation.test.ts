import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkManifest } from "../src/deps.js";

test("npm lockfiles require own package entries even for inherited property names", t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "skillgate-npm-lock-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const names = ["constructor", "toString", "__proto__"].sort();
  const manifest = path.join(cwd, "package.json");
  const lock = path.join(cwd, "package-lock.json");
  fs.writeFileSync(manifest, JSON.stringify({ dependencies: Object.fromEntries(names.map(name => [name, "1.0.0"])) }));
  for (const value of [{}, { dependencies: {} }, { packages: {} }]) {
    fs.writeFileSync(lock, JSON.stringify(value));
    assert.deepEqual(checkManifest(manifest).missing, names);
  }
  for (const value of [null, [], { packages: [] }, { dependencies: 42 }]) {
    fs.writeFileSync(lock, JSON.stringify(value));
    assert.match(checkManifest(manifest).error ?? "", /cannot parse package-lock/);
  }
  for (const field of ["dependencies", "packages"]) {
    const entries = Object.fromEntries(names.map(name => [field === "packages" ? `node_modules/${name}` : name, { version: "1.0.0" }]));
    fs.writeFileSync(lock, JSON.stringify({ [field]: entries }));
    assert.deepEqual(checkManifest(manifest).missing, []);
  }
});
