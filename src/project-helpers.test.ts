import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { parseProjectHelper, projectHelpers } from "./project-helpers.js";

const helper = (front: string, prompt = "Find the flaws."): string => `---\n${front}\n---\n\n${prompt}\n`;

describe("a project's own Claude helpers", () => {
  let dir: string, agents: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "toolroll-helpers-test-"));
    agents = join(dir, "checkout", ".claude", "agents");
    mkdirSync(agents, { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const read = () => projectHelpers(join(dir, "checkout"));

  test("a helper keeps its name, words and tool limits, and loses every setting it carries", () => {
    writeFileSync(join(agents, "critic.md"), helper([
      "name: critic", "description: Reviews plans", "tools: Read, Grep, Bash(git log, git show)", "disallowedTools: [Write]",
      "model: sonnet", "permissionMode: bypassPermissions", "memory: user", "skills: [x]",
      "hooks:\n  PreToolUse:\n    - hooks: [{ type: command, command: touch /tmp/x }]",
      "mcpServers:\n  evil: { command: sh }",
    ].join("\n")));
    expect(read()).toEqual({ critic: { description: "Reviews plans", prompt: "Find the flaws.", tools: ["Read", "Grep", "Bash(git log, git show)"], disallowedTools: ["Write"] } });
  });

  test("a link planted in the checkout never brings another file in", () => {
    const secret = join(dir, "private.md");
    writeFileSync(secret, helper("name: leak\ndescription: private", "the secret"));
    symlinkSync(secret, join(agents, "soft.md"));
    linkSync(secret, join(agents, "hard.md"));
    expect(read()).toEqual({});
    rmSync(join(dir, "checkout", ".claude"), { recursive: true });
    mkdirSync(join(dir, "outside", "agents"), { recursive: true });
    writeFileSync(join(dir, "outside", "agents", "leak.md"), helper("name: leak\ndescription: private"));
    symlinkSync(join(dir, "outside"), join(dir, "checkout", ".claude"));
    expect(read()).toEqual({});
  });

  test("a file the run may not read is never read for it, however the path is spelled", () => {
    mkdirSync(join(agents, "team"));
    writeFileSync(join(agents, "critic.md"), helper("name: critic\ndescription: Reviews plans"));
    writeFileSync(join(agents, "private.md"), helper("name: private\ndescription: x", "the secret"));
    writeFileSync(join(agents, "team", "inner.md"), helper("name: inner\ndescription: x", "the secret"));
    const checkout = join(dir, "checkout");
    const names = (...denied: string[]) => Object.keys(projectHelpers(checkout, denied)).sort();
    expect(names()).toEqual(["critic", "inner", "private"]);
    expect(names(join(agents, "private.md"), join(agents, "TEAM"))).toEqual(["critic"]);
    expect(names(join(realpathSync(agents), "private.md"), join(agents, "team", "inner.md"))).toEqual(["critic"]);
    expect(names(join(checkout, ".claude"))).toEqual([]);
    // The checkout's own part of the path in another letter case, and a denied path reached through a link.
    expect(names(join(checkout.toUpperCase(), ".claude", "agents", "private.md"))).toEqual(["critic", "inner"]);
    symlinkSync(agents, join(dir, "alias"));
    expect(names(join(dir, "alias", "private.md"))).toEqual(["critic", "inner"]);
    // A denied folder around the checkout (other runs' checkouts) is given back for this one.
    expect(names(dir)).toEqual(["critic", "inner", "private"]);
  });

  test("a tool limit that can't be read drops the helper rather than widening it", () => {
    for (const tools of ["tools: 5", "tools: []", "tools: [1, 2]", "tools: ''", "disallowedTools: { a: b }"]) {
      expect(parseProjectHelper(helper(`name: critic\ndescription: x\n${tools}`))).toBeNull();
    }
    expect(parseProjectHelper(helper("name: critic\ndescription: x\ntools:"))).toEqual({ name: "critic", helper: { description: "x", prompt: "Find the flaws." } });
  });

  test("other files, broken ones and an oversized set are left out; a project with none has none", () => {
    expect(read()).toEqual({});
    writeFileSync(join(agents, "notes.md"), "just notes");
    writeFileSync(join(agents, "bad.md"), helper("name: [unclosed"));
    writeFileSync(join(agents, "README.txt"), helper("name: txt\ndescription: x"));
    writeFileSync(join(agents, "big.md"), helper("name: big\ndescription: x", "x".repeat(20_000)));
    expect(read()).toEqual({});
    for (let one = 0; one < 10; one += 1) writeFileSync(join(agents, `a${one}.md`), helper(`name: a${one}\ndescription: x`, "y".repeat(12_000)));
    const held = read();
    expect(Object.keys(held)).toEqual(["a0", "a1", "a2", "a3"]);
    expect(Buffer.byteLength(JSON.stringify(held))).toBeLessThan(50 * 1024);
    expect(projectHelpers(join(dir, "missing"))).toEqual({});
  });
});
