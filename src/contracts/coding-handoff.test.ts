import { describe, expect, it } from "vitest";
import { assertContract, type SampleVerdict } from "../../test/contract-test.js";
import { codingHandoffReceiptSchema, parseCodingHandoffReceipt, readCodingHandoffReceipt, type CodingHandoffReceipt } from "./coding-handoff.js";

const savedHandoff = {
  handoff: {
    payload: "{\"sessionId\":\"4f42cd3876f6f7dcaff2a1f00a8f5161\",\"repo\":\"/private/tmp/toolroll-coding-fixture/project\",\"base\":\"ea32c62c8583c0c4d78934a9c281339a6cc3e62f\",\"candidate\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"title\":\"Shorten the mobile labels\",\"originalPrompt\":\"Make the mobile labels shorter.\",\"changedPaths\":[\"mobile.md\",\"src/labels.ts\"],\"version\":1,\"identity\":\"0c4675e1e620edb42cad6c204898605b137491c375a6e6d98f74e6fc61b2419a\",\"actor\":\"operator\",\"generation\":1,\"goal\":\"Mobile labels are short enough for phones.\",\"acceptance\":[{\"id\":\"c1\",\"statement\":\"Mobile labels fit on one line\",\"how\":null,\"evidence\":[\"check\"]},{\"id\":\"c2\",\"statement\":\"The welcome screen shows the short label\",\"how\":\"Open it at phone width\",\"evidence\":[\"check\",\"screenshot\"]}],\"outOfScope\":\"Verify the saved candidate only. Further code changes need a new review task.\",\"id\":\"16fa380ba1c5fb2d15237633f2adad71\",\"taskId\":\"coding-review-16fa380ba1c5fb2d15237633f2adad71\",\"branch\":\"toolroll/coding-review-16fa380ba1c5fb2d15237633f2adad71\"}",
  },
};

const read = (input: unknown): SampleVerdict => {
  const parsed = readCodingHandoffReceipt(input);
  return parsed.ok ? { ok: true } : { ok: false, lines: parsed.issues.map(issue => issue.line) };
};

const saved = JSON.parse(savedHandoff.handoff.payload) as CodingHandoffReceipt;
const [first] = saved.acceptance;

describe("the coding handoff receipt contract", () => {
  it("holds: the JSON Schema round trip loses nothing, the saved receipt reads, malformed ones are refused by path", () => {
    assertContract({
      schema: codingHandoffReceiptSchema,
      read,
      valid: [
        { name: "saved by 0.9.36", input: saved },
        { name: "a criterion saved without how", input: { ...saved, acceptance: [{ id: "c1", statement: first!.statement, evidence: ["check"] }] } },
      ],
      invalid: [
        { name: "newer version", input: { ...saved, version: 2 }, paths: ["version"] },
        { name: "receipts always carried a version", input: (({ version: _v, ...rest }) => rest)(saved), paths: ["version"] },
        { name: "strict about unknown keys", input: { ...saved, approved: true }, paths: ["payload"] },
        { name: "missing candidate", input: { ...saved, candidate: undefined }, paths: ["candidate"] },
        { name: "generation is an integer", input: { ...saved, generation: "1" }, paths: ["generation"] },
        { name: "changed paths are strings", input: { ...saved, changedPaths: ["mobile.md", 3] }, paths: ["changedPaths[1]"] },
        { name: "criterion evidence is a known kind", input: { ...saved, acceptance: [{ ...first, evidence: ["vibes"] }] }, paths: ["acceptance[0].evidence[0]"] },
        { name: "criterion is strict", input: { ...saved, acceptance: [{ ...first, signed: true }] }, paths: ["acceptance[0]"] },
      ],
    });
  });

  it("reads the saved bytes exactly: the parsed receipt serializes to the payload it came from", () => {
    const parsed = parseCodingHandoffReceipt(savedHandoff.handoff.payload);
    expect(parsed).toEqual({ ok: true, value: saved });
    if (parsed.ok) expect(JSON.stringify(parsed.value)).toBe(savedHandoff.handoff.payload);
    expect(parseCodingHandoffReceipt("{")).toEqual({ ok: false, issues: [{ path: "payload", kind: "invalid", line: "payload: not JSON" }] });
  });

  it("distinguishes a null candidate from a missing candidate", () => {
    expect(read({ ...saved, candidate: null })).toEqual({ ok: false, lines: ["candidate: must be a string (got null)"] });
    expect(read({ ...saved, candidate: undefined })).toEqual({ ok: false, lines: ["candidate: required"] });
  });
});
