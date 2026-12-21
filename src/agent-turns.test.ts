import { describe, expect, test } from "vitest";
import { toolCallsOf, turnSignalOf } from "./agent-turns.js";

describe("agent-turns web search tool call tracking", () => {
  test("tracks Claude server_tool_use and web_search_tool_result open/close", () => {
    expect(toolCallsOf({
      type: "assistant",
      message: {
        content: [
          { type: "server_tool_use", id: "srv_1", name: "web_search", input: { query: "vitest" } },
          { type: "web_search_tool_result", tool_use_id: "srv_1", content: [] },
        ],
      },
    })).toEqual({
      opened: [{ id: "srv_1", kind: "tool" }],
      closed: ["srv_1"],
    });
  });

  test("tracks Codex web_search and Gemini CLI google_web_search tool_use/tool_result", () => {
    expect(toolCallsOf({ type: "item.started", item: { id: "ws_1", type: "web_search", query: "q" } })).toEqual({
      opened: [{ id: "ws_1", kind: "tool" }],
      closed: [],
    });
    expect(toolCallsOf({ type: "item.completed", item: { id: "ws_1", type: "web_search", query: "q" } })).toEqual({
      opened: [],
      closed: ["ws_1"],
    });
    expect(turnSignalOf({ type: "tool_result", tool_id: "g1", status: "success" })).toBe("busy");
    expect(toolCallsOf({ type: "tool_use", tool_id: "g1", tool_name: "google_web_search", parameters: { query: "q" } })).toEqual({
      opened: [{ id: "g1", kind: "tool" }],
      closed: [],
    });
    expect(toolCallsOf({ type: "tool_result", tool_id: "g1", status: "success" })).toEqual({
      opened: [],
      closed: ["g1"],
    });
  });
});
