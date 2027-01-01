/**
 * The phone's Canvas reads (companion/canvas.ts) against a real console (createDecisionServer) and over the daemon's
 * wire: the account sees only its own projects (hidden and missing answer alike), standing is proved before and after,
 * the routes exist only with the handlers (and device.hello says `canvas.v1` only then), every answer fits the framing's
 * unary limit, a full capture read in pieces over the wire joins back to its digest, project ids are keyed with this
 * Mac's own key, and the work a phone can cause stays bounded however it asks and cancels.
 */
import { citationRun } from "../../test/page-evidence.mjs";
import { storeEvidence } from "../evidence.js";
import { sealVerificationReceipt } from "../verification-evidence.js";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { gitIn } from "../../test/warm-pool.js";
import { PAGE_APP_CSP, PAGE_APP_FALLBACK } from "../contracts/canvas-page.js";
import { personalPages } from "../personal-pages.js";
import { savePersonalVersion } from "../personal-history.js";
import { createPage, updatePage, pageProjectId, readPage } from "../pages.js";
import { leadClaim } from "../lead-voice.js";
import { attachReadExecutor, ReadExecutor } from "../read-executor.js";
import { libraryIdentity } from "../library/access.js";
import { addApprover } from "../scope.js";
import { createDecisionServer, phoneReadsOf } from "../serve.js";
import { openStore, type Store } from "../store.js";
import { CANVAS_CHUNK_BYTES, canvasProjectId, CanvasReadError, imageMime, resetCanvasCachesForTest, ThumbnailPool } from "../canvas-reads.js";
import { CanvasFreshness, stopCanvasStateWorker } from "../canvas-freshness.js";
import { CANVAS_FEATURE, CANVAS_WRITE_FEATURE, CompanionDaemonEngine, PAIRED_DEVICE_CANVAS_ROUTES, type CompanionReadHandlers, type PairedDevicePrincipal } from "./daemon.js";
import { canvasIdKey, CanvasLimiter, createCompanionCanvas } from "./canvas.js";
import { FrameType, MAX_LOGICAL_UNARY_RESPONSE_BYTES } from "./framing.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, pruneDeviceIdempotency, revokePairedDeviceRecord, savePendingDevice } from "./store.js";
import { EngineWire, PairingPhone, PhoneSession, type PairedPhone } from "../../test/companion-phone.js";
import { approveServer, approveStatic } from "../../test/canvas-capture-fixture.js";
import { canvasWorld, dropCanvasWorld, inboxCaptureKey, png, writePin, type CanvasWorld } from "../../test/canvas-fixture.js";

const T0 = new Date("2026-11-28T10:00:00.000Z");
let store: Store, server: Server, evidenceRoot: string, mine: CanvasWorld, hidden: CanvasWorld, reads: CompanionReadHandlers, principal: PairedDevicePrincipal;
const engines: CompanionDaemonEngine[] = [];

const idOf = (repo: string): string => canvasProjectId(repo, canvasIdKey(store));

async function refusal(work: () => unknown): Promise<{ code: string; message: string }> {
  try { await work(); } catch (error) { return { code: String((error as { code?: unknown }).code), message: (error as Error).message }; }
  throw new Error("expected a refusal");
}

beforeEach(() => {
  resetCanvasCachesForTest();
  evidenceRoot = mkdtempSync(join(tmpdir(), "so-canvas-ev-"));
  store = openStore(join(evidenceRoot, "canvas.db"));
  loadOrCreateCompanionHostKeys(store.handle);
  mine = canvasWorld();
  hidden = canvasWorld();
  // Both worlds' captures live in one home, as on a real Mac.
  execFileSync("cp", ["-R", join(hidden.home, ".cache", "toolroll", "canvas", "."), join(mine.home, ".cache", "toolroll", "canvas")]);
  vi.stubEnv("HOME", mine.home);
  for (const one of [mine.repo, hidden.repo]) execFileSync("git", ["init", "-q", one]);
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("bootstrap failed");
  const bea = addApprover(store, "bea", T0, { name: "alex", token: alex.token });
  if (!bea.ok) throw new Error("bea");
  server = createDecisionServer({ store, evidenceRoot, repos: [mine.repo, hidden.repo], clock: () => new Date() });
  reads = phoneReadsOf(server)!;
  expect(store.setAccountProjects("bea", [mine.repo], "alex", T0)).toEqual({ ok: true });
  const identity = store.workspaceIdentity();
  savePendingDevice(store.handle, { deviceId: "dev_bea", accountName: "bea", deviceName: "Bea's iPhone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf("bea")!.generation, createdAt: new Date().toISOString() });
  expect(activatePendingDevice(store, "dev_bea", new Date())).toBe("activated");
  principal = { kind: "paired-device", deviceId: "dev_bea", accountName: "bea", workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false };
});
afterAll(async () => { await stopCanvasStateWorker(); });
afterEach(async () => {
  while (engines.length > 0) engines.pop()!.handleRelayDisconnected();
  vi.unstubAllEnvs();
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  rmSync(evidenceRoot, { recursive: true, force: true });
  for (const one of [mine, hidden]) dropCanvasWorld(one);
});

function ownerPhone(): PairedDevicePrincipal {
  const alex = { ...principal, accountName: "alex" };
  const identity = store.workspaceIdentity();
  savePendingDevice(store.handle, { deviceId: "dev_alex", accountName: "alex", deviceName: "Alex's iPhone", phoneStaticPub: Buffer.alloc(32, 4), deviceRelayPub: Buffer.alloc(32, 5),
    devicePsk: Buffer.alloc(32, 6), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf("alex")!.generation, createdAt: new Date().toISOString() });
  expect(activatePendingDevice(store, "dev_alex", new Date())).toBe("activated");
  return { ...alex, deviceId: "dev_alex" };
}

describe("the Canvas reads, as the phone's account", () => {
  const call = (method: string, params: Record<string, unknown> = {}) => reads.canvas!.call(principal, method, params);

  test("Recent Pages span admitted projects only and never include document bodies or paths", async () => {
    const owner = ownerPhone();
    for (const [repo, name] of [[mine.repo, "Shop"], [hidden.repo, "Other"]] as const) {
      store.upsertProject(repo, name, T0);
      expect(createPage(repo, "plan", { title: name, actor: owner.accountName, rationale: "Review", body: "Internal notes", genre: "deck",
        now: new Date(T0.getTime() + Number(repo === hidden.repo) * 1000) }).ok).toBe(true);
    }
    const list = (phone: PairedDevicePrincipal) => reads.canvas!.call(phone, "canvas.pages.list", { recent: true });
    const project = pageProjectId(mine.repo);
    const result = await list(principal);
    expect(result).toMatchObject({ projects: [{ id: project, chat: idOf(mine.repo), draftScope: expect.any(String) }],
      pages: [{ project, slug: "plan", title: "Shop", status: "draft" }], truncated: false });
    for (const text of [mine.repo, "Internal notes", "Other", idOf(hidden.repo)]) expect(JSON.stringify(result)).not.toContain(text);
    expect(await list(owner)).toMatchObject({ pages: [{ title: "Other" }, { title: "Shop" }] });
    const own = personalPages(store, owner.accountName, true)!;
    const input = { actor: owner.accountName, rationale: "Research", now: T0, title: "Bookings", body: "Private notes" };
    const first = createPage(own.path, "bookings", input);
    if (!first.ok) throw Error(first.message);
    const saved = updatePage(own.path, "bookings", { ...input, body: "Revised notes", expectedDigest: first.page.digest,
      prepareVersion: savePersonalVersion(own.path) });
    if (!saved.ok) throw Error(saved.message);
    const target = { project: own.id, slug: "bookings" };
    const directory = JSON.stringify(await list(owner));
    expect(directory).toContain("Bookings");
    expect(directory).not.toContain("Revised notes");
    expect(directory).not.toContain(own.path);
    expect(JSON.stringify(await list(principal))).not.toContain("Bookings");
    const history = { ...target, history: "list", digest: saved.page.digest };
    await expect(call("canvas.page.read", target)).rejects.toMatchObject({ code: "not_found" });
    await expect(call("canvas.page.read", history)).rejects.toMatchObject({ code: "not_found" });
    expect(await reads.canvas!.call(owner, "canvas.page.read", target)).toMatchObject({ canEdit: false, page: { body: "Revised notes" } });
    expect(await reads.canvas!.call(owner, "canvas.page.read", history)).toMatchObject({ state: "list", entries: [{ commit: first.page.digest }] });
    await expect(call("canvas.pages.list", { recent: true, canvas: idOf(hidden.repo) })).rejects.toMatchObject({ code: "invalid_params" });
    store.handle.prepare("UPDATE approver SET role='viewer' WHERE name=?").run(principal.accountName);
    expect(JSON.stringify(await list(principal))).not.toContain("draftScope");
    // A project grant change retires the previous pairing.
    expect(store.setAccountProjects(principal.accountName, [hidden.repo], owner.accountName, T0)).toEqual({ ok: true });
    await expect(list(principal)).rejects.toMatchObject({ code: "standing_revoked" });
    revokePairedDeviceRecord(store.handle, owner.deviceId, T0);
    await expect(list(owner)).rejects.toMatchObject({ code: "standing_revoked" });
  });

  test("Recent Pages stop checking project folders at the directory limit", async () => {
    const owner = ownerPhone();
    const repos = Array.from({ length: 205 }, (_, n) => join(mine.repo, "project-" + n));
    for (const repo of repos) store.upsertProject(repo, "Project", T0);
    const checked = new Set<string>();
    const canvas = createCompanionCanvas({ runtime: {
      store, clock: () => T0, managedRepos: () => repos, familyOf: () => null,
      visible: path => {
        if (path) checked.add(path);
        return true;
      },
    } });
    expect(await canvas.call(owner, "canvas.pages.list", { recent: true })).toMatchObject({ truncated: true });
    expect(checked.size).toBeLessThanOrEqual(200);
  });

  test("Page creation validates the genre and binds it to the saved receipt", async () => {
    store.upsertProject(mine.repo, "Shop", T0);
    const { draftScope } = await call("canvas.pages.list", { canvas: idOf(mine.repo) }) as { draftScope: string };
    const save = (genre: unknown, fields = {}) => call("canvas.page.choose", { project: pageProjectId(mine.repo),
      slug: "launch", title: "Launch", body: "First", operation: "create", genre, draftScope,
      idempotencyKey: "b7946e74-b07a-49b8-8664-aae0faf83f26", ...fields });
    for (const value of ["other", null, 1]) await expect(save(value)).rejects.toMatchObject({ code: "invalid_params" });
    const saved = await save("user-journey");
    expect(saved).toMatchObject({ canvasProject: idOf(mine.repo), page: { frontmatter: { genre: "user-journey" } } });
    expect(await save("user-journey")).toEqual(saved);
    await expect(save("note")).rejects.toMatchObject({ code: "idempotency_key_conflict" });
    await expect(save("deck", { operation: "update", expectedDigest: "a".repeat(64) })).rejects.toMatchObject({ code: "invalid_params" });
  });

  test("only a paired reader of the exact app sees its bytes, even at the Page limit", async () => {
    const slug = "counter", project = pageProjectId(mine.repo)!;
    const body = "<html><script>parent.document.write('canary')</script>" + "\u0001".repeat(261_700) + "</html>";
    const input = { genre: "app", actor: "alex", rationale: "Count orders", now: T0, body };
    for (const repo of [mine.repo, hidden.repo]) {
      store.upsertProject(repo, "Shop", T0);
      expect(createPage(repo, slug, input).ok).toBe(true);
    }
    const made = readPage(mine.repo, slug);
    if (!made.ok) throw Error(made.message);
    const digest = made.page.digest;
    const { s } = await phoneFor(reads);
    const read = (params: Record<string, unknown>) => s.call("canvas.page.read", params);
    const older = await read({ project, slug });
    expect(older).toMatchObject({ ok: true, result: { canEdit: false, page: { body: PAGE_APP_FALLBACK, digest } } });
    expect(JSON.stringify(older)).not.toMatch(/canary|htmlBase64|draftScope/);
    const request = { project, slug, digest, app: "1" };
    const result = await read(request);
    expect(result).toEqual({ ok: true, result: { digest, htmlBase64: Buffer.from(body).toString("base64"), csp: PAGE_APP_CSP } });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(MAX_LOGICAL_UNARY_RESPONSE_BYTES);
    for (const extra of [{ app: true }, { app: "2" }, { base: "head" }, { blocks: "0" }, { history: "list" }]) {
      expect(await read({ ...request, ...extra })).toEqual({ ok: false, code: "invalid_params" });
    }
    const note = createPage(mine.repo, "plain", { ...input, genre: "note", body: "<html></html>" });
    if (!note.ok) throw Error(note.message);
    for (const extra of [{ project: pageProjectId(hidden.repo) }, { digest: "0".repeat(64) }, { slug: "plain", digest: note.page.digest }]) {
      expect(await read({ ...request, ...extra })).toEqual({ ok: false, code: "not_found" });
    }
    expect(store.setAccountProjects("bea", [], "alex", T0)).toEqual({ ok: true });
    expect((await read(request)).ok).toBe(false);
  });

  test("Page summaries belong to the person and disappear after project or device revocation", async () => {
    store.upsertProject(mine.repo, "Shop", T0);
    const { editedReply } = await import("../../test/page-reply.js");
    const { reply, project, slug, body } = editedReply(store, mine.repo, principal.accountName, new Date());
    const params = { replies: reply };
    const read = () => call("canvas.pages.list", params);
    expect(await read()).toMatchObject({ cards: [{ slug: "receipt", title: "Receipt totals" }] });
    expect(await reads.canvas!.call(ownerPhone(), "canvas.pages.list", params)).toMatchObject({ cards: [] });
    await expect(call("canvas.pages.list", { replies: Array(49).fill("1").join(",") })).rejects.toMatchObject({ code: "invalid_params" });
    const { cards } = await read() as { cards: { undo: string }[] };
    const undo = cards[0]!.undo;
    const otherPhone = { ...principal, deviceId: "second-reader" };
    savePendingDevice(store.handle, { deviceId: otherPhone.deviceId, accountName: principal.accountName,
      deviceName: "Second phone", phoneStaticPub: Buffer.alloc(32, 7), deviceRelayPub: Buffer.alloc(32, 8),
      devicePsk: Buffer.alloc(32, 9), recoveryGeneration: principal.recoveryGeneration,
      accountGeneration: store.accountOf(principal.accountName)!.generation, createdAt: new Date().toISOString() });
    expect(activatePendingDevice(store, otherPhone.deviceId, new Date())).toBe("activated");
    const reverse = (device = principal) => reads.canvas!.call(device, "canvas.page.choose",
      { operation: "undo", project, slug, reply, undo, idempotencyKey: undo });
    expect(await reverse(otherPhone)).toMatchObject({ undone: true });
    expect(await reverse()).toMatchObject({ undone: true });
    expect(await reverse()).toMatchObject({ undone: true });
    expect(readPage(mine.repo, slug)).toMatchObject({ page: { body } });
    expect(await read()).toMatchObject({ cards: [{ undone: true }] });
    store.handle.prepare("DELETE FROM project WHERE path = ?").run(mine.repo);
    expect(await read()).toMatchObject({ cards: [] });
    await expect(reverse()).rejects.toMatchObject({ code: "not_found" });
    revokePairedDeviceRecord(store.handle, principal.deviceId, T0);
    await expect(read()).rejects.toMatchObject({ code: "standing_revoked" });
    await expect(reverse()).rejects.toMatchObject({ code: "standing_revoked" });
  });

  test("Phone page writes bind the draft, project, role and exact version", async () => {
    store.upsertProject(mine.repo, "Shop", T0);
    store.upsertProject(hidden.repo, "Other", T0);
    const slug = "receipt", project = libraryIdentity(mine.repo)!;
    const list = await call("canvas.pages.list", { canvas: idOf(mine.repo) });
    expect(list).toMatchObject({ project: { id: project }, total: 0, genres: true });
    const { draftScope } = list as { draftScope: string };
    expect(draftScope).toMatch(/^[a-f0-9]{64}$/);
    const save = (fields: object) => call("canvas.page.choose", { project, slug, draftScope,
      title: "Receipt", body: "First", idempotencyKey: "b7946e74-b07a-49b8-8664-aae0faf83f26", ...fields });
    const create = { operation: "create" };
    await expect(save({ ...create, project: libraryIdentity(hidden.repo) })).rejects.toMatchObject({ code: "not_found" });
    await expect(call("canvas.pages.list", { canvas: idOf(hidden.repo) })).rejects.toMatchObject({ code: "not_found" });
    const made = await save(create);
    expect(await save(create)).toEqual(made);
    const { s } = await phoneFor(reads);
    // Another paired device cannot replay the first device's receipt.
    const wire = { ...create, project, slug, draftScope, title: "Receipt", body: "First",
      idempotencyKey: "b7946e74-b07a-49b8-8664-aae0faf83f26" };
    expect(await s.call("canvas.page.choose", wire)).toEqual({ ok: false, code: "stale" });
    const another = { ...wire, slug: "print", idempotencyKey: "53eff272-4e4e-43b2-a32e-06347fc0f7e9" };
    const printed = await s.call("canvas.page.choose", another);
    expect(printed).toMatchObject({ ok: true, result: { page: { slug: "print", body: "First" } } });
    expect(await s.call("canvas.page.choose", another)).toEqual(printed);
    const update = { operation: "update", expectedDigest: (made as { page: { digest: string } }).page.digest,
      body: "Second", idempotencyKey: "6fd89741-bfd9-4775-94f2-c0b84c678ebe" };
    expect(await save(update)).toMatchObject({ page: { body: "Second", frontmatter: { updated_by: principal.accountName } } });
    await expect(save({ ...update, idempotencyKey: "8b1855a0-06ce-4ac6-b8d0-723111341137" })).rejects.toMatchObject({ code: "stale" });
    store.handle.prepare("UPDATE approver SET role='viewer' WHERE name=?").run(principal.accountName);
    await expect(save(update)).rejects.toMatchObject({ code: "not_approver" });
    expect(await call("canvas.page.read", { project, slug })).not.toHaveProperty("draftScope");
  });

  test("Pages use the owned thread or visible task and recheck access before replaying a choice", async () => {
    const thread = "a".repeat(32), task = "t-layout", slug = "layout";
    store.upsertProject(mine.repo, "Shop", T0);
    store.upsertProject(hidden.repo, "Other", T0);
    store.handle.prepare(`INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, created_at, updated_at)
      VALUES (?, 'bea', 1, 'Layout', ?, '/tmp/clone', 'main', 'abc', 'claude', 'm', ?, ?)`).run(thread, mine.repo, T0.toISOString(), T0.toISOString());
    store.createTask({ id: task, title: "Layout" }, T0);
    store.placeTask(store.refFor("built-in", task, "ours").id, mine.repo);
    const result = createPage(mine.repo, slug, { actor: "bea", rationale: "Compare", now: T0, genre: "ab-decision",
      threadIds: [thread], taskIds: [task], body: "## Option A: Compact\nOne line\n## B: Roomy\nTwo **lines**\n" });
    if (!result.ok) throw new Error(result.message);
    expect(createPage(hidden.repo, slug, { actor: "alex", rationale: "Review", now: T0, title: "Private" }).ok).toBe(true);
    const project = libraryIdentity(mine.repo)!;
    for (const target of [{ thread }, { task }]) {
      expect(await call("canvas.pages.list", target)).toMatchObject({ project: { id: project }, total: 1, canEdit: true,
        pages: [{ slug, options: [{ key: "A", preview: "One line" }, { key: "B", preview: "Two lines" }] }] });
    }
    const absent = await refusal(() => call("canvas.page.read", { project: "0".repeat(64), slug }));
    expect(absent.code).toBe("not_found");
    expect(await refusal(() => call("canvas.page.read", { project: libraryIdentity(hidden.repo), slug }))).toEqual(absent);
    store.handle.prepare("UPDATE direct_chat_thread SET owner='alex' WHERE id=?").run(thread);
    expect(await refusal(() => call("canvas.pages.list", { thread }))).toEqual(absent);
    const target = { project, slug };
    const { s } = await phoneFor(reads);
    expect(await s.call("canvas.pages.list", { task })).toMatchObject({ ok: true, result: { project: { id: project }, pages: [{ slug }] } });
    expect(await s.call("canvas.page.read", target)).toMatchObject({ ok: true, result: { page: { digest: result.page.digest } } });
    expect(await call("canvas.page.read", target)).toMatchObject({ page: { digest: result.page.digest }, returns: [{ visible: false }, { visible: true }] });
    const work = createPage(mine.repo, "work", { actor: "bea", rationale: "Review", now: T0, body: "[[live:tasks limit=1]]\n[[live:spend period=month limit=1]]\n" + "[[roadmap:view=list]]\n".repeat(7) });
    if (!work.ok) throw Error(work.message);
    expect(await s.call("canvas.page.read", { project, slug: "work" })).toMatchObject({ ok: true, result: { truncated: true } });
    const live = { project, slug: "work", blocks: "0", digest: work.page.digest };
    expect(await s.call("canvas.page.read", { ...live, blocks: "dashboard:1" })).toMatchObject({
      ok: true, result: { blocks: [{ source: "spend", restricted: true, rows: [], truncated: false }] },
    });
    const rows = await s.call("canvas.page.read", live);
    expect(rows).toMatchObject({ ok: true, result: { blocks: [{ rows: [{ id: task, title: "Layout", status: "Needs you" }] }] } });
    expect(JSON.stringify(rows)).not.toContain(mine.repo);
    expect(leadClaim(store, { account: principal.accountName, lead: true }, task, new Date()).ok).toBe(true);
    expect(await s.call("canvas.page.read", live)).toMatchObject({ result: { blocks: [{ rows: [{ id: task, status: "Waiting" }] }] } });
    expect(await refusal(() => call("canvas.page.read", { ...live, project: libraryIdentity(hidden.repo) }))).toEqual(absent);
    const browsing = { ...target, history: "list", digest: result.page.digest };
    expect(await s.call("canvas.page.read", browsing)).toMatchObject({ ok: true, result: { state: "unborn" } });
    await expect(call("canvas.page.read", { ...browsing, history: "HEAD" })).rejects.toMatchObject({ code: "invalid_params" });
    const input = { ...target, expectedDigest: result.page.digest, option: "B", idempotencyKey: "5cd3b964-e8b3-40e7-b276-cc785b567d0e" };
    const choose = (params = input) => call("canvas.page.choose", params);
    await expect(choose({ ...input, option: "C" })).rejects.toMatchObject({ code: "unknown_option" });
    await expect(choose({ ...input, expectedDigest: "0".repeat(64) })).rejects.toMatchObject({ code: "stale" });
    expect(await s.call("canvas.page.choose", { ...input, option: "D" })).toEqual({ ok: false, code: "unknown_option" });
    const first = await choose();
    expect(first).toMatchObject({ page: { frontmatter: { chosen_option: "B", status: "decided", updated_by: "bea" } } });
    const seen = [first, await call("canvas.page.read", target), await call("canvas.pages.list", { task })];
    expect(JSON.stringify(seen), "a phone gets the project's id, never its folder").not.toContain(mine.repo);
    pruneDeviceIdempotency(store.handle, new Date("2035-01-01"));
    expect(await choose()).toEqual(first);
    const { listDecisions } = await import("../project-memory.js");
    expect(listDecisions(store, mine.repo, principal.accountName)).toMatchObject([
      { decidedBy: principal.accountName, claim: expect.stringContaining("Roomy") },
    ]);
    await expect(choose({ ...input, option: "A" })).rejects.toMatchObject({ code: "idempotency_key_conflict" });
    store.handle.prepare("UPDATE approver SET role='viewer' WHERE name='bea'").run();
    await expect(choose()).rejects.toMatchObject({ code: "not_approver" });
    expect(await call("canvas.page.read", target)).toMatchObject({ canEdit: false });
    expect(readPage(mine.repo, slug)).toMatchObject({ page: { frontmatter: { chosen_option: "B" } } });
  });

  test.each(["device", "project", "subproject", "admission", "account"])("live Page rows are discarded if the %s changes during a read", async change => {
    const repo = change === "subproject" ? join(mine.repo, "shop") : mine.repo;
    if (change === "subproject") {
      mkdirSync(repo);
      store.handle.prepare("UPDATE approver SET projects_json=? WHERE name=?").run(JSON.stringify([repo]), principal.accountName);
    }
    store.upsertProject(repo, "Shop", T0);
    const slug = "work", project = pageProjectId(repo)!;
    const made = createPage(repo, slug, { actor: "bea", rationale: "Review", now: T0, body: "[[live:tasks limit=8]]" });
    if (!made.ok) throw Error(made.message);
    const params = { project, slug, blocks: "0", digest: made.page.digest };
    let admitted = true;
    const runtime = { store, visible: () => true, managedRepos: () => [repo],
      admissionList: () => admitted ? [repo] : [], familyOf: () => null, clock: () => T0 };
    const canvas = createCompanionCanvas({ runtime });
    const live = (extra = {}) => canvas.call(principal, "canvas.page.read", { ...params, ...extra });
    for (const bad of [{ blocks: [0] }, { blocks: "0,1,2,3,4,5,6" }, { base: "head" }, { limit: 8 }, { history: "list" }]) {
      await expect(live(bad)).rejects.toMatchObject({ code: "invalid_params" });
    }
    expect(await live({ blocks: "capabilities" })).toMatchObject({ state: "supported" });
    expect(await live()).toMatchObject({ readAt: T0.toISOString(), blocks: [{ state: "ok", rows: [] }] });
    const pending = live();
    if (change === "device") revokePairedDeviceRecord(store.handle, principal.deviceId, T0);
    if (change === "account") store.handle.prepare("UPDATE approver SET projects_json='[]' WHERE name='bea'").run();
    if (change === "admission") admitted = false;
    if (change === "project" || change === "subproject") {
      renameSync(repo, repo + "-original");
      cpSync(repo + "-original", repo, { recursive: true });
    }
    if (change === "subproject") expect(pageProjectId(repo)).toBe(project);
    await expect(pending).rejects.toMatchObject({ code: change === "device" ? "standing_revoked" : "not_found" });
  });

  test("paired evidence belongs to this device and Page and stops on revocation", async () => {
    store.upsertProject(mine.repo, "Shop", T0);
    store.createTask({ id: "checkout", title: "Checkout" }, T0);
    store.placeTask(store.lookupRef("checkout")!.id, mine.repo, {}, T0);
    const run = citationRun(store, mine.repo, evidenceRoot, T0, "checkout", storeEvidence, sealVerificationReceipt);
    const slug = "receipt", project = libraryIdentity(mine.repo)!;
    const made = createPage(mine.repo, slug, { actor: "owner", rationale: "Review", now: T0, body: `[[file:${run}/0|Cart]]` });
    if (!made.ok) throw Error(made.message);
    const read = (evidence: string) => call("canvas.page.read", { project, slug, evidence, digest: made.page.digest });
    const { scope } = await read("capabilities") as { scope: string };
    expect(await read(scope + ".0")).toMatchObject({ items: [{ title: "cart" }] });
    await expect(read(scope + ".01")).rejects.toMatchObject({ code: "invalid_params" });
    const pending = read(scope + ".0");
    store.handle.prepare("DELETE FROM project WHERE path = ?").run(mine.repo);
    await expect(pending).rejects.toMatchObject({ code: "not_found" });
    store.upsertProject(mine.repo, "Shop", T0);
    revokePairedDeviceRecord(store.handle, principal.deviceId, T0);
    await expect(read(scope + ".0")).rejects.toMatchObject({ code: "standing_revoked" });
  });

  test.each(["device", "project"])("a paired history read discards the version after %s revocation", async change => {
    store.upsertProject(mine.repo, "Shop", T0);
    const slug = "receipt", project = libraryIdentity(mine.repo)!;
    const created = createPage(mine.repo, slug, { actor: "bea", rationale: "Review", now: T0, body: "Total" });
    if (!created.ok) throw Error(created.message);
    gitIn(mine.repo, "add", created.page.path);
    gitIn(mine.repo, "commit", "-qm", "Receipt");
    const history = (history: string) => call("canvas.page.read", { project, slug, history, digest: created.page.digest });
    const list = await history("list") as { entries: { ref: string }[] };
    const ref = list.entries[0]!.ref;
    expect(await history(ref)).toEqual({ state: "version", title: slug, body: "Total", ref });
    const pending = history(ref);
    if (change === "device") revokePairedDeviceRecord(store.handle, principal.deviceId, T0);
    else store.handle.prepare("DELETE FROM project WHERE path = ?").run(mine.repo);
    await expect(pending).rejects.toMatchObject({ code: change === "device" ? "standing_revoked" : "not_found" });
  });

  test.each(["device", "project"])("a Page read with HEAD loses access when its %s is revoked", async change => {
    store.upsertProject(mine.repo, "Shop", T0);
    const slug = "layout", project = libraryIdentity(mine.repo)!;
    expect(createPage(mine.repo, slug, { actor: "bea", rationale: "Review", now: T0 }).ok).toBe(true);
    let visible = true;
    const canvas = createCompanionCanvas({
      runtime: { store, visible: () => visible, managedRepos: () => [mine.repo], familyOf: () => null, clock: () => T0 },
      pageBase: async () => {
        if (change === "device") revokePairedDeviceRecord(store.handle, principal.deviceId, T0);
        else visible = false;
        return { state: "none" };
      },
    });
    const read = (base?: string) => canvas.call(principal, "canvas.page.read", { project, slug, ...(base ? { base } : {}) });
    expect(await read()).not.toHaveProperty("base");
    await expect(read("head")).rejects.toMatchObject({ code: change === "device" ? "standing_revoked" : "not_found" });
  });

  test("a link cannot expose another project's task even to an account with both projects", async () => {
    principal = ownerPhone();
    store.createTask({ id: "other", title: "Unrelated work" }, T0);
    store.placeTask(store.refFor("built-in", "other", "ours").id, hidden.repo);
    const project = idOf(mine.repo), pin = "r-0000000001";
    writePin(mine.repo, pin, { body: "Pin", route: "/work", linkedTaskId: "other" });
    expect(await call("canvas.pins", { project })).toMatchObject({ pins: [{ task: null }] });
    store.handle.prepare("INSERT INTO youiyoux_request (repo, request, task_id, filed_at) VALUES (?, ?, ?, ?)")
      .run(mine.repo, pin, "other", T0.toISOString());
    await expect(call("canvas.pin.task", { project, pin })).rejects.toMatchObject({ code: "not_found" });
  });

  test("one phone draft replays the same task after a lost reply or interrupted publication", async () => {
    const project = idOf(mine.repo), screen = "app:ios/inbox", variant = "dark";
    const { key } = await call("canvas.screen.image", { project, screen, variant, offset: 0, length: 16 }) as { key: string };
    const input = { project, screen, variant, key, idempotencyKey: "5cd3b964-e8b3-40e7-b276-cc785b567d0e", x: 0.3, y: 0.6, body: "Align the buttons", createTask: true };
    const create = () => call("canvas.pin.create", input) as Promise<{ pin: { id: string }; task: { id: string } }>;
    const first = await create();
    pruneDeviceIdempotency(store.handle, new Date(Date.now() + 3 * 86_400_000));
    const path = join(mine.repo, ".youi", "requests", first.pin.id + ".json");
    const record = JSON.parse(readFileSync(path, "utf8"));
    record.canvas.isDraft = true;
    record.canvas.linkedTaskId = null;
    writeFileSync(path, JSON.stringify(record));
    expect(await create()).toMatchObject({ pin: { id: first.pin.id, status: "filed" }, task: { id: first.task.id } });
    await call("canvas.pin.status", { project, pin: first.pin.id, status: "addressed" });
    expect(await create()).toMatchObject({ pin: { id: first.pin.id, status: "done" }, task: { id: first.task.id } });
    await expect(call("canvas.pin.create", { ...input, body: "Changed feedback" })).rejects.toMatchObject({ code: "idempotency_key_conflict" });
    expect(store.listTasks()).toHaveLength(1);
    const next = await call("canvas.pin.create", { ...input, idempotencyKey: "382bc264-6892-43ac-a386-565c8ded301e" });
    expect(next).not.toMatchObject({ task: { id: first.task.id } });
    expect(store.listTasks()).toHaveLength(2);
    // The list may no longer contain a pin by the time a retry arrives. The filing still has an answer.
    rmSync(path);
    expect(await create()).toMatchObject({ pin: null, task: { id: first.task.id } });
    expect(store.listTasks()).toHaveLength(2);
  });

  test("a phone cannot convert an options request into a change", async () => {
    const project = idOf(mine.repo), pin = "r-0123456789";
    const path = join(mine.repo, ".youi", "requests", pin + ".json");
    const request = readFileSync("test/fixtures/canvas/mac-options-request.json", "utf8");
    writeFileSync(path, request);
    const old = JSON.parse(request);
    old.canvas = { ...old.canvas, isDraft: false, optionsRequested: undefined };
    old.target.route = "/work";
    writeFileSync(path, JSON.stringify(old));
    expect(await call("canvas.pins", { project })).toMatchObject({ pins: [] });
    writeFileSync(path, request);
    await expect(call("canvas.pin.task", { project, pin })).rejects.toMatchObject({ code: "invalid_params" });
    expect(readFileSync(path, "utf8")).toBe(request);
    const screen = "app:ios/inbox", variant = "dark";
    const { key } = await call("canvas.screen.image", { project, screen, variant, offset: 0, length: 16 }) as { key: string };
    const draft = { project, screen, variant, version: 3, kind: "options", key, x: 0.3, y: 0.6,
      body: "Compare two layouts", idempotencyKey: "5cd3b964-e8b3-40e7-b276-cc785b567d0e", createTask: false };
    await expect(call("canvas.pin.create", { ...draft, createTask: true })).rejects.toMatchObject({ code: "invalid_params" });
    const saved = await call("canvas.pin.create", draft) as { pin: { id: string } };
    const discard = { project, pin: saved.pin.id, status: "discard", idempotencyKey: draft.idempotencyKey };
    const file = join(mine.repo, ".youi", "requests", saved.pin.id + ".json");
    const original = readFileSync(file, "utf8");
    expect(JSON.parse(original)).toMatchObject({ kind: "options", canvas: { isDraft: true } });
    await expect(call("canvas.pin.task", { project, pin: saved.pin.id })).rejects.toMatchObject({ code: "invalid_params" });
    await expect(reads.canvas!.call(ownerPhone(), "canvas.pin.status", discard)).rejects.toMatchObject({ code: "not_found" });
    await expect(call("canvas.pin.status", { ...discard, pin })).rejects.toMatchObject({ code: "not_found" });
    writeFileSync(file, JSON.stringify({ ...JSON.parse(original), body: "Edited on Mac" }));
    await expect(call("canvas.pin.status", discard)).rejects.toMatchObject({ code: "unavailable" });
    expect(readFileSync(file, "utf8")).toContain("Edited on Mac");
    writeFileSync(file, original);
    expect(await call("canvas.pin.status", discard)).toEqual({ discarded: saved.pin.id });
    expect(() => readFileSync(file)).toThrow();
    expect(await call("canvas.pin.status", discard)).toEqual({ discarded: saved.pin.id });
    expect(store.listTasks()).toEqual([]);
  });

  test("phone web pins stay on the capture shown, refusing missing, mismatched and replaced captures", async () => {
    const project = idOf(mine.repo), screen = "web:work";
    writeFileSync(join(mine.repo, ".youi", "screens", "screens.json"), JSON.stringify({
      screens: [{ route: "Work", path: "/work", sourceFile: "src/Work.tsx" }],
    }));
    const mobile = join(mine.webDir, "work-mobile.png");
    writeFileSync(mobile, png(18, 32));
    const listing = await call("canvas.list", { project }) as import("../canvas-reads.js").CanvasListing;
    const variants = listing.sections.flatMap(s => s.screens).find(s => s.id === screen)!.variants;
    const input = { project, screen, variant: "mobile", x: 0.42, y: 0.31, body: "Align the total", createTask: true };
    const key = variants.find(v => v.variant === "mobile")!.key;
    const saved = await call("canvas.pin.create", { ...input, key }) as { pin: { id: string }; task: { id: string } };
    expect(saved.pin).toMatchObject({ screen, variant: "mobile", captureKey: key });
    const path = join(mine.repo, ".youi", "requests", saved.pin.id + ".json");
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ canvas: { viewport: "mobile", captureKey: key } });
    expect(store.getScope(saved.task.id)?.goal).toContain(key);
    expect(store.getScope(saved.task.id)?.goal).toContain("src/Work.tsx");
    expect(await call("canvas.pins", { project, screen })).toMatchObject({ pins: [{ variant: "mobile", captureKey: key }] });
    for (const bad of [{ ...input, variant: "dark", key }, { ...input, variant: "desktop", key }, { ...input, variant: undefined, key }, { ...input, idempotencyKey: "5cd3b964-e8b3-40e7-b276-cc785b567d0e" }]) {
      await expect(call("canvas.pin.create", bad)).rejects.toBeInstanceOf(CanvasReadError);
    }
    writeFileSync(mobile, png(20, 34, [22, 33, 44]));
    await expect(call("canvas.pin.create", { ...input, key })).rejects.toBeInstanceOf(CanvasReadError);
    expect(await call("canvas.pins", { project, screen })).toMatchObject({ pins: [{ captureKey: key }] });
  });

  test("4,000 units of feedback survive the draft receipt, publishing, shared read and task", async () => {
    const project = idOf(mine.repo), screen = "app:ios/inbox", variant = "dark";
    const { key } = await call("canvas.screen.image", { project, screen, variant, offset: 0, length: 16 }) as { key: string };
    const body = "  " + "Line 1.\n".repeat(499) + "End!  ";
    expect(body.length).toBe(4000);
    const input = { project, screen, variant, key, body, x: 0.5, y: 0.2, createTask: false };
    expect(await refusal(() => call("canvas.pin.create", { ...input, body: body + "!" }))).toMatchObject({ code: "too_long" });
    const { pin } = await call("canvas.pin.create", input) as { pin: { id: string } };
    expect(pin).toMatchObject({ body, variant, captureKey: key });
    expect(await call("canvas.pins", { project })).toMatchObject({ pins: [] });
    const { task } = await call("canvas.pin.task", { project, pin: pin.id }) as { task: { id: string } };
    const goal = store.getScope(task.id)?.goal;
    expect(goal).toContain(body);
    expect(goal).toContain("ios/App.swift");
    expect(goal).toContain(key);
    expect(await call("canvas.pins", { project, version: 3 })).toMatchObject({ pins: [{ body, author: null, captureKey: key }] });
  });

  test("filing a saved review item uses the Mac goal, including coordinates, selector, source and screenshot", async () => {
    const { request, goal } = JSON.parse(readFileSync("test/fixtures/canvas/review-item.json", "utf8")) as { request: { id: string }; goal: string };
    writeFileSync(join(mine.repo, ".youi", "requests", request.id + ".json"), JSON.stringify(request));
    const { task } = await call("canvas.pin.task", { project: idOf(mine.repo), pin: request.id }) as { task: { id: string } };
    expect(store.getScope(task.id)?.goal).toBe(goal);
  });

  test("projects: only the account's; a hidden project answers exactly like a missing one, for every read", async () => {
    const { projects } = await call("canvas.projects") as { projects: { id: string; name: string; hasCanvas: boolean }[] };
    expect(projects.map(one => one.id)).toEqual([idOf(mine.repo)]);
    expect(projects[0]!.hasCanvas).toBe(true);
    const missing = await refusal(() => call("canvas.list", { project: "p0000000000000000" }));
    expect(missing).toEqual({ code: "not_found", message: "No such project." });
    const other = idOf(hidden.repo);
    expect(await refusal(() => call("canvas.list", { project: other }))).toEqual(missing);
    expect(await refusal(() => call("canvas.pins", { project: other }))).toEqual(missing);
    expect(await refusal(() => call("canvas.screen.thumb", { project: other, screen: "app:ios/inbox", variant: "light" }))).toEqual(missing);
    expect(await refusal(() => call("canvas.screen.image", { project: other, screen: "app:ios/inbox", variant: "light" }))).toEqual(missing);
    // The owner (no project limit) sees both.
    const both = await reads.canvas!.call(ownerPhone(), "canvas.projects", {}) as { projects: { id: string }[] };
    expect(both.projects.map(one => one.id).sort()).toEqual([idOf(mine.repo), other].sort());
    // Keyed with this Mac's own host key: not a hash of the path anyone could work out from a guessed path.
    expect(other).not.toBe(`p${createHash("sha256").update(hidden.repo).digest("hex").slice(0, 16)}`);
  });

  test("the listing, a thumbnail that is a real image, and pins naming only a task the account can see", async () => {
    store.createTask({ id: "t-mine", title: "Roomier settings" }, T0);
    store.placeTask(store.refFor("built-in", "t-mine", "ours").id, mine.repo);
    store.createTask({ id: "t-hidden", title: "Secret work" }, T0);
    store.placeTask(store.refFor("built-in", "t-hidden", "ours").id, hidden.repo);
    writePin(mine.repo, "r-0000000001", { body: "Bigger tap target", surface: "ios", route: "app:ios/settings", state: "light", linkedTaskId: "t-mine" });
    writePin(mine.repo, "r-0000000002", { body: "Leaks a task name?", route: "/work", linkedTaskId: "t-hidden" });
    const project = idOf(mine.repo);
    const listing = await call("canvas.list", { project }) as { sections: { id: string; screens: { id: string; pins: number }[] }[] };
    expect(listing.sections.map(one => one.id)).toEqual(["web", "ios"]);
    expect(listing.sections[1]!.screens.find(one => one.id === "app:ios/settings")!.pins).toBe(1);
    const thumb = await call("canvas.screen.thumb", { project, screen: "app:ios/inbox", variant: "light" }) as { mime: string; data: string; key: string };
    expect(imageMime(Buffer.from(thumb.data, "base64"))).toBe(thumb.mime);
    const { pins } = await call("canvas.pins", { project }) as { pins: { id: string; status: string; task: { id: string; title: string } | null }[] };
    expect(pins.map(one => [one.id, one.status, one.task?.id ?? null])).toEqual([["r-0000000001", "filed", "t-mine"], ["r-0000000002", "open", null]]);
    expect(JSON.stringify(pins)).not.toContain("Secret work");
  });

  test("a phone that is removed gets nothing more; an unknown Canvas read is refused", async () => {
    const project = idOf(mine.repo);
    expect(await refusal(() => call("canvas.nope", { project }))).toMatchObject({ code: "invalid_params" });
    revokePairedDeviceRecord(store.handle, "dev_bea", new Date());
    expect(await refusal(() => call("canvas.list", { project }))).toEqual({ code: "standing_revoked", message: "This iPhone is no longer paired." });
  });

  test("the largest piece of an image, envelope included, fits the unary limit; a larger piece is refused", async () => {
    writeFileSync(join(mine.cache, "app", "ios", "s-aaaaaaaaaaaa", "inbox-light.png"), png(400, 400, [0, 0, 0], true));
    const project = idOf(mine.repo);
    const piece = await call("canvas.screen.image", { project, screen: "app:ios/inbox", variant: "light", offset: 0, length: CANVAS_CHUNK_BYTES }) as { length: number; total: number };
    expect(piece.length).toBe(CANVAS_CHUNK_BYTES);
    expect(Buffer.byteLength(JSON.stringify({ ok: true, result: piece }))).toBeLessThan(MAX_LOGICAL_UNARY_RESPONSE_BYTES);
    expect(await refusal(() => call("canvas.screen.image", { project, screen: "app:ios/inbox", variant: "light", offset: 0, length: CANVAS_CHUNK_BYTES + 1 }))).toMatchObject({ code: "invalid_params" });
  });
});

async function phoneFor(handlers: CompanionReadHandlers): Promise<{ s: PhoneSession; hello: Record<string, unknown> }> {
  const engine = new CompanionDaemonEngine({ store, handlers, paths: () => [{ kind: "direct", url: "ws://192.168.1.20:4199/v1/direct" }] });
  engines.push(engine);
  const started = engine.startPairing("bea", "bea:session-1", store.accountOf("bea")!.generation);
  if (!started.ok) throw new Error(started.error);
  const pairing = await PairingPhone.scan(started.qr, EngineWire.open(engine, "pair", started.qr.pairSessionId));
  await pairing.ready("Test iPhone");
  expect((await engine.confirmPairing(started.qr.pairSessionId, "bea:session-1")).ok).toBe(true);
  const outcome = await pairing.answer(1);
  if (outcome === null || !outcome.ok) throw new Error("no outcome");
  const paired: PairedPhone = pairing.paired(outcome.result);
  await pairing.done(paired.deviceId);
  await pairing.answer(3);
  const s = await PhoneSession.connect(paired, EngineWire.open(engine, "device", paired.deviceId));
  const hello = await s.call("device.hello");
  if (!hello.ok) throw new Error(hello.code);
  return { s, hello: hello.result as Record<string, unknown> };
}

describe("over the daemon's wire", () => {
  test.each(["cancel", "disconnect"])("a phone %s ends its pending Page task read", async end => {
    store.upsertProject(mine.repo, "Shop", T0);
    store.createTask({ id: "layout", title: "Layout" }, T0);
    store.placeTask(store.lookupRef("layout")!.id, mine.repo);
    const made = createPage(mine.repo, "work", { actor: "bea", rationale: "Review", now: T0, body: "[[live:tasks limit=1]]" });
    if (!made.ok) throw Error(made.message);
    const { s } = await phoneFor(reads);
    const reader = new ReadExecutor(":memory:", 1);
    const detach = attachReadExecutor(store, reader);
    const started = Promise.withResolvers<AbortSignal | undefined>(), resume = Promise.withResolvers<void>();
    reader.pageTaskStatus = async (_now, _ids, _repo, _viewer, _root, signal) => {
      started.resolve(signal);
      await resume.promise;
      return new Map();
    };
    const pending = s.open("canvas.page.read", { project: pageProjectId(mine.repo), slug: "work", blocks: "0", digest: made.page.digest });
    try {
      const signal = await started.promise;
      if (end === "cancel") await s.cancel(3); // First stream after device.hello.
      else s.wire.close();
      expect(signal?.aborted).toBe(true);
    } finally { resume.resolve(); await pending; detach(); await reader.close(); }
    expect(await s.frame()).toBeNull();
  });

  test("without the Canvas handlers the routes are refused and hello names no feature", async () => {
    const { canvas: _canvas, ...plain } = reads;
    const { s, hello } = await phoneFor(plain);
    // Only the Canvas features are this test's: other reads (result evidence) advertise their own.
    expect((hello["features"] as string[]).filter(one => one.startsWith("canvas."))).toEqual([]);
    for (const method of PAIRED_DEVICE_CANVAS_ROUTES) expect(await s.call(method, {})).toEqual({ ok: false, code: "route_not_allowed" });
  });

  test("canvas.v2 still accepts keyless pins and returns a string byline to older clients", async () => {
    const { s } = await phoneFor(reads);
    const project = idOf(mine.repo);
    const input = { project, screen: "web:work", variant: "desktop", x: 0.3, y: 0.5, body: "Move tabs", createTask: true };
    expect(await s.call("canvas.pin.create", input)).toMatchObject({ ok: true, result: { pin: { author: "", variant: "desktop" } } });
    expect(await s.call("canvas.pins", { project })).toMatchObject({ ok: true, result: { pins: [{ author: "" }] } });
    expect(await s.call("canvas.pin.create", { ...input, version: 3 })).toMatchObject({ ok: false, code: "invalid_params" });
    expect(await s.call("canvas.pin.create", { ...input, idempotencyKey: "5cd3b964-e8b3-40e7-b276-cc785b567d0e" }))
      .toMatchObject({ ok: false, code: "invalid_params" });
  });

  test("with them, hello advertises through canvas.v3, and a full capture read in pieces over the wire matches its digest", async () => {
    writeFileSync(join(mine.cache, "app", "ios", "s-aaaaaaaaaaaa", "inbox-dark.png"), png(500, 520, [0, 0, 0], true));
    const { s, hello } = await phoneFor(reads);
    expect((hello["features"] as string[]).filter(one => one.startsWith("canvas."))).toEqual([CANVAS_FEATURE, CANVAS_WRITE_FEATURE, "canvas.v3", "canvas.v4", "canvas.v5"]);
    const project = idOf(mine.repo);
    const list = await s.call("canvas.list", { project });
    expect(list.ok).toBe(true);
    const parts: Buffer[] = [];
    let digest = "", key: string | undefined;
    for (let offset = 0, total = Infinity; offset < total;) {
      const piece = await s.call("canvas.screen.image", { project, screen: "app:ios/inbox", variant: "dark", offset, length: CANVAS_CHUNK_BYTES, ...(key === undefined ? {} : { key }) });
      if (!piece.ok) throw new Error(piece.code);
      const result = piece.result as { data: string; length: number; total: number; digest: string; key: string };
      parts.push(Buffer.from(result.data, "base64"));
      offset += result.length;
      total = result.total;
      digest = result.digest;
      key = result.key;
    }
    expect(parts.length).toBeGreaterThan(1);
    expect(createHash("sha256").update(Buffer.concat(parts)).digest("hex")).toBe(digest);
    const input = { version: 3, project, screen: "app:ios/inbox", variant: "dark", key, x: 0.2, y: 0.3,
      body: "Align the tabs", createTask: true, idempotencyKey: "5cd3b964-e8b3-40e7-b276-cc785b567d0e" };
    const saved = await s.call("canvas.pin.create", input);
    expect(saved).toMatchObject({ ok: true, result: { pin: { author: null, captureKey: key } } });
    if (saved.ok) {
      const { pin, task } = saved.result as { pin: { id: string }; task: { id: string } };
      expect(await s.call("canvas.pin.create", input)).toMatchObject({ ok: true, result: { pin: { id: pin.id }, task: { id: task.id } } });
    }
    // A hidden project over the wire: the same not_found as a missing one.
    expect(await s.call("canvas.list", { project: idOf(hidden.repo) })).toEqual({ ok: false, code: "not_found" });
  });

  test("canvas.v2: approvers can drop pins, file a task from a pin idempotently, and mark pins done/open; secrets are refused", async () => {
    const { s } = await phoneFor(reads);
    const project = idOf(mine.repo);
    // 1. Secret refusal
    const secret = await s.call("canvas.pin.create", {
      project, screen: "app:ios/inbox", variant: "dark", key: await inboxCaptureKey(s, project, "dark"), kind: "change",
      body: "Use key sk-ant-api03-1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
      x: 0.4, y: 0.5, createTask: false,
    });
    expect(secret).toMatchObject({ ok: false, code: "secret_refused" });

    // 2. Create open pin without filing a task yet
    const created = await s.call("canvas.pin.create", {
      project, screen: "app:ios/inbox", variant: "dark", key: await inboxCaptureKey(s, project, "dark"), kind: "change",
      body: "Tighten the spacing above the hero headline",
      x: 0.42, y: 0.31, createTask: false,
    });
    expect(created.ok).toBe(true);
    const pin = (created as { ok: true; result: { pin: { id: string; status: string; screen: string; variant: string; x: number; y: number } } }).result.pin;
    expect(pin.id).toMatch(/^r-[0-9a-f]{10}$/);
    expect(pin.status).toBe("open");
    expect(pin.screen).toBe("app:ios/inbox");
    expect(pin.variant).toBe("dark");
    expect(pin.x).toBeCloseTo(0.42, 3);
    expect(pin.y).toBeCloseTo(0.31, 3);

    // 3. Create task from that pin (and prove second call returns the same task without double-filing)
    const filed1 = await s.call("canvas.pin.task", { project, pin: pin.id });
    expect(filed1.ok).toBe(true);
    const task1 = (filed1 as { ok: true; result: { pin: { status: string; task: { id: string } }; task: { id: string } } }).result;
    expect(task1.task.id).toBeTruthy();
    expect(task1.pin.status).toBe("filed");
    expect(task1.pin.task.id).toBe(task1.task.id);

    const filed2 = await s.call("canvas.pin.task", { project, pin: pin.id });
    expect(filed2.ok).toBe(true);
    expect((filed2 as { ok: true; result: { task: { id: string } } }).result.task.id).toBe(task1.task.id);

    // 4. Mark pin done and reopen
    const done = await s.call("canvas.pin.status", { project, pin: pin.id, status: "addressed" });
    expect(done.ok).toBe(true);
    expect((done as { ok: true; result: { pin: { status: string } } }).result.pin.status).toBe("done");

    const reopened = await s.call("canvas.pin.status", { project, pin: pin.id, status: "open" });
    expect(reopened.ok).toBe(true);
    expect((reopened as { ok: true; result: { pin: { status: string } } }).result.pin.status).toBe("filed");

    // 5. Create pin + task in one step
    const oneStep = await s.call("canvas.pin.create", {
      project, screen: "app:ios/inbox", variant: "light", key: await inboxCaptureKey(s, project, "light"), kind: "change",
      body: "Align the filter pills with the card edge",
      x: 0.25, y: 0.6, createTask: true,
    });
    expect(oneStep.ok).toBe(true);
    const oneResult = (oneStep as { ok: true; result: { pin: { status: string; task: { id: string } }; task: { id: string } } }).result;
    expect(oneResult.pin.status).toBe("filed");
    expect(oneResult.pin.task.id).toBe(oneResult.task.id);
  });

  test("capture stops if access is lost between start and browser launch", async () => {
    approveStatic(mine.home, mine.repo);
    let visible = true;
    const browser = vi.fn(() => null);
    const canvas = createCompanionCanvas({
      runtime: { store, visible: () => visible, managedRepos: () => [mine.repo], familyOf: () => null, clock: () => T0 },
      reads: { home: () => mine.home },
      capture: { browser, onUpdated: () => { visible = false; } },
    });
    const project = idOf(mine.repo);
    await canvas.call(principal, "canvas.capture.start", { project, target: "web" });
    visible = true;
    expect(await canvas.call(principal, "canvas.capture.status", { project })).toMatchObject({ status: { state: "failed" } });
    expect(browser).not.toHaveBeenCalled();
  });

  test.each(["static", "server"])("canvas.v2: approvers can start and poll an approved %s capture for a visible project", async kind => {
    let releaseCapture!: () => void;
    const canvas = createCompanionCanvas({
      runtime: { store, visible: () => true, managedRepos: () => [mine.repo], familyOf: () => null, clock: () => T0 },
      reads: { home: () => mine.home },
      capture: {
        consolePort: () => 4180,
        execute: async (_input, progress) => {
          progress("Capturing /work (1 of 2)…");
          await new Promise<void>(resolve => { releaseCapture = resolve; });
          return 2;
        },
      },
    });
    const { canvas: _canvas, ...plain } = reads;
    const { s } = await phoneFor({ ...plain, canvas });
    const project = idOf(mine.repo);

    const before = await s.call("canvas.capture.status", { project });
    expect(before).toMatchObject({ ok: true, result: { status: { project, state: "idle", capturedCount: 0 } } });

    const denied = await s.call("canvas.capture.start", { project, target: "all" });
    expect(denied).toMatchObject({ ok: true, result: { status: { state: "failed", startedAt: null } } });
    expect(releaseCapture).toBeUndefined();
    if (kind === "static") approveStatic(mine.home, mine.repo);
    else approveServer(mine.home, mine.repo, { command: "node app.js", script: "" });
    const overridden = await refusal(() => canvas.call(principal, "canvas.capture.start", { project, target: "web", url: "http://localhost:4180" }));
    expect(overridden.code).toBe("invalid_params");
    expect(releaseCapture).toBeUndefined();
    const started = await s.call("canvas.capture.start", { project, target: "all" });
    expect(started).toMatchObject({ ok: true, result: { status: { project, state: "running" } } });

    // Wait a tick for progress callback
    await new Promise(r => setImmediate(r));
    const mid = await s.call("canvas.capture.status", { project });
    expect(mid).toMatchObject({ ok: true, result: { status: { project, state: "running", progress: "Capturing /work (1 of 2)…" } } });

    releaseCapture();
    await new Promise(r => setImmediate(r));
    const after = await s.call("canvas.capture.status", { project });
    expect(after).toMatchObject({ ok: true, result: { status: { project, state: "done", capturedCount: 2 } } });

    // Hidden project is refused as not_found
    expect(await s.call("canvas.capture.start", { project: idOf(hidden.repo) })).toEqual({ ok: false, code: "not_found" });
  });
});

describe("the work a phone can cause is bounded", () => {
  test("reads in flight per phone and in all, and a token bucket per phone", () => {
    let now = 0;
    const limiter = new CanvasLimiter({ perDevice: 2, global: 3, burst: 4, perSecond: 1 }, () => now);
    const a1 = limiter.enter("a"), a2 = limiter.enter("a");
    expect(() => limiter.enter("a")).toThrow(CanvasReadError);
    const b1 = limiter.enter("b");
    expect(() => limiter.enter("c")).toThrow(/busy/);
    a1(); a1();
    expect(limiter.running).toBe(2);
    a2(); b1();
    // a has spent 2 of its 4 tokens (refusals spend none): two more, then it waits for the bucket.
    limiter.enter("a")(); limiter.enter("a")();
    expect(() => limiter.enter("a")).toThrow(/busy/);
    now += 1_000;
    limiter.enter("a")();
    expect(limiter.running).toBe(0);
  });

  test("asking for thumbnails and cancelling in a loop over the wire never runs more than the limits", async () => {
    rmSync(join(mine.repo, ".youi", "screens", "screens.json"));
    for (let n = 0; n < 8; n++) writeFileSync(join(mine.webDir, `page-${n}-desktop.png`), png(6, 6, [n * 20, 0, 0]));
    const pool = new ThumbnailPool({ maxRunning: 2, maxPending: 4, perOwner: 2 });
    let running = 0, most = 0, made = 0;
    const finishes: (() => void)[] = [];
    const canvas = createCompanionCanvas({
      runtime: { store, visible: () => true, managedRepos: () => [mine.repo], familyOf: () => null, clock: () => new Date() },
      reads: {
        home: () => mine.home, thumbnails: pool, freshness: new CanvasFreshness({ compute: async () => null }),
        thumbnail: bytes => { running += 1; made += 1; most = Math.max(most, running); return new Promise(resolve => finishes.push(() => { running -= 1; resolve({ bytes, mime: "image/png" }); })); },
      },
    });
    const { canvas: _canvas, ...plain } = reads;
    const { s } = await phoneFor({ ...plain, canvas });
    const project = idOf(mine.repo);
    const opened: Promise<number>[] = [];
    for (let round = 0; round < 5; round++) {
      for (let n = 0; n < 8; n++) {
        const streamId = (s as unknown as { nextStream: number }).nextStream;
        // Not awaited: a thumbnail being made holds its request open.
        opened.push(s.open("canvas.screen.thumb", { project, screen: `web:page-${n}`, variant: "desktop" }));
        await s.sendFrame({ type: FrameType.CANCEL, streamId, seq: 0, payload: Buffer.alloc(0) });
        expect(running).toBeLessThanOrEqual(2);
        expect(pool.pending).toBeLessThanOrEqual(2);
      }
    }
    expect(most).toBeLessThanOrEqual(2);
    // Everything asked for ends once the conversions under way end; nothing piled up behind the cancels.
    while (finishes.length > 0) { finishes.shift()!(); await new Promise(resolve => setImmediate(resolve)); }
    await Promise.all(opened);
    expect(pool.pending).toBe(0);
    expect(made).toBeLessThanOrEqual(8);
  });
});
