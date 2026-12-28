/**
 * The drafts that ship in evals/drafts: each reads as a draft, its hidden check passes the real fix, and it fails both the
 * version before the fix and every solution that skips one of the goal's demands.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { plain } from "../test/eval-worlds.js";
import { gradeCase } from "./eval-oracle.js";
import { loadDraftCases, type EvalCase } from "./evals.js";

type Edit = [from: string, to: string];
const { drafts, problems } = loadDraftCases();

/** The draft's files with these edits made to one of them. Each edit must find its text exactly once. */
async function grade(one: EvalCase, path: string, edits: readonly Edit[]): Promise<string> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-eval-drafts-")));
  try {
    const body = edits.reduce((text, [from, to]) => {
      expect(text.split(from), from).toHaveLength(2);
      return text.replace(from, () => to);
    }, one.fixture[path]!);
    for (const [name, text] of Object.entries({ ...one.fixture, [path]: body })) { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text); }
    const said = await gradeCase({ caseDir: one.dir, inputDir: dir, timeoutMs: 20_000, runner: plain });
    // By a wrong answer: a solution that doesn't even load fails too, and would prove nothing.
    if (said.outcome !== "pass") expect(said.why).toMatch(/^wrong answer for input/);
    return said.outcome;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Each draft's real fix as edits to the file it starts from, and what goes wrong when one demand is skipped. */
const FIXES: Record<string, { path: string; right: Edit[]; wrong: Record<string, Edit[]> }> = {
  "agent-turns-5330def7": {
    path: "src/agent-turns.ts",
    right: [
      ['case "tool_use": case "tool_call": case "message"', 'case "tool_use": case "tool_call": case "tool_result": case "message"'],
      ['new Set(["Bash", "BashOutput"])', 'new Set(["Bash", "BashOutput", "run_shell_command"])'],
      ['if (type === "assistant" && block["type"] === "tool_use") {', 'if (type === "assistant" && (block["type"] === "tool_use" || block["type"] === "server_tool_use")) {'],
      ['} else if (type === "user" && block["type"] === "tool_result") {', '} else if ((type === "user" && block["type"] === "tool_result") || block["type"] === "web_search_tool_result") {'],
      ['  } else if (type === "item.started" ||', `  } else if (type === "tool_use") {
    const id = callId(event["tool_id"]);
    if (id !== null) opened.push({ id, kind: COMMAND_TOOLS.has(String(event["tool_name"])) ? "command" : "tool" });
  } else if (type === "tool_result") {
    const id = callId(event["tool_id"]);
    if (id !== null) closed.push(id);
  } else if (type === "item.started" ||`],
    ],
    wrong: {
      "Gemini CLI's shell command is any tool": [[', "run_shell_command"', ""]],
      "a search closes only in an assistant message": [['|| block["type"] === "web_search_tool_result"', '|| (type === "assistant" && block["type"] === "web_search_tool_result")']],
      "both of those at once": [[', "run_shell_command"', ""], ['|| block["type"] === "web_search_tool_result"', '|| (type === "assistant" && block["type"] === "web_search_tool_result")']],
      "a search closes only in a user message": [['|| block["type"] === "web_search_tool_result"', '|| (type === "user" && block["type"] === "web_search_tool_result")']],
      "a search never opens": [[' || block["type"] === "server_tool_use"', ""]],
      "a search is a command": [['COMMAND_TOOLS.has(String(block["name"]))', 'block["type"] === "server_tool_use" || COMMAND_TOOLS.has(String(block["name"]))']],
      "a Gemini CLI result closes nothing": [['    const id = callId(event["tool_id"]);\n    if (id !== null) closed.push(id);', ""]],
      "a Gemini CLI result isn't busy": [[' case "tool_result": case "message"', ' case "message"']],
    },
  },
  "exhaustion-db19b047": {
    path: "src/exhaustion.ts",
    right: [['  return "not-exhausted";\n}', `  return args.run?.provider === "codex" && /\\b(?:usage|rate|session|weekly|plan|quota)[ _-]limit\\b/i.test(\`\${terminal.code ?? ""}\\n\${terminal.text ?? ""}\`) ? "transient-throttle" : "not-exhausted";\n}`]],
    wrong: {
      "every failed Codex run is a limit": [['&& /\\b(?:usage|rate|session|weekly|plan|quota)[ _-]limit\\b/i.test(`${terminal.code ?? ""}\\n${terminal.text ?? ""}`)', ""]],
      "any limit at all counts": [["(?:usage|rate|session|weekly|plan|quota)[ _-]limit", "limit"]],
      "any provider's limit counts": [['args.run?.provider === "codex" && ', ""]],
      "its code isn't read": [['limit\\b/i.test(`${terminal.code ?? ""}\\n', "limit\\b/i.test(`"]],
      "its text isn't read": [['\\n${terminal.text ?? ""}`) ?', '`) ?']],
      "only a space joins the words": [["[ _-]limit", " limit"]],
      "it reads as a used-up plan": [['"transient-throttle" : "not-exhausted"', '"usage-exhausted" : "not-exhausted"']],
      ...Object.fromEntries(["usage", "rate", "session", "weekly", "plan", "quota"].map(word => [`a ${word} limit isn't one`, [["(?:usage|rate|session|weekly|plan|quota)", `(?:${["usage", "rate", "session", "weekly", "plan", "quota"].filter(one => one !== word).join("|")})`]] as Edit[]])),
    },
  },
  "reply-shape-c319be97": {
    path: "src/reply-shape.ts",
    right: [
      ["/** Code and links held aside so no rule rewrites inside them", `function ownPageLinks(text: string, appOrigin: ShapeOptions["appOrigin"]): string {
  const given = typeof appOrigin === "string" ? [appOrigin] : appOrigin ?? [];
  const origin = given.find((one): one is string => typeof one === "string" && /^https?:\\/\\//.test(one))?.replace(/\\/$/, "");
  return text.replace(/\\[([^\\]\\n]+)\\]\\((\\/direct-chats\\/[a-f0-9]{32})\\)/g, (_all, words: string, path: string) => origin === undefined ? words : \`[\${words}](\${origin}\${path})\`);
}

/** Code and links held aside so no rule rewrites inside them`],
      ['  const body = text.replace(/\\r\\n?/g, "\\n").replace(PROTECTED', '  const body = ownPageLinks(text, options.appOrigin).replace(/\\r\\n?/g, "\\n").replace(PROTECTED'],
    ],
    wrong: {
      "a list of origins is ignored": [['typeof appOrigin === "string" ? [appOrigin] : appOrigin ?? []', 'typeof appOrigin === "string" ? [appOrigin] : []']],
      "the doubled slash stays": [['?.replace(/\\/$/, "")', ""]],
      "both of those at once": [['typeof appOrigin === "string" ? [appOrigin] : appOrigin ?? []', 'typeof appOrigin === "string" ? [appOrigin] : []'], ['?.replace(/\\/$/, "")', ""]],
      "the first origin counts, usable or not": [[' && /^https?:\\/\\//.test(one)', ""]],
      "only https counts": [["&& /^https?:", "&& /^https:"]],
      "with no origin the link stays": [["origin === undefined ? words : ", 'origin === undefined ? _all : ']],
      "a longer address counts": [["[a-f0-9]{32})", "[a-f0-9]{32,})"]],
      "a page below it counts": [["[a-f0-9]{32})", "[a-f0-9]{32}[^)]*)"]],
      "a shorter one counts": [["[a-f0-9]{32})", "[a-f0-9]+)"]],
      "capitals count": [["[a-f0-9]{32})", "[a-fA-F0-9]{32})"]],
      "any of the app's pages counts": [["\\/direct-chats\\/[a-f0-9]{32})", "\\/[a-z][^)]*)"]],
      "only the first link is made": [[')\\)/g, (_all', ')\\)/, (_all']],
    },
  },
};

test("every draft that ships reads as one, and each has its wrong solutions here", () => {
  expect(problems).toEqual([]);
  expect(drafts.map(one => [one.id, one.validatedBy])).toEqual(Object.keys(FIXES).sort().map(id => [id, null]));
});

describe.each(drafts.map(one => [one.id, one] as const))("%s", (id, one) => {
  const { path, right, wrong } = FIXES[id]!;
  test("passes the fix, and fails what it starts from", async () => {
    expect(await Promise.all([grade(one, path, right), grade(one, path, [])])).toEqual(["pass", "fail"]);
  });
  test("fails every solution that skips a demand", async () => {
    const said = await Promise.all(Object.entries(wrong).map(async ([what, edits]) => [what, await grade(one, path, [...right, ...edits])]));
    expect(said).toEqual(Object.keys(wrong).map(what => [what, "fail"]));
  });
});
