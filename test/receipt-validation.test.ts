import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readCachedResult, runSnapshot, verifyReceipt, writeCachedResult, writeReceipt } from "../src/receipt.js";

test("receipt verification requires complete, consistent passing results for the policy", t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "skillgate-receipt-validation-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, "proof.txt"), "present");
  const spec = { gates: [{ id: "proof", type: "file-exists" as const, file: "proof.txt" }] };
  const file = path.join(cwd, "receipt.json");
  const pass = { passed: true, results: [{ id: "proof", type: "file-exists", ok: true, reason: "present" }], failed: [] };
  const snapshot = runSnapshot(spec, cwd, undefined, {}, file);
  for (const result of [
    { passed: true, failed: [] },
    { ...pass, results: [] },
    { ...pass, results: [{ ...pass.results[0], ok: false }] },
    { ...pass, results: [{ ...pass.results[0], status: "fail" }] },
    { ...pass, results: [{ ...pass.results[0], id: "another" }] },
    { ...pass, results: [{ ...pass.results[0], type: "command" }] },
    { ...pass, results: [...pass.results, ...pass.results] },
    { ...pass, failed: pass.results },
  ]) {
    writeReceipt(file, snapshot, pass, "executed");
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    stored.result = result;
    fs.writeFileSync(file, JSON.stringify(stored));
    assert.equal(verifyReceipt(file, spec, cwd, undefined).valid, false, JSON.stringify(result));
  }
  for (const status of [undefined, "pass", "warn", "skipped"] as const) {
    writeReceipt(file, snapshot, { ...pass, results: [{ ...pass.results[0], status }] }, "cache");
    assert.equal(verifyReceipt(file, spec, cwd, undefined).valid, true, String(status));
  }
});

test("malformed cache snapshots are ignored without throwing", t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "skillgate-cache-validation-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  const snapshot = "a".repeat(64);
  writeCachedResult(cwd, snapshot, { passed: true, results: [{ id: "proof", type: "file-exists", ok: true, reason: "present" }], failed: [] });
  const file = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "skillgate-cache/check.json"], { cwd, encoding: "utf8" }).trim();
  const value = JSON.parse(fs.readFileSync(file, "utf8"));
  value.snapshot = { toString: null };
  fs.writeFileSync(file, JSON.stringify(value));
  assert.equal(readCachedResult(cwd, snapshot), null);
});
