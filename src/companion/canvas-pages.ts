import { personalPages } from "../personal-pages.js";
import { personalHistoryReader } from "../personal-history.js";
import { replyPageIds, replyPages, undoReplyPage } from "../lead-pages.js";
import { ActLimits, deviceActors, deviceReceipts, idempotencyKeyOf, onlyKeys, refuse, sha256, stringOf, TASK_ID } from "../engine-service.js";
import { libraryIdentity } from "../library/access.js";
import { projectRowKnown } from "../store.js";
import { citationRequest, readCitations } from "../page-citations.js";
import { historyReader, historyRequest, pageFolderId } from "../page-history.js";
import * as pages from "../pages.js";
import type { PageBase, PageProject } from "../contracts/canvas-page.js";
import type { ServerRuntime } from "../server/runtime.js";
import type { PairedDevicePrincipal as Phone } from "./daemon.js";
import { settleDeviceIdempotency } from "./store.js";
import { phoneProjects } from "./projects.js";
import { WORK_LIMITS } from "./work.js";

type Runtime = Pick<ServerRuntime, "store" | "visible" | "managedRepos" | "familyOf" | "clock"> & Partial<Pick<ServerRuntime, "admissionList" | "runVisible" | "evidenceRoot">>;
const missing = (): never => refuse("not_found", "This page was moved or deleted.");
const stale = (): never => refuse("stale", "This page changed. Check it and apply again.");

function read(repo: string, slug: string) {
  const result = pages.readPage(repo, slug);
  if (result.ok) return result.page;
  if (result.status === 404) return missing();
  return refuse("unavailable", "Couldn’t read this page.");
}

export function createPageHandler(runtime: Runtime, pageBase: typeof pages.pageBase = pages.pageBase, mutated?: () => void,
  canvasRepo?: (phone: Phone, id: unknown) => string) {
  const { store, clock } = runtime;
  const history = historyReader();
  const privateHistory = personalHistoryReader();
  const gate = deviceActors(runtime, { sameWorkspace: true });
  const writes = new ActLimits(WORK_LIMITS);
  const receipts = deviceReceipts(store, clock, gate.admit, {
    conflict: "This choice was already saved with different details.",
    unknown: "Check this page before applying again.",
    full: "This iPhone has reached its saved action limit. Pair it again from Settings on your Mac.",
  }, () => {});

  return async (phone: Phone, method: string, params: Record<string, unknown>, signal?: AbortSignal) => {
    gate.admit(phone);
    const person = phone.accountName;
    // A personal Page is never a project, attachment, source of live data or
    // executable app. Resolve its owner from the paired session on every read.
    const personal = () => {
      gate.admit(phone);
      if (!store.isInstanceOperator(person) || !gate.approver(phone, "Sign in again.").allProjects) return null;
      return personalPages(store, person);
    };
    const visible = () => store.listProjects().filter(p => gate.canSee(phone, p.path));
    const canEdit = () => !store.isDemo() && store.accountOf(person)?.role === "approver";
    const rights = (repo: string) => canEdit() && libraryIdentity(repo) ? { canEdit: true, draftScope: pages.pageDraftScope(store, person) } : { canEdit: false };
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
      if (params["canvas"] !== undefined && canvasRepo) {
        onlyKeys(params, ["canvas"]);
        return { repo: canvasRepo(phone, params["canvas"]), filter: {} };
      }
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
      if (params["recent"] === true) {
        onlyKeys(params, ["recent"]);
        // Materialize a bounded set before any project or file checks. A live SQLite
        // iterator here would hold a read lock throughout the directory scan.
        const access = store.accountOf(person)?.projects;
        if (access === undefined) return missing();
        const limit = pages.MAX_RECENT_PROJECTS;
        const rows = store.handle.prepare(`SELECT path, name FROM project
          ${access === null ? "" : "WHERE path IN (SELECT value FROM json_each(?))"}
          ORDER BY last_opened_at DESC LIMIT ?`).all(...(access === null ? [] : [JSON.stringify(access)]), limit + 1);
        const allowed = rows.slice(0, limit).map(row => ({ path: String(row["path"]), name: String(row["name"]) }))
          .filter(p => gate.canSee(phone, p.path));
        const chats = new Map(phoneProjects(runtime, phone, new Set(allowed.map(p => p.path))).map(p => [p.repo, p]));
        const draftScope = canEdit() ? pages.pageDraftScope(store, person) : undefined;
        // Same project bound as task.projects. Keep the two identifiers distinct even for duplicate names.
        const sources = allowed.flatMap(({ path, name }) => {
          const id = pages.pageProjectId(path);
          if (!id) return [];
          const chat = chats.get(path);
          return [{ path, id, name: (chat?.name ?? name).slice(0, 200), chat: chat?.id,
            draftScope: draftScope && libraryIdentity(path) === id ? draftScope : undefined }];
        });
        const own = personal();
        const listing = pages.recentPages(own ? [own, ...sources] : sources);
        gate.admit(phone);
        const projects = sources.map(({ path, ...project }) => {
          if (!gate.canSee(phone, path) || !projectRowKnown(store, path) || pages.pageProjectId(path) !== project.id) return missing();
          return project;
        });
        if (own && listing.pages.some(page => page.project === own.id)) {
          if (personal()?.path !== own.path) return missing();
          projects.unshift({ id: own.id, name: own.name, chat: undefined, draftScope: undefined });
        }
        return { projects, pages: listing.pages, truncated: listing.truncated || rows.length > limit || projects.length !== allowed.length };
      }
      if (params["replies"] !== undefined) {
        onlyKeys(params, ["replies"]);
        const ids = replyPageIds(params["replies"]);
        if (!ids) return refuse("invalid_params", "Check the page references.");
        const projects = () => gate.approver(phone, "Sign in again.").repos.filter(repo => gate.canSee(phone, repo));
        const before = projects();
        const cards = replyPages(store, person, before, ids, canEdit() ? clock() : undefined);
        gate.admit(phone);
        if (JSON.stringify(before) !== JSON.stringify(projects())) return missing();
        return { cards, canEdit: canEdit() };
      }
      const { repo, filter } = attachment();
      const record = visible().find(p => p.path === repo);
      const id = record && pages.pageProjectId(repo);
      if (!id || !record) return missing();
      const listing = pages.listPages(repo, filter);
      gate.admit(phone);
      if (!gate.canSee(phone, repo) || attachment().repo !== repo || pages.pageProjectId(repo) !== id) return missing();
      return { ...listing, ok: true, genres: true, project: { id, name: record.name }, ...rights(repo) };
    }

    // Keep the existing paired Page mutation, including its durable receipts and rate limit.
    const write = method === "canvas.page.choose", operation = params["operation"];
    const creating = operation === "create", editing = creating || operation === "update";
    const keys = ["project", "slug", "idempotencyKey"];
    const live = !write && params["blocks"] !== undefined ? pages.pageBlocksRequest(params, params.slug) : null;
    if (params["blocks"] !== undefined && !live) return refuse("invalid_params", "Check the page blocks request.");
    const app = pages.pageAppDigest(params);
    if (params["app"] !== undefined && (write || live || !app)) return refuse("invalid_params", "Check the app request.");
    const citing = !write && !live && params["evidence"] !== undefined;
    const browsing = !write && !live && (citing || params["history"] !== undefined || params["digest"] !== undefined);
    const selection = app ? "app" : live ? "blocks" : citing ? "evidence" : "history";
    onlyKeys(params, live || browsing ? ["project", "slug", "digest", selection] : !write ? ["project", "slug", "base"] : operation === "undo"
      ? [...keys, "operation", "reply", "undo"] : editing
      ? [...keys, "operation", "title", "body", "draftScope", ...(creating ? ["genre"] : ["expectedDigest"])]
      : [...keys, "option", "expectedDigest"]);
    const id = stringOf(params, "project", true)!, slug = stringOf(params, "slug", true)!;
    if (pages.pageSlugProblem(slug) || (params["base"] !== undefined && params["base"] !== "head")) {
      return refuse("invalid_params", "Check the page address.");
    }
    if (!/^[a-f0-9]{64}$/.test(id)) return missing();
    const own = !write && !app && !live && !citing ? personal() : null;
    if (own && id === own.id) {
      if (params["base"] !== undefined) return missing();
      const project = { id, name: own.name };
      const page = read(own.path, slug);
      if (page.frontmatter.genre === "app") return missing();
      if (browsing) {
        if (!historyRequest(params)) return refuse("invalid_params", "Check the page history request.");
        const reader = JSON.stringify([person, phone.deviceId, phone.workspaceId, phone.recoveryGeneration]);
        const result = privateHistory(own.path, slug, params, reader);
        if (personal()?.path !== own.path) return missing();
        return result;
      }
      if (personal()?.path !== own.path || !pages.pageFileStands(own.path, slug, page.digest)) return missing();
      return { ok: true, project, canEdit: false, page, options: [], returns: [], links: [], backlinks: [] };
    }
    const identity = write ? libraryIdentity : pages.pageProjectId;
    const record = visible().find(p => identity(p.path) === id);
    if (!record) return missing();
    const repo = record.path, project: PageProject = { id, name: record.name };
    const check = () => {
      gate.admit(phone);
      if (live || browsing || params["base"] === "head") {
        const admitted = runtime.admissionList ? runtime.admissionList() : runtime.managedRepos();
        if (admitted !== null && !admitted.includes(repo)) return missing();
      }
      if (!gate.canSee(phone, repo) || !projectRowKnown(store, repo) || identity(repo) !== id) return missing();
      if (write) {
        gate.approver(phone, "Only approvers can change pages.");
        if (editing && params["draftScope"] !== pages.pageDraftScope(store, person)) return missing();
        if (store.isDemo()) refuse("refused", "Pages can’t be changed in the demo.");
      }
    };
    check();
    const detail = (page: pages.PageRecord) => {
      const returns = pages.pageReturns(store, repo, page, person, false).map(link => {
        if (!link.visible || attachedRepo(link.kind, link.id) === repo) return link;
        return { ...link, visible: false, title: null };
      });
      const canvasProject = ["user-journey", "design", "spec"].includes(page.frontmatter.genre)
        ? phoneProjects(runtime, phone, new Set([repo]))[0]?.id : undefined;
      return { ok: true, project, ...(page.frontmatter.genre === "app" ? { canEdit: false } : rights(repo)), ...(canvasProject && { canvasProject }), page, options: pages.pageOptions(page.body, page.frontmatter.genre), returns };
    };

    if (!write) {
      if (app) {
        return () => {
          check();
          const result = pages.readPageApp(repo, slug, app);
          check();
          return result ?? missing();
        };
      }
      if (live) {
        const folder = pageFolderId(repo);
        if (!folder) return missing();
        const { refreshPageBlocks } = await import("../page-blocks.js");
        return await refreshPageBlocks(store, repo, live, clock(), check, folder, runtime.evidenceRoot, person, signal) ?? missing();
      }
      if (citing) {
        if (!citationRequest(params)) return refuse("invalid_params", "Check the page request.");
        const reader = JSON.stringify([person, phone.deviceId, phone.workspaceId, phone.recoveryGeneration]);
        // Resolve after the outer device guard has finished waiting, immediately before framing.
        const request = { evidence: params.evidence, digest: params.digest };
        return () => readCitations(runtime, repo, slug, id, reader, request, check) ?? missing();
      }
      if (browsing) {
        if (!historyRequest(params)) return refuse("invalid_params", "Check the page history request.");
        const result = await history(repo, slug, id, JSON.stringify([person, phone.deviceId, phone.workspaceId, phone.recoveryGeneration]), params, check);
        check();
        if (!result || !pages.pageFileStands(repo, slug, params.digest)) return missing();
        return result;
      }
      let base: PageBase | undefined;
      if (params["base"] === "head") {
        const digest = read(repo, slug).digest;
        const current = () => {
          check();
          if (!pages.pageFileStands(repo, slug, digest)) return missing();
        };
        current();
        base = await pageBase(repo, slug, current);
        current();
      }
      const access = { person, repos: visible().map(p => p.path), includeUnscoped: false, canEdit: false };
      const view = pages.pageView(store, repo, project, slug, access, clock());
      if (!view.ok) return view.status === 404 ? missing() : refuse("unavailable", "Couldn’t read this page.");
      check();
      return { ...detail(view.page), links: view.links, ...(view.truncated ? { truncated: true } : {}), backlinks: view.backlinks, ...(base ? { base } : {}) };
    }

    const genre = params["genre"];
    if (genre !== undefined && (!pages.isPageGenre(genre) || genre === "app")) return refuse("invalid_params", "Choose a page type.");
    const key = idempotencyKeyOf(params);
    if (operation === "undo") {
      const projects = () => {
        check();
        return gate.approver(phone, "Only approvers can change pages.").repos.filter(path => gate.canSee(phone, path));
      };
      if (writes.take(phone.deviceId, person, clock().getTime()) !== "ok") return refuse("rate_limited", "Wait before undoing another edit.");
      const hash = sha256(JSON.stringify([id, slug, operation, params.reply, params.undo]));
      const prior = receipts.replay(phone, key, method, hash);
      if (!prior) receipts.claim(phone, key, method, hash, () => ({ pending: true }));
      const result = undoReplyPage(store, person, projects, id, slug, params.reply, params.undo, clock());
      if (!result.ok) return refuse(result.error === "stale" ? "stale" : "unavailable", result.message);
      if (!prior || prior["pending"]) settleDeviceIdempotency(store.handle, phone.deviceId, key, "completed",
        JSON.stringify({ kind: "ok", value: result }), clock());
      mutated?.();
      check();
      return result;
    }
    const expectedDigest = creating ? null : stringOf(params, "expectedDigest", true)!;
    if (!creating && !/^[a-f0-9]{64}$/.test(expectedDigest!)) return refuse("invalid_params", "Reopen the page before saving.");
    const option = editing ? null : stringOf(params, "option", true)!;
    const change = editing ? { title: stringOf(params, "title", true)!, body: stringOf(params, "body", true)!,
      rationale: creating ? "Created in Canvas." : "Edited in Canvas." }
      : { chosenOption: option, status: "decided", rationale: "Chose option " + option + " in Canvas." };
    const hash = sha256(JSON.stringify(editing ? [id, slug, operation, change.title, change.body, expectedDigest, ...(genre === undefined ? [] : [genre])]
      : [id, slug, option, expectedDigest]));
    const prior = receipts.replay(phone, key, method, hash);
    if (prior?.["pending"]) return refuse("outcome_unknown", "Check this page before saving again.");
    if (prior || !creating) {
      const page = read(repo, slug);
      if (prior) return prior["digest"] === page.digest ? detail(page) : stale();
      if (expectedDigest !== page.digest) return stale();
      if (page.frontmatter.genre === "app") return refuse("refused", "Ask the Lead to update this app.");
      if (!editing && !pages.pageOptions(page.body, page.frontmatter.genre).some(one => one.key === option)) return refuse("unknown_option", "Choose an option on this page.");
    }
    const limit = writes.take(phone.deviceId, person, clock().getTime());
    if (limit !== "ok") refuse("rate_limited", "Wait before applying another choice.");
    // Reserve the tap before the external write. A crash leaves an uncertain receipt, never a second edit.
    const intent = receipts.claim(phone, key, method, hash, () => {
      gate.approver(phone, "Only approvers can change pages.");
      if (store.isDemo() || !gate.canSee(phone, repo)) return missing();
      return { pending: true };
    });
    if (intent["replayed"]) return refuse("outcome_unknown", "Check this page before applying again.");
    check();
    const now = clock();
    const input = { actor: person, now, textOnly: true, decision: { store, repo, project: id }, allowed: () => { check(); return true; }, ...change, ...(genre === undefined ? {} : { genre }) };
    const saved = expectedDigest === null ? pages.createPage(repo, slug, input)
      : pages.updatePage(repo, slug, { ...input, expectedDigest });
    if (!saved.ok) {
      if (saved.error === "stale" || saved.error === "exists") return stale();
      if (saved.status === 404) return missing();
      return refuse("unavailable", "Couldn’t save this page.");
    }
    settleDeviceIdempotency(store.handle, phone.deviceId, key, "completed",
      JSON.stringify({ kind: "ok", value: { digest: saved.page.digest } }), now);
    mutated?.();
    check();
    return detail(saved.page);
  };
}
