import { describe, expect, test } from "vitest";
import { parseDecision, parseHandoff } from "./decision.js";
import { parsePlanRevisionProposal, parseProgressSnapshot } from "./plan.js";
import { parseProof, proofSubmissionProblems } from "./proof.js";
import { parseReport } from "./scout-report.js";
import { withoutKeys } from "./secret-shapes.js";
import { agentFileWithoutKeys, parseAgentJson } from "./structured-json.js";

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
    ["a documented example", `Follow AWS and use AKIAIOSFODNN7EXAMPLE here.`],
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
    ["an example beside it", `Not AKIAIOSFODNN7EXAMPLE but ${long}.`, "openai-key"],
    ["a private key's lines", `-----BEGIN PRIVATE KEY-----\n${secret}\n-----END PRIVATE KEY-----`, "private-key"],
    ["the word example beside it", `An example, a placeholder: ${long} EXAMPLE`, "openai-key"],
    ["the word example inside it", `${["sk-", "EXAMPLE", "a1B2".repeat(9)].join("")}`, "openai-key"],
    ["a documented example's start", `aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEYx9`, "aws-secret-key"],
    ["a character nobody sees inside it", `Used ${aws.slice(0, 9)}\u200b${aws.slice(9)} here.`, "aws-access-key"],
    ["a backslash n before it", `{"log":"done\\n${aws}"}`, "aws-access-key"],
  ])("the whole text goes with a key that has %s", (_name, text, name) => expect(withoutKeys(text)).toBe(`[redacted: ${name} detected on this line]`));

  test.each([
    ["one repeated letter", ["sk-", "a".repeat(40)].join("")],
    ["a real password for this computer", "postgres://app:hunter22@localhost:5432/app"],
    ["a real password at an example host", "postgres://app:hunter22@example.com/app"],
    ["a word for a password at a real host", "postgres://app:password@db.internal/app"],
    ["a second, real host", "mongodb://app:password@localhost:27017,db.internal/app"],
    ["a host that only ends like an example", "postgres://app:password@db.internal@x.localhost/app"],
  ])("%s is no documented example", (_name, text) => expect(withoutKeys(`An example placeholder: ${text}`)).toMatch(/^\[redacted: /));

  const u = (text: string) => Array.from(text, one => `\\u${one.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
  test.each([
    ["right after \\n", `{"a":"x\\n${aws}"}`],
    ["right after \\t", `{"a":"x\\t${aws}"}`],
    ["right after \\r", `{"a":"x\\r${aws}"}`],
    ["written with \\u escapes", `{"a":"${u(aws)}"}`],
    ["in JSON inside a text", JSON.stringify({ a: JSON.stringify({ b: `x\n${aws}` }) })],
    ["in JSON encoded twice", JSON.stringify(JSON.stringify({ a: `x\n${aws}` }))],
    ["as a property name", `{"${u(aws)}":1,"b":{"x\\n${aws}":2}}`],
    ["in a property written twice", `{"a":"${u(aws)}","a":"x"}`],
  ])("a file with a key %s is kept without it, whole or cut short", (_name, file) => {
    const says = (text: string): string => { try { return JSON.stringify(JSON.parse(text)).replaceAll("\\", ""); } catch { return text; } };
    const kept = agentFileWithoutKeys(file);
    expect(kept).not.toBe(file);
    expect(kept + says(kept)).not.toContain(aws);
    expect(JSON.stringify(parseAgentJson(file))).not.toContain(aws);
    // One that can't be read, and what the error says about it.
    const cut = file.slice(0, -1) + "!";
    expect(agentFileWithoutKeys(cut)).toBe("[redacted: aws-access-key detected on this line]");
    expect(() => parseAgentJson(cut)).toThrow("it can't be read, and it holds a key");
  });

  test("a file with no key in it is kept byte for byte", () => {
    const file = '{ "a": "postgres://user:password@localhost/app\\n", "b": [1, null, true] }';
    expect(agentFileWithoutKeys(file)).toBe(file);
  });

  test("a revised plan loses the line with the key, and everything when the rest may hold its other half", () => {
    const plan = (more: string) => (parseAgentJson(JSON.stringify({ plan: `## Approach\nUse ${long} here.\n${more}` }), "plan") as { plan: string }).plan;
    expect(plan("Then test.")).toBe("## Approach\n[redacted: openai-key detected on this line]\nThen test.");
    expect(plan(secret)).toBe("[redacted: openai-key detected on this line]");
    expect(plan(`-----BEGIN PRIVATE KEY-----\nabc\n`)).toMatch(/^\[redacted: [a-z-]+ detected on this line\]$/);
  });

  test("a proof's command is read without its key, and what cites it still finds it", () => {
    const command = `KEY=${aws} npm test`, clean = "KEY=[redacted: aws-access-key] npm test";
    const answer = { id: "c1", statement: `Works with ${aws}.`, verdict: "met", how: "Ran it.", evidence: [{ kind: "check", ref: command }] };
    const read = parseProof(JSON.stringify({ version: 1, criteria: [answer], checks: [{ command, exitCode: 0, summary: "ok" }], changed: [], caveats: [], screenshots: [] }));
    if (!read.ok) throw Error(JSON.stringify(read.problems));
    expect(read.proof).toMatchObject({ checks: [{ command: clean }], criteria: [{ evidence: [{ ref: clean }] }] });
    expect(proofSubmissionProblems(read.proof, [{ id: "c1", statement: answer.statement, evidence: ["check"] }])).toEqual([]);
  });

  test("every part is read without them", () => {
    const said = `Saw ${aws} once.`, clean = "Saw [redacted: aws-access-key] once.";
    const option = (id: string) => ({ id, label: said, consequence: said, reversible: true });
    const asked = parseDecision(JSON.stringify({ urgency: "blocking", recap: said, question: said, options: [option("a"), option("b")], recommendation: "a" }));
    expect(asked).toMatchObject({ ok: true, decision: { recap: clean, question: clean, options: [{ label: clean, consequence: clean }, { label: clean }] } });
    expect(parseHandoff(JSON.stringify({ version: 2, status: "completed", conclusion: said }))).toMatchObject({ ok: true, handoff: { conclusion: clean } });
    const plan = ["Approach", "Milestones", "Dependencies", "Risks", "Proof"].map(name => `## ${name}\n${name === "Approach" ? said : `- Use ${long} here.`}`).join("\n\n");
    const revised = parsePlanRevisionProposal(JSON.stringify({ reason: said, evidenceLink: said, plan }));
    expect(revised).toMatchObject({ ok: true, proposal: { reason: clean, evidenceLink: clean, document: { approach: clean, risks: ["[redacted: openai-key detected on this line]"] } } });
    expect(JSON.stringify(revised)).not.toMatch(new RegExp(`${aws}|${long}`));
    expect(parseProgressSnapshot(JSON.stringify({ revisionHash: "r1", milestones: [{ id: "m1", state: "current", note: said }] }), "r1", ["m1"])).toMatchObject({ ok: true, snapshot: { milestones: [{ note: clean }] } });
    const proof = parseProof(JSON.stringify({ version: 1, criteria: [], checks: [{ command: `KEY=${aws} npm test`, exitCode: 0, summary: said }], changed: [], caveats: [said], screenshots: [{ path: "a.png", caption: said }] }));
    expect(proof).toMatchObject({ ok: true, proof: { checks: [{ command: "KEY=[redacted: aws-access-key] npm test", summary: clean }], caveats: [clean], screenshots: [{ caption: clean }] } });
  });
});
