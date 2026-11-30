import test from "node:test";
import assert from "node:assert/strict";
import { hookAction, hostReply, parsePayload, payloadCommand } from "../src/payload.js";

test("parsePayload reads JSON when it parses and keeps raw text otherwise", () => {
  assert.deepEqual(parsePayload('  {"command":"git push"}\n'), { raw: '{"command":"git push"}', data: { command: "git push" } });
  assert.deepEqual(parsePayload("{not json"), { raw: "{not json" });
  assert.deepEqual(parsePayload(" git push \n"), { raw: "git push" });
});

test("payloadCommand finds the command in each host's payload shape", () => {
  for (const data of [{ tool_input: { command: "git push" } }, { command: "git push" }, { params: { command: "git push" } }, { tool_input: { cmd: "git push" } }]) {
    assert.equal(payloadCommand({ raw: JSON.stringify(data), data }), "git push");
  }
  assert.equal(payloadCommand({ raw: "npm publish" }), "npm publish");
});

test("hookAction: a shell tool is a command, any other tool is judged as a tool, a stop judges neither", () => {
  const shell = parsePayload(JSON.stringify({ tool_name: "exec", tool_input: { command: " git push " } }));
  assert.deepEqual(hookAction(shell), { tool: undefined, command: "git push" });
  const mcp = parsePayload(JSON.stringify({ tool_name: "mcp__github__merge", tool_input: {} }));
  assert.deepEqual(hookAction(mcp), { tool: "mcp__github__merge", command: "mcp__github__merge" });
  assert.deepEqual(hookAction(mcp, { stop: true, tool: () => assert.fail("a stop reads no flag") }), { command: "" });
});

test("hookAction: --command wins over the payload and --tool, --tool names a tool otherwise", () => {
  const mcp = parsePayload(JSON.stringify({ tool_name: "mcp__x", tool_input: {} }));
  assert.deepEqual(hookAction(mcp, { command: () => "git push", tool: () => assert.fail("--tool is not read") }), { tool: undefined, command: "git push" });
  assert.deepEqual(hookAction(parsePayload(""), { tool: () => "deploy" }), { tool: "deploy", command: "deploy" });
});

test("hostReply answers each JSON host protocol, and leaves text and json to gate", () => {
  assert.equal(hostReply("claude-stop", "allow", "r", "g"), "{}");
  assert.deepEqual(JSON.parse(hostReply("claude-stop", "block", "r", "g")!), { decision: "block", reason: "g" });
  assert.deepEqual(JSON.parse(hostReply("cursor", "allow", "r", "g")!), { permission: "allow" });
  assert.deepEqual(JSON.parse(hostReply("cursor", "block", "r", "g")!), { permission: "deny", user_message: "skillgate: r", agent_message: "g" });
  assert.deepEqual(JSON.parse(hostReply("gemini", "allow", "r", "g")!), { decision: "allow" });
  assert.deepEqual(JSON.parse(hostReply("gemini", "block", "r", "g")!), { decision: "deny", reason: "g" });
  assert.equal(hostReply("text", "block", "r", "g"), null);
  assert.equal(hostReply("json", "allow", "r", "g"), null);
});
