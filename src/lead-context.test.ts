/**
 * The lead's per-turn bundle (lead-context.ts): who it is, who it is talking to, the channel, what needs them, then
 * projects by name with their active decisions, then the rest, within 8 KB with the least important dropped first.
 * The flow detail lives in the flow tools' descriptions, not the contract.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { openStore, type Store } from "./store.js";
import { fileTaskProposal } from "./proposal.js";
import { firstNameOf, leadContext, leadContextData, leadContextDelta, LEAD_CONTEXT_MAX_BYTES } from "./lead-context.js";
import { register } from "./runner.js";
import { acquire, finalize } from "./claim.js";
import { leadClaim } from "./lead-voice.js";
import { checkLeadIdentity, DEFAULT_LEAD_NAME, DEFAULT_LEAD_PERSONA, leadIdentityOf } from "./lead-identity.js";
import { projectLabelForLead, redactForLead } from "./lead-tools.js";

const T0 = new Date("2026-10-02T13:05:00.000Z");
const WEB = "/repo/web-shop", API = "/repo/payments-api";

describe("the lead's bundle", () => {
  let store: Store;
  beforeEach(() => {
    store = openStore(":memory:");
    store.saveApprover("alex.pelletier", "h".repeat(64), T0);
  });
  afterEach(() => store.close());

  const file = (id: string, repo: string, title: string) => {
    const filed = fileTaskProposal(store, { id, title, repo, filedVia: "cli" }, T0);
    if (!filed.ok) throw new Error(filed.reason);
  };
  // A saved active decision as project memory stores it (recording one needs a real repository).
  const decide = (repo: string, claim: string, why: string, at: Date) => store.handle.prepare(`INSERT INTO project_decision(repo,identity,revision,claim,why,status,decided_by,decided_at,source_kind,recorded_by,sha)
    VALUES (?,'i',1,?,?,'active','alex.pelletier',?,'manual','alex.pelletier','s')`).run(repo, claim, why, at.toISOString());
  const names = (path: string) => path.split("/").pop()!;
  const bundle = (options: Parameters<typeof leadContext>[3] = {}) =>
    JSON.parse(leadContext(store, [WEB, API], T0, { owner: "alex.pelletier", channel: "telegram", timeZone: "Europe/London", projectName: names, ...options }));

  test("a crew delivery leaves unrelated old failures out of both task lists", () => {
    file("old", WEB, "An old failed job");
    store.setTaskState("old", "failed", T0);
    file("news", WEB, "Current work");
    expect(JSON.stringify(bundle())).toContain("An old failed job");
    const update = JSON.stringify(bundle({ updateTasks: ["news"] }));
    expect(update).toContain("Current work");
    expect(update).not.toContain("An old failed job");
  });

  test("c2: ordered who I am, who you are, the channel, what needs you, projects by name with active decisions, then the rest", () => {
    file("checkout-fix", WEB, "Fix the checkout button");
    decide(WEB, "Use Stripe Checkout", "Hosted pages keep card data off our servers.\nWe looked at Adyen too.", T0);
    decide(WEB, "Ship on Tuesdays", "Support is fully staffed then. Fridays are quiet.", new Date(T0.getTime() + 60_000));
    const data = bundle();
    expect(Object.keys(data)).toEqual([...Object.keys(data)].sort());
    expect(data.me).toEqual({ name: DEFAULT_LEAD_NAME, persona: DEFAULT_LEAD_PERSONA });
    expect(data.you).toEqual({ firstName: "Alex", timeZone: "Europe/London", today: "Friday 2026-10-02" });
    expect(data.channel).toMatchObject({ id: "telegram", fit: expect.stringContaining("Telegram") });
    expect(data.needsYou.map((one: { title: string }) => one.title)).toEqual(["Fix the checkout button"]);
    // Projects by name, never r1..rN alone; decisions id-sorted for deterministic serialization, each a title and its reason in one line.
    expect(data.projects).toEqual([
      { repo: "r1", name: "web-shop", decisions: [
        { id: 1, title: "Use Stripe Checkout", why: "Hosted pages keep card data off our servers." },
        { id: 2, title: "Ship on Tuesdays", why: "Support is fully staffed then." },
      ] },
      { repo: "r2", name: "payments-api", decisions: [] },
    ]);
    expect(data.rest).toMatchObject({ tasks: [] });
  });

  test("c2: over 8 KB, the rest goes first, then the oldest decisions, then Needs you; who I am, who you are and the channel stay", () => {
    for (let index = 0; index < 5; index++) file(`task-${index}`, index % 2 ? WEB : API, `Task ${index}`);
    // Finished work is the rest: it goes before anything else.
    for (let index = 0; index < 3; index++) { file(`old-${index}`, WEB, `Task old ${index}`); expect(store.cancelTask(`old-${index}`, T0, "Not needed")).toEqual({ ok: true }); }
    for (let index = 0; index < 8; index++) decide(WEB, `Decision ${index + 1} ${"about the checkout ".repeat(6)}`, "Because the reason is long.", new Date(T0.getTime() + index * 1000));
    const sized = (padding: number) => {
      const document = leadContext(store, [WEB, API], T0, { owner: "alex.pelletier", channel: "slack", projectName: names,
        redact: text => text.replace(/^(Task|Decision) /, one => `${one}${"padding ".repeat(padding)}`) });
      expect(Buffer.byteLength(document)).toBeLessThanOrEqual(LEAD_CONTEXT_MAX_BYTES);
      const data = JSON.parse(document);
      expect(data.me.name).toBe("Lead");
      expect(data.you.firstName).toBe("Alex");
      expect(data.channel.id).toBe("slack");
      return data;
    };
    // Growing past the cap: the oldest decisions go first (the newest stay), and Needs you is trimmed only once
    // no decision is left, from its least pressing end, and counted.
    let rest = false, partial = false, trimmed = false;
    for (let padding = 0; padding <= 200; padding += 5) {
      const data = sized(padding);
      if (data.rest.tasks.length > 0) { expect(data.projects[0].decisions).toHaveLength(8); expect(data.needsYou).toHaveLength(5); rest = true; continue; }
      const kept = data.projects[0].decisions.map((one: { id: number }) => one.id);
      expect(kept).toEqual([8, 7, 6, 5, 4, 3, 2, 1].slice(0, kept.length).reverse());
      if (data.needsYou.length < 5) {
        expect(data.projects.every((one: { decisions: unknown[] }) => one.decisions.length === 0)).toBe(true);
        expect(data.omissions.assignments).toBeGreaterThanOrEqual(5 - data.needsYou.length);
        trimmed = true;
      } else if (kept.length > 0 && kept.length < 8) partial = true;
    }
    expect([rest, partial, trimmed]).toEqual([true, true, true]);
  });

  test("c2: the whole bundle is scrubbed; only the lead's name, the person's first name and the project labels are put back", () => {
    file("ask-alex", WEB, "Ask alex.pelletier about /repo/web-shop/src");
    decide(WEB, "Keep web-shop on Node", "alex.pelletier wants one runtime.", T0);
    store.setLeadConfig("alex.pelletier", "Alex", "Answer alex.pelletier briefly.", T0);
    const view = { repos: [WEB, API], names: ["alex.pelletier", "alex"] };
    const data = bundle({ redact: text => redactForLead(text, view), projectName: (path, index) => projectLabelForLead(path, index, view.names) });
    const document = JSON.stringify(data);
    // Titles, decisions, the persona and the omission notes are all scrubbed; the lead's own name is the owner's choice...
    expect(data.needsYou[0].title).toBe("Ask [approver] about [path]");
    expect(data.projects[0].decisions[0]).toMatchObject({ title: "Keep [path] on Node", why: "[approver] wants one runtime." });
    expect(data.me).toEqual({ name: "Alex", persona: "Answer [approver] briefly." });
    expect(document).not.toContain("alex.pelletier");
    expect(document).not.toContain("/repo/");
    // ...and the two names carried on purpose come back.
    expect(data.you.firstName).toBe("Alex");
    expect(data.projects.map((one: { name: string }) => one.name)).toEqual(["web-shop", "payments-api"]);
  });

  test("c2: failed and stopped tasks waiting on the person are in Needs you; one their lead is on is not", () => {
    register(store, { name: "w", host: "t", capacity: 9, repos: [WEB], now: T0, newToken: () => "tok" });
    const failed = (id: string, title: string) => {
      file(id, WEB, title);
      const ref = store.refFor("built-in", id).id;
      const took = acquire(store, ref, "w", { now: T0, token: "tok", newLeaseId: () => `lease-${id}`, ttlMs: 3_600_000 });
      if (!took.ok) throw new Error(took.reason);
      const run = store.startRun({ taskRef: ref, leaseId: `lease-${id}`, runner: "w", branch: "so/t", worktree: "/pool/t",
        route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" }, now: T0 });
      store.finishRun(run, { outcome: "failed", reason: "agent", now: T0 });
      expect(finalize(store, `lease-${id}`, { kind: "complete", state: "failed", now: T0 }).ok).toBe(true);
    };
    failed("release", "Release 0.9.16");
    failed("flags", "Drop old flags");
    file("paused", WEB, "Paused migration");
    store.hold(store.refFor("built-in", "paused").id, "Paused by alex.pelletier", null, T0);
    expect(leadClaim(store, { account: "alex.pelletier", lead: true }, "flags", T0).ok).toBe(true);
    const data = bundle();
    expect(data.needsYou.map((one: { title: string }) => one.title).sort()).toEqual(["Paused migration", "Release 0.9.16"]);
    // The lead took this one on: it waits on nobody, so it is the rest.
    expect(data.rest.tasks.map((one: { title: string }) => one.title)).toEqual(["Drop old flags"]);
  });

  test("c1: the name and persona the owner saved are who the lead is; a shared team conversation keeps its own lead's name", () => {
    store.setLeadConfig("alex.pelletier", "Maya", "Dry humour. Keep it short.", T0);
    expect(bundle().me).toEqual({ name: "Maya", persona: "Dry humour. Keep it short." });
    expect(leadIdentityOf(store, "someone-else")).toEqual({ name: DEFAULT_LEAD_NAME, persona: DEFAULT_LEAD_PERSONA });
    expect(bundle({ leadName: "Ops lead" }).me.name).toBe("Ops lead");
    // The owner's settings are checked: blank means the default, and the name is plain words.
    expect(checkLeadIdentity("  ", "")).toEqual({ ok: true, identity: { name: DEFAULT_LEAD_NAME, persona: DEFAULT_LEAD_PERSONA } });
    expect(checkLeadIdentity("<b>Maya</b>", "x")).toMatchObject({ ok: false });
    expect(checkLeadIdentity("M".repeat(41), "x")).toMatchObject({ ok: false });
    expect(checkLeadIdentity("Maya", "p".repeat(601))).toMatchObject({ ok: false });
    expect(firstNameOf("sam@example.com")).toBe("Sam");
  });

  test("c3: bundle carries compact capabilities and relevant scrubbed memoryHits up front", () => {
    register(store, { name: "studio", host: "mac", capacity: 3, repos: [WEB], now: T0 });
    for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", T0);
    store.recordProviderReadiness("studio", [{ provider: "claude", state: "ready", reason: "logged in", probe: "identity" }], T0);
    store.setVerifyCommand({ repo: WEB, command: "npm test", timeoutMs: 60_000, approvedBy: "alex.pelletier" }, T0);
    decide(WEB, "Use Stripe Checkout in /repo/web-shop", "alex.pelletier wants hosted billing.", T0);
    const view = { repos: [WEB, API], names: ["alex.pelletier", "alex"] };
    const data = bundle({
      query: "Please update Stripe Checkout billing",
      authMode: () => "subscription",
      redact: text => redactForLead(text, view),
      projectName: (path, index) => projectLabelForLead(path, index, view.names),
    });
    expect(data.capabilities).toEqual({
      workers: ["studio: Online · 0 of 3 busy"],
      projects: [
        { repo: "r1", agents: ["claude/sonnet (plan,build,fix failed checks,review): Signed in"], checks: "Full · release check set" },
        { repo: "r2", agents: ["claude/sonnet (plan,build,fix failed checks,review): Not checked yet"], checks: "Full · no release check" },
      ],
      integrations: { connected: [], broken: [] },
    });
    expect(data.memoryHits).toEqual([
      expect.objectContaining({
        kind: "decision",
        repo: "r1",
        title: "Use Stripe Checkout in [path]",
        snippet: expect.stringContaining("[approver]"),
      }),
    ]);
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain("/repo/");
    expect(serialized).not.toContain("alex.pelletier");
  });

  test("deterministic serialization: sorted keys, id-sorted lists, and no minute clock in DATA", () => {
    file("task-b", WEB, "Second task");
    file("task-a", WEB, "First task");
    decide(WEB, "Decision 1", "First reason.", T0);
    decide(WEB, "Decision 2", "Second reason.", new Date(T0.getTime() + 60_000));
    const doc1 = leadContext(store, [WEB, API], T0, { owner: "alex.pelletier", channel: "telegram", timeZone: "Europe/London", projectName: names });
    const laterSameDay = new Date(T0.getTime() + 47 * 60_000);
    const doc2 = leadContext(store, [WEB, API], laterSameDay, { owner: "alex.pelletier", channel: "telegram", timeZone: "Europe/London", projectName: names });
    // Minute clock must not sit in DATA (date stays), so two turns 47 minutes apart on the same day produce byte-identical DATA.
    expect(doc2).toBe(doc1);
    const parsed = JSON.parse(doc1);
    expect(parsed.you).toEqual({ firstName: "Alex", timeZone: "Europe/London", today: "Friday 2026-10-02" });
    // Object keys are sorted lexicographically at every level.
    expect(Object.keys(parsed)).toEqual([...Object.keys(parsed)].sort());
    expect(Object.keys(parsed.you)).toEqual([...Object.keys(parsed.you)].sort());
    // Lists whose order carries no meaning are id-sorted.
    expect(parsed.needsYou.map((one: { id: string }) => one.id)).toEqual(["task-a", "task-b"]);
    expect(parsed.projects[0].decisions.map((one: { id: number }) => one.id)).toEqual([1, 2]);
  });

  test("every project past the first eight is still named, and a later change to them is sent on its own", () => {
    const store = openStore(":memory:");
    try {
      const repos = Array.from({ length: 11 }, (_, index) => `/repo/p${index + 1}`), now = new Date("2026-12-19T12:00:00.000Z");
      const at = (list: string[]) => leadContextData(store, list, now, { projectName: path => path.slice("/repo/".length) });
      const all = at(repos);
      expect(all.data.projects).toHaveLength(8);
      expect(all.data.moreProjects).toEqual(["r9 p9", "r10 p10", "r11 p11"]);
      expect(JSON.parse(all.document)).toMatchObject({ moreProjects: ["r9 p9", "r10 p10", "r11 p11"] });
      expect(at(repos.slice(0, 8)).data.moreProjects).toBeUndefined();
      expect(leadContextDelta(at(repos.slice(0, 10)).data, all.data)?.delta.moreProjects).toEqual({ added: ["r11 p11"] });
    } finally { store.close(); }
  });

  test("leadContextDelta returns null when unchanged and emits only changed rows/sections in deterministic order", () => {
    file("task-a", WEB, "First task");
    file("task-b", WEB, "Second task");
    decide(WEB, "Decision 1", "First reason.", T0);
    const snap1 = leadContextData(store, [WEB, API], T0, { owner: "alex.pelletier", channel: "console", timeZone: "Europe/London", projectName: names });
    // Unchanged state (even 30 min later on same day) produces null delta.
    const snap1Later = leadContextData(store, [WEB, API], new Date(T0.getTime() + 30 * 60_000), { owner: "alex.pelletier", channel: "console", timeZone: "Europe/London", projectName: names });
    expect(leadContextDelta(snap1.data, snap1Later.data)).toBeNull();

    // Mutate one task (add task-c) and one decision (Decision 2), leaving task-a, task-b, Decision 1 untouched.
    file("task-c", API, "Third task");
    decide(WEB, "Decision 2", "Second reason.", new Date(T0.getTime() + 60_000));
    const snap2 = leadContextData(store, [WEB, API], new Date(T0.getTime() + 60_000), { owner: "alex.pelletier", channel: "console", timeZone: "Europe/London", projectName: names });
    const diff = leadContextDelta(snap1.data, snap2.data);
    expect(diff).not.toBeNull();
    expect(diff!.delta.deltaVersion).toBe(1);
    // Only the new task & decision appear — untouched tasks/decisions/sections are absent.
    expect(diff!.delta.needsYou).toEqual({
      updated: [expect.objectContaining({ id: "task-c", title: "Third task", repo: "r2" })],
    });
    expect(diff!.delta.projects).toEqual({
      updated: [{ repo: "r1", decisions: { updated: [expect.objectContaining({ id: 2, title: "Decision 2" })] } }],
    });
    expect(diff!.delta.me).toBeUndefined();
    expect(diff!.delta.you).toBeUndefined();
    expect(diff!.delta.channel).toBeUndefined();
    expect(diff!.delta.capabilities).toBeUndefined();
    expect(Buffer.byteLength(diff!.document, "utf8")).toBeLessThan(Buffer.byteLength(snap2.document, "utf8"));

    // Determinism: diffing with shuffled array copies produces byte-identical output.
    const shuffled = {
      ...snap2.data,
      needsYou: [...snap2.data.needsYou].reverse(),
      projects: [...snap2.data.projects].reverse().map(p => ({ ...p, decisions: [...p.decisions].reverse() })),
    };
    expect(leadContextDelta(snap1.data, shuffled)?.document).toBe(diff!.document);

    // Removing a task appears in `removed`, sorted deterministically.
    const removedSnap = {
      ...snap2.data,
      needsYou: snap2.data.needsYou.filter(t => t.id === "task-b"),
    };
    const remDiff = leadContextDelta(snap2.data, removedSnap);
    expect(remDiff?.delta.needsYou).toEqual({ removed: ["task-a", "task-c"] });
  });
});
