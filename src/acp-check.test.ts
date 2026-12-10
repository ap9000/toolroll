/** ACP conformance grading preserves actionable terminal facts without needing a live fence. */
import { expect, test } from "vitest";
import { fakePid } from "../test/fake-pid.js";
import { gradeAcpCheckAnswer, gradeAcpCheckStop } from "./acp-check.js";
import type { InvokeResult } from "./invoke.js";

const answer = (facts: Record<string, unknown>): InvokeResult => ({ kind: "ran", outcome: {
  code: 0, stderr: "", timedOut: false, notFound: false, sessionId: "s", finalMessage: null,
  usage: { tokensIn: null, tokensOut: null, costUsd: null }, initFailed: false,
  acp: { offered: [], agent: null, stop: null, protocolError: null, isolation: { fileDenied: true, envClear: true }, exit: { how: "eof", leftover: false, timedOut: false }, ...facts },
} });

test.each([
  [{ stop: null, diagnostic: "Provider denied this request" }, "Provider denied this request"],
  [{ stop: null, failureKind: "transport-error" }, "transport-error"],
  [{ stop: "refusal" }, "refusal"],
  [{ stop: "max_tokens" }, "max_tokens"],
  [{ stop: "cancelled" }, "cancelled"],
])("A33 answer reports the actual stop: %j", (facts, expected) => {
  const verdict = gradeAcpCheckAnswer(answer(facts), "/unused", false).verdict;
  expect(verdict).toContain(expected);
  expect(verdict).not.toContain("not end_turn");
});

test("A33 cancellation grading retains a missing-answer diagnostic", () => {
  const pid = fakePid(1);
  expect(gradeAcpCheckStop(answer({ diagnostic: "connection lost" }), [{ pid, group: pid }])).toContain("connection lost");
});

test("A33 the provider carries sanitized ACP failure text into check facts", async () => {
  const { adapterFor } = await import("./provider.js");
  const parsed = adapterFor("opencode").parse(JSON.stringify({ type: "acp.failure", kind: "rpc", text: "Provider denied this request" }));
  expect(parsed.acp?.diagnostic).toBe("Provider denied this request");
});
