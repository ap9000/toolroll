import { ActLimits, deviceActors, deviceReceipts, idempotencyKeyOf, onlyKeys, refuse, sha256, stringOf, TASK_ID } from "../engine-service.js";
import { libraryIdentity } from "../library/access.js";
import * as pages from "../pages.js";
import type { PageBase, PageProject } from "../contracts/canvas-page.js";
import type { ServerRuntime } from "../server/runtime.js";
import type { PairedDevicePrincipal as Phone } from "./daemon.js";
import { settleDeviceIdempotency } from "./store.js";
import { WORK_LIMITS } from "./work.js";

type Runtime = Pick<ServerRuntime, "store" | "visible" | "managedRepos" | "familyOf" | "clock">;
const missing = (): never => refuse("not_found", "This page was moved or deleted.");
const stale = (): never => refuse("stale", "This page changed. Check it and apply again.");

function read(repo: string, slug: string) {
  const result = pages.readPage(repo, slug);
  if (result.ok) return result.page;
  if (result.status === 404) return missing();
  return refuse("unavailable", "Couldn’t read this page.");
}

export function createPageHandler(runtime: Runtime, pageBase: typeof pages.pageBase = pages.pageBase, mutated?: () => void) {
  const { store, clock } = runtime;
  const gate = deviceActors(runtime, { sameWorkspace: true });
  const writes = new ActLimits(WORK_LIMITS);
  const receipts = deviceReceipts(store, clock, gate.admit, {
    conflict: "This choice was already saved with different details.",
    unknown: "Check this page before applying again.",
    full: "This iPhone has reached its saved action limit. Pair it again from Settings on your Mac.",
  }, () => {});

  return async (phone: Phone, method: string, params: Record<string, unknown>) => {
    gate.admit(phone);
    const person = phone.accountName;
    const visible = () => store.listProjects().filter(p => gate.canSee(phone, p.path));
    const canEdit = () => !store.isDemo() && store.accountOf(person)?.role === "approver";
    function attachedRepo(kind: "thread" | "task", id: string) {
      if (kind === "thread") {
        const row = store.handle.prepare("SELECT repo FROM direct_chat_thread WHERE id=? AND owner=? AND archived_at IS NULL").get(id, person);
        const repo = row?.["repo"];
        return typeof repo === "string" && runtime.managedRepos().includes(repo) ? repo : null;
      }
      const family = runtime.familyOf(id);
      return family && family.problem === null && family.root.repo === family.current.repo ? family.current.repo : null;
    }
    function attachment() {
      onlyKeys(params, ["thread", "task"]);
      const threadId = stringOf(params, "thread", false), taskId = stringOf(params, "task", false);
      if (Object.keys(params).length !== 1) return refuse("invalid_params", "Name one thread or task.");
      if (threadId && /^[a-f0-9]{32}$/.test(threadId)) {
        return { repo: attachedRepo("thread", threadId) ?? missing(), filter: { threadId } };
      }
      if (taskId && TASK_ID.test(taskId)) {
        return { repo: attachedRepo("task", taskId) ?? missing(), filter: { taskId } };
      }
      return refuse("invalid_params", "Name one thread or task.");
    }

    if (method === "canvas.pages.list") {
      const { repo, filter } = attachment();
      const record = visible().find(p => p.path === repo);
      const id = record && libraryIdentity(repo);
      if (!id || !record) return missing();
      const listing = pages.listPages(repo, filter);
      gate.admit(phone);
      if (!gate.canSee(phone, repo) || attachment().repo !== repo || libraryIdentity(repo) !== id) return missing();
      return { ...listing, ok: true, project: { id, name: record.name }, canEdit: canEdit() };
    }

    const choose = method === "canvas.page.choose";
    onlyKeys(params, choose ? ["project", "slug", "option", "expectedDigest", "idempotencyKey"] : ["project", "slug", "base"]);
    const id = stringOf(params, "project", true)!, slug = stringOf(params, "slug", true)!;
    if (pages.pageSlugProblem(slug) || (params["base"] !== undefined && params["base"] !== "head")) {
      return refuse("invalid_params", "Check the page address.");
    }
    if (!/^[a-f0-9]{64}$/.test(id)) return missing();
    const record = visible().find(p => libraryIdentity(p.path) === id);
    if (!record) return missing();
    const repo = record.path, project: PageProject = { id, name: record.name };
    const check = () => {
      gate.admit(phone);
      if (!gate.canSee(phone, repo) || !store.listProjects().some(p => p.path === repo) || libraryIdentity(repo) !== id) return missing();
      if (choose) {
        gate.approver(phone, "Only approvers can choose an option.");
        if (store.isDemo()) refuse("refused", "Pages can’t be changed in the demo.");
      }
    };
    check();
    const detail = (page: pages.PageRecord) => {
      const returns = pages.pageReturns(store, repo, page, person, false).map(link => {
        if (!link.visible || attachedRepo(link.kind, link.id) === repo) return link;
        return { ...link, visible: false, title: null };
      });
      return { ok: true, project, canEdit: canEdit(), page, options: pages.pageOptions(page.body), returns };
    };

    if (!choose) {
      let base: PageBase | undefined;
      if (params["base"] === "head") {
        read(repo, slug);
        check();
        base = await pageBase(repo, slug);
        check();
      }
      const access = { person, repos: visible().map(p => p.path), includeUnscoped: false, canEdit: false };
      const view = pages.pageView(store, repo, project, slug, access, clock());
      if (!view.ok) return view.status === 404 ? missing() : refuse("unavailable", "Couldn’t read this page.");
      check();
      return { ...detail(view.page), links: view.links, backlinks: view.backlinks, ...(base ? { base } : {}) };
    }

    const key = idempotencyKeyOf(params);
    const option = stringOf(params, "option", true)!, expectedDigest = stringOf(params, "expectedDigest", true)!;
    if (!/^[a-f0-9]{64}$/.test(expectedDigest)) return refuse("invalid_params", "Reopen the page before choosing.");
    const hash = sha256(JSON.stringify([id, slug, option, expectedDigest]));
    const prior = receipts.replay(phone, key, method, hash);
    const page = read(repo, slug);
    if (prior) {
      if (prior["pending"]) return refuse("outcome_unknown", "Check this page before applying again.");
      if (prior["digest"] !== page.digest) return stale();
      return detail(page);
    }
    if (expectedDigest !== page.digest) return stale();
    if (!pages.pageOptions(page.body).some(one => one.key === option)) return refuse("unknown_option", "Choose an option on this page.");
    const limit = writes.take(phone.deviceId, person, clock().getTime());
    if (limit !== "ok") refuse("rate_limited", "Wait before applying another choice.");
    // Reserve the tap before the external write. A crash leaves an uncertain receipt, never a second edit.
    const intent = receipts.claim(phone, key, method, hash, () => {
      gate.approver(phone, "Only approvers can choose an option.");
      if (store.isDemo() || !gate.canSee(phone, repo)) return missing();
      return { pending: true };
    });
    if (intent["replayed"]) return refuse("outcome_unknown", "Check this page before applying again.");
    check();
    const now = clock();
    const saved = pages.updatePage(repo, slug, { actor: person, now, chosenOption: option, status: "decided",
      expectedDigest, rationale: "Chose option " + option + " in Canvas." });
    if (!saved.ok) {
      if (saved.error === "stale") return stale();
      if (saved.status === 404) return missing();
      return refuse("unavailable", "Couldn’t save the choice.");
    }
    settleDeviceIdempotency(store.handle, phone.deviceId, key, "completed",
      JSON.stringify({ kind: "ok", value: { digest: saved.page.digest } }), now);
    mutated?.();
    check();
    return detail(saved.page);
  };
}
