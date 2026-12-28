import { describe, expect, test } from "vitest";
import { parseDecision, parseHandoff } from "./decision.js";
import { parsePlan, parsePlanRevisionProposal, parseProgressSnapshot } from "./plan.js";
import { parseProof, proofSubmissionProblems } from "./proof.js";
import { parseReview } from "./reviewer.js";
import { parseReport } from "./scout-report.js";
import { documentWithoutKeys, withoutKeys } from "./secret-shapes.js";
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
  const documented = ["AKIAIOSFODNN7", "EXAMPLE"].join(""), documentedSecret = ["wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLEKEY"].join("");
  const header = ["-----BEGIN", "PRIVATE KEY-----"].join(" "), body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC".repeat(4);

  test.each([
    ["a documented example", `Follow AWS and use ${documented} here.`],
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
    ["an example beside it", `Not ${documented} but ${long}.`, "openai-key"],
    ["a private key's lines", `${header}\n${secret}\n${header.replace("BEGIN", "END")}`, "private-key"],
    ["the word example beside it", `An example, a placeholder: ${long} EXAMPLE`, "openai-key"],
    ["the word example inside it", `${["sk-", "EXAMPLE", "a1B2".repeat(9)].join("")}`, "openai-key"],
    ["a documented example's start", `aws_secret_access_key=${documentedSecret}x9`, "aws-secret-key"],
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

  const escaped = (text: string, layers: number): string => layers === 0 ? text : escaped(JSON.stringify(text).slice(1, -1), layers - 1);
  const hiding = `${aws.slice(0, 9)}\u200b${aws.slice(9)}`, hidingSaid = `${aws.slice(0, 9)}\\u200b${aws.slice(9)}`;
  test.each([
    // A value nothing gives away but its name.
    ["a value under its name", { SecretAccessKey: secret }, secret],
    ["a value under its name, after a line end", { SecretAccessKey: `\n${secret}` }, secret],
    ["a list under its name", { SecretAccessKey: [secret] }, secret],
    ["an object under its name", { SecretAccessKey: { value: secret } }, secret],
    ["a name and a value side by side", { env: [{ name: "SecretAccessKey", value: secret }] }, secret],
    ["an npm token under its name", { _authToken: long.slice(3) }, long.slice(3)],
    // Pieces.
    ["a private key's lines in a list", { log: [header, body.slice(0, 64), body.slice(64, 90)] }, body.slice(64, 90)],
    ["a private key whose first line is cut in two", { log: [header.slice(0, 9), header.slice(9), body.slice(0, 64)] }, body.slice(0, 64)],
    ["a private key's lines in other fields", { a: `It has ${header}.`, b: { c: body } }, body],
    ["a key cut in two", { log: [aws.slice(0, 7), aws.slice(7)] }, aws.slice(7)],
    ["a key and its other half in other fields", { a: `Used ${aws}.`, b: { c: secret } }, secret],
    // Characters nobody sees, at every depth.
    ["an unseen character", { a: hiding }, aws.slice(9)],
    ["an escaped unseen character", { a: hidingSaid }, aws.slice(9)],
    ["an escaped unseen character in JSON in a text", { a: JSON.stringify({ b: hidingSaid }) }, aws.slice(9)],
    ["a joiner no font draws", { a: `${aws.slice(0, 9)}\u034f${aws.slice(9)}` }, aws.slice(9)],
    ["a colour in the middle", { a: `${aws.slice(0, 9)}\u001b[31m${aws.slice(9)}` }, aws.slice(9)],
    ["the last layer that is read", { a: escaped(`x\n${aws}`, 6) }, aws.slice(9)],
    ["more layers than are read", { a: escaped(`x\n${aws}`, 10) }, aws.slice(9)],
    ["a web address's own escapes", { a: `https://x.test/?k=x%0A${aws}` }, aws.slice(9)],
    ["a page's own escapes", { a: `&#65;${aws.slice(1)}` }, aws.slice(9)],
  ])("nothing of a key is read or kept: %s", (_name, file, part) => {
    const raw = JSON.stringify(file);
    expect(raw).toContain(part);
    expect(agentFileWithoutKeys(raw)).not.toContain(part);
    let read: unknown = null;
    try { read = parseAgentJson(raw); } catch { /* refused whole */ }
    expect(JSON.stringify(read)).not.toContain(part);
    // The same text where it can't be read as JSON.
    expect(agentFileWithoutKeys(`${raw}!`)).not.toContain(part);
  });

  const commit = "3f9a1c0be47d25a86e90b7f1c4d8a2e6b5039f7c";
  test.each([
    ["a commit id", `Fixed in ${commit}, after ${commit.slice(0, 12)}.`],
    ["long base64", `The icon is data:image/png;base64,${"iVBORw0KGgoAAAANSUhEUgAA9x+/".repeat(60)}==`],
    ["code with escapes", "Matches /^[\\u0041-\\u005a]\\d+\\.ts$/ and prints \"a\\n\\tb\", C:\\new\\table and \\\\server\\\\share."],
    ["joined emoji", "Shows 👩‍👩‍👧‍👦 and 🏳️‍🌈 in the list ✅."],
    ["right-to-left text", "\u200fتم إصلاح تسجيل الدخول\u200e (login) ‏\u202bשלום\u202c."],
    ["addresses and percent signs", "100% of http://localhost:4180/a%20b?x=%E2%9C%93 and postgres://user:password@localhost/app\nare fine."],
    ["a hash", `sha256 ${commit}${commit.slice(0, 24)} &#10003; &amp;`],
  ])("an ordinary answer is kept byte for byte: %s", (_name, text) => {
    const file = JSON.stringify({ version: 2, status: "completed", conclusion: text, changes: [text, "http://localhost:4180", "@types/node is newer", { path: "src/a.ts", summary: text }], risks: [text, text], head: { sha: commit } }, null, 1);
    expect(agentFileWithoutKeys(file)).toBe(file);
    expect(parseAgentJson(file)).toEqual(JSON.parse(file));
    expect(withoutKeys(text)).toBe(text);
    expect(documentWithoutKeys(`## Plan\n- ${text}`)).toBe(`## Plan\n- ${text}`);
  });

  test("the time it takes grows with the text's length, not faster", () => {
    const parts = ["\\", "\\u005c", "u005c", "\u200b", "sk-", "a://b:ccc@", `${header} `, "%25", "&#92;", "-----BEGIN ", "MA", "\\\\n"];
    const took = (size: number) => Math.min(...[1, 2, 3].map(() => {
      const from = performance.now();
      for (const part of parts) agentFileWithoutKeys(JSON.stringify({ a: part.repeat(size / part.length), b: Array(size / 40).fill(part) }));
      return performance.now() - from;
    }));
    took(20_000);
    // Eight times the text: a square would take sixty-four times as long.
    expect(took(320_000) / took(40_000)).toBeLessThan(24);
  });

  test("a revised plan loses the line with the key, and everything when the rest may hold its other half", () => {
    const plan = (more: string) => (parseAgentJson(JSON.stringify({ plan: `## Approach\nUse ${long} here.\n${more}` }), "plan") as { plan: string }).plan;
    expect(plan("Then test.")).toBe("## Approach\n[redacted: openai-key detected on this line]\nThen test.");
    expect(plan(secret)).toBe("[redacted: openai-key detected on this line]");
    expect(plan(`${header}\nabc\n`)).toMatch(/^\[redacted: [a-z-]+ detected on this line\]$/);
  });

  test("a proof's command is read without its key, and what cites it still finds it", () => {
    const command = `KEY=${aws} npm test`, clean = "KEY=[redacted: aws-access-key] npm test";
    const answer = { id: "c1", statement: `Works with ${aws}.`, verdict: "met", how: "Ran it.", evidence: [{ kind: "check", ref: command }] };
    const read = parseProof(JSON.stringify({ version: 1, criteria: [answer], checks: [{ command, exitCode: 0, summary: "ok" }], changed: [], caveats: [], screenshots: [] }));
    if (!read.ok) throw Error(JSON.stringify(read.problems));
    expect(read.proof).toMatchObject({ checks: [{ command: clean }], criteria: [{ evidence: [{ ref: clean }] }] });
    expect(proofSubmissionProblems(read.proof, [{ id: "c1", statement: answer.statement, evidence: ["check"] }])).toEqual([]);
  });

  test("what sits too deep to read is hidden, and the rest is kept", () => {
    const deep = `${"[".repeat(20_000)}"${aws}"${"]".repeat(20_000)}`, kept = JSON.stringify(parseAgentJson(`{"conclusion":"It works.","more":${deep}}`));
    expect(kept).toContain('"conclusion":"It works."');
    expect(kept).toContain("unreadable-text");
    expect(kept).not.toContain(aws);
  });

  test("a plan or report that is refused never quotes a key", () => {
    for (const parse of [parsePlan, parseReport]) {
      for (const raw of [`{"goal":"It is ${aws}`, `{"goal": ${aws}}`, `{"${aws}":1}`, `{"version":"${aws}"}`]) {
        const read = parse(raw);
        expect(read.ok).toBe(false);
        expect(JSON.stringify(read)).not.toContain(aws.slice(0, 8));
      }
    }
  });

  test("a review is read without them", () => {
    const read = parseReview(JSON.stringify({ version: 1, comments: [{ path: "src/a.ts", line: 3, note: `It logs ${aws}.` }] }), new Set(["src/a.ts"]));
    expect(JSON.stringify(read)).toContain("[redacted: aws-access-key");
    expect(JSON.stringify(read)).not.toContain(aws);
  });

  test("a plan that repeats the contract a person filed keeps their words, and nobody else's", () => {
    const theirs = "Works with postgres://app:hunter22@localhost/app.", plan = ["Approach", "Milestones", "Dependencies", "Risks", "Proof"].map(name => `## ${name}\n${name === "Approach" ? "It." : "- c1: It."}`).join("\n");
    const raw = JSON.stringify({ goal: theirs, outOfScope: "Nothing.", touches: ["src/a.ts"], acceptance: [{ id: "c1", statement: theirs, evidence: ["check"] }], plan: plan.replace("It.", theirs) });
    const filed = { goal: theirs, outOfScope: null, touches: [], acceptance: [{ id: "c1", statement: theirs, evidence: ["check" as const], how: null }] };
    const kept = parsePlan(raw, filed), cleaned = parsePlan(raw);
    expect(kept).toMatchObject({ ok: true, plan: { goal: theirs, acceptance: [{ statement: theirs }], plan: expect.not.stringContaining("hunter22") } });
    expect(cleaned).toMatchObject({ ok: true, plan: { goal: expect.stringContaining("[redacted") } });
    expect(JSON.stringify(cleaned)).not.toContain("hunter22");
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
