import { describe, expect, test } from "vitest";
import { parseDecision, parseHandoff } from "./decision.js";
import { parsePlanRevisionProposal } from "./plan.js";
import { parseProof } from "./proof.js";
import { parseReport } from "./scout-report.js";
import { withoutKeys } from "./secret-shapes.js";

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

describe("keys in what an agent wrote", () => {
  // Built here, so no key-shaped text sits in the source.
  const aws = ["AKIA", "Q7ZP2M".repeat(3).slice(0, 16)].join("");
  const long = ["sk-", "a1B2".repeat(10)].join("");
  const secret = "wJalrXUt7nFEMI".repeat(3).slice(0, 40);

  test.each([
    ["a documented example", `Follow AWS and use ${"AKIAIOSFODNN7" + "EXAMPLE"} here.`],
    ["a password for this computer", "Pointed postgres://user:password@localhost:5432/app at the pool and fixed the leak."],
    ["ordinary words", "Renamed the key helper."],
  ])("%s stays, with the words around it", (_name, text) => expect(withoutKeys(text)).toBe(text));

  test("only the key goes when it's certain that is all of it", () => {
    expect(withoutKeys(`Rotated ${aws}, then (${aws}).`)).toBe("Rotated [redacted: aws-access-key], then ([redacted: aws-access-key]).");
  });

  test.each([
    ["no fixed length", `Used ${long} here.`, "openai-key"],
    ["its other half beside it", `Used ${aws} ${secret} here.`, "aws-access-key"],
    ["something joined to it", `Used ${aws}/${"abc"} here.`, "aws-access-key"],
    ["an example beside it", `Not ${"AKIAIOSFODNN7" + "EXAMPLE"} but ${long}.`, "openai-key"],
    ["a private key's lines", `-----BEGIN PRIVATE KEY-----\n${secret}\n-----END PRIVATE KEY-----`, "private-key"],
  ])("the whole text goes with a key that has %s", (_name, text, name) => expect(withoutKeys(text)).toBe(`[redacted: ${name} detected on this line]`));

  test("every part is read without them; a check's command stays as approved", () => {
    const said = `Saw ${aws} once.`, clean = "Saw [redacted: aws-access-key] once.";
    const option = (id: string) => ({ id, label: said, consequence: said, reversible: true });
    const asked = parseDecision(JSON.stringify({ urgency: "blocking", recap: said, question: said, options: [option("a"), option("b")], recommendation: "a" }));
    expect(asked).toMatchObject({ ok: true, decision: { recap: clean, question: clean, options: [{ label: clean, consequence: clean }, { label: clean }] } });
    expect(parseHandoff(JSON.stringify({ version: 2, status: "completed", conclusion: said }))).toMatchObject({ ok: true, handoff: { conclusion: clean } });
    const plan = ["Approach", "Milestones", "Verification", "Risks", "Dependencies"].map(name => `## ${name}\n${name === "Milestones" ? "- " : ""}${said}`).join("\n\n");
    expect(JSON.stringify(parsePlanRevisionProposal(JSON.stringify({ reason: said, evidenceLink: said, plan })))).not.toContain(aws);
    const proof = parseProof(JSON.stringify({ version: 1, criteria: [], checks: [{ command: `KEY=${aws} npm test`, exitCode: 0, summary: said }], changed: [], caveats: [said], screenshots: [{ path: "a.png", caption: said }] }));
    expect(proof).toMatchObject({ ok: true, proof: { checks: [{ command: `KEY=${aws} npm test`, summary: clean }], caveats: [clean], screenshots: [{ caption: clean }] } });
  });
});
