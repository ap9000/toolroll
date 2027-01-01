import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openStore } from "./store.js";
import { flowFromSteps } from "./flows.js";
import { addFlowTriggerTo, githubItem, readTriggerSettings, receiveFlowHook, runFlowTriggers, triggerConfigOf, type TriggerConfig } from "./flow-triggers.js";

const repo = "acme/shop", now = new Date("2026-12-20T09:00:00Z"), later = "2026-12-20T10:00:00Z";
const user = { login: "alex" }, secret = "ghp_" + "ab73z5".repeat(6);
const pr = { number: 12, title: "Repair checkout", user, author_association: "MEMBER", head: { sha: "abc" }, updated_at: later };
const comment = { id: 90, body: "Check tax", user, author_association: "COLLABORATOR", created_at: later, pull_request_url: "https://api.github.com/repos/acme/shop/pulls/12" };
const run = { id: 1, name: "CI", conclusion: "failure", actor: user, head_repository: { full_name: repo }, updated_at: later };
const alert = { number: 2, security_advisory: { summary: "Update dependency" }, created_at: later };
const status = { id: 3, state: "success", environment: "Production", creator: user, created_at: later };
const graph = (row: unknown) => ({ data: { repository: { items: { nodes: [row] } } } });
const node = { ...pr, headRefOid: "abc", labels: { nodes: [] } };
const events = [
  ["review_requested", "pull_request", "review_requested", { pull_request: pr, requested_reviewer: user }, graph({ ...node, reviewRequests: { nodes: [{ requestedReviewer: user }] } })],
  ["review_comment", "pull_request_review_comment", "created", { pull_request: pr, comment }, [comment]],
  ["pr_conflicted", "pull_request", "synchronize", { pull_request: { ...pr, mergeable: false, state: "open" } }, graph({ ...node, mergeable: "CONFLICTING" })],
  ["ci_failed", "workflow_run", "completed", { workflow_run: run }, { workflow_runs: [run] }],
  ["pr_merged", "pull_request", "closed", { pull_request: { ...pr, merged: true } }, graph({ ...node, merged: true, merged_at: later })],
  ["security_alert", "dependabot_alert", "created", { alert }, [alert]],
  ["deploy_finished", "deployment_status", "created", { deployment_status: status }, graph({ latestStatus: status })],
] as const;

test.each(events)("GitHub %s accepts only matching events and deduplicates signed deliveries and polls", async (watch, event, action, fields, polled) => {
  const dir = mkdtempSync(join(tmpdir(), "github-events-")), store = openStore(":memory:");
  try {
    const flow = store.createFlow({ repo: "/shop", name: "Intake", definitionJson: JSON.stringify(flowFromSteps([{ title: "Inbox", kind: "inbox" }], null)), by: "alex" }, now);
    const create = (delivery: string) => {
      const made = addFlowTriggerTo(store, store.getFlow(flow)!, { kind: "github", repo, watch, delivery }, "alex", now, dir, { ingress: "proved" });
      if (!made.ok) throw Error(made.message);
      expect(triggerConfigOf(store.getFlowTrigger(made.id)!)).toMatchObject({ watch, delivery, from: "team" });
      return made.reveal;
    };
    const hook = create("webhook")!;
    const send = (patch: Record<string, unknown>) => {
      const body = Buffer.from(JSON.stringify({ repository: { full_name: repo }, action, ...fields, ...patch }));
      const signature = "sha256=" + createHmac("sha256", hook.secret!).update(body).digest("hex");
      return receiveFlowHook(store, hook.path.split("/").at(-1)!, { headers: { "x-github-event": [event], "x-hub-signature-256": [signature] }, body }, dir, now);
    };
    send({ action: "ignored" });
    send({ repository: { full_name: "other/shop" } });
    send({ extra: secret });
    if ("pull_request" in fields) send(watch === "review_comment" ? { comment: { ...comment, author_association: "NONE" } }
      : { pull_request: { ...fields.pull_request, author_association: "CONTRIBUTOR" } });
    if (watch === "pr_merged") send({ pull_request: { ...pr, merged: false } });
    if (watch === "ci_failed") send({ workflow_run: { ...run, head_repository: { full_name: "fork/shop" } } });
    if (watch === "deploy_finished") send({ deployment_status: { ...status, state: "pending" } });
    expect(store.flowCards(flow, true)).toHaveLength(0);
    expect(send({}).said).toBe("Added 1 card.");
    send({});
    expect(store.flowCards(flow, true)).toHaveLength(1);
    create("poll");
    const poll = (at: Date) => runFlowTriggers(store, "/shop", at, { dir, fetch, gh: async () =>
      ({ code: 0, stdout: JSON.stringify(polled), stderr: "", timedOut: false, notFound: false }) });
    expect(await poll(new Date(later))).toMatchObject({ added: 1, problems: [] });
    expect(await poll(new Date("2026-12-20T11:00:00Z"))).toMatchObject({ added: 0, problems: [] });
    expect(store.flowCards(flow, true)).toHaveLength(2);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("GitHub login and text filters only narrow the admitted author set", () => {
  const base = { kind: "github", repo, watch: "pulls", from: "team", label: null, branch: null, delivery: "poll", zone: null } as const;
  const item = { ...pr, body: "On mobile" };
  type Filters = Pick<Extract<TriggerConfig, { kind: "github" }>, "from" | "exceptFrom" | "textContains" | "subject">;
  const cases: [Partial<Filters>, boolean][] = [
    [{ from: ["@Alex"] }, true], [{ from: "sam" }, false], [{ exceptFrom: "alex" }, false],
    [{ exceptFrom: ["SAM"] }, true], [{ textContains: "MOBILE" }, true], [{ textContains: "web" }, false],
    [{ subject: "mobile" }, false], [{ subject: "CHECKOUT" }, true],
    [{ from: ["alex"], exceptFrom: "alex", subject: "checkout" }, false],
  ];
  for (const [filter, matches] of cases) {
    expect(readTriggerSettings({ ...base, ...filter }).ok).toBe(true);
    expect(githubItem({ ...base, ...filter }, item, "pull") !== null).toBe(matches);
  }
  expect(githubItem({ ...base, from: ["alex"] }, { ...item, author_association: "NONE" }, "pull")).toHaveProperty("skip");
  for (const filter of [{ from: [] }, { exceptFrom: ["*"] }, { subject: secret }, { textContains: " " }])
    expect(readTriggerSettings({ ...base, ...filter }).ok).toBe(false);
});
