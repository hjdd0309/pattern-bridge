import { getDb } from "../db/schema.js";

// Log of MCP tool calls (the tool_calls table), for the dashboard's tool usage
// and acceptance numbers (snooze, pause, focus requests). Only the tool name,
// time, outcome, caller and intervention id: never the arguments.

/** gateway: a rule's own run through OpenClaw. agent: the user in chat. */
export type ToolCaller = "gateway" | "agent";

export function logToolCall(
  tool: string,
  ok: boolean,
  caller: ToolCaller,
  interventionId: number | null = null,
  reason: string | null = null,
  now = Date.now(),
): void {
  try {
    getDb()
      .prepare("INSERT INTO tool_calls (tool, called_at, ok, caller, intervention_id, reason) VALUES (?, ?, ?, ?, ?, ?)")
      .run(tool, now, ok ? 1 : 0, caller, interventionId, reason);
  } catch (err) {
    // Logging must never break a tool call.
    console.error("[mcp] tool log failed:", err instanceof Error ? err.message : err);
  }
}
