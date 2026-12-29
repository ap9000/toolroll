import { describe, expect, test, vi } from "vitest";
import fc from "fast-check";
import { PROPERTY } from "../test/property.js";
import { agentSaidTail } from "./agent-said.js";
import { contractChangesOf } from "./contract-changes.js";
import { hiddenByAny, redactSecretLines, savedAgentAnswer, scanForSecrets } from "./evidence.js";
import { cleanFindingText } from "./findings.js";
import { parseDecision, parseHandoff } from "./decision.js";
import { parsePlan, parsePlanRevisionProposal, parseProgressSnapshot } from "./plan.js";
import { parseProof, parseProofAsWritten, proofKeeper, proofSubmissionProblems, serializeProof } from "./proof.js";
import { parseReview } from "./reviewer.js";
import { parseReport } from "./scout-report.js";
import { keyPlaces, without, withoutKeys } from "./secret-shapes.js";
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

/** How much longer `work` takes on eight times as much: about 8 when it grows with its text, 64 when it looks through
 * all of it for every part. A busy computer moves a measured time by some, never by the 3 between either and 24. */
const growth = (work: (size: number) => () => void, size: number): number => {
  const [small, large] = [work(size / 8), work(size)], least = [Infinity, Infinity];
  for (let round = 0; round < 3; round++) for (const [at, run] of [small!, large!].entries()) {
    const from = performance.now();
    run();
    least[at] = Math.min(least[at]!, performance.now() - from);
  }
  return least[1]! / least[0]!;
};

describe("keys in what an agent wrote", () => {
  // Built here, so no key-shaped text sits in the source.
  const aws = ["AKIA", "Q7ZP2M".repeat(3).slice(0, 16)].join("");
  const long = ["sk-", "a1B2".repeat(10)].join("");
  const secret = "wJalrXUt7nFEMI".repeat(3).slice(0, 40);
  const commit = "3f9a1c0be47d25a86e90b7f1c4d8a2e6b5039f7c";
  const documented = ["AKIAIOSFODNN7", "EXAMPLE"].join(""), documentedSecret = ["wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLEKEY"].join("");
  const header = ["-----BEGIN", "PRIVATE KEY-----"].join(" "), body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC".repeat(4);

  test.each([
    ["a documented example", `Follow AWS and use ${documented} here.`],
    ["a password for this computer", "Pointed postgres://user:password@localhost:5432/app at the pool and fixed the leak."],
    ["ordinary words", "Renamed the key helper."],
    ["a variable's name where a password goes", "Clones https://x-access-token:$GITHUB_TOKEN@github.com/o/r and https://x:${TOKEN}@github.com/o/r."],
    ["code that clears a token", "Logs out with this._authToken = null; and this._authToken = readTokenFromStore()."],
  ])("%s stays, with the words around it", (_name, text) => expect(withoutKeys(text)).toBe(text));

  test("only the key goes when it's certain that is all of it", () => {
    expect(withoutKeys(`Rotated ${aws}, then (${aws}).`)).toBe("Rotated [redacted: aws-access-key], then ([redacted: aws-access-key]).");
  });

  test.each([
    ["no fixed length", `Used ${long} here.`, "Used [redacted: openai-key] here."],
    ["its other half beside it", `Used ${aws} ${secret} here.`, "Used [redacted: aws-access-key] [redacted: long-value] here."],
    ["something joined to it", `Used ${aws}/${"abc"} here.`, "Used [redacted: aws-access-key] here."],
    ["an example beside it", `Not ${documented} but ${long}.`, `Not ${documented} but [redacted: openai-key].`],
    ["the word example beside it", `An example, a placeholder: ${long} EXAMPLE`, "An example, a placeholder: [redacted: openai-key] EXAMPLE"],
    ["the word example inside it", `${["sk-", "EXAMPLE", "a1B2".repeat(9)].join("")}`, "[redacted: openai-key]"],
    ["a documented example's start", `aws_secret_access_key=${documentedSecret}x9`, "[redacted: aws-secret-key]"],
    ["an address around it", "Uses `postgres://app:hunter22@db.internal/app` now, not SQLite.", "Uses `[redacted: password-in-url]` now, not SQLite."],
    ["a quote inside its password", `Uses postgres://app:hun"ter22@db.internal/app now.`, "Uses [redacted: password-in-url] now."],
    ["braces for its password", "Uses postgres://app:{hunter}@db.internal/app now.", "Uses [redacted: password-in-url] now."],
    ["a line's end inside it", `Set ${long}\n  ${"x9-Y_".repeat(4)}\r\n${"z8-W_".repeat(4)} there.\nThen test it.`, "Set [redacted: openai-key] there.\nThen test it."],
    ["its other half with dashes beside it", `Used ${aws} and ${"wJ-l_XU7".repeat(5)}.`, "Used [redacted: aws-access-key] and [redacted: long-value]."],
    ["a private key's lines", `Read:\n${header}\n${secret}\n${header.replace("BEGIN", "END")}`, "[redacted: private-key detected on this line]"],
    ["a character nobody sees inside it", `Fixed it.\n- Used ${aws.slice(0, 9)}\u200b${aws.slice(9)} here.`, "Fixed it.\n- [redacted: aws-access-key detected on this line]"],
    ["a backslash n before it", `Fixed it.\n{"log":"done\\n${aws}"}`, "Fixed it.\n[redacted: aws-access-key detected on this line]"],
    ...["\\x1b[32m", "\\033[32m", "\\e[1;32m", "\\u001b[32m", "\\u{1b}[32m", "\u001b[32m", "[32m"].map(colour => [`the colour ${JSON.stringify(colour)} before it`, `Fixed it.\n${colour}${aws}`, "Fixed it.\n[redacted: aws-access-key detected on this line]"]),
  ])("a key goes, and the words around it stay, when it has %s", (_name, text, left) => expect(withoutKeys(text!)).toBe(left));

  test.each([
    ["one repeated letter", ["sk-", "a".repeat(40)].join("")],
    ["a real password for this computer", "postgres://app:hunter22@localhost:5432/app"],
    ["a real password at an example host", "postgres://app:hunter22@example.com/app"],
    ["a word for a password at a real host", "postgres://app:password@db.internal/app"],
    ["a second, real host", "mongodb://app:password@localhost:27017,db.internal/app"],
    ["a host that only ends like an example", "postgres://app:password@db.internal@x.localhost/app"],
  ])("%s is no documented example", (_name, text) => expect(withoutKeys(`An example placeholder: ${text}`)).toMatch(/^An example placeholder: \[redacted: [a-z-]+\]$/));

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
    const kept = agentFileWithoutKeys(file).text;
    expect(kept).not.toBe(file);
    expect(kept + says(kept)).not.toContain(aws);
    expect(JSON.stringify(parseAgentJson(file))).not.toContain(aws);
    // One that can't be read, and what the error says about it.
    const cut = file.slice(0, -1) + "!";
    expect(agentFileWithoutKeys(cut)).toEqual({ text: "[redacted: aws-access-key detected on this line]", hidden: true });
    expect(() => parseAgentJson(cut)).toThrow("it can't be read, and it may hold a key");
  });

  const escaped = (text: string, layers: number): string => layers === 0 ? text : escaped(JSON.stringify(text).slice(1, -1), layers - 1);
  const hiding = `${aws.slice(0, 9)}\u200b${aws.slice(9)}`, hidingSaid = `${aws.slice(0, 9)}\\u200b${aws.slice(9)}`;
  test.each<[string, object, string]>([
    // A value nothing gives away but its name.
    ["a value under its name", { SecretAccessKey: secret }, secret],
    ["a value under its name, after a line end", { SecretAccessKey: `\n${secret}` }, secret],
    ["a name and a value side by side", { env: [{ name: "SecretAccessKey", value: secret }] }, secret],
    ...["name", "key", "variable", "env"].map((field): [string, object, string] => [`a name in ${field}, after its value`, { data: `v1-${commit}`, [field]: "DEPLOY_TOKEN" }, commit]),
    ...["ParameterValue", "content", "default"].map((field): [string, object, string] => [`a name beside ${field}`, { name: " deploy_token ", [field]: `v1-${commit}` }, commit]),
    ["a description before the name", { description: "Rotate the SecretAccessKey too.", name: "DEPLOY_TOKEN", data: `v1-${commit}` }, commit],
    ...[`secret_access_key=${commit}`, `${commit}_token`, `${commit}~rest`, `${commit}!`].map((value): [string, object, string] => [`the value ${value.replace(commit, "...")} under its name`, { DEPLOY_TOKEN: value }, commit]),
    ["a name in small letters", { deploy_token: `v1-${commit}` }, commit],
    ["an npm token under its name", { _authToken: long.slice(3) }, long.slice(3)],
    // One key in several texts, as files are quoted.
    ["a private key's lines in a list", { log: [header, body.slice(0, 64)] }, body.slice(0, 64)],
    ["a private key's lines in other fields", { a: `It has ${header}.`, b: { c: body } }, body],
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
    expect(agentFileWithoutKeys(raw).text).not.toContain(part);
    let read: unknown = null;
    try { read = parseAgentJson(raw); } catch { /* refused whole */ }
    expect(JSON.stringify(read)).not.toContain(part);
    // The same text where it can't be read as JSON.
    expect(agentFileWithoutKeys(`${raw}!`).text).not.toContain(part);
  });

  test.each([
    ["a commit id", `Fixed in ${commit}, after ${commit.slice(0, 12)}.`],
    ["long base64", `The icon is data:image/png;base64,${"iVBORw0KGgoAAAANSUhEUgAA9x+/".repeat(60)}==`],
    ["code with escapes", "Matches /^[\\u0041-\\u005a]\\d+\\.ts$/ and prints \"a\\n\\tb\", C:\\new\\table and \\\\server\\\\share."],
    ["joined emoji", "Shows 👩‍👩‍👧‍👦 and 🏳️‍🌈 in the list ✅."],
    ["right-to-left text", "\u200fتم إصلاح تسجيل الدخول\u200e (login) ‏\u202bשלום\u202c."],
    ["addresses and percent signs", "100% of http://localhost:4180/a%20b?x=%E2%9C%93 and postgres://user:password@localhost/app\nare fine."],
    ["a hash", `sha256 ${commit}${commit.slice(0, 24)} &#10003; &amp;`],
  ])("an ordinary answer keeps every word: %s", (_name, text) => {
    const file = JSON.stringify({ version: 2, status: "completed", conclusion: text, changes: [text, "http://localhost:4180", "@types/node is newer", { path: "src/a.ts", summary: text }], risks: [text, text], head: { sha: commit } }, null, 2);
    expect(agentFileWithoutKeys(file)).toEqual({ text: file, hidden: false });
    expect(parseAgentJson(file)).toEqual(JSON.parse(file));
    expect(withoutKeys(text)).toBe(text);
    expect(withoutKeys(`## Plan\n- ${text}`)).toBe(`## Plan\n- ${text}`);
  });

  test("the work grows with the file's size, not faster", () => {
    const parts = ["\\", "\\u005c", "u005c", "\u200b", "sk-", "a://b:ccc@", `${header} `, "%25", "&#92;", "-----BEGIN ", "MA", "\\\\n", `${aws} `, `${long}\n`];
    const files: ((size: number) => unknown)[] = [
      ...parts.map(part => (size: number) => ({ a: part.repeat(size / part.length), b: Array(size / 40).fill(part) })),
      // One long name over many texts, in a file with a key and in one without.
      size => ({ ["n".repeat(size / 2)]: Array(size / 8).fill("a") }),
      size => ({ a: aws, ["n".repeat(size / 2)]: Array(size / 8).fill("a") }),
      // Many names in one object.
      size => Object.fromEntries(Array.from({ length: size / 40 }, (_, at) => [`${at}name`, "DEPLOY_TOKEN"])),
    ];
    // Counted, not timed: how many characters every search over a text was given.
    let given = 0;
    const count = <T extends object>(on: T, name: keyof T & string, size: (self: unknown, args: unknown[]) => number) => {
      const real = on[name] as (...args: unknown[]) => unknown;
      return vi.spyOn(on as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation(function (this: unknown, ...args: unknown[]) { given += size(this, args); return Reflect.apply(real, this, args); });
    };
    const spies = [...(["replace", "match", "matchAll"] as const).map(name => count(String.prototype, name, self => String(self).length)), count(RegExp.prototype, "test", (_self, args) => String(args[0]).length)];
    try {
      for (const [at, file] of files.entries()) {
        const work = (size: number): number => { const raw = JSON.stringify(file(size)); given = 0; agentFileWithoutKeys(raw); return given; };
        // Eight times the size: a square would be sixty-four times the work.
        expect([at, work(40_000) > 0, work(80_000) / work(10_000) < 10]).toEqual([at, true, true]);
      }
    } finally { for (const spy of spies) spy.mockRestore(); }
  });

  test("two texts are never read as one", () => {
    for (const said of [
      { status: "completed", conclusion: "Done.", changes: ["Reads https://example.com"], verification: ["vitest@3 passes"] },
      { changes: ["Links to https://x.dev:8080", "logo@2x.png is new"] },
      { changes: ["Reads DEPLOY_TOKEN from the settings", `Follows ${commit}`], risks: [{ summary: "SecretAccessKey is read twice", detail: `Since ${commit}.` }] },
    ]) {
      const raw = JSON.stringify(said);
      expect(parseAgentJson(raw)).toEqual(said);
      expect(agentFileWithoutKeys(raw)).toEqual({ text: raw, hidden: false });
    }
  });

  test.each(["{'name': 'DEPLOY_TOKEN', 'value': '#'}", "{DEPLOY_TOKEN: #}", "DEPLOY_TOKEN=#", "export deploy_token = '#'", "- name: DEPLOY_TOKEN, value: #"])("a file that can't be read is hidden when a secret is named in it: %s", text => {
    expect(agentFileWithoutKeys(text.replace("#", "v1-3f9a1c0be47d2"))).toEqual({ text: "[redacted: named-key detected on this line]", hidden: true });
  });

  test("a named value goes whole, and an identifier or words under the same name stay", () => {
    expect(parseAgentJson(JSON.stringify({ GITHUB_TOKEN: `${commit}~rest` }))).toEqual({ GITHUB_TOKEN: "[redacted: named-secret]" });
    for (const said of [
      { GITHUB_TOKEN: "read_from_the_keychain", DEPLOY_TOKEN: `Set at commit ${commit}.`, issue_token: "v1" },
      { name: "GITHUB_TOKEN", summary: `Not set at ${commit}.`, value: "repository_settings_only" },
      { name: "rotate_token", id: commit, ref: "npm-test-2026-12-28", path: "src/server/oauth2-routes.ts", file: "src/server/oauth2-routes.ts", commit, target: "src/server/oauth2.ts", recommendation: "keep_v1_for_30_days" },
      { name: "rotate_token", parts: ["src/server/oauth2-routes.ts", commit], more: { path: "src/server/oauth2-routes.ts", head: commit } },
      ...["id", "ref", "path", "target", "recommendation"].map(field => ({ [field]: "rotate_token", detail: commit })),
    ]) expect(parseAgentJson(JSON.stringify(said))).toEqual(said);
  });

  test("a question, a plan and a proof about a token say all they said", () => {
    const wise = (id: string, consequence: string) => ({ id, label: id, consequence, reversible: true });
    const asked = { urgency: "blocking", recap: `Since ${commit}, src/server/oauth2-routes.ts returns two.`, question: "Which one?", options: [wise("rotate_token", "src/server/oauth2-routes.ts"), wise("keep_v1_for_30_days", commit)], recommendation: "rotate_token" };
    expect(parseDecision(JSON.stringify(asked))).toMatchObject({ ok: true, decision: { recap: asked.recap, options: asked.options, recommendation: "rotate_token" } });
    const criterion = { id: "issue_token", statement: "src/server/oauth2-routes.ts returns one.", evidence: ["check" as const], how: "npm-run-test:oauth2-routes" };
    const plan = ["Approach", "Milestones", "Dependencies", "Risks", "Proof"].map(name => `## ${name}\n${name === "Approach" ? "It." : "- issue_token: It."}`).join("\n");
    expect(parsePlan(JSON.stringify({ goal: "Return one token.", outOfScope: "Nothing.", touches: ["src/server/oauth2-routes.ts"], acceptance: [criterion], plan }))).toMatchObject({ ok: true, plan: { acceptance: [criterion], touches: ["src/server/oauth2-routes.ts"] } });
    const command = "npm-run-test:oauth2-routes", answer = { id: "rotate_token", statement: "It rotates.", verdict: "met", how: command, evidence: [{ kind: "check", ref: command }] };
    expect(parseProof(JSON.stringify({ version: 1, criteria: [answer], checks: [{ command, exitCode: 0, summary: "ok" }], changed: [], caveats: [], screenshots: [] }))).toMatchObject({ ok: true, proof: { criteria: [answer], checks: [{ command }] } });
  });

  test("nothing that either scan hides in what was written is shown", () => {
    let turn = 0;
    // Every word is there once, so where it is gone from says who hid it.
    const word = () => `w${turn++}q`;
    const piece = fc.constantFrom(() => aws, () => secret, () => long, () => header, () => body.slice(0, 64), () => ["_auth", "Token=x"].join(""), () => ["PuTTY-User-Key", "File-3: x"].join("-"),
      () => `SecretAccessKey: ${"wJax".repeat(10)}`, () => "postgres://app:hunter22@db.internal/app", () => documented, () => "\n", () => "It works.");
    const text = fc.array(piece, { maxLength: 4 }).map(pieces => () => pieces.map(one => `${word()} ${one()} ${word()}`).join(" "));
    const field = fc.constantFrom("note", "first", "SecretAccessKey", "GITHUB_TOKEN", "name", "value");
    const lines = fc.array(text, { maxLength: 6 }).map(texts => () => texts.map(one => one()).join("\n"));
    const json = fc.tuple(fc.array(fc.tuple(field, text), { maxLength: 6 }), fc.constantFrom(0, 1, 2, 4), fc.constantFrom("", "\n", "!")).map(([fields, spaces, end]) => () => {
      const pad = " ".repeat(spaces), line = spaces === 0 ? "" : "\n";
      return `{${line}${fields.map(([name, one]) => `${pad}${JSON.stringify(name)}:${spaces === 0 ? "" : " "}${JSON.stringify(one())}`).join(`,${line}`)}${line}}${end}`;
    });
    fc.assert(fc.property(fc.oneof(json, lines), make => {
      const raw = make(), shown = savedAgentAnswer(raw).text, byLine = redactSecretLines(raw, scanForSecrets(raw)), byText = agentFileWithoutKeys(raw).text;
      const parts = [...raw.matchAll(/w\d+q/g)].map(one => one[0]);
      const hidden = parts.filter(one => !byLine.includes(one) || !byText.includes(one));
      expect(hidden.filter(one => shown.includes(one))).toEqual([]);
      for (const key of [aws, long, secret, "hunter22"]) if (!byLine.includes(key) || !byText.includes(key)) expect(shown).not.toContain(key);
      // The same for a text of its own, a finding's or a scout's.
      const kept = withoutKeys(raw), either = hiddenByAny(raw);
      expect(parts.filter(one => (!byLine.includes(one) || !kept.includes(one)) && either.includes(one))).toEqual([]);
    }), PROPERTY);
  });

  test("a file laid out its own way goes whole when a line of it is hidden", () => {
    // As many lines as when it is written again, and not the same ones.
    expect(savedAgentAnswer(`{"a": "It works.",\n\n\n"note": "${["_auth", "Token=x"].join("")} left"}`)).toEqual({ text: "[redacted: npm-auth-token detected on this line]", hidden: true });
  });

  test("a finding and an agent's last words lose a key's other half on the next line", () => {
    for (const said of [cleanFindingText(`Saw ${aws} here.\nThen ${secret} there.`, 2_000), agentSaidTail(`Saw ${aws} here.\nThen ${secret} there.`).join("\n"),
      agentSaidTail(`Read https://x.test/a?key=${aws}&more=${"left".repeat(3)}\nThen ${secret} there.`).join("\n")]) {
      expect(said).toContain("there.");
      expect(said).not.toContain(secret);
      expect(said).not.toContain(aws);
      expect(said).not.toContain("leftleft");
    }
  });

  test("an address loses its query whatever else on its line is hidden", () => {
    const said = agentSaidTail(`Used ${aws}.\nRead http://intranet/${"aB3/".repeat(12)}page?code=x7y8 then.\nSee http://intranet/docs?code=z9 too.`).join("\n");
    expect(said).toMatch(/Read .*then\./);
    expect(said).toContain("http://intranet/docs?[hidden] too.");
    expect(said).not.toMatch(/x7y8|z9/);
  });

  test("no address in an agent's last words shows its query or password, or a key's other half, wherever the key is", () => {
    const place = fc.constantFrom("", "/docs", `/${"aB3/".repeat(12)}page`, `/${secret}`, `/${aws}`), host = fc.constantFrom("intranet", "files.example.com", "app:hunter22@db.internal");
    const query = fc.constantFrom("", "?code=x7y8", "#x7y8", `?key=${aws}&code=x7y8`, `?key=${secret}`);
    const piece = fc.oneof(fc.tuple(host, place, query).map(parts => `https://${parts.join("")}`), fc.constantFrom(aws, secret, "It works.", "src/app.ts", "\n", "\n"));
    fc.assert(fc.property(fc.array(piece, { maxLength: 8 }), pieces => {
      const raw = pieces.join(" "), said = agentSaidTail(raw).join("\n");
      expect(said).not.toMatch(/x7y8|hunter22/);
      if (raw.includes(aws)) for (const key of [aws, secret]) expect(said).not.toContain(key);
    }), PROPERTY);
    expect(agentSaidTail("Pushed 3f2a9c1d4e5b6a7f8091a2b3c4d5e6f708192a3b to https://git.example.com/team/app/pull/7?tab=files. Ship it?")).toEqual(["Pushed 3f2a9c1d4e5b6a7f8091a2b3c4d5e6f708192a3b to https://git.example.com/team/app/pull/7?[hidden] Ship it?"]);
  });

  test("a text packed with keys takes time only as it grows", () => {
    const line = "postgres://app:hunter22x9@db.internal/app\n", escaped = `${aws.slice(0, 9)}\\u200b${aws.slice(9)}`;
    const packed = (lines: number) => { const text = line.repeat(lines) + escaped; return { text, apart: [...text.matchAll(/app:hunter22x9@/g)].map(one => ({ start: one.index, end: one.index + one[0].length, shown: "[hidden]@" })) }; };
    const large = packed(16_000);
    for (const read of [(one: typeof large) => keyPlaces(one.text), (one: typeof large) => keyPlaces(one.text, { apart: one.apart })]) {
      expect(without(large.text, read(large))).not.toMatch(/hunter22x9|u200b/);
      expect(growth(lines => { const one = packed(lines); return () => { read(one); }; }, 16_000)).toBeLessThan(24);
    }
  });

  test("a line that main's reading of an address left a key on stays hidden", () => {
    for (const line of [`Opened https://host.example.dev?contact=a@b&key=${aws} password=hunter22`, `https://host.example.dev?contact=a@b&key=${aws} password=hunter22`]) {
      expect(agentSaidTail(`Before.\n${line}\nAfter.`).join("\n")).not.toMatch(/hunter22|AKIA/);
    }
  });

  test("a key's other half goes from a property's name too", () => {
    for (const said of [{ first: aws, [secret]: "x" }, { list: [{ [secret]: { [secret]: 1 } }], [aws]: 1 }]) {
      expect(JSON.stringify(parseAgentJson(JSON.stringify(said)))).not.toContain(secret);
      expect(savedAgentAnswer(JSON.stringify(said, null, 2)).text).not.toContain(secret);
    }
  });

  test("a review of a long path is kept whatever else the review holds", () => {
    const path = "src/components/SettingsPanelV2/AuthenticationProvider.ts";
    const read = parseReview(JSON.stringify({ version: 1, comments: [{ path, line: 3, note: `It logs ${aws}.` }] }), new Set([path]));
    expect(read).toMatchObject({ ok: true, comments: [{ path }] });
    expect(JSON.stringify(read)).not.toContain(aws);
  });

  test("the scan by line takes time only as a line grows", () => {
    expect(growth(pairs => { const line = "a-".repeat(pairs); return () => { scanForSecrets(line); }; }, 32_000)).toBeLessThan(24);
  });

  test("what a dropped name says is a secret is hidden wherever a proof repeats it", () => {
    const token = "Zk3v".repeat(9).slice(0, 35);
    const raw = JSON.stringify({ version: 1, criteria: [], checks: [], changed: [], caveats: [], screenshots: [{ path: "a.png", name: "DEPLOY_TOKEN", caption: token }, { path: "b.png", caption: `Shows ${token}.` }] });
    const read = parseProof(raw), judged = parseProofAsWritten(raw);
    if (!read.ok || !judged.ok) throw Error("refused");
    for (const kept of [read.proof, proofKeeper(judged, new Set())(judged.proof)]) expect(JSON.stringify(kept)).not.toContain(token);
    expect(proofKeeper(judged, new Set())([`${token} exited 1`])).toEqual(["[redacted: named-secret] exited 1"]);
  });

  test("a name stays only when it shares a few plain words with a named secret, and anything else is hidden", () => {
    const shots = ["settings-preview-desktop.png", "settings-preview-phone.png"].map(path => ({ path, caption: `Shows ${path}.` }));
    const proof = (secret: string) => {
      const judged = parseProofAsWritten(JSON.stringify({ version: 1, DEPLOY_TOKEN: secret, criteria: [], checks: [], changed: [], caveats: [], screenshots: shots }));
      if (!judged.ok) throw Error("refused");
      const kept = proofKeeper(judged, new Set())(judged.proof);
      expect(parseProof(serializeProof(kept))).toEqual({ ok: true, proof: kept });
      return kept.screenshots.map(one => one.path);
    };
    expect(proof(`settings-preview-${"x7Qa".repeat(5)}`)).toEqual(shots.map(one => one.path));
    // Most of this one is in the name, so the name goes, and the proof can still be read.
    expect(proof("settings-preview-123")).toEqual(["[redacted: named-secret]", "[redacted: named-secret]"]);
  });

  test.each([
    ["letters and digits", "Zk3v".repeat(9), 20], ["letters only, in both cases", "QwErTyUiOp".repeat(4), 20], ["digits only", "8675309".repeat(5), 17],
    ["plain words", "correct-horse-battery-staple", 22], ["a longer line of plain words, cut inside one", "correct-horse-battery-staple-lantern-copper-window", 19],
    ["one long plain word", `${"abcdefghijklm".repeat(3)}-end`, 18], ["words whose shorter secret is nearly all there", "correct-horse-battery-staple-lantern-copper-window", 22, "correct-horse-battery-1"],
  ])("a named secret is hidden whole, cut short, and with more behind it: %s", (_which, secret, cut, other = secret) => {
    const keep = proofKeeper({ held: { beside: true, named: [secret, other] } }, new Set());
    for (const said of [secret, `${secret}and`, secret.slice(0, cut), `${secret.slice(0, cut)}...`, `${secret.slice(0, cut)}and`, `${secret.slice(0, cut)}Queue.png`]) expect(keep(said)).toBe("[redacted: named-secret]");
  });

  test("a saved proof whose names were cleaned to the same words can still be read, and a written one can't repeat a name", () => {
    const criteria = ["a", "b"].map(end => ({ id: `${aws}-${end}`, statement: "It works.", verdict: "met", how: "Looked.", evidence: [] }));
    const written = (names: string[]) => JSON.stringify({ version: 1, criteria, checks: [], changed: [], caveats: [], screenshots: names.map((path, at) => ({ path, caption: `Shot ${at}.` })) });
    const token = "Zk3v".repeat(9), judged = parseProofAsWritten(written([`${token}/a.png`, `${token}/b.png`]).replace("{", `{"DEPLOY_TOKEN":"${token}",`));
    if (!judged.ok) throw Error("refused");
    const kept = proofKeeper(judged, new Set())(judged.proof), again = parseProof(serializeProof(kept));
    expect(new Set(kept.screenshots.map(one => one.path)).size).toBe(1);
    expect(again).toEqual({ ok: true, proof: kept });
    expect(JSON.stringify(kept)).not.toMatch(/Zk3v|AKIA/);
    for (const name of ["a.png", kept.screenshots[0]!.path]) expect(parseProofAsWritten(written([name, name]))).toMatchObject({ ok: false, problems: [{ reason: "screenshots[1]-duplicate-path" }] });
    expect(parseProof(written(["a.png", "a.png"]))).toMatchObject({ ok: false });
  });

  test("a part that is written twice is read both times", () => {
    const key = `\\u0041${aws.slice(1)}`;
    const files = [`{"version":1,"note":"${key}","note":"none","criteria":"With ${secret}."}`, `{"version":1,"a":{"name":"DEPLOY_TOKEN","name":"x","caption":"${"Zk3v".repeat(9)}"},"criteria":"With ${"Zk3v".repeat(9)}."}`];
    for (const raw of files) {
      const kept = savedAgentAnswer(raw);
      expect(kept.hidden).toBe(true);
      expect(kept.text).not.toMatch(/wJalr|Zk3v/);
      expect(JSON.stringify(parseAgentJson(raw))).not.toMatch(/wJalr|Zk3v/);
    }
    // Only a part written with a key hides more: two ordinary parts side by side are no address.
    const plain = `{"url":"https://example.com","email":"me@example.com","note":"${"aB3".repeat(15)}"}`;
    expect(parseAgentJson(plain)).toMatchObject({ note: "aB3".repeat(15) });
  });

  test("only the place that names a changed file may repeat a long run in it", () => {
    const paths = new Set([`src/${secret}.ts`, "src/a.ts"]), keep = proofKeeper({ held: { beside: true, named: [] } }, paths);
    expect(keep({ changed: [`src/${secret}.ts`], shots: [{ path: `src/${secret}.ts`, caption: `Shows ${secret}.` }], how: `src/${secret}.ts` }))
      .toEqual({ changed: [`src/${secret}.ts`], shots: [{ path: `src/${secret}.ts`, caption: "Shows [redacted: long-value]." }], how: "[redacted: long-value].ts" });
  });

  test("a review can't reach a file through a name that was cleaned", () => {
    const review = (path: string) => parseReview(JSON.stringify({ version: 1, comments: [{ path, line: 3, note: `It logs ${aws}.` }] }), new Set(["[redacted: long-value].ts"]));
    const read = review(`${secret}.ts`);
    expect(read.ok).toBe(false);
    expect(JSON.stringify(read)).not.toContain(secret);
  });

  test("many long runs beside many changed files take time only as they grow", () => {
    const keeping = (n: number) => {
      const paths = new Set(Array.from({ length: n }, (_, at) => `src/${"aB3x".repeat(12)}${at}.ts`)), said = Array.from({ length: n }, (_, at) => `Zz9${"kQ7".repeat(14)}${at}`);
      return () => { proofKeeper({ held: { beside: true, named: said } }, paths)(said); };
    };
    expect(growth(keeping, 2_400)).toBeLessThan(24);
  });

  test("a long name that keeps starting like many named secrets takes time only as it grows", () => {
    const keeping = (n: number) => {
      const named = Array.from({ length: n / 100 }, (_, at) => `${"a-".repeat(20)}${"b".repeat(60)}-${at}`), said = "a-".repeat(n / 2);
      return () => { proofKeeper({ held: { beside: true, named } }, new Set())(said); };
    };
    expect(growth(keeping, 80_000)).toBeLessThan(24);
  });

  test("a key in a part no reader knows still takes its other half with it", () => {
    const file = JSON.stringify({ version: 1, note: `Used ${aws}.`, criteria: [{ id: "c1", statement: "It works.", verdict: "met", how: `With ${secret}.` }], checks: [], changed: [], caveats: [], screenshots: [] });
    // Written twice, only the last of a part is read.
    for (const raw of [file, file.replace('{"version"', `{"checks":["${aws}"],"version"`).replace(`Used ${aws}.`, "Used none.")]) {
      const read = parseProof(raw), judged = parseProofAsWritten(raw);
      if (!read.ok || !judged.ok) throw Error("refused");
      for (const kept of [read.proof, proofKeeper(judged, new Set())(judged.proof)]) expect(kept.criteria[0]!.how).toBe("With [redacted: long-value].");
    }
  });

  test("a file is kept as it was read, so a property written twice keeps only what counts", () => {
    const twice = (json: string) => json.replace("{", '{"note":"Reads postgres://app:hunter22@db.internal/app",');
    for (const spaces of [0, 2]) {
      const file = JSON.stringify({ note: "Fixed it." }, null, spaces);
      expect(agentFileWithoutKeys(twice(file))).toEqual({ text: file, hidden: true });
    }
  });

  test("what is hidden for one text costs the others nothing", () => {
    const said = { conclusion: "Moved the pool.", changes: ["Reads postgres://app:hunter22@db.internal/app", "Adds a test"], head: commit };
    expect(parseAgentJson(JSON.stringify(said))).toEqual({ ...said, changes: ["Reads [redacted: password-in-url]", "Adds a test"] });
  });

  test("a key in one field hides its other half in every other, a plan's and a report's document too", () => {
    for (const field of ["plan", "report", "notes"]) {
      const read = parseAgentJson(JSON.stringify({ goal: `Rotate ${aws}.`, [field]: `## Approach\nPut ${secret} in place.\nThen test ${commit}.` }));
      expect(read).toEqual({ goal: "Rotate [redacted: aws-access-key].", [field]: `## Approach\nPut [redacted: long-value] in place.\nThen test ${commit}.` });
    }
  });

  test("a proof's command is kept without its key, and what cites it still finds it", () => {
    const command = `KEY=${aws} npm test`, clean = "KEY=[redacted: aws-access-key] npm test";
    const answer = { id: "c1", statement: `Works with ${aws}.`, verdict: "met", how: "Ran it.", evidence: [{ kind: "check", ref: command }] };
    const signed = [{ id: "c1", statement: answer.statement, evidence: ["check" as const] }];
    const read = parseProofAsWritten(JSON.stringify({ version: 1, criteria: [answer], checks: [{ command, exitCode: 0, summary: "ok" }], changed: [], caveats: [], screenshots: [] }));
    if (!read.ok) throw Error(JSON.stringify(read.problems));
    expect(read.proof).toMatchObject({ checks: [{ command }], criteria: [{ evidence: [{ ref: command }] }] });
    expect(proofKeeper(read, new Set())(read.proof)).toMatchObject({ checks: [{ command: clean }], criteria: [{ evidence: [{ ref: clean }] }] });
    expect(proofSubmissionProblems(read.proof, signed)).toEqual([]);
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

  test("a plan keeps the words a person filed, each in its own field, and nobody else's", () => {
    const at = (words: string) => `${words} postgres://app:hunter22@localhost/app`;
    const criterion = (id: string, statement: string, how: string | null) => ({ id, statement, evidence: ["check" as const], how });
    const filed = { goal: at("Move data off"), outOfScope: at("Nothing else on"), touches: [at("src/a.ts")], acceptance: [criterion("c1", at("Moves data off"), at("Read")), criterion("c2", at("Leaves alone"), null)] };
    const document = ["Approach", "Milestones", "Dependencies", "Risks", "Proof"].map(name => `## ${name}\n${name === "Approach" ? at("It reads") : "- c1 and c2: It."}`).join("\n");
    const read = (over: object, theirs: typeof filed | null = filed) => { const plan = parsePlan(JSON.stringify({ ...filed, plan: document, ...over }), theirs); if (!plan.ok) throw Error(JSON.stringify(plan.problems)); return plan.plan; };
    expect(contractChangesOf(filed, read({}))).toEqual([]);
    expect(read({}).plan).not.toContain("hunter22");
    // An amendment elsewhere changes nothing here, and other words with the same address stay changed.
    const swapped = [criterion("c1", at("Leaves alone"), null), criterion("c2", at("Leaves alone"), at("Read"))];
    expect(contractChangesOf(filed, read({ acceptance: swapped, amendment: "Reworded." }))).toEqual([
      expect.objectContaining({ id: "c1", moved: ["statement", "how"], after: expect.objectContaining({ statement: "Leaves alone [redacted: password-in-url]" }) }),
      expect.objectContaining({ id: "c2", moved: ["how"], after: expect.objectContaining({ statement: at("Leaves alone"), how: "Read [redacted: password-in-url]" }) }),
    ]);
    expect(JSON.stringify(read({}, null))).not.toContain("hunter22");
  });

  test("a proof repeats what was signed word for word, whatever either holds", () => {
    const at = (words: string) => `${words} postgres://app:hunter22@localhost/app`, signed = [{ id: "c1", statement: at("Moves data off"), evidence: ["manual-review" as const] }];
    const answer = (statement: string) => {
      const read = parseProofAsWritten(JSON.stringify({ version: 1, criteria: [{ id: "c1", statement, verdict: "met", how: "Ran it.", evidence: [{ kind: "manual-review", ref: "It moved." }] }], checks: [], changed: [], caveats: [], screenshots: [] }));
      if (!read.ok) throw Error(JSON.stringify(read.problems));
      return read.proof;
    };
    expect(proofSubmissionProblems(answer(signed[0]!.statement), signed)).toEqual([]);
    expect(proofSubmissionProblems(answer(at("Moves data off").replace("hunter22", "other333")), signed)).toEqual([expect.stringContaining("the proof restates it as")]);
    expect(proofSubmissionProblems(answer(at("Leaves data on")), signed)).toEqual([expect.stringContaining("the proof restates it as")]);
  });

  test("every part is read without them", () => {
    const said = `Saw ${aws} once.`, clean = "Saw [redacted: aws-access-key] once.";
    const option = (id: string) => ({ id, label: said, consequence: said, reversible: true });
    const asked = parseDecision(JSON.stringify({ urgency: "blocking", recap: said, question: said, options: [option("a"), option("b")], recommendation: "a" }));
    expect(asked).toMatchObject({ ok: true, decision: { recap: clean, question: clean, options: [{ label: clean, consequence: clean }, { label: clean }] } });
    expect(parseHandoff(JSON.stringify({ version: 2, status: "completed", conclusion: said }))).toMatchObject({ ok: true, handoff: { conclusion: clean } });
    const plan = ["Approach", "Milestones", "Dependencies", "Risks", "Proof"].map(name => `## ${name}\n${name === "Approach" ? said : `- Use ${long} here.`}`).join("\n\n");
    const revised = parsePlanRevisionProposal(JSON.stringify({ reason: said, evidenceLink: said, plan }));
    expect(revised).toMatchObject({ ok: true, proposal: { reason: clean, evidenceLink: clean, document: { approach: clean, risks: ["Use [redacted: openai-key] here."] } } });
    expect(JSON.stringify(revised)).not.toMatch(new RegExp(`${aws}|${long}`));
    expect(parseProgressSnapshot(JSON.stringify({ revisionHash: "r1", milestones: [{ id: "m1", state: "current", note: said }] }), "r1", ["m1"])).toMatchObject({ ok: true, snapshot: { milestones: [{ note: clean }] } });
    const proof = parseProofAsWritten(JSON.stringify({ version: 1, criteria: [], checks: [{ command: `KEY=${aws} npm test`, exitCode: 0, summary: said }], changed: [], caveats: [said], screenshots: [{ path: "a.png", caption: said }] }));
    if (!proof.ok) throw Error(JSON.stringify(proof.problems));
    expect({ ok: true, proof: proofKeeper(proof, new Set())(proof.proof) }).toMatchObject({ ok: true, proof: { checks: [{ command: "KEY=[redacted: aws-access-key] npm test", summary: clean }], caveats: [clean], screenshots: [{ caption: clean }] } });
  });
});
