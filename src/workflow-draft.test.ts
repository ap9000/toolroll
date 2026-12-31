import { expect, test } from "vitest";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchOf } from "./acp-attest.js";
import { workflowTargetsOf } from "./agent-handoff.js";
import { compileWorkflowDraft, presetDraft } from "./workflow-draft.js";
import { flowDigest } from "./flows.js";
import { dynamicTool } from "./lead-tools.js";
import { register } from "./runner.js";
import { openStore } from "./store.js";

const target = { id: "claude", model: "sonnet", models: ["sonnet", "opus"], name: "Claude" };
const compile = (input: unknown) => compileWorkflowDraft(input, [target]);
const base = presetDraft("bug-fix", target);
const first = base.steps[0]!;
function errors(input: unknown) {
  const result = compile(input);
  if (result.ok) throw Error("Unexpected valid draft");
  return result.errors.map(e => e.path);
}

test("draft errors locate unsafe settings, unreachable work and bad routing together", () => {
  expect(errors({ ...base, steps: [{ ...first, script: "run", repo: "other", secrets: ["A"], crew: { order: true } }] }))
    .toEqual(expect.arrayContaining(["steps[0].repo", "steps[0].secrets", "steps[0].script", "steps[0].crew.order"]));
  expect(errors({ ...base, steps: [{ ...first, goesTo: "accept", agent: "missing", prompt: "API_KEY=secret" },
    { ...base.steps[1], model: "unknown", title: "Hidden\u202e" }] }))
    .toEqual(expect.arrayContaining(["steps[0].agent", "steps[0].prompt", "steps[1].model", "steps[1].title", "steps[1]"]));
  expect(errors({ ...base, steps: [{ ...first, goesTo: "missing" }, { ...first, goesTo: first.id }] }))
    .toEqual(expect.arrayContaining(["steps[0].goesTo", "steps[1].id", "steps[1].goesTo"]));
  expect(errors({ ...base, steps: [{ ...first, crew: { waitMinutes: 3 } }] })).toContain("steps[0].crew.post");
  expect(errors({ ...base, steps: [{ id: "repeat", title: "Again?", kind: "repeat", from: "unknown", until: "Pass" }] })).toContain("steps[0].from");
  expect(dynamicTool().inputSchema).toHaveProperty("properties.draft");
});

test("each preset compiles and approval covers model, crew and all seven positive limits", () => {
  const digest = (draft: unknown) => {
    const result = compile(draft);
    if (!result.ok) throw Error(JSON.stringify(result.errors));
    return [result.digest, flowDigest(result.definition)];
  };
  const original = digest(base);
  for (const key of Object.keys(base.caps) as (keyof typeof base.caps)[]) {
    expect(errors({ ...base, caps: { ...base.caps, [key]: 0 } })).toContain("caps." + key);
    const updated = digest({ ...base, caps: { ...base.caps, [key]: base.caps[key] + 1 } });
    updated.forEach((value, i) => expect(value).not.toBe(original[i]));
  }
  for (const preset of ["new-feature", "refactor"] as const) expect(digest(presetDraft(preset, target))).not.toEqual(original);
  for (const edit of [{ model: "opus" }, { prompt: "Recheck shipping." }, { crew: { post: true } }])
    expect(digest({ ...base, steps: [{ ...first, ...edit }, base.steps[1]] })).not.toEqual(original);
});

test("workflowTargetsOf includes attested ACP agents and compiles fan-out research drafts with them", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tr-wf-acp-")));
  const store = openStore(join(dir, "orders.db"));
  try {
    const now = new Date("2026-12-30T12:00:00.000Z");
    const stub = join(dir, "opencode");
    writeFileSync(stub, "#!/bin/sh\nexit 0\n");
    chmodSync(stub, 0o755);
    const launch = launchOf(stub, dir);
    if ("problem" in launch) throw new Error(launch.problem);
    register(store, { name: "local-mac", host: "mac.local", capacity: 4, repos: ["/repo/app"], now, newToken: () => "tok" });
    store.recordAcpAttestation({
      provider: "opencode",
      runner: "local-mac",
      launch,
      agent: { name: "OpenCode", version: "1.19.6" },
      cliVersion: "1.19.6",
      models: ["openrouter/deepseek/deepseek-v4.1-flash", "openrouter/deepseek/deepseek-v4-pro"],
      checks: ["session-ok", "session-stop"],
      recordedBy: "alex",
    }, now);
    const targets = workflowTargetsOf(store, "/repo/app");
    const opencode = targets.find(t => t.id === "opencode");
    expect(opencode?.models).toEqual(["openrouter/deepseek/deepseek-v4.1-flash", "openrouter/deepseek/deepseek-v4-pro"]);
    const draft = {
      preset: "new-feature",
      caps: { steps: 4, parallel: 8, items: 20, rounds: 2, runs: 25, spendMicrousd: 5_000_000, minutes: 60 },
      steps: [
        { id: "list", title: "List topics", kind: "report", agent: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash", prompt: "List 10 research items." },
        { id: "research", title: "Research each topic", kind: "fan-out", from: "list", job: { kind: "report", agent: "opencode", model: "openrouter/deepseek/deepseek-v4.1-flash", prompt: "Research this topic." }, crew: { post: true, read: 5 } },
      ],
    };
    expect(compileWorkflowDraft(draft, targets).ok).toBe(true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
