import { endedCheckout } from "../test/ended-checkout.js";
import { stagePlanEdit } from "../test/approval-terms.js";
import { closeServer } from "../test/test-world.js";
import { serverRequest } from "../test/server-request.js";
import { pluginGithub, pluginSkill } from "../test/plugin-fixtures.js";
import * as localSkillSync from "./skill-local-sync.js";
import { setBundleAutoUpdate, listSkillBundles } from "./skill-library.js";
import { buildSkillLibraryViewData } from "./server/settings.js";
import { skillLibraryView } from "./skill-library.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { sizingOn } from "../test/sizing-on.js";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { openStore, type Store } from "./store.js";
import { addApprover, propose } from "./scope.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { fileTaskProposal } from "./proposal.js";
import {
  executeSharedAction,
  prepareSharedAction,
  preparePluginInstallAction,
  mintSharedActionReview,
  sharedActionNeedsReview,
  type ChatAction,
} from "./chat-actions.js";
import { confirmLeadProposal, dismissLeadProposal } from "./lead-doors.js";
import { fastStartBuild, prepareChatStart } from "./fast-start.js";
import { shellWordOrNull, startFromTerminalWords } from "./chat-actions.js";
import { installFilingSizer } from "./task-sizing.js";
import { setChatApproval } from "./chat-approval.js";
import { scopeApprovedForDispatch } from "./dispatch.js";
import { withActor } from "./actor.js";
import { asLocalOwner } from "./local-owner.js";
import { withRemote } from "./remote-run.js";
import { addToolTo, projectToolsOf, validateToolSpec } from "./project-tools.js";
import { grantListed } from "./subagent-tools.js";
import { conversationSkills, skillsView, importSkill, changeSkills } from "./project-skills.js";
import { knowledgeView, changeKnowledge } from "./project-knowledge.js";
import { executeLeadTool, LEAD_TOOLS } from "./lead-tools.js";
import { flowFromSteps } from "./flows.js";
import { createDecisionServer } from "./serve.js";
import { requestTaskStop } from "./task-control.js";
import { register } from "./runner.js";
import { acquire, finalize } from "./claim.js";
import { approve } from "./scope.js";
import { storeEvidence } from "./evidence.js";
import { assignmentOf } from "./assignment.js";
import { routinesOf } from "./subagent-desk.js";
import { readSharedAction } from "./contracts/chat-actions.js";
const bareLegacy = (
  phase: "build",
  provider: string,
  model: string | null,
) => ({
  route: {
    routeDigest: "legacy",
    phase,
    provider,
    model,
    chosen: "legacy" as const,
  },
});

describe("shared chat action lifecycle", () => {
  let root: string,
    repo: string,
    db: string,
    store: Store,
    who: VerifiedApprover,
    password: string,
    thread: number,
    session: number;
  const now = new Date("2026-09-17T12:00:00Z");
  let serial = 0;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "shared-chat-")));
    repo = join(root, "repo");
    db = join(root, "state.db");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "README.md"), "Action tests\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", [
      "-C",
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@localhost",
      "commit",
      "-qm",
      "seed",
    ]);
    store = openStore(db);
    const account = addApprover(store, "operator", now);
    if (!account.ok) throw Error("account");
    password = account.token;
    for (const phase of ["plan", "build", "review"] as const)
      store.setPhaseConfig(
        "installation",
        phase,
        "claude",
        "sonnet",
        "fixture",
        now,
      );
    const verified = verifyApproverStanding(
      store,
      "operator",
      store.accountOf("operator")!.generation,
      [repo],
    );
    if (!verified.ok) throw Error("identity");
    who = verified.who;
    session = store.mintLeadSession(
      {
        approver: who.name,
        approverGeneration: who.generation,
        credentialKey: "shared-fixture",
        ceilingMicrousd: 10000000,
        ceilingDigest: who.ceilingDigest,
        termsDigest: "fixture",
      },
      now,
    );
    thread = store.openLeadThread(who.name, who.ceilingDigest, now).thread.id;
  });
  afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  function task() {
    const id = `action-${++serial}`;
    const made = fileTaskProposal(
      store,
      {
        id,
        title: "Make acceptance clearer",
        repo,
        filedVia: "cli",
        planning: "skip",
      },
      now,
    );
    if (!made.ok) throw Error(made.message);
    return id;
  }
  function proposal(operation: ChatAction, input: Record<string, unknown>, prepared?: ReturnType<typeof prepareSharedAction>) {
    const payload = prepared ?? prepareSharedAction(
      store,
      who,
      operation,
      input,
      root,
      now,
    );
    const turn = store.openLeadTurn(
      {
        approver: who.name,
        session,
        thread,
        credentialKey: "shared-fixture",
        reservedMicrousd: 0,
        dailyTurns: 100,
        weeklyCeilingMicrousd: 10000000,
        deadlineMs: 60000,
      },
      now,
    );
    if (!turn.ok) throw Error(turn.reason);
    const started = store.startLeadTurn(turn.id, now);
    if (!started.ok) throw Error("start");
    const id = store.draftLeadProposal(
      {
        thread,
        turn: turn.id,
        kind: "action",
        payload: { ...payload },
        ceilingDigest: who.ceilingDigest,
      },
      now,
    );
    store.finalizeLeadTurn(
      turn.id,
      started.generation,
      {
        state: "answered",
        settledMicrousd: 0,
        tokensIn: 0,
        tokensOut: 0,
        message: { text: "Review the proposed action.", activity: "" },
      },
      now,
    );
    return id;
  }
  function confirm(id: number, secure = false, credential = password) {
    const review = secure
      ? mintSharedActionReview(store, who, id, root, now)
      : null;
    return confirmLeadProposal(store, who, id, now, { authority: "full", 
      via: secure ? "web" : "telegram",
      ...(secure ? { person: true } : {}),
      evidenceRoot: root,
      ...(review
        ? {
            confirm: true,
            actionReview: { nonce: review.nonce, password: credential },
          }
        : {}),
    });
  }
  test("a GitHub plug-in proposal installs its exact pinned skills into Settings once; changed library state rejects a stale card", async () => {
    const input = { repo, url: "https://github.com/acme/notes" };
    const fetched = pluginGithub({ ".claude-plugin/plugin.json": JSON.stringify({ name: "notes", version: "1.0.0", hooks: { ignored: true } }), "skills/notes/SKILL.md": pluginSkill() });
    const prepared = await preparePluginInstallAction(store, who, input, root, now, fetched);
    expect(listSkillBundles(store)).toEqual([]);
    const originalSync = localSkillSync.syncEnabledLocalTools;
    const sync = vi.spyOn(localSkillSync, "syncEnabledLocalTools");
    sync.mockImplementation((...args) => {
      expect((store.handle as unknown as { isTransaction: boolean }).isTransaction).toBe(false);
      return originalSync(...args);
    });
    const id = proposal("plugin_install", input, prepared);
    expect(confirm(id, true)).toMatchObject({ ok: true });
    expect(sync).toHaveBeenCalledTimes(1);
    const library = skillLibraryView(store, { repo });
    expect(buildSkillLibraryViewData(library, repo, "project").bundles[0]).toMatchObject({ repoLabel: "notes", version: "1.0.0", ignoredParts: ["hooks"] });
    expect(listSkillBundles(store)).toHaveLength(1);
    const outcomeServer = createDecisionServer({ allowedHosts: ["127.0.0.1:4180"], store, evidenceRoot: root, repos: [repo], clock: () => now });
    try {
      const login = await serverRequest(outcomeServer, "/login", { "content-type": "application/x-www-form-urlencoded" }, { method: "POST", body: new URLSearchParams({ name: who.name, token: password }).toString() });
      const cookie = login.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
      const receipt = await serverRequest(outcomeServer, `/chat/action/${id}`, { cookie });
      expect(receipt.status).toBe(200);
      expect(receipt.body).toContain(`/settings/skills?repo=${encodeURIComponent(repo)}`);
    } finally { await closeServer(outcomeServer); }
    expect(conversationSkills(store, repo, who.name).bundles[0]).toMatchObject({ name: "notes", version: "1.0.0" });
    expect(confirm(id)).toMatchObject({ ok: false });
    expect(listSkillBundles(store)).toHaveLength(1);
    setBundleAutoUpdate(store, listSkillBundles(store)[0]!.id, false);
    const next = await preparePluginInstallAction(store, who, input, root, now, fetched);
    expect(next.title).toMatch(/^Update /);
    expect(next.terms.join(" ")).toContain("Automatic updates stay paused.");
    await expect(preparePluginInstallAction(store, who, input, root, now, pluginGithub({ "SKILL.md": pluginSkill(), "references/large.md": "a".repeat(100_000) }))).rejects.toThrow(/too large for a chat proposal/);
    const stale = proposal("plugin_install", input, next);
    // Instance library state, rather than a project-only change, is the proposal's staleness fence.
    const current = store.handle.prepare("SELECT revision, payload, sha FROM skill_library_change ORDER BY revision DESC LIMIT 1").get()!;
    store.handle.prepare("INSERT INTO skill_library_change (revision, actor, at, payload, sha, source) VALUES (?, ?, ?, ?, ?, 'manual')").run(Number(current["revision"]) + 1, who.name, now.toISOString(), current["payload"] as string, current["sha"] as string);
    expect(() => mintSharedActionReview(store, who, stale, root, now)).toThrow(/changed/);
    await expect(preparePluginInstallAction(store, who, { repo, url: root }, root, now, fetched)).rejects.toThrow(/github/i);
    expect(() => prepareSharedAction(store, who, "plugin_install", { ...input, bundle: prepared.state["bundle"] }, root, now)).toThrow();
  });
  test("the code map's switch is a card a person confirms, re-proved in the write; a saved holdout card is stale", () => {
    store.upsertProject(repo, "repo", now, { remoteUrl: "https://git.example/repo.git" });
    const read = () => ({ ...store.handle.prepare("SELECT code_map FROM project WHERE path = ?").get(repo) });
    const off = proposal("code_map_switch", { repo, on: false });
    expect(read().code_map).toBe(1);
    expect(confirm(off)).toMatchObject({ ok: true });
    expect(read().code_map).toBe(0);
    // A card drafted before the holdout act was removed (code_map_holdout_end) is refused, never run.
    const shape = prepareSharedAction(store, who, "code_map_switch", { repo, on: true }, root, now);
    const old = proposal("code_map_switch", {}, { ...shape, operation: "code_map_holdout_end" as ChatAction, request: { repo } });
    expect(confirm(old)).toMatchObject({ ok: false, reason: "stale" });
    expect(read().code_map).toBe(0);
  });

  test("the lead proposes a project tool as a card that needs the password screen; removal is an ordinary card", () => {
    const add = proposal("tool_add", { repo, catalog: "github" });
    const saved = store.getLeadProposal(add)!.payload as { title: string; terms: string[] };
    expect(saved.title).toBe(`Add github to ${repo.split("/").at(-1)}`);
    expect(saved.terms.join("\n")).toContain("Starts: https://api.githubcopilot.com/mcp/ (signs in with GITHUB_TOKEN)");
    expect(saved.terms.join("\n")).toContain("Needs GITHUB_TOKEN. Set it on the Tools page after adding, never in chat.");
    // A phone or chat tap is not enough: the secure screen and the password are.
    expect(confirm(add)).toMatchObject({ ok: false, reason: "needs-confirm" });
    expect(projectToolsOf(store, repo)).toEqual([]);
    expect(confirm(add, true, "wrong")).toMatchObject({ ok: false });
    const again = proposal("tool_add", { repo, catalog: "github" });
    expect(confirm(again, true)).toMatchObject({ ok: true });
    expect(projectToolsOf(store, repo).map(one => [one.name, one.source])).toEqual([["github", "the common tools list"]]);
    // The lead's own command is checked and rewritten to exactly what was reviewed.
    const custom = prepareSharedAction(store, who, "tool_add", { repo, name: "db", command: "npx", args: ["-y", "some-db-mcp@1.2.3"], secrets: ["DATABASE_URL"] }, root, now);
    expect(custom.request).toMatchObject({ name: "db", command: "npx", args: ["-y", "some-db-mcp@1.2.3"], secrets: ["DATABASE_URL"] });
    expect(() => prepareSharedAction(store, who, "tool_add", { repo, catalog: "nope" }, root, now)).toThrow(/common list/);
    expect(() => prepareSharedAction(store, who, "tool_add", { repo, catalog: "github" }, root, now)).toThrow(/already has a tool called github/);
    const remove = proposal("tool_remove", { repo, name: "github" });
    expect(confirm(remove)).toMatchObject({ ok: true, said: "Tool removed from every build." });
    expect(projectToolsOf(store, repo)).toEqual([]);
  });
  test("0.9.36 ignored optionals and watching defaults still prepare the same actions", () => {
    const prepare = (operation: ChatAction, input: Record<string, unknown>) => prepareSharedAction(store, who, operation, input, root, now);
    const template = prepare("subagent_create", { repo, template: "support" });
    for (const ignored of [null, false, 0, {}]) {
      expect(prepare("subagent_create", { repo, template: "support", name: ignored, soul: ignored })).toEqual(template);
      expect(prepare("subagent_create", { repo, template: ignored, name: ignored, soul: template.request["soul"] })).toEqual(template);
    }
    const localTool = { repo, name: "shop", command: "node" };
    expect(prepare("tool_add", { ...localTool, url: null, about: null, args: null, secrets: null })).toEqual(prepare("tool_add", localTool));
    expect(prepare("tool_add", { repo, catalog: "github", name: null, command: null, args: null, url: null, secrets: null, about: null }))
      .toEqual(prepare("tool_add", { repo, catalog: "github" }));
    // A null catalog was not a valid selection in 0.9.36 either; its owning reader still gives that reason.
    expect(() => prepare("tool_add", { ...localTool, catalog: null })).toThrow("Choose a tool from get_project_tools' common list.");
    const flow = store.createFlow({ repo, name: "Support", by: who.name, definitionJson: JSON.stringify(flowFromSteps([{ title: "Inbox", kind: "inbox" }], null)) }, now);
    const card = store.addFlowCard({ flow, title: "Refund for order 42?", description: null, stage: "inbox", by: who.name, byKind: "person" }, now);
    const watching = prepare("flow_card_watch", { card });
    for (const value of [null, "false", 0, {}, [], true]) expect(prepare("flow_card_watch", { card, watching: value })).toEqual(watching);
    expect(watching.request).toEqual({ card, watching: true });
    expect(prepare("flow_card_watch", { card, watching: false }).request).toEqual({ card, watching: false });
  });

  test("a flow card note from chat is taken whole up to 4,000 characters; over it is refused with its length, never cut", () => {
    const flow = store.createFlow({ repo, name: "Support", by: who.name, definitionJson: JSON.stringify(flowFromSteps([
      { title: "Inbox", kind: "inbox" },
      { id: "draft", title: "Write the reply", kind: "draft", instructions: "Reply to {{card.title}}" },
      { id: "check", title: "Check the reply", kind: "approval", decider: "owner", ifFails: "Write the reply" },
    ], null)) }, now);
    const card = store.addFlowCard({ flow, title: "Refund for order 42?", description: null, stage: "check", by: who.name, byKind: "person" }, now);
    const note = "Mention the 5-day wait. ".repeat(200).slice(0, 4_000);
    expect(prepareSharedAction(store, who, "flow_card_send_back", { card, note }, root, now).request).toMatchObject({ note: note.trim() });
    expect(() => prepareSharedAction(store, who, "flow_card_send_back", { card, note: `${note}!` }, root, now)).toThrow("The note is 4,001 characters; the limit is 4,000. Shorten it and propose again.");
    // The chat tools state the same limit they are held to.
    for (const name of ["propose_action", "propose_flow"]) expect(LEAD_TOOLS.find(one => one.name === name)!.inputSchema).toMatchObject({ properties: { note: { maxLength: 4_000, description: expect.stringContaining("At most 4000 characters") } } });
  });

  test("the lead lets a subagent use a tool and sets one action's rule, each as a card; a card drafted before a change is refused (v94)", () => {
    const mate = store.createSubagent({ repo, handle: "maya", soul: "---\nname: Maya\nrole: Support\n---\n## Who you are\nHelpful.\n", model: null, manager: who.name, by: who.name }, now);
    expect(confirm(proposal("tool_add", { repo, catalog: "github" }), true)).toMatchObject({ ok: true });
    expect(() => prepareSharedAction(store, who, "subagent_tools", { subagent: mate, tool: "github", change: "grant" }, root, now)).toThrow("github hasn't said what it can do yet. Test it on the Tools page first.");
    store.recordProjectToolTest(repo, "github", JSON.stringify({ at: now.toISOString(), ok: true, tools: ["list_issues", "create_issue"], problem: null }));
    // Giving it a tool takes the person's password on its page (chat-management.md §0a.3): never a card.
    expect(() => prepareSharedAction(store, who, "subagent_tools", { subagent: mate, tool: "github", change: "grant" }, root, now)).toThrow("Giving Maya a tool takes your password. Open Maya's page in Toolroll, then Tools → Let Maya use github.");
    const listed = projectToolsOf(store, repo).find(one => one.name === "github")!;
    // The grant itself takes the person's proof: without it, refused (every road reaches this boundary).
    expect(grantListed(store, store.getSubagent(mate)!, listed, null, who.name, now)).toMatchObject({ ok: false, said: expect.stringContaining("takes your password") });
    expect(store.subagentGrant(mate, "github")).toBeNull();
    expect(grantListed(store, store.getSubagent(mate)!, listed, null, who.name, now, { widening: "proved" })).toMatchObject({ ok: true });
    expect(store.subagentGrant(mate, "github")?.rules).toEqual({ list_issues: { use: "free" }, create_issue: { use: "ask" } });
    expect(() => prepareSharedAction(store, who, "subagent_tools", { subagent: mate, tool: "github", change: "rule", action: "delete_repo", use: "free" }, root, now)).toThrow("github has no action called delete_repo. Its actions: list_issues, create_issue.");
    const rule = proposal("subagent_tools", { subagent: mate, tool: "github", change: "rule", action: "create_issue", use: "never", undoWith: null, limitField: null, limitOver: null });
    expect(store.getLeadProposal(rule)!.payload).toMatchObject({ title: "Maya: create_issue — never" });
    expect(confirm(rule)).toMatchObject({ ok: true });
    expect(store.subagentGrant(mate, "github")?.rules["create_issue"]).toEqual({ use: "never" });
    // The lead names the action where the tool goes, or both at once: either is read as github's create_issue.
    const drafted: Record<string, unknown>[] = [];
    const ctx = { store, who, now, step: 1, readDecisions: new Map<number, number>(), evidenceRoot: root, draft: (_kind: unknown, payload: Record<string, unknown>) => { drafted.push(payload); return drafted.length; } };
    for (const named of [{ tool: "create_issue" }, { tool: "github.create_issue" }, { tool: "github", action: "github.create_issue" }]) {
      expect(executeLeadTool(ctx, "propose_subagent", { operation: "tool_rule", subagent: mate, ...named, use: "never" })).toMatchObject({ ok: true });
      expect(drafted.at(-1)).toMatchObject({ title: "Maya: create_issue — never" });
    }
    // Loosening a rule (never → ask first) takes the person's password on its page: never a card (chat-management.md §0a.3).
    expect(() => prepareSharedAction(store, who, "subagent_tools", { subagent: mate, tool: "github", change: "rule", action: "create_issue", use: "ask" }, root, now)).toThrow("takes your password");
    expect(executeLeadTool(ctx, "propose_subagent", { operation: "tool_rule", subagent: mate, tool: "jira", action: "create_issue", use: "ask" })).toMatchObject({ ok: false, message: "Maya doesn't use a tool called jira. Maya uses github (actions: list_issues, create_issue)." });
    expect(confirm(proposal("subagent_tools", { subagent: mate, tool: "github", change: "revoke" }))).toMatchObject({ ok: true });
    expect(store.subagentGrants(mate)).toEqual([]);
  });
  test("the lead tells a subagent something, fixes what it remembers and has it forget, each as a card; a card drafted before a change is refused (v95)", () => {
    const mate = store.createSubagent({ repo, handle: "maya", soul: "---\nname: Maya\nrole: Support\n---\n## Who you are\nHelpful.\n", model: null, manager: who.name, by: who.name }, now);
    expect(confirm(proposal("subagent_note", { subagent: mate, note: "Offer free shipping this week." }))).toMatchObject({ ok: true });
    const [told] = store.subagentMemories(mate);
    expect(told).toMatchObject({ source: "person", text: "Offer free shipping this week.", createdBy: who.name });
    expect(() => prepareSharedAction(store, who, "subagent_note", { subagent: mate, note: "x".repeat(301) }, root, now)).toThrow("Keep a memory to 300 characters");
    const edit = proposal("subagent_memory", { subagent: mate, memory: told!.id, change: "edit", text: "Offer free shipping until Sunday." });
    expect(store.getLeadProposal(edit)!.payload).toMatchObject({ title: "Change what Maya remembers", terms: ["Was: Offer free shipping this week.", "Now: Offer free shipping until Sunday."] });
    const forget = proposal("subagent_memory", { subagent: mate, memory: told!.id, change: "forget" });
    expect(confirm(edit)).toMatchObject({ ok: true });
    expect(store.subagentMemory(told!.id)?.text).toBe("Offer free shipping until Sunday.");
    expect(confirm(forget)).toMatchObject({ ok: false });
    expect(confirm(proposal("subagent_memory", { subagent: mate, memory: told!.id, change: "forget" }))).toMatchObject({ ok: true });
    expect(store.subagentMemories(mate)).toEqual([]);
  });
  test("the lead asks to undo a subagent's call only where its action has an undo; the worker makes it (v97)", () => {
    const mate = store.createSubagent({ repo, handle: "maya", soul: "---\nname: Maya\nrole: Support\n---\n## Who you are\nHelpful.\n", model: null, manager: who.name, by: who.name }, now);
    const flow = store.createFlow({ repo, name: "Support", definitionJson: JSON.stringify({ version: 1, start: "inbox", stages: [{ id: "inbox", title: "Inbox", kind: "inbox", zone: {}, next: null, onFail: null }] }), by: who.name }, now);
    const card = store.addFlowCard({ flow, title: "Label it", description: null, stage: "inbox", by: who.name, byKind: "person" }, now);
    const call = store.addSubagentCall({ subagent: mate, card, entry: 1, tool: "desk", action: "add_label", input: { ticket: "T-1", label: "urgent" }, rule: "free", why: "Urgent.", state: "done", result: "added" }, now);
    expect(() => prepareSharedAction(store, who, "subagent_undo", { subagent: mate, call }, root, now)).toThrow("its action has no undo set");
    store.saveSubagentGrant({ subagent: mate, tool: "desk", actions: [{ name: "add_label", about: "", input: null, readOnly: false }, { name: "remove_label", about: "", input: null, readOnly: false }],
      rules: { add_label: { use: "free", undo: "remove_label" }, remove_label: { use: "never" } } }, who.name, now);
    const undo = proposal("subagent_undo", { subagent: mate, call });
    expect(store.getLeadProposal(undo)!.payload).toMatchObject({ title: "Undo Maya's add_label", terms: expect.arrayContaining(["By calling: desk → remove_label · ticket T-1 · label urgent"]) });
    expect(confirm(undo)).toMatchObject({ ok: true });
    expect(store.pendingSubagentUndos().map(one => [one.action, one.undoOf, one.decidedBy])).toEqual([["remove_label", call, who.name]]);
    expect(store.subagentCall(call)?.undoneBy).toBe(who.name);
  });
  test("the lead sets a starter kit up as one card: its subagent, its flow and its buttons; a second card is refused", () => {
    expect(() => prepareSharedAction(store, who, "kit_setup", { repo, kit: "nope" }, root, now)).toThrow("Choose a kit");
    const card = proposal("kit_setup", { repo, kit: "ops-requests" });
    expect(store.getLeadProposal(card)!.payload).toMatchObject({ title: `Set up Ops requests in ${repo.split("/").at(-1)}`, terms: expect.arrayContaining([expect.stringContaining("Adds Ada (ops coordinator) and the Ops requests flow with its “Ask for something” button.")]) });
    expect(confirm(card)).toMatchObject({ ok: true, said: expect.stringContaining("Ops requests is ready") });
    expect(store.subagentByHandle(repo, "ada")).not.toBeNull();
    expect(store.listFlows([repo]).map(one => one.name)).toEqual(["Ops requests"]);
    expect(() => prepareSharedAction(store, who, "kit_setup", { repo, kit: "ops-requests" }, root, now)).toThrow("Ops requests is already set up");
  });
  test("a kit set up from a chat card never gives its subagent a tool, and never resets one it already uses (0.9.73 review, finding 1)", () => {
    // The kit's tools are connected and tested; its subagent is already on the team, with a stricter rule on one of them.
    for (const name of ["notion", "atlassian"]) {
      expect(addToolTo(store, repo, validateToolSpec({ name, command: process.execPath, args: [], secrets: [], about: name }), "test", who.name, now, { home: root })).toMatchObject({ ok: true });
      store.recordProjectToolTest(repo, name, JSON.stringify({ at: now.toISOString(), ok: true, tools: ["search", "create_page"], problem: null }));
    }
    const mate = store.createSubagent({ repo, handle: "ada", soul: "---\nname: Ada\nrole: Ops\n---\n## Who you are\nHelpful.\n", model: null, manager: who.name, by: who.name }, now);
    store.saveSubagentGrant({ subagent: mate, tool: "notion", actions: [{ name: "search", about: "", input: null, readOnly: true }, { name: "create_page", about: "", input: null, readOnly: false }],
      rules: { search: { use: "never" }, create_page: { use: "never" } } }, who.name, now);
    expect(confirm(proposal("kit_setup", { repo, kit: "ops-requests" }))).toMatchObject({ ok: true, said: expect.stringContaining("Ops requests is ready") });
    // The tap is no grant's proof: the tool it didn't use stays ungranted, the stricter rules stand.
    expect(store.subagentGrant(mate, "atlassian")).toBeNull();
    expect(store.subagentGrant(mate, "notion")?.rules).toEqual({ search: { use: "never" }, create_page: { use: "never" } });
    // Even proved, a grant on a tool it already uses keeps its rules.
    const notion = projectToolsOf(store, repo).find(one => one.name === "notion")!;
    expect(grantListed(store, store.getSubagent(mate)!, notion, null, who.name, now, { widening: "proved" })).toMatchObject({ ok: true, said: "It can already use notion." });
    expect(store.subagentGrant(mate, "notion")?.rules).toEqual({ search: { use: "never" }, create_page: { use: "never" } });
  });
  test("the lead gives a subagent a routine and stops it, each as a card (v96)", () => {
    const mate = store.createSubagent({ repo, handle: "maya", soul: "---\nname: Maya\nrole: Support\n---\n## Who you are\nHelpful.\n", model: null, manager: who.name, by: who.name }, now);
    expect(() => prepareSharedAction(store, who, "subagent_routine", { subagent: mate, change: "add", schedule: "now and then", text: "Count refunds" }, root, now)).toThrow("Say the schedule like");
    const add = proposal("subagent_routine", { subagent: mate, change: "add", schedule: "weekdays 09:00 UTC", text: "Count yesterday's refunds" });
    expect(store.getLeadProposal(add)!.payload).toMatchObject({ title: "Maya: Count yesterday's refunds", terms: expect.arrayContaining(["When: weekdays at 09:00 UTC", "What: Count yesterday's refunds"]) });
    expect(confirm(add)).toMatchObject({ ok: true });
    const [routine] = routinesOf(store, store.getSubagent(mate)!);
    expect(routine).toMatchObject({ schedule: "weekdays:09:00", text: "Count yesterday's refunds" });
    expect(confirm(proposal("subagent_routine", { subagent: mate, change: "remove", routine: routine!.id }))).toMatchObject({ ok: true });
    expect(routinesOf(store, store.getSubagent(mate)!)).toEqual([]);
  });
  function skill() {
    return importSkill(
      store,
      repo,
      who.name,
      [
        {
          path: "SKILL.md",
          base64: Buffer.from(
            "---\nname: clear-copy\ndescription: Review short interface labels.\n---\nUse plain English.\n",
          ).toString("base64"),
        },
      ],
      "Test fixture",
      now,
    );
  }
  function result(id: string) {
    const run = store.startRun({
      taskRef: store.lookupRef(id)!.id,
      leaseId: "fixture",
      runner: "fixture",
      branch: "fixture",
      worktree: repo,
      ...bareLegacy("build", "claude", null),
      now,
    });
    store.recordOutcomeFacts(run, { headRevision: "a".repeat(40) });
    expect(store.getRun(run)?.headRevision).toBe("a".repeat(40));
    store.finishRun(run, {
      outcome: "built",
      now,
    });
    return run;
  }
  test("chat enables and disables the exact library version; a duplicate confirm changes nothing", () => {
    const saved = skill(),
      id = proposal("skill_enable", { repo, version: saved.sha.slice(0, 20) });
    expect(confirm(id)).toMatchObject({ ok: true });
    expect(
      skillsView(store, repo, who.name).selection[saved.name]?.enabled,
    ).toBe(true);
    expect(confirm(id)).toMatchObject({ ok: false, reason: "not-pending" });
    expect(skillsView(store, repo, who.name).revision).toBe(1);
    expect(
      confirm(proposal("skill_disable", { repo, version: saved.sha })),
    ).toMatchObject({ ok: true });
    expect(
      skillsView(store, repo, who.name).selection[saved.name]?.enabled,
    ).toBe(false);
  });
  test("a skills change made in the console invalidates a pending chat action", () => {
    const saved = skill(),
      id = proposal("skill_enable", { repo, version: saved.sha }),
      view = skillsView(store, repo, who.name);
    changeSkills(
      store,
      {
        repo,
        actor: who.name,
        identity: view.identity,
        revision: view.revision,
        action: "enable",
        sha: saved.sha,
      },
      now,
    );
    expect(confirm(id)).toMatchObject({ ok: false, reason: "stale" });
    expect(skillsView(store, repo, who.name).revision).toBe(1);
  });
  test("imports review complete instructions and do not enable them implicitly", () => {
    const id = proposal("skill_import", {
      repo,
      content:
        "---\nname: careful-review\ndescription: Review acceptance evidence.\n---\nCheck every requirement.\n",
    });
    expect(confirm(id)).toMatchObject({ ok: false, reason: "needs-confirm" });
    expect(confirm(id, true)).toMatchObject({ ok: true });
    expect(skillsView(store, repo, who.name).library).toHaveLength(1);
    expect(skillsView(store, repo, who.name).selection).toEqual({});
  });
  test("a skill test creates one real task under the normal approval rules", () => {
    const saved = skill(),
      id = proposal("skill_test", {
        repo,
        version: saved.sha,
        sample: "Review the Save button label.",
        nonce: randomUUID(),
      });
    const outcome = confirm(id);
    expect(outcome).toMatchObject({ ok: true });
    if (!outcome.ok) throw Error("confirm");
    expect(store.getTask(outcome.taskId!)?.title).toBe("Test clear-copy");
    expect(confirm(id).ok).toBe(false);
    expect(
      store.handle.prepare("SELECT COUNT(*) AS n FROM skill_test").get()?.["n"],
    ).toBe(1);
  });
  test("long knowledge requires full review and cannot be confirmed from a shortened chat card", () => {
    const instructions = "Check alignment and readable labels. ".repeat(60),
      id = proposal("knowledge_instructions", { repo, instructions });
    expect(
      sharedActionNeedsReview(
        prepareSharedAction(
          store,
          who,
          "knowledge_instructions",
          { repo, instructions },
          root,
          now,
        ),
      ),
    ).toBe(true);
    expect(confirm(id)).toMatchObject({ ok: false, reason: "needs-confirm" });
    const review = mintSharedActionReview(store, who, id, root, now);
    expect(review.payload.terms.join("\n")).toContain(instructions);
    expect(
      confirmLeadProposal(store, who, id, now, { authority: "full", 
        via: "web",
        evidenceRoot: root,
        confirm: true,
        actionReview: { nonce: review.nonce, password: "" },
      }),
    ).toMatchObject({ ok: true });
  });
  test("a knowledge revision prevents overwriting changes made after preview", () => {
    const id = proposal("knowledge_instructions", {
        repo,
        instructions: "First draft",
      }),
      view = knowledgeView(store, repo, who.name);
    changeKnowledge(
      store,
      {
        repo,
        actor: who.name,
        identity: view.identity,
        revision: view.revision,
        action: "instructions",
        draft: { instructions: "Newer saved draft" },
      },
      now,
    );
    expect(confirm(id)).toMatchObject({ ok: false, reason: "stale" });
    expect(knowledgeView(store, repo, who.name).knowledge.instructions).toBe(
      "Newer saved draft",
    );
  });
  test("scope approval takes a person's own yes on the full review, and a token there is refused, then seals the exact scope", () => {
    const id = task();
    propose(store, {
      now,
      taskId: id,
      goal: "Make result acceptance easier to understand.",
    });
    const action = proposal("scope_approve", { task: id });
    expect(confirm(action)).toMatchObject({
      ok: false,
      reason: "needs-confirm",
    });
    const review = mintSharedActionReview(store, who, action, root, now);
    expect(confirmLeadProposal(store, who, action, now, { authority: "full", via: "web", evidenceRoot: root, confirm: true, actionReview: { nonce: review.nonce, password: "" } })).toMatchObject({
      ok: false,
      reason: "needs-confirm",
    });
    expect(store.getScope(id)?.approvedDigest).toBeNull();
    expect(confirm(action, true)).toMatchObject({ ok: true });
    expect(store.getScope(id)?.approvedDigest).toBe(store.getScope(id)?.digest);
  });
  test("a first yes on protected work is kept, with how its person was proved — never rolled back as a refusal", () => {
    const id = task();
    propose(store, { now, taskId: id, goal: "Protected work needs two." });
    const gate = vi.spyOn(store, "approvalGate").mockReturnValueOnce({ verdict: "vote", have: 1, need: 2, already: false }).mockReturnValue({ verdict: "vote", have: 1, need: 2, already: true });
    try {
      const action = proposal("scope_approve", { task: id });
      const outcome = confirm(action, true);
      expect(outcome).toMatchObject({ ok: true });
      // The card stays open for the second approver.
      expect(store.getLeadProposal(action)?.state).toBe("pending");
      const digest = store.getScope(id)!.digest;
      expect(store.getScope(id)?.approvedDigest).toBeNull();
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM scope_approval_vote WHERE task_id = ? AND digest = ?").get(id, digest)?.["n"]).toBe(1);
      const proof = store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE task_id = ? AND action = 'approval proved'").get(id);
      expect(proof?.["outcome"]).toBe("chat");
      expect(String(proof?.["detail"])).toContain(`digest ${digest}`);
      // The same person again: still one vote, no second proof row, and the card still waits.
      expect(confirm(action, true)).toMatchObject({ ok: true });
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM scope_approval_vote WHERE task_id = ?").get(id)?.["n"]).toBe(1);
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE task_id = ? AND action = 'approval proved'").get(id)?.["n"]).toBe(1);
      expect(store.getLeadProposal(action)?.state).toBe("pending");
    } finally { gate.mockRestore(); }
  });
  test("editing the scope after review prevents approving a different plan", () => {
    const id = task();
    propose(store, { now, taskId: id, goal: "First scope" });
    const apply = stagePlanEdit(store, root, id, now);
    const original = proposal("scope_approve", { task: id });
    const seen = mintSharedActionReview(store, who, original, root, now);
    apply();
    expect(confirmLeadProposal(store, who, original, now, { authority: "full", via: "web", evidenceRoot: root,
      confirm: true, actionReview: { nonce: seen.nonce, password } })).toMatchObject({ ok: false, reason: "stale" });
    expect(store.getScope(id)?.approvedDigest).toBeNull();
    const action = proposal("scope_approve", { task: id }),
      review = mintSharedActionReview(store, who, action, root, now);
    propose(store, { now, taskId: id, goal: "Different scope" });
    expect(
      confirmLeadProposal(store, who, action, now, { authority: "full", 
        via: "web",
        evidenceRoot: root,
        confirm: true,
        actionReview: { nonce: review.nonce, password },
      }),
    ).toMatchObject({ ok: false, reason: "stale" });
    expect(store.getScope(id)?.approvedDigest).toBeNull();
  });
  /** A Ready result: approved scope, a finished builder attempt stamped with
   * that scope and a recorded head, and the task marked done. */
  function ready(id: string) {
    propose(store, { now, taskId: id, goal: "Make acceptance clearer" });
    const scope = store.getScope(id)!;
    const approved = approve(store, id, who.name, now, scope.digest, password);
    if (!approved.ok) throw Error(approved.reason);
    const run = attempt(id, scope.digest);
    store.setTaskState(id, "done", now);
    return run;
  }
  /** One finished builder attempt on an approved task, stamped with its scope and a recorded head. */
  function attempt(id: string, scopeDigest: string) {
    const ref = store.lookupRef(id)!.id;
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw Error("route fixture");
    const run = store.startRun({ taskRef: ref, leaseId: `ready-${id}-${++serial}`, runner: "fixture", branch: "fixture", worktree: repo, route: authority.stamp, now });
    store.stampRun(run, { scopeDigest, baseRevision: "b".repeat(40) });
    store.recordOutcomeFacts(run, { headRevision: "a".repeat(40), handoff: "Done." });
    store.finishRun(run, { outcome: "built", committed: true, now });
    return run;
  }
  const assignment = (id: string) => assignmentOf(store, id, now, { principal: "operator", repos: [repo] }, root);
  test("marking complete from the phone asks once more, records the assignment check for the exact result and never changes the recorded checks", () => {
    const id = task(),
      run = ready(id);
    expect(assignment(id)?.state).toBe("ready-to-check");
    endedCheckout(store, run, repo);
    const action = proposal("result_accept", { task: id, run });
    expect(store.getLeadProposal(action)?.payload["terms"]).toEqual(expect.arrayContaining([expect.stringContaining("Marks this exact result complete")]));
    expect(confirm(action)).toMatchObject({ ok: false, reason: "needs-confirm" });
    expect(assignment(id)?.state).toBe("ready-to-check");
    const before = store.proofVerdictFor(run);
    expect(confirmLeadProposal(store, who, action, now, { authority: "full", via: "telegram", evidenceRoot: root, confirm: true })).toMatchObject({ ok: true, said: "Accepted and finished. The recorded checks are unchanged." });
    expect(assignment(id)).toMatchObject({ state: "complete", completion: { actor: "operator:operator" } });
    expect(store.proofVerdictFor(run)).toEqual(before);
    expect(store.proofAcceptance(run)).toBeNull();
    expect(confirm(action)).toMatchObject({ ok: false, reason: "not-pending" });
  });
  test("the secure console screen still marks a result complete, and a cancel never gets the phone challenge", () => {
    const id = task(),
      run = ready(id),
      action = proposal("result_accept", { task: id, run });
    expect(confirm(action, true)).toMatchObject({ ok: true });
    expect(assignment(id)?.state).toBe("complete");
    expect(() => proposal("result_accept", { task: id, run })).toThrow("already marked complete");
    const other = task(),
      cancel = proposal("task_cancel", { task: other });
    expect(confirmLeadProposal(store, who, cancel, now, { authority: "full", via: "telegram", evidenceRoot: root, confirm: true })).toMatchObject({ ok: false, reason: "needs-confirm" });
    expect(store.getTask(other)?.state).not.toBe("cancelled");
  });
  test("a successor result invalidates completion, without completing either run", () => {
    const id = task(),
      run = ready(id),
      action = proposal("result_accept", { task: id, run }),
      review = mintSharedActionReview(store, who, action, root, now),
      next = attempt(id, store.getScope(id)!.digest);
    expect(
      confirmLeadProposal(store, who, action, now, { authority: "full", 
        via: "web",
        evidenceRoot: root,
        confirm: true,
        actionReview: { nonce: review.nonce, password: "" },
      }),
    ).toMatchObject({ ok: false, reason: "stale" });
    expect(assignment(id)?.state).not.toBe("complete");
    expect(store.proofAcceptance(run)).toBeNull();
    expect(store.proofAcceptance(next)).toBeNull();
    expect(store.getLeadProposal(action)?.state).toBe("refused");
  });
  test("cancel requires an exact one-use review and preserves the task record", () => {
    const id = task(),
      action = proposal("task_cancel", { task: id });
    expect(confirm(action)).toMatchObject({
      ok: false,
      reason: "needs-confirm",
    });
    expect(confirm(action, true)).toMatchObject({ ok: true });
    expect(store.getTask(id)?.state).toBe("cancelled");
    expect(confirm(action)).toMatchObject({ ok: false, reason: "not-pending" });
  });
  test("a project token cannot mint a review from a legacy personal thread with the same projects", () => {
    const id = proposal("task_cancel", { task: task() });
    const limited = verifyApproverStanding(store, who.name, who.generation, who.repos, "restricted");
    if (!limited.ok) throw Error(limited.reason);
    expect(() => mintSharedActionReview(store, limited.who, id, root, now)).toThrow();
  });

  test("review receipts cannot be reused for another proposal", () => {
    const one = proposal("task_cancel", { task: task() }),
      two = proposal("task_cancel", { task: task() }),
      review = mintSharedActionReview(store, who, one, root, now);
    expect(
      confirmLeadProposal(store, who, two, now, { authority: "full", 
        via: "web",
        evidenceRoot: root,
        confirm: true,
        actionReview: { nonce: review.nonce, password: "" },
      }),
    ).toMatchObject({ ok: false, reason: "needs-confirm" });
    expect(store.getLeadProposal(two)?.state).toBe("pending");
  });
  test("review receipts expire and a recreated process retains pending actions", () => {
    const action = proposal("task_cancel", { task: task() }),
      review = mintSharedActionReview(store, who, action, root, now);
    store.close();
    store = openStore(db);
    expect(
      confirmLeadProposal(
        store,
        who,
        action,
        new Date(now.getTime() + 11 * 60_000),
        {
          authority: "full",
          via: "web",
          evidenceRoot: root,
          confirm: true,
          actionReview: { nonce: review.nonce, password: "" },
        },
      ),
    ).toMatchObject({ ok: false, reason: "needs-confirm" });
    expect(store.getLeadProposal(action)?.state).toBe("pending");
  });
  test("forged principals and changed credential generations cannot change projects", () => {
    expect(() =>
      prepareSharedAction(
        store,
        { ...who } as VerifiedApprover,
        "knowledge_instructions",
        { repo, instructions: "forged" },
        root,
        now,
      ),
    ).toThrow(/access/);
    const action = proposal("knowledge_instructions", {
      repo,
      instructions: "pending",
    });
    store.saveApprover(who.name, "new-credential-hash", now);
    expect(confirm(action)).toMatchObject({ ok: false, reason: "standing" });
    expect(knowledgeView(store, repo, who.name).revision).toBe(0);
  });

  test("restoring skills shows the exact selection and preserves the version history", () => {
    const saved = skill();
    expect(
      confirm(proposal("skill_enable", { repo, version: saved.sha })).ok,
    ).toBe(true);
    expect(
      confirm(proposal("skill_disable", { repo, version: saved.sha })).ok,
    ).toBe(true);
    const action = proposal("skill_restore", { repo, restore: 1 });
    expect(JSON.stringify(store.getLeadProposal(action)?.payload)).toContain(
      saved.sha,
    );
    expect(confirm(action)).toMatchObject({
      ok: false,
      reason: "needs-confirm",
    });
    expect(confirm(action, true).ok).toBe(true);
    expect(
      skillsView(store, repo, who.name).selection[saved.name]?.enabled,
    ).toBe(true);
    expect(skillsView(store, repo, who.name).revision).toBe(3);
  });
  test("restoring knowledge shows the saved content and uses the existing history", () => {
    expect(
      confirm(
        proposal("knowledge_instructions", {
          repo,
          instructions: "Short titles first.",
        }),
      ).ok,
    ).toBe(true);
    expect(
      confirm(
        proposal("knowledge_instructions", {
          repo,
          instructions: "Second version.",
        }),
      ).ok,
    ).toBe(true);
    const action = proposal("knowledge_restore", { repo, restore: 1 });
    expect(JSON.stringify(store.getLeadProposal(action)?.payload)).toContain(
      "Short titles first.",
    );
    expect(confirm(action).ok).toBe(true);
    expect(knowledgeView(store, repo, who.name).knowledge.instructions).toBe(
      "Short titles first.",
    );
  });
  test("a request for review queues once through the normal review service", () => {
    const id = task();
    propose(store, {
      taskId: id,
      goal: "Test the shared review request.",
      now,
    });
    const scope = store.getScope(id)!;
    expect(approve(store, id, who.name, now, scope.digest, password).ok).toBe(
      true,
    );
    const ref = store.lookupRef(id)!,
      route = store.routeAuthorityFor(ref.id, "builder");
    if (!route?.ok) throw Error("route");
    const run = store.startRun({
      taskRef: ref.id,
      leaseId: "review-fixture",
      runner: "fixture",
      branch: "fixture",
      worktree: repo,
      route: route.stamp,
      now,
    });
    store.stampRun(run, { scopeDigest: scope.digest });
    store.recordOutcomeFacts(run, { headRevision: "b".repeat(40) });
    expect(store.getRun(run)?.headRevision).toBe("b".repeat(40));
    store.finishRun(run, {
      outcome: "built",
      now,
    });
    storeEvidence(
      store,
      root,
      run,
      "terminal-diff",
      "change.patch",
      Buffer.from("diff --git a/README.md b/README.md\n+clear label\n"),
      "synthetic diff",
      now,
      { captureStatus: "ok" },
    );
    expect(() => proposal("result_review" as never, { task: id, run })).toThrow("Choose an available action.");
    expect(
      store.handle
        .prepare("SELECT COUNT(*) AS n FROM review_request WHERE run=?")
        .get(run)?.["n"],
    ).toBe(0);
  });
  test("resume releases only the settled stop and leaves other holds in place", () => {
    const id = task();
    propose(store, { taskId: id, goal: "Resume a preserved draft.", now });
    const scope = store.getScope(id)!;
    expect(approve(store, id, who.name, now, scope.digest, password).ok).toBe(
      true,
    );
    const approvedScope = store.getScope(id);
    register(store, {
      name: "worker",
      host: "test",
      capacity: 1,
      repos: [repo],
      now,
      newToken: () => "test-runner",
    });
    const ref = store.lookupRef(id)!,
      claim = acquire(store, ref.id, "worker", {
        token: "test-runner",
        now,
        newLeaseId: () => "resume-fixture",
      });
    if (!claim.ok) throw Error(claim.reason);
    const route = store.routeAuthorityFor(ref.id, "builder");
    if (!route?.ok) throw Error("route");
    const run = store.startRun({
      taskRef: ref.id,
      leaseId: claim.claim.leaseId,
      runner: "worker",
      branch: "fixture",
      worktree: repo,
      route: route.stamp,
      now,
    });
    expect(
      requestTaskStop(
        store,
        { taskId: id, runId: run, by: who.name, via: "web" },
        now,
      ).ok,
    ).toBe(true);
    expect(() => proposal("task_resume", { task: id, run })).toThrow(
      /not ready/,
    );
    finalize(store, claim.claim.leaseId, {
      kind: "interrupted",
      runId: run,
      taskId: id,
      stopRun: run,
      now,
    });
    store.hold(ref.id, "Operator is checking the draft.", null, now);
    endedCheckout(store, run, repo);
    const action = proposal("task_resume", { task: id, run });
    expect(confirm(action, true)).toMatchObject({
      ok: true,
      said: expect.stringContaining("Something else still holds"),
    });
    expect(store.stopOf(run)?.resumedBy).toBe(who.name);
    expect(store.activeHolds(ref.id, now).map((one) => one.ownerKind)).toEqual([
      "operator",
    ]);
    expect(store.getScope(id)).toEqual(approvedScope);
  });
  test("a damaged plan cannot be approved, even after its review was opened", () => {
    const id = task(),
      ref = store.lookupRef(id)!;
    const run = store.startRun({
      taskRef: ref.id,
      leaseId: "plan-fixture",
      runner: "fixture",
      role: "planner",
      branch: "fixture",
      worktree: repo,
      route: {
        routeDigest: "legacy",
        phase: "plan",
        provider: "claude",
        model: null,
        chosen: "legacy",
      },
      now,
    });
    store.finishRun(run, { outcome: "no-change", now });
    propose(store, {
      taskId: id,
      goal: "Review the complete saved plan.",
      now,
    });
    const artifact = storeEvidence(
      store,
      root,
      run,
      "plan",
      "plan.md",
      Buffer.from("Use one clear approval action."),
      "synthetic plan",
      now,
    );
    store.setPlanState(ref.id, "drafted");
    const action = proposal("scope_approve", { task: id }),
      review = mintSharedActionReview(store, who, action, root, now);
    writeFileSync(
      join(root, store.getArtifact(artifact)!.key),
      "Different plan",
    );
    expect(
      confirmLeadProposal(store, who, action, now, { authority: "full", 
        via: "web",
        evidenceRoot: root,
        confirm: true,
        actionReview: { nonce: review.nonce, password },
      }),
    ).toMatchObject({ ok: false, reason: "stale" });
    expect(store.getScope(id)?.approvedDigest).toBeNull();
  });
  test("the execution primitive refuses unsaved payloads and an ended conversation", () => {
    const input = { repo, instructions: "Use readable labels." },
      payload = prepareSharedAction(
        store,
        who,
        "knowledge_instructions",
        input,
        root,
        now,
      );
    expect(
      executeSharedAction(store, who, 999, payload, now, { via: "telegram" })
        .ok,
    ).toBe(false);
    const id = proposal("knowledge_instructions", input);
    expect(
      executeSharedAction(store, who, id, payload, now, { via: "telegram" }).ok,
    ).toBe(false);
    store.endLeadSessionsFor(who.name, who.name, now);
    expect(confirm(id)).toMatchObject({ ok: false, reason: "session-ended" });
    expect(knowledgeView(store, repo, who.name).revision).toBe(0);
  });
  test("an action cannot silently ignore fields that belong to a different operation", () => {
    const saved = skill();
    expect(() =>
      prepareSharedAction(
        store,
        who,
        "skill_enable",
        { repo, version: saved.sha, restore: 1 },
        root,
        now,
      ),
    ).toThrow("This action can't be read — payload: unknown key 'restore'.");
    expect(() =>
      prepareSharedAction(
        store,
        who,
        "task_cancel",
        { task: task(), run: 1 },
        root,
        now,
      ),
    ).toThrow("payload: unknown key 'run'");
  });
  test("Direct Chat forms return to review for confirmation errors and to the card for host failures", async () => {
    const id = proposal("direct_chat_start", { repo, provider: "gemini", model: "unavailable-model", prompt: "Review /src/app.ts" });
    const host = "127.0.0.1:46123";
    const server = createDecisionServer({ allowedHosts: [host], store, evidenceRoot: root, repos: [repo], clock: () => now });
    try {
      const headers = { host, origin: `http://${host}`, "content-type": "application/x-www-form-urlencoded" };
      const login = await serverRequest(server, "/login", headers, { method: "POST", body: new URLSearchParams({ name: who.name, token: password }).toString() });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const review = `/chat/action/${id}`;
      const { body } = await serverRequest(server, review, { host, cookie });
      const nonce = /name="nonce" value="([^"]+)"/.exec(body)![1]!, csrf = /name="csrf" value="([^"]+)"/.exec(body)![1]!;
      const post = (fields: Record<string, string>) => serverRequest(server, `/chat/proposal/${id}/confirm`, { ...headers, cookie },
        { method: "POST", body: new URLSearchParams({ csrf, ...fields }).toString() });
      const missing = await post({ nonce });
      expect(missing.status).toBe(409);
      expect(missing.body).toContain(review);
      const refused = await post({ nonce, confirm: "yes" });
      expect(store.getLeadProposal(id)?.state).toBe("refused");
      expect(refused.headers.get("location")).toBe("/chat#latest");
      expect((await post({ nonce, confirm: "yes" })).headers.get("location")).toBe(review);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test.each([false, true])("secure HTTP review preserves owner, CSRF and receipt checks (All projects: %s)", async (multiple) => {
    const repos = [repo];
    if (multiple) {
      const second = join(root, "second-project");
      mkdirSync(second);
      repos.push(second);
      const verified = verifyApproverStanding(store, who.name, who.generation, repos);
      if (!verified.ok) throw Error("identity");
      who = verified.who;
      session = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "shared-fixture", ceilingMicrousd: 10000000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, now);
      thread = store.openLeadThread(who.name, who.ceilingDigest, now).thread.id;
    }
    const id = task(),
      action = proposal("task_cancel", { task: id });
    const server = createDecisionServer({
      allowedHosts: ["127.0.0.1:4180"],
      store,
      evidenceRoot: root,
      repos,
      clock: () => now,
    });
    const base = "http://127.0.0.1:4180";
    const send = async (input: string, init: RequestInit = {}) => {
      const at = new URL(input), headers = new Headers(init.headers);
      const body = init.body instanceof URLSearchParams ? init.body.toString() : typeof init.body === "string" ? init.body : undefined;
      if (init.body instanceof URLSearchParams) headers.set("content-type", "application/x-www-form-urlencoded");
      const answer = await serverRequest(server, `${at.pathname}${at.search}`, Object.fromEntries(headers), {
        ...(init.method ? { method: init.method } : {}), ...(body === undefined ? {} : { body }),
      });
      return { ...answer, text: async () => answer.body };
    };
    try {
      const login = await send(base + "/login", {
          method: "POST",
          body: new URLSearchParams({ name: who.name, token: password }),
          redirect: "manual",
        }),
        cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      expect(
        (await send(base + `/chat/action/${action}`, { redirect: "manual" }))
          .status,
      ).toBe(303);
      const response = await send(base + `/chat/action/${action}`, {
          headers: { cookie },
          redirect: "manual",
        }),
        html = await response.text();
      expect(response.status).toBe(200);
      expect((await send(base + "/chat/action/999999", { headers: { cookie }, redirect: "manual" })).status).toBe(409);
      expect(html).toContain("I confirm this exact action");
      expect(html).not.toContain('type="password"');
      const nonce = /name="nonce" value="([^"]+)"/.exec(html)![1]!,
        csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
      const post = (fields: Record<string, string>, origin = base) =>
        send(base + `/chat/proposal/${action}/confirm`, {
          method: "POST",
          headers: { cookie, origin },
          body: new URLSearchParams(fields),
          redirect: "manual",
        });
      expect((await post({ nonce, confirm: "yes" })).status).toBe(403);
      expect(
        (await post({ csrf, nonce, confirm: "yes" }, "https://wrong.example"))
          .status,
      ).toBe(403);
      expect(store.getTask(id)?.state).not.toBe("cancelled");
      const confirmed = await post({ csrf, nonce, confirm: "yes" });
      expect(confirmed.status).toBe(303);
      expect(confirmed.headers.get("location")).toBe(`/chat/action/${action}`);
      const receipt = await (
        await send(base + `/chat/action/${action}`, { headers: { cookie } })
      ).text();
      expect(receipt).toContain("Task cancelled.");
      expect(receipt).not.toContain('name="confirm"');
      expect((await post({ csrf, nonce, confirm: "yes" })).status).toBe(303);
      expect(store.getLeadProposal(action)?.outcome).toMatchObject({
        ok: true,
        via: "web",
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  test("a redacted short preview must use full secure review, even with a forged direct callback", () => {
    const instructions =
      "Use the reference at /Users/operator/Documents/checklist.md and compare digest " +
      "a".repeat(64) +
      ".";
    const action = proposal("knowledge_instructions", { repo, instructions });
    expect(
      sharedActionNeedsReview(
        prepareSharedAction(
          store,
          who,
          "knowledge_instructions",
          { repo, instructions },
          root,
          now,
        ),
      ),
    ).toBe(true);
    expect(confirm(action)).toMatchObject({
      ok: false,
      reason: "needs-confirm",
    });
    expect(knowledgeView(store, repo, who.name).revision).toBe(0);
    const review = mintSharedActionReview(store, who, action, root, now);
    expect(review.payload.terms.join("\n")).toContain(instructions);
    expect(
      confirmLeadProposal(store, who, action, now, { authority: "full", 
        via: "web",
        evidenceRoot: root,
        confirm: true,
        actionReview: { nonce: review.nonce, password: "" },
      }),
    ).toMatchObject({ ok: true });
    expect(knowledgeView(store, repo, who.name).knowledge.instructions).toBe(
      instructions,
    );
  });
  test("tool proposals map an admitted project and expose no password or execution authority", () => {
    const draft: Record<string, unknown>[] = [];
    const ctx = {
      store,
      who,
      now,
      step: 1,
      readDecisions: new Map<number, number>(),
      evidenceRoot: root,
      draft: (_kind: unknown, payload: Record<string, unknown>) => {
        draft.push(payload);
        return 1;
      },
    };
    expect(
      executeLeadTool(ctx, "propose_action", {
        operation: "knowledge_instructions",
        repo: "r1",
        instructions: "Use clear labels.",
      }),
    ).toMatchObject({ ok: true, body: { executed: false } });
    expect(draft[0]?.["repo"]).toBe(repo);
    expect(
      executeLeadTool(ctx, "propose_action", {
        operation: "knowledge_instructions",
        repo: "r1",
        instructions: "bad",
        password: "bad",
      }).ok,
    ).toBe(false);
    expect(
      executeLeadTool(ctx, "propose_action", {
        operation: "knowledge_instructions",
        repo: "r2",
        instructions: "bad",
      }).ok,
    ).toBe(false);
    expect(draft).toHaveLength(1);
  });
});

/**
 * The Start card (docs/plans/one-step-chat.md C2), against a real store and approve()'s own proofs: a person's yes files,
 * approves and marks one small task in one write, under exactly the fast start rules; every road around it refuses.
 */
describe("the Start card", () => {
  let root: string, repo: string, store: Store, who: VerifiedApprover, session: number, thread: number, dropSizer: () => void, token: string;
  const now = new Date("2026-11-09T12:00:00Z");
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "start-card-")));
    repo = join(root, "shop");
    mkdirSync(repo);
    store = openStore(join(root, "orders.db"));
    const account = addApprover(store, "operator", now);
    if (!account.ok) throw Error("account");
    token = account.token;
    for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", now);
    store.upsertProject(repo, "shop", now);
    register(store, { name: "worker", host: "fixture", capacity: 4, repos: [repo], now, newToken: () => "tok" });
    dropSizer = installFilingSizer(async () => ({ size: "small", risky: false, reason: "one word" })); sizingOn(store);
    const verified = verifyApproverStanding(store, "operator", store.accountOf("operator")!.generation, [repo]);
    if (!verified.ok) throw Error("identity");
    who = verified.who;
    session = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "start", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, now);
    thread = store.openLeadThread(who.name, who.ceilingDigest, now).thread.id;
  });
  afterEach(() => { dropSizer(); store.close(); rmSync(root, { recursive: true, force: true }); });

  function openTurn(): { id: number; generation: number } {
    const turn = store.openLeadTurn({ approver: who.name, session, thread, credentialKey: "start", reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, now);
    if (!turn.ok) throw Error(turn.reason);
    const started = store.startLeadTurn(turn.id, now);
    if (!started.ok) throw Error("start");
    return { id: turn.id, generation: started.generation };
  }
  function answer(turn: { id: number; generation: number }): void {
    store.finalizeLeadTurn(turn.id, turn.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Here it is.", activity: "" } }, now);
  }
  /** What the lead's turn loop does: prepare the preview in this turn, then draft the card from it. */
  async function drafted(title = "Fix the typo in the footer", options: { previewTurn?: "other" } = {}): Promise<{ id: number; preview: string }> {
    // "other": the preview was prepared in an earlier, finished turn of the same conversation.
    const earlier = options.previewTurn === "other" ? openTurn() : null;
    if (earlier !== null) answer(earlier);
    const other = earlier?.id ?? null;
    const turn = openTurn();
    const prepared = await prepareChatStart(store, { actor: who.name, repo, title, turn: other ?? turn.id }, now);
    if (!prepared.eligible) throw Error(prepared.reason);
    const action = prepareSharedAction(store, who, "task_start", { repo, preview: prepared.preview }, root, now, other ?? turn.id);
    const id = store.draftLeadProposal({ thread, turn: turn.id, kind: "action", payload: { ...action }, ceilingDigest: who.ceilingDigest }, now);
    answer(turn);
    return { id, preview: prepared.preview };
  }
  const tap = (id: number, via: "telegram" | "slack" | "discord" | "teams" | "cli" = "telegram") => confirmLeadProposal(store, who, id, now, { authority: "full", via, confirm: true, evidenceRoot: root });
  const tasks = () => Number(store.handle.prepare("SELECT COUNT(*) AS n FROM task").get()?.["n"]);
  const used = (preview: string) => store.handle.prepare("SELECT consumed_at FROM fast_preview WHERE id = ?").get(preview)?.["consumed_at"] ?? null;

  test("the card is Toolroll's words: the small-change rule, the lead's words labelled as the lead's, the whole terms", async () => {
    const { id } = await drafted();
    const action = readSharedAction(store.getLeadProposal(id)!.payload);
    if (!action.ok) throw Error("unreadable");
    expect(action.value.operation).toBe("task_start");
    expect(action.value.title).toBe("Start work in shop: Fix the typo in the footer");
    expect(action.value.terms[0]).toBe("Starts now as a small change. If it grows past 3 files or 150 changed lines, it waits for you to approve it again.");
    expect(action.value.terms[1]).toBe("Written by the lead from your request: “Fix the typo in the footer”");
    expect(action.value.terms.join("\n")).toContain("Goal:\nFix the typo in the footer");
    expect(action.value.terms.join("\n")).toContain("Agent permissions and limits");
    expect(Object.keys(action.value.state).sort()).toEqual(["digest", "preview", "shown", "taskId"]);
    expect(sharedActionNeedsReview(action.value)).toBe(true);
  });

  test("a tap files, approves and marks the task in one write", async () => {
    const { id, preview } = await drafted();
    const done = tap(id);
    expect(done).toMatchObject({ ok: true, said: "Started. It's building now." });
    if (!done.ok || done.taskId === null) throw Error("not started");
    expect(done.href).toBe(`/t/${done.taskId}`);
    const scope = store.getScope(done.taskId)!;
    expect(scope.approvalBasis).toBe("chat");
    expect(scope.approvedDigest).toBe(scope.digest);
    expect(store.handle.prepare("SELECT fast_start_at, fast_start_until FROM task_ref WHERE external_id = ?").get(done.taskId)).toMatchObject({ fast_start_at: now.toISOString() });
    expect(scopeApprovedForDispatch(store, store.lookupRef(done.taskId)!.id, now)).toBe(true);
    expect(used(preview)).toBe(now.toISOString());
    expect(store.getLeadProposal(id)!.state).toBe("confirmed");
  });

  test("a replayed tap does nothing: one task", async () => {
    const { id } = await drafted();
    expect(tap(id).ok).toBe(true);
    expect(tap(id)).toMatchObject({ ok: false, reason: "not-pending" });
    expect(tasks()).toBe(1);
  });

  test("a refused tap leaves no task and an unused preview: the person's chat approval off, or over their limit", async () => {
    const off = await drafted();
    expect(setChatApproval(store, { approver: who.name, scope: repo, enabled: false, via: "test" }, now).ok).toBe(true);
    expect(tap(off.id)).toMatchObject({ ok: false, said: "You turned off approving from chat for this project." });
    expect(tasks()).toBe(0);
    expect(used(off.preview)).toBeNull();
    expect(setChatApproval(store, { approver: who.name, scope: repo, enabled: true, limits: { fullAccess: true, capMicrousd: 1_000_000 }, via: "test" }, now).ok).toBe(true);
    const capped = await drafted();
    expect(tap(capped.id)).toMatchObject({ ok: false, said: "This is more than your chat approval setting allows." });
    expect(tasks()).toBe(0);
    expect(used(capped.preview)).toBeNull();
  });

  test("a card whose project default changed is stale, and nothing is filed", async () => {
    const { id } = await drafted();
    store.setPhaseConfig("installation", "build", "claude", "opus", "fixture", now);
    expect(tap(id)).toMatchObject({ ok: false, reason: "stale" });
    expect(tasks()).toBe(0);
  });

  test("a payload edited after drafting doesn't match its stamp", async () => {
    const { id } = await drafted();
    const other = await drafted("Fix the typo in the header");
    const payload = { ...store.getLeadProposal(id)!.payload } as Record<string, unknown>;
    payload["request"] = { repo, preview: (store.getLeadProposal(other.id)!.payload["request"] as Record<string, unknown>)["preview"] };
    store.handle.prepare("UPDATE lead_proposal SET payload_json = ? WHERE id = ?").run(JSON.stringify(payload), id);
    expect(tap(id)).toMatchObject({ ok: false, reason: "stale" });
    expect(tasks()).toBe(0);
  });

  test("another person's tap is refused", async () => {
    const { id } = await drafted();
    if (!addApprover(store, "sam", now, { name: "operator", token }).ok) throw Error("sam");
    const sam = verifyApproverStanding(store, "sam", store.accountOf("sam")!.generation, [repo]);
    if (!sam.ok) throw Error("identity");
    expect(confirmLeadProposal(store, sam.who, id, now, { authority: "full", via: "telegram", confirm: true, evidenceRoot: root })).toMatchObject({ ok: false, reason: "not-yours" });
    expect(tasks()).toBe(0);
  });

  test("a preview from another turn is refused", async () => {
    const { id } = await drafted("Fix the typo in the footer", { previewTurn: "other" });
    expect(tap(id)).toMatchObject({ ok: false, reason: "stale", said: "This expired. Ask again." });
    expect(tasks()).toBe(0);
  });

  test("`toolroll chat` refuses and names the terminal's own fast start; the card stays pending", async () => {
    const { id } = await drafted();
    expect(tap(id, "cli")).toMatchObject({ ok: false, reason: "not-confirmable", said: `Start it from the terminal with \`toolroll task new 'Fix the typo in the footer' --repo ${shellWordOrNull(repo) ?? "<project>"}\`.` });
    expect(store.getLeadProposal(id)!.state).toBe("pending");
    expect(tasks()).toBe(0);
  });

  test("the terminal words never carry a hostile title or project into the command: placeholders instead", () => {
    const words = (title: string, project = "/work/shop") => {
      store.handle.prepare("DELETE FROM fast_preview WHERE id = 'p-shell'").run();
      store.handle.prepare(`INSERT INTO fast_preview (id, actor, via, task_id, repo, title, permission, sizing_json, digest, created_at, expires_at, turn) VALUES ('p-shell', 'operator', 'chat', 't', ?, ?, NULL, '{}', 'd', ?, ?, 1)`)
        .run(project, title, now.toISOString(), now.toISOString());
      return startFromTerminalWords(store, { repo: project, state: { preview: "p-shell" } });
    };
    const hostile = ["$(touch x)", "a `whoami` b", "it's", 'say "hi"', "line one\nline two", "; rm -rf ~", "--repo /etc", "x".repeat(500)];
    for (const title of hostile) {
      const said = words(title);
      expect(said, title).toBe("Start it from the terminal with `toolroll task new \"<title>\" --repo '/work/shop'`.");
      expect(said.includes(title), title).toBe(false);
    }
    expect(words("Fix the login button label")).toBe("Start it from the terminal with `toolroll task new 'Fix the login button label' --repo '/work/shop'`.");
    expect(words("Fix the login button label", "/work/$(touch x)")).toBe("Start it from the terminal with `toolroll task new 'Fix the login button label' --repo <project>`.");
    expect(words("Fix the login button label", "/work/it's")).toContain("--repo <project>`");
    expect(shellWordOrNull("Ünïcode titel 2")).toBe("'Ünïcode titel 2'");
    for (const bad of ["", "-x", "a!b", "a*b", "a=b", "a%b", "a~b", "a{b}", "a[b]", "a<b>", "a|b", "a&b", "a\\b", "a\tb"]) expect(shellWordOrNull(bad), bad).toBeNull();
  });

  test("a tap without the challenge, or a web click without the review page, is refused", async () => {
    const { id } = await drafted();
    expect(confirmLeadProposal(store, who, id, now, { authority: "full", via: "telegram", evidenceRoot: root })).toMatchObject({ ok: false, reason: "needs-confirm" });
    expect(confirmLeadProposal(store, who, id, now, { authority: "full", via: "web", person: true, confirm: true, evidenceRoot: root })).toMatchObject({ ok: false, reason: "needs-confirm" });
    expect(tasks()).toBe(0);
  });

  test("the signed-in web chat starts it through the review page", async () => {
    const { id } = await drafted();
    const review = mintSharedActionReview(store, who, id, root, now);
    expect(confirmLeadProposal(store, who, id, now, { authority: "full", via: "web", person: true, confirm: true, evidenceRoot: root, actionReview: { nonce: review.nonce, password: "" } })).toMatchObject({ ok: true, said: "Started. It's building now." });
    expect(tasks()).toBe(1);
  });

  test("terms too long for the card open the review page", async () => {
    // Many project tools make the card's terms longer than a chat card shows whole.
    for (let one = 0; one < 140; one++) addToolTo(store, repo, validateToolSpec({ name: `tool-number-${one}`, transport: "stdio", command: "node", args: ["server.js"], url: null, secrets: [], bearer: null, about: "x" }), "test", "operator", now);
    const { id } = await drafted();
    const action = readSharedAction(store.getLeadProposal(id)!.payload);
    if (!action.ok) throw Error("unreadable");
    expect(action.value.terms.join("\n").length).toBeGreaterThan(3000);
    expect(tap(id)).toMatchObject({ ok: false, reason: "needs-confirm" });
    expect(tasks()).toBe(0);
  });

  test("a lead-actor call to the executor is refused", async () => {
    const { id } = await drafted();
    const asLead = withActor({ account: who.name, lead: true }, () => tap(id));
    expect(asLead).toMatchObject({ ok: false });
    expect(tasks()).toBe(0);
    expect(store.getLeadProposal(id)!.state).toBe("pending");
  });

  test("a dismissed card's preview can't be used", async () => {
    const { id, preview } = await drafted();
    expect(dismissLeadProposal(store, who, id, now)).toBe(true);
    expect(used(preview)).toBe(now.toISOString());
    expect(fastStartBuild(store, { preview, digest: "", actor: who.name, via: "chat", turn: store.getLeadProposal(id)!.turn, proof: { chat: { fullAccess: true, capMicrousd: null } }, approveNow: () => { throw Error("never"); } }, now)).toMatchObject({ ok: false, reason: "gone" });
    expect(tasks()).toBe(0);
  });

  describe("typedStart opens one gate, for one operation, on Telegram only", () => {
    /** A typed yes recorded for `proposal` (as ingress writes it). */
    function recorded(proposal: number, event = "m9000"): { provider: string; event: string } {
      const stamp = String(store.getLeadProposal(proposal)!.payload["stamp"] ?? "x");
      store.handle.prepare(`INSERT INTO chat_event (provider, id, installation, binding, kind, channel, member, ts, thread, payload, created) VALUES ('telegram', ?, 'bot', NULL, 'message', 'c', 'u', '1', '', '{}', ?)`).run(event, now.toISOString());
      store.handle.prepare(`INSERT INTO chat_typed_start (provider, event, proposal, card_message, stamp, how, created) VALUES ('telegram', ?, ?, '1', ?, 'next', ?)`).run(event, proposal, stamp, now.toISOString());
      return { provider: "telegram", event };
    }
    const typedTap = (id: number, typedStart: { provider: string; event: string }, via: "telegram" | "slack" | "discord" | "teams" | "web" | "cli" = "telegram") =>
      confirmLeadProposal(store, who, id, now, { authority: "full", via, evidenceRoot: root, typedStart, ...(via === "web" ? { person: true } : {}) });

    test("the door's own road: a recorded yes for this card, on Telegram, starts it, and never with confirm or a review", async () => {
      const { id } = await drafted();
      expect(typedTap(id, recorded(id))).toMatchObject({ ok: true, said: "Started. It's building now." });
      const proof = JSON.parse(String(store.handle.prepare("SELECT detail FROM action_ledger WHERE action = 'approval proved'").get()?.["detail"]));
      expect(proof.typed).toEqual({ provider: "telegram", event: "m9000" });
    });

    test("on any other chat, on web or the terminal, it refuses and the card stays pending", async () => {
      const { id } = await drafted();
      const typed = recorded(id);
      for (const via of ["slack", "discord", "teams", "web", "cli"] as const) expect(typedTap(id, typed, via), via).toMatchObject({ ok: false });
      expect(store.getLeadProposal(id)!.state).toBe("pending");
      expect(tasks()).toBe(0);
    });

    test("a yes recorded for another card, an unrecorded message, a settled record or another provider refuses", async () => {
      const { id } = await drafted();
      const other = await drafted("Fix the typo in the header");
      expect(typedTap(id, recorded(other.id))).toMatchObject({ ok: false, reason: "refused", said: "That yes didn't start anything. Tap Start work on the card." });
      expect(typedTap(id, { provider: "telegram", event: "m404" })).toMatchObject({ ok: false, reason: "refused" });
      const mine = recorded(id, "m9001");
      expect(typedTap(id, { provider: "slack", event: mine.event })).toMatchObject({ ok: false, reason: "refused" });
      store.handle.prepare("UPDATE chat_typed_start SET outcome = 'not-counted' WHERE event = 'm9001'").run();
      expect(typedTap(id, mine)).toMatchObject({ ok: false, reason: "refused" });
      expect(tasks()).toBe(0);
      expect(store.getLeadProposal(id)!.state).toBe("pending");
    });

    test("on any other operation, or any other kind of card, it refuses", async () => {
      // Another approval action, recorded as if it were a Start card's yes.
      const turn = openTurn();
      if (!fileTaskProposal(store, { id: "plain", title: "Plain work", repo, filedVia: "cli", planning: "skip" }, now).ok) throw Error("file");
      const action = prepareSharedAction(store, who, "task_cancel", { task: "plain" }, root, now, turn.id);
      const cancel = store.draftLeadProposal({ thread, turn: turn.id, kind: "action", payload: { ...action }, ceilingDigest: who.ceilingDigest }, now);
      const task = store.draftLeadProposal({ thread, turn: turn.id, kind: "task", payload: { repo, title: "x", goal: "x", acceptance: [{ id: "c1", statement: "x", evidence: ["manual-review"] }] }, ceilingDigest: who.ceilingDigest }, now);
      answer(turn);
      expect(typedTap(cancel, recorded(cancel, "m9100"))).toMatchObject({ ok: false, reason: "refused" });
      expect(typedTap(task, recorded(task, "m9101"))).toMatchObject({ ok: false, reason: "refused" });
      expect(store.getTask("plain")?.state).not.toBe("cancelled");
      expect(store.getLeadProposal(task)!.state).toBe("pending");
    });

    test("a lead-actor or remote call with a recorded yes is refused", async () => {
      const { id } = await drafted();
      const typed = recorded(id);
      expect(withActor({ account: who.name, lead: true }, () => typedTap(id, typed))).toMatchObject({ ok: false });
      expect(withRemote({ account: who.name, scope: "act", tokenName: "t", source: "api", secret: "s", allows: () => true, lens: null, noteTask: () => {}, files: {} }, () => typedTap(id, typed))).toMatchObject({ ok: false });
      expect(tasks()).toBe(0);
      expect(store.getLeadProposal(id)!.state).toBe("pending");
    });

    test("terms too long for the card: a typed yes can't stand in for the review page", async () => {
      for (let one = 0; one < 140; one++) addToolTo(store, repo, validateToolSpec({ name: `tool-number-${one}`, transport: "stdio", command: "node", args: ["server.js"], url: null, secrets: [], bearer: null, about: "x" }), "test", "operator", now);
      const { id } = await drafted();
      expect(typedTap(id, recorded(id))).toMatchObject({ ok: false, reason: "refused" });
      expect(tasks()).toBe(0);
    });
  });

  test("this computer's local owner starts it on web chat, on the password arm's basis", async () => {
    // Local mode on for this owner (the laptop install's own row; initLocalMode makes it only on a new laptop).
    store.handle.prepare("INSERT INTO local_mode (id, owner, generation, enabled, initialized_at, changed_at) VALUES (1, 'operator', 1, 1, ?, ?)").run(now.toISOString(), now.toISOString());
    const { id } = await drafted();
    const review = mintSharedActionReview(store, who, id, root, now);
    const owner = { account: "operator", localGeneration: Number(store.handle.prepare("SELECT generation FROM local_mode WHERE id = 1").get()?.["generation"]), accountGeneration: who.generation, transport: "browser" as const, act: "read" as const, sessionHash: null, request: null };
    const done = asLocalOwner(owner, () => confirmLeadProposal(store, who, id, now, { authority: "local-owner", via: "web", person: true, confirm: true, evidenceRoot: root, actionReview: { nonce: review.nonce, password: "" } }));
    expect(done).toMatchObject({ ok: true });
    if (!done.ok || done.taskId === null) throw Error("not started");
    expect(store.getScope(done.taskId)!.approvalBasis).toBe("password");
    expect(store.handle.prepare("SELECT outcome FROM action_ledger WHERE task_id = ? AND action = 'approval proved'").get(done.taskId)?.["outcome"]).toBe("local-owner");
  });
});
