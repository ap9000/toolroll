/**
 * Every private key and token the scanner knows, each written five ways. None may pass from agent to agent in a crew
 * message, and no part of one may leave in an export.
 */
import { expect, test } from "vitest";
import { CrewPostInputSchema } from "../../src/contracts/crew.js";
import { Crew } from "../../src/crew/board.js";
import { buildExport } from "../../src/export.js";
import { addApprover } from "../../src/scope.js";
import { privateKeyLines, redactKeyShapes, redactKeys, SAID, SECRET_PATTERNS } from "../../src/secret-shapes.js";
import { openStore } from "../../src/store.js";
import { crewThread } from "../crew.js";
import { keyFormats, privateKeys } from "../key-formats.js";

const T0 = new Date("2026-12-29T10:00:00.000Z");
const escaped = (character: string) => "u" + character.charCodeAt(0).toString(16).padStart(4, "0");
const cut = (text: string, at: number, hidden: string) => text.slice(0, at) + hidden + text.slice(at);
const spellings: Record<string, (text: string, body: string[]) => string> = {
  plain: text => text,
  "escaped newlines": text => String.raw`first\n` + text.replaceAll("\n", String.raw`\n`),
  "an invisible character at the start": text => cut(text, 2, "\u200b"),
  "an invisible character near the end": (text, body) => cut(text, text.indexOf(body[0]!) + body[0]!.length - 12, "\u2060"),
  "an escaped character near the end": (text, body) => { const at = text.indexOf(body[0]!) + body[0]!.length - 12; return text.slice(0, at) + "\\" + escaped(text[at]!) + text.slice(at + 1); },
  "more escapes than are read": text => "\\".repeat(512) + escaped(text[0]!) + text.slice(1),
};

test("no spelling of any key passes in a crew message or leaves in an export", () => {
  const store = openStore(":memory:"), crew = new Crew(store);
  try {
    if (!addApprover(store, "alex", T0).ok) throw Error("fixture");
    const board = crew.register({ thread: crewThread(store, ["/one"], T0), owner: "alex", repo: "/one", card: 1, tasks: [] }, T0);
    crew.configure(board, true, T0);
    const post = (body: string, key: string) => crew.post(board, { kind: "person", name: "alex" }, CrewPostInputSchema.parse({ kind: "finding", body }), key, T0);
    // The table has every shape the scanner has: a new one must be added here too.
    const plain = Object.entries(keyFormats).map(([name, make]) => make(name).text);
    expect(SECRET_PATTERNS.filter(({ pattern }) => !plain.some(text => pattern.test(text))).map(one => one.name)).toEqual([]);

    const cases: { name: string; body: string[] }[] = [];
    for (const [format, make] of Object.entries(keyFormats)) for (const [spelling, write] of Object.entries(spellings)) {
      const name = `${format}: ${spelling}`, { text, body } = make(name), written = `Use this ${write(text, body)}`;
      const sent = post(written, name);
      expect.soft(sent.ok ? "posted" : sent.reason, name).toBe("secret");
      if (!sent.ok) expect(JSON.stringify(sent)).not.toContain(body[0]!.slice(0, 8));
      store.createTask({ id: "case-" + cases.length, title: written }, T0);
      cases.push({ name, body });
    }
    const files = buildExport(store, { who: "alex", now: T0, evidenceRoot: "/nowhere", configDir: null }).files.map(({ path, data }) => ({ path, text: data.toString("utf8") }));
    for (const { name, body } of cases) {
      const parts = body.flatMap(one => Array.from({ length: one.length - 7 }, (_, at) => one.slice(at, at + 8)));
      expect.soft(files.filter(({ text }) => parts.some(part => text.includes(part))).map(({ path }) => path.replace(/case-\d+/, "case")), name).toEqual([]);
    }

    const family = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}";
    for (const [n, body] of [String.raw`C:\Users\someone\new\test\u12\x`, String.raw`\\\\server\\share`, String.raw`/^(?:\\[\\"]|\w)+\.ts$/u`, "100%25 of a%20b &#38; more",
      JSON.stringify(JSON.stringify({ path: String.raw`C:\src\app`, say: "one\ntwo" })), `Done ${family} \u2764\ufe0f`, "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645", "\u0915\u094d\u200d\u0937",
      "The task-risk-assessment-for-the-new-release bearer of news, sk-1 and lt_x", "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678 fixed it"].entries()) {
      expect.soft(post(body, "plain-" + n), body).toMatchObject({ ok: true, post: { body } });
    }
  } finally { store.close(); }
});

test.each(Object.entries(privateKeys))("nothing written above a private key moves the lines it takes up: %s", (_name, make) => {
  const key = make("moved").text.split("\n"), unicode = (line: string) => Array.from(line, one => "\\u" + one.charCodeAt(0).toString(16).padStart(4, "0")).join("");
  const twice = unicode(unicode(key[0]!)), wrong = "-".repeat(5) + "END OTHER" + "-".repeat(5);
  for (const above of ["\ue000", "&#57344;", "\\u{e000}", "\\ue000", "%0a", "&#10;", "\\n\\r\\n", "\\\\n", "\\", "\r", "\u2028", "\\u001b[", wrong])
    for (const first of [key[0]!, unicode(key[0]!), twice, "\u200b" + key[0]!, cut(key[0]!, 14, "[0m")]) {
      const lines = ["before", above, above + above, first, ...key.slice(1), "after", above, "end"];
      expect.soft([...privateKeyLines(lines.join("\n"))].sort((a, b) => a - b), JSON.stringify([above, first.slice(0, 12)])).toEqual(key.map((_line, n) => n + 3));
    }
});

test("what is hidden where a key is read is hidden where it is written, whatever escape splits it", () => {
  // The scanner's own list, so an escape added there is tested here, and every other one a backslash can make.
  const printable = Array.from({ length: 94 }, (_, n) => String.fromCharCode(n + 33)).filter(one => !(one in SAID) && one !== "u" && one !== "x");
  const splits = [...Object.entries(SAID), ...printable.map(one => [one, one] as const)].flatMap(([one, said]) => [["\\" + one, said], ["\\\\" + one, said]] as const)
    .concat([["\\033[2K", ""], ["\\u001b[0m", ""], ["\\x1b[1;31m", ""], ["%08", ""], ["&#8;", ""], ["\\u200b", ""], ["%41", "A"], ["&#x41;", "A"], ["\\u{41}", "A"]]);
  let checked = 0;
  for (const [format, make] of Object.entries(keyFormats)) for (const [split, said] of splits) for (const at of [-9, -20]) {
    const { text, body } = make(format), cutAt = text.lastIndexOf(body.at(-1)!) + body.at(-1)!.length + at, tail = text.slice(cutAt, cutAt + 9);
    const write = (between: string) => `Use ${text.slice(0, cutAt)}${between}${text.slice(cutAt)}`;
    if (redactKeyShapes(write(/[^\p{Cc}]|[\n\r\t]/u.test(said) ? said : "")).includes(tail)) continue;
    checked += 1;
    const out = redactKeys("first line\n" + write(split) + "\nlast line");
    expect.soft(out.includes(tail), `${format} ${split} ${at}`).toBe(false);
    if (!(format in privateKeys)) expect.soft(out, `${format} ${split} ${at}`).toMatch(/^first line\n.*\nlast line$/);
  }
  expect(checked).toBeGreaterThan(1_000);
  // A key with nothing of its own behind an escape leaves the words around it.
  const token = keyFormats["ghp"]!("whole").text;
  expect(redactKeys(String.raw`{\"token\":\"${token}\",\n\"next\":\"C:\\src\"}`)).toBe(String.raw`{\"token\":\"[redacted]\",\n\"next\":\"C:\\src\"}`);
});

test.each(["OPENSSH", "SSH2"])("a private key (%s) goes whole when only its first line is written with an escape", label => {
  const body = `b3BlbnNzaC1rZXktdjEAAAAA${"QmFzZTY0".repeat(4)}`;
  for (const first of [String.raw`\u002d----BEGIN ${label} PRIVATE KEY-----`, `-----BEGIN ${label.replace("S", String.raw`\u0053`)} PRIVATE KEY-----`])
    expect(redactKeys(`${first}\n${body}\nlast line`)).not.toContain(body);
});
