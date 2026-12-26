import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { stepText, TurboCard } from "./turbo-card.js";
import type { RequestStep } from "./turbo-api.js";

const request = (id: number, detail: string, hidden = false): RequestStep => ({
  id, detail, hidden, title: "Requested a tool", digest: "a".repeat(64),
  reason: "Check this step.", askedAt: "2026-12-20T12:00:02.000Z",
});
const render = (...pending: RequestStep[]) => renderToStaticMarkup(createElement(TurboCard, {
  thread: "a".repeat(32), pending, refresh: () => {}, change: async () => null,
}));

test("only the oldest request is actionable and incomplete input never offers permission", () => {
  const command = "printf '<script>test</script>'\n" + "a".repeat(500);
  const bash = request(3, JSON.stringify({ tool: "Bash", input: { command, timeout: 1200 } }));
  const edit = request(2, JSON.stringify({ tool: "Edit", input: { file_path: "src/app.ts", old_string: "false", new_string: "true" } }));
  for (const first of [request(1, "private input", true), request(1, "broken input"), request(1, '{"tool":"Edit"}')]) {
    const card = render(first, edit, bash);
    expect(card).toContain("Don&#x27;t allow");
    expect(card).not.toMatch(/Allow once|private input|broken input|src\/app|printf/);
  }
  expect(stepText(edit)).toMatchObject({ main: "Edit src/app.ts", extra: "old_string: false\nnew_string: true" });
  expect(stepText(bash).main).toBe(command + "\ntimeout: 1200");
  const card = render(bash);
  expect(card).toContain("Allow once");
  expect(card).toContain("&lt;script&gt;");
  expect(card).not.toContain("<script>");
});
