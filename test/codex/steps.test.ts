import { expect, onTestFinished, test } from "vitest";
import { codexWorld, type Call } from "./world.js";

/**
 * Which steps never ask the hook, with every tool each model is offered: a new Codex that adds one fails here, by name.
 * The hook says no to everything, so a tool that answers anything else ran without asking.
 */
const OFF = ["-c", 'web_search="disabled"', "-c", "features.unified_exec_tty=false"];
/** What a call needs to get as far as its hook; every other tool asks before its input is read. */
const INPUT: Record<string, Call["input"]> = { exec_command: { cmd: "true" }, apply_patch: "*** Begin Patch\n*** Add File: made.txt\n+made\n*** End Patch", write_stdin: { session_id: 1, chars: "" }, tool_search: { query: "agent", limit: 1 }, wait: { cell_id: "none" }, exec: "text('ran')", read_mcp_resource: { server: "notes", uri: "notes://one" } };

/**
 * `exec` runs the model's script, which reaches nothing but these tools (checked below); `wait` and `tool_search` read
 * its progress and the list of tools; `write_stdin` types into a command that already asked. Hosted search has no call here at all.
 */
const SILENT = { "gpt-5.5": ["tool_search", "write_stdin"], "code": ["exec", "wait", "write_stdin"] };

test.each(["gpt-5.5", "gpt-6.2-sol", "gpt-6-astra", "gpt-5.6-luna"])("only these steps never ask: %s", async model => {
  const direct = model === "gpt-5.5", scripts: Record<string, Call[][]> = {
    list: direct ? [[{ tool: "tool_search", input: { query: "agent goal mark", limit: 60 } }]] : [[{ tool: "exec", input: "text(ALL_TOOLS.map(one => one.name).join(' '))" }]],
  };
  const world = await codexWorld(() => scripts);
  onTestFinished(() => world.close());
  const hook = await world.guarded();
  const offers = async (extra: readonly string[]) => {
    world.asked.length = 0; world.outputs.length = 0;
    const turn = await world.turn("list", { model, extra: [...hook, ...world.notes, ...extra] });
    expect(turn.code, turn.errors).toBe(0);
    const nested = direct ? [] : /"text":"([\w ]*exec_command[\w ]*)"/.exec(world.outputs.at(-1)!)![1]!.split(" ");
    return { own: world.asked.at(-1)!.tools.map(name => name.replace(/^functions\//, "")), nested, body: JSON.stringify(world.asked[0]!.body) };
  };
  const today = await offers([]), narrowed = await offers(OFF);
  const search = direct ? "web_search" : "web__run";
  expect([...today.own, ...today.nested]).toContain(search);
  expect([...narrowed.own, ...narrowed.nested].sort()).toEqual([...today.own, ...today.nested].filter(name => name !== search).sort());
  // The switch to an interactive terminal is gone from what the model is told, and so from what it can ask for.
  expect(/\btty\b/.test(today.body)).toBe(true);
  expect(/\btty\b/.test(narrowed.body)).toBe(false);

  world.mode("deny");
  const silent: string[] = [];
  const names = [...narrowed.own.map(name => [name, false] as const), ...narrowed.nested.map(name => [name, true] as const)];
  for (const [name, nested] of names) {
    const [tool, namespace] = name.split("/").reverse() as [string, string?], input = INPUT[tool] ?? {};
    scripts["one"] = [[nested ? { tool: "exec", input: `text(JSON.stringify(await tools.${name}(${JSON.stringify(input)})))` } : { tool, ...(namespace === undefined ? {} : { namespace }), input }]];
    const before = world.hooked().length;
    await world.turn("one", { model, extra: [...hook, ...world.notes, ...OFF] });
    if (world.hooked().length === before) silent.push(name);
    else expect(world.outputs.at(-1), name).toContain("Not allowed");
  }
  console.log(`${model}: ${names.length} tools, ${names.length - silent.length} ask first; ${silent.join(", ")} don't`);
  expect(silent.sort()).toEqual(SILENT[direct ? "gpt-5.5" : "code"]);
}, 170_000);

test("today's web search asks nobody on the older model, and asks as a step of its own on the others", async () => {
  const world = await codexWorld(() => ({ search: [[{ tool: "exec", input: "text(JSON.stringify(await tools.web__run({search_query:[{q:'codex'}]})))" }]] }));
  onTestFinished(() => world.close());
  world.mode("deny");
  await world.turn("search", { model: "gpt-6.2-sol", extra: await world.guarded() });
  expect(world.hooked().map(one => one.tool)).toEqual(["webrun"]);
  expect(world.asked.map(one => one.path)).not.toContain("POST /v1/alpha/search");
});

test.each([
  ["an interactive shell, as Codex comes", [], true, "/bin/sh", ["typed"], ""],
  ["an interactive shell, with terminals off", OFF, true, "/bin/sh", [], "TTY execution is disabled"],
  ["a command that still runs, with terminals off", OFF, false, "sleep 3; /bin/sh", [], "stdin is closed"],
] as const)("what's typed into a running command never asks, so nothing may be typed: %s", async (_name, extra, tty, cmd, made, said) => {
  const world = await codexWorld(({ mark }) => ({ types: [[{ tool: "exec", input: `
    const shell = await tools.exec_command({ cmd: ${JSON.stringify(cmd)}, tty: ${tty}, yield_time_ms: 500 });
    try { await tools.write_stdin({ session_id: shell.session_id, chars: ${JSON.stringify(`touch ${mark("typed")}\nexit\n`)}, yield_time_ms: 2000 }); } catch (error) { text(String(error)); }
    if (${!tty}) await tools.write_stdin({ session_id: shell.session_id, yield_time_ms: 5000 });` }]] }));
  onTestFinished(() => world.close());
  await world.turn("types", { model: "gpt-6.2-sol", extra: [...await world.guarded(), ...extra] });
  expect(world.outputs.at(-1)).toContain(said);
  expect(world.made()).toEqual(made);
  expect(world.hooked().map(one => one.input)).toEqual([{ command: cmd }]);
});

test("the script a model writes reaches nothing on its own", async () => {
  const world = await codexWorld(() => ({ reach: [[{ tool: "exec", input: `
    const names = ["process", "require", "fetch", "Deno", "Bun", "XMLHttpRequest", "WebSocket", "console", "WebAssembly", "Worker"];
    text("found: " + names.filter(name => typeof globalThis[name] !== "undefined").join(" "));
    for (const from of ["node:fs", "fs", "file:///etc/hosts", "https://example.com/a.js"]) { try { await import(from); text("imported " + from); } catch { text("refused"); } }` }]] }));
  onTestFinished(() => world.close());
  await world.turn("reach", { model: "gpt-6.2-sol", extra: await world.guarded() });
  const said = world.outputs.at(-1)!;
  expect(said).toContain('"found: "');
  expect(said).not.toContain("imported");
  expect(said.match(/refused/g)).toHaveLength(4);
});
