/**
 * The phone's Canvas reads (companion/canvas.ts) against a real console (createDecisionServer) and over the daemon's
 * wire: the account sees only its own projects (hidden and missing answer alike), standing is proved before and after,
 * the routes exist only with the handlers (and device.hello says `canvas.v1` only then), every answer fits the framing's
 * unary limit, and a full capture read in pieces over the wire joins back to its digest.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { addApprover } from "../scope.js";
import { createDecisionServer, phoneReadsOf } from "../serve.js";
import { openStore, type Store } from "../store.js";
import { CANVAS_CHUNK_BYTES, canvasProjectId, imageMime, resetCanvasCachesForTest } from "../canvas-reads.js";
import { CANVAS_FEATURE, CompanionDaemonEngine, PAIRED_DEVICE_CANVAS_ROUTES, type CompanionReadHandlers, type PairedDevicePrincipal } from "./daemon.js";
import { MAX_LOGICAL_UNARY_RESPONSE_BYTES } from "./framing.js";
import { activatePendingDevice, revokePairedDeviceRecord, savePendingDevice } from "./store.js";
import { EngineWire, PairingPhone, PhoneSession, type PairedPhone } from "../../test/companion-phone.js";
import { canvasWorld, png, writePin, type CanvasWorld } from "../../test/canvas-fixture.js";

const T0 = new Date("2026-11-28T10:00:00.000Z");
let store: Store, server: Server, evidenceRoot: string, mine: CanvasWorld, hidden: CanvasWorld, reads: CompanionReadHandlers, principal: PairedDevicePrincipal;
const engines: CompanionDaemonEngine[] = [];

async function refusal(work: () => unknown): Promise<{ code: string; message: string }> {
  try { await work(); } catch (error) { return { code: String((error as { code?: unknown }).code), message: (error as Error).message }; }
  throw new Error("expected a refusal");
}

beforeEach(() => {
  resetCanvasCachesForTest();
  store = openStore(":memory:");
  evidenceRoot = mkdtempSync(join(tmpdir(), "so-canvas-ev-"));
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
afterEach(async () => {
  while (engines.length > 0) engines.pop()!.handleRelayDisconnected();
  vi.unstubAllEnvs();
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  rmSync(evidenceRoot, { recursive: true, force: true });
  for (const one of [mine, hidden]) { rmSync(one.home, { recursive: true, force: true }); rmSync(one.repo, { recursive: true, force: true }); }
});

describe("the Canvas reads, as the phone's account", () => {
  const call = (method: string, params: Record<string, unknown> = {}) => reads.canvas!.call(principal, method, params);

  test("projects: only the account's; a hidden project answers exactly like a missing one, for every read", async () => {
    const { projects } = await call("canvas.projects") as { projects: { id: string; name: string; hasCanvas: boolean }[] };
    expect(projects.map(one => one.id)).toEqual([canvasProjectId(mine.repo)]);
    expect(projects[0]!.hasCanvas).toBe(true);
    const missing = await refusal(() => call("canvas.list", { project: "p0000000000000000" }));
    expect(missing).toEqual({ code: "not_found", message: "No such project." });
    const other = canvasProjectId(hidden.repo);
    expect(await refusal(() => call("canvas.list", { project: other }))).toEqual(missing);
    expect(await refusal(() => call("canvas.pins", { project: other }))).toEqual(missing);
    expect(await refusal(() => call("canvas.screen.thumb", { project: other, screen: "app:ios/inbox", variant: "light" }))).toEqual(missing);
    expect(await refusal(() => call("canvas.screen.image", { project: other, screen: "app:ios/inbox", variant: "light" }))).toEqual(missing);
    // The owner (no project limit) sees both.
    const alex = { ...principal, accountName: "alex" };
    const identity = store.workspaceIdentity();
    savePendingDevice(store.handle, { deviceId: "dev_alex", accountName: "alex", deviceName: "Alex's iPhone", phoneStaticPub: Buffer.alloc(32, 4), deviceRelayPub: Buffer.alloc(32, 5),
      devicePsk: Buffer.alloc(32, 6), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf("alex")!.generation, createdAt: new Date().toISOString() });
    expect(activatePendingDevice(store, "dev_alex", new Date())).toBe("activated");
    const both = await reads.canvas!.call({ ...alex, deviceId: "dev_alex" }, "canvas.projects", {}) as { projects: { id: string }[] };
    expect(both.projects.map(one => one.id).sort()).toEqual([canvasProjectId(mine.repo), other].sort());
  });

  test("the listing, a thumbnail that is a real image, and pins naming only a task the account can see", async () => {
    store.createTask({ id: "t-mine", title: "Roomier settings" }, T0);
    store.placeTask(store.refFor("built-in", "t-mine", "ours").id, mine.repo);
    store.createTask({ id: "t-hidden", title: "Secret work" }, T0);
    store.placeTask(store.refFor("built-in", "t-hidden", "ours").id, hidden.repo);
    writePin(mine.repo, "r-0000000001", { body: "Bigger tap target", surface: "ios", route: "app:ios/settings", state: "light", linkedTaskId: "t-mine" });
    writePin(mine.repo, "r-0000000002", { body: "Leaks a task name?", route: "/work", linkedTaskId: "t-hidden" });
    const project = canvasProjectId(mine.repo);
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
    const project = canvasProjectId(mine.repo);
    expect(await refusal(() => call("canvas.nope", { project }))).toMatchObject({ code: "invalid_params" });
    revokePairedDeviceRecord(store.handle, "dev_bea", new Date());
    expect(await refusal(() => call("canvas.list", { project }))).toEqual({ code: "standing_revoked", message: "This iPhone is no longer paired." });
  });

  test("the largest piece of an image, envelope included, fits the unary limit; a larger piece is refused", async () => {
    writeFileSync(join(mine.cache, "app", "ios", "s-aaaaaaaaaaaa", "inbox-light.png"), png(400, 400, [0, 0, 0], true));
    const project = canvasProjectId(mine.repo);
    const piece = await call("canvas.screen.image", { project, screen: "app:ios/inbox", variant: "light", offset: 0, length: CANVAS_CHUNK_BYTES }) as { length: number; total: number };
    expect(piece.length).toBe(CANVAS_CHUNK_BYTES);
    expect(Buffer.byteLength(JSON.stringify({ ok: true, result: piece }))).toBeLessThan(MAX_LOGICAL_UNARY_RESPONSE_BYTES);
    expect(await refusal(() => call("canvas.screen.image", { project, screen: "app:ios/inbox", variant: "light", offset: 0, length: CANVAS_CHUNK_BYTES + 1 }))).toMatchObject({ code: "invalid_params" });
  });
});

describe("over the daemon's wire", () => {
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

  test("without the Canvas handlers the routes are refused and hello names no feature", async () => {
    const { canvas: _canvas, ...plain } = reads;
    const { s, hello } = await phoneFor(plain);
    expect(hello["features"]).toBeUndefined();
    for (const method of PAIRED_DEVICE_CANVAS_ROUTES) expect(await s.call(method, {})).toEqual({ ok: false, code: "route_not_allowed" });
  });

  test("with them, hello says canvas.v1 and a full capture read in pieces over the wire matches its digest", async () => {
    writeFileSync(join(mine.cache, "app", "ios", "s-aaaaaaaaaaaa", "inbox-dark.png"), png(500, 520, [0, 0, 0], true));
    const { s, hello } = await phoneFor(reads);
    expect(hello["features"]).toEqual([CANVAS_FEATURE]);
    const project = canvasProjectId(mine.repo);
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
    // A hidden project over the wire: the same not_found as a missing one.
    expect(await s.call("canvas.list", { project: canvasProjectId(hidden.repo) })).toEqual({ ok: false, code: "not_found" });
  });
});
