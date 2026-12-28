import { describe, expect, test } from "vitest";
import { parseDecision } from "./decision.js";
import { parseProof } from "./proof.js";
import { parseReport } from "./scout-report.js";

const option = (id: string) => ({ id, label: `Option ${id}`, consequence: `What ${id} does.`, reversible: true });
const files = [
  { name: "a question", parse: parseDecision, payload: { urgency: "blocking", recap: "A recap.", question: "Which one?", options: [option("a"), option("b")], recommendation: "b" }, needs: "question" },
  { name: "a report", parse: parseReport, payload: { title: "Login flakes", summary: "The test races the cookie.", report: "It races." }, needs: "summary" },
  { name: "a proof", parse: parseProof, payload: { version: 1, criteria: [], checks: [], changed: [], caveats: [], screenshots: [] }, needs: "version" },
] as const;

describe.each(files)("$name an agent wrote", ({ parse, payload, needs }) => {
  const json = JSON.stringify(payload, null, 2);
  const fence = (text: string) => "```json\n" + text + "\n```";

  test.each([["a code fence", fence(json)], ["a byte-order mark", "\uFEFF" + json], ["a second JSON encoding", JSON.stringify(json)], ["blank lines", `\n\n${json}\n`]])("reads the same inside %s", (_name, wrapped) => {
    expect(parse(wrapped)).toEqual(parse(json));
    expect(parse(wrapped).ok).toBe(true);
  });

  test.each([
    ["prose around it", `Here it is:\n${json}`],
    ["prose before a fence", `Here it is:\n${fence(json)}`],
    ["two answers", `${fence(json)}\n${fence(json)}`],
    ["cut-off JSON in a fence", fence(json.slice(0, -2))],
    ["a list", fence(`[${json}]`)],
    ["a missing field in a fence", fence(JSON.stringify({ ...payload, [needs]: undefined }))],
  ])("still refuses %s", (_name, wrapped) => {
    expect(parse(wrapped).ok).toBe(false);
  });
});
