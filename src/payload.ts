/**
 * What an agent's hook payload asks to do. Hosts name their shell tool differently and put the command in
 * different fields; this module is the one place that knows those shapes, so `gate` sees one answer:
 * a gated tool, or a shell command for `finishLine`.
 */

/** Shell tool names across agents; their calls are judged as commands by `finishLine`. */
export const SHELL_TOOLS = new Set(["Bash", "bash", "PowerShell", "run_shell_command", "shell", "local_shell", "exec_command", "exec", "run_command", "Execute"]);

/** A hook payload: parsed JSON when the text is JSON, else the raw text. */
export interface HookPayload {
  raw: string;
  data?: any;
  /** A payload that claims JSON syntax but cannot be decoded. */
  error?: string;
}

/** Parse stdin text into a payload: JSON when it starts with `{` and parses, else the trimmed raw text. */
export function parsePayload(text: string): HookPayload {
  const raw = text.trim();
  if (raw.startsWith("{")) {
    try {
      return { raw, data: JSON.parse(raw) };
    } catch {
      // A shell brace group is still raw input; a broken object with JSON keys is not.
      if (/^\{\s*"/.test(raw)) return { raw, error: "invalid JSON hook payload" };
    }
  }
  return { raw };
}

/** The command an agent is about to run, from any supported hook payload or raw stdin. */
export function payloadCommand(payload: HookPayload): string {
  const o = payload.data;
  if (!o) return payload.raw;
  const command = o?.tool_input?.command ?? o?.command ?? o?.params?.command ?? o?.tool_input?.cmd ?? o?.toolCall?.args?.CommandLine;
  if (typeof command !== "string" || !command.trim()) throw new Error("hook command must be a non-empty string");
  return command;
}

/** Overrides from the command line, read only when they decide the answer (a flag is read lazily, as `gate` did). */
export interface ActionOverrides {
  stop?: boolean;
  command?: () => string | undefined;
  tool?: () => string | undefined;
}

/**
 * What `gate` judges: a non-shell tool call (an MCP tool, say) by `gatedTools`, otherwise a shell command by
 * `finishLine`. A stop event judges neither. `--command` names a command and wins over the payload; `--tool`
 * names a tool when no command was given.
 */
export function hookAction(payload: HookPayload, overrides: ActionOverrides = {}): { tool?: string; command: string } {
  if (overrides.stop) return { command: "" };
  const commandOption = overrides.command?.();
  if (commandOption == null && payload.error) throw new Error(payload.error);
  const named = payload.data?.tool_name ?? payload.data?.toolCall?.name;
  const payloadTool = typeof named === "string" ? named : undefined;
  const tool = commandOption != null
    ? undefined
    : overrides.tool?.() ?? (payloadTool && !SHELL_TOOLS.has(payloadTool) ? payloadTool : undefined);
  return { tool, command: tool ?? ((commandOption ?? payloadCommand(payload)) ?? "").trim() };
}

/** The protocols `gate --format` answers in: text and json for people and scripts, the rest for agent hosts. */
export const GATE_FORMATS = ["text", "json", "cursor", "gemini", "claude-stop"] as const;
export type GateFormat = (typeof GATE_FORMATS)[number];

/**
 * A host's answer on stdout, for the formats that answer in JSON and exit 0 (cursor, gemini, claude-stop), or null
 * for text and json, which `gate` prints itself and answer by exit code. `guidance` is what the agent reads.
 */
export function hostReply(format: GateFormat, decision: "allow" | "block", reason: string, guidance: string): string | null {
  if (format === "claude-stop") return JSON.stringify(decision === "allow" ? {} : { decision: "block", reason: guidance });
  if (format === "cursor") {
    return JSON.stringify(decision === "allow"
      ? { permission: "allow" }
      : { permission: "deny", user_message: `skillgate: ${reason}`, agent_message: guidance });
  }
  if (format === "gemini") return JSON.stringify(decision === "allow" ? { decision: "allow" } : { decision: "deny", reason: guidance });
  return null;
}
