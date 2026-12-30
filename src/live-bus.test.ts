/** Live views push on write (live-bus.ts): a committed write reaches every open task and flow page at once as one
 * opaque change; a rolled-back or quiet write says nothing; an idle open page does no database work; a slow page gets
 * one reload and closes; and the 30 s safety net heals a signal that never came. */
import { asTokenRequest, programSender } from "./remote-run.js";
import { EventEmitter, once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import type { DuplexOptions } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { flowTaskFixture } from "../test/flow-card-task.js";
import { createFlowRooms, flowFingerprint } from "./flow-live.js";
import { createLiveBus, createLiveRooms, followWorkspace, LiveStream, STREAM_LIMIT_BYTES, type LiveBus, type LiveViewer, type WorkspaceFollower, LiveConnection } from "./live-bus.js";
import { createLiveSender } from "./live-reply.js";
import { heartbeat } from "./runner.js";
import { openStore, type Store } from "./store.js";
import { createTaskRooms, taskFingerprint } from "./task-live.js";
import { prepareWorkspaceRevision } from "./workspace-revision.js";
import { requestContext } from "./server/request-context.js";

const now = new Date("2026-10-07T17:00:00Z");
let store: Store, fixture: ReturnType<typeof flowTaskFixture>, bus: LiveBus, follower: WorkspaceFollower, heard: string[];
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(now);
  store = openStore(":memory:");
  fixture = flowTaskFixture(store, now);
  const revision = prepareWorkspaceRevision(store);
  bus = createLiveBus();
  follower = followWorkspace(store, () => revision.current(), bus);
  heard = [];
  bus.subscribe(change => heard.push(change.revision));
});
afterEach(() => { follower.close(); store.close(); vi.restoreAllMocks(); vi.useRealTimers(); });

/** A page's open stream, as the room sees it. `writableLength` is what it holds unsent. */
/** Every event names its room; these tests join one room each. */
const withoutRoom = ({ room: _room, ...rest }: Record<string, unknown>): Record<string, unknown> => rest;
class Page extends EventEmitter {
  sent: string[] = [];
  writableEnded = false;
  destroyed = false;
  writableLength = 0;
  write(chunk: string) { this.sent.push(chunk); return true; }
  end(chunk?: string) { if (chunk !== undefined) this.sent.push(chunk); this.writableEnded = true; this.emit("close"); }
  events(name: string): unknown[] {
    return this.sent.filter(one => one.startsWith(`event: ${name}\n`)).map(one => withoutRoom(JSON.parse(one.split("\ndata: ")[1]!.trim())));
  }
}
const response = (page: Page) => page as unknown as ServerResponse;

describe("the bus", () => {
  test("publishes once after the outer commit, never for a rollback, and also for a write outside a transaction", () => {
    store.transact(() => {
      store.recordRunActivity(fixture.run, "command", now);
      store.transact(() => store.recordRunActivity(fixture.run, "edit", now));
      // Nothing is said before COMMIT.
      vi.advanceTimersByTime(1);
      expect(heard).toEqual([]);
    });
    vi.advanceTimersByTime(20);
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatch(/^v1:\d+$/);

    expect(() => store.transact(() => { store.recordRunActivity(fixture.run, "command", now); throw new Error("no"); })).toThrow("no");
    vi.advanceTimersByTime(1);
    expect(heard).toHaveLength(1);

    // An autocommit statement in this process (no transact) still reaches the bus.
    store.handle.prepare("UPDATE flow_card SET waiting = 'Moved' WHERE id = ?").run(fixture.card);
    vi.advanceTimersByTime(1);
    expect(heard).toHaveLength(2);
    expect(heard[1]).not.toBe(heard[0]);
  });

  test("the bus hears a write outside the request that made it, so no viewer is judged under that route's policy (#651)", async () => {
    // Real timers: only they carry the async context a deferred read would inherit.
    follower.close();
    vi.useRealTimers();
    follower = followWorkspace(store, () => prepareWorkspaceRevision(store).current(), bus);
    const contexts: unknown[] = [];
    const unhear = bus.subscribe(() => contexts.push(requestContext.getStore()));
    try {
      // Another person's login writes (its session row) inside its own request; the publish that follows must not carry it.
      requestContext.run({ actor: "operator:sam" } as unknown as Parameters<typeof requestContext.run>[0], () => {
        store.handle.prepare("UPDATE flow_card SET waiting = 'Moved by a login' WHERE id = ?").run(fixture.card);
      });
      await vi.waitFor(() => expect(contexts).toHaveLength(1));
      expect(contexts[0]).toBeUndefined();
    } finally { unhear(); }
  });

  test("a quiet write (a routine worker heartbeat) says nothing", () => {
    vi.advanceTimersByTime(1);
    const before = heard.length;
    expect(heartbeat(store, "builder", "fixture-runner", new Date(now.getTime() + 1_000)).ok).toBe(true);
    vi.advanceTimersByTime(1);
    expect(heard).toHaveLength(before);
  });

  test("another process's write is heard through the database's write-ahead log", () => {
    let wal: (() => void) | null = null;
    const revision = prepareWorkspaceRevision(store);
    const other = createLiveBus(), got: string[] = [];
    other.subscribe(change => got.push(change.revision));
    const watched = followWorkspace(store, () => revision.current(), other, { file: "/db/orders.db",
      watchFile: (path, listener) => { expect(path).toBe("/db/orders.db-wal"); wal = listener; return null; } });
    try {
      // Stand-in for the worker's commit: a raw write with this process's signal switched off.
      store.handle.exec("DROP TRIGGER temp.toolroll_live_written_update");
      store.handle.prepare("UPDATE flow_card SET waiting = 'From the worker' WHERE id = ?").run(fixture.card);
      vi.advanceTimersByTime(1);
      expect(got).toEqual([]);
      wal!();
      vi.advanceTimersByTime(1);
      expect(got).toHaveLength(1);
    } finally { watched.close(); }
  });
});

describe("rooms on the bus", () => {
  test("task and flow pages hear one change per write that touches them, without data, within the same turn", () => {
    const tasks = createTaskRooms(root => taskFingerprint(store, root, new Date()), { bus });
    const flows = createFlowRooms(flow => flowFingerprint(store, flow), { bus });
    const taskPage = new Page(), flowPage = new Page();
    try {
      tasks.join(fixture.id, { name: "alex", room: "", connection: new LiveConnection(response(taskPage)), valid: () => true });
      flows.join(fixture.flow, { name: "alex", card: null, editing: false, room: "", connection: new LiveConnection(response(flowPage)), valid: () => true });
      // Each kind of write the pages show: activity, progress, a question, a card moving, a comment.
      // What the agent did last shows on the task page only; progress shows on both.
      const writes: [string, () => void, boolean, boolean][] = [
        ["activity", () => store.recordRunActivity(fixture.run, "command", new Date()), true, false],
        ["progress", () => fixture.checkpoint(["completed", "current"]), true, true],
        ["card moved", () => store.handle.prepare("UPDATE flow_card SET stage = 'review', updated_at = ? WHERE id = ?").run(new Date(Date.now() + 1).toISOString(), fixture.card), false, true],
        ["comment", () => store.addFlowComment({ card: fixture.card, author: "alex", body: "Looks right", mentions: [] }, new Date()), false, true],
      ];
      for (const [what, write, task, flow] of writes) {
        const before = [taskPage.events("change").length, flowPage.events("change").length];
        vi.advanceTimersByTime(5);
        write();
        vi.advanceTimersByTime(1);
        expect(flowPage.events("change").length, `flow: ${what}`).toBe(before[1]! + (flow ? 1 : 0));
        expect(taskPage.events("change").length, `task: ${what}`).toBe(before[0]! + (task ? 1 : 0));
      }
      for (const page of [taskPage, flowPage]) for (const one of page.events("change").slice(1)) expect(Object.keys(one as object)).toEqual(["at", "revision"]);
    } finally { tasks.close(); flows.close(); }
  });

  test("the 30 s safety net heals a change whose signal never came", () => {
    let print = "a";
    const rooms = createTaskRooms(() => print, { bus: createLiveBus() });
    const page = new Page();
    rooms.join("t-1", { name: "alex", room: "", connection: new LiveConnection(response(page)), valid: () => true });
    print = "b"; // written, but the signal was dropped
    vi.advanceTimersByTime(29_000);
    expect(page.events("change")).toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    expect(page.events("change").at(-1)).toEqual({ at: "b", revision: null });
    // Between checks the page's connection sends keep-alives (every 15 s), not changes.
    expect(page.sent.filter(one => one === ": keep-alive\n\n")).toHaveLength(2);
    rooms.close();
  });

  test("a reader that asked for frames hears `hello` first and a named `tick` in place of each keep-alive, after the same proofs", () => {
    let valid = true;
    const rooms = createTaskRooms(() => "a", { bus: createLiveBus() });
    const framed = new Page(), plain = new Page();
    const withFrames = new LiveConnection(response(framed), { frames: true }), without = new LiveConnection(response(plain));
    withFrames.hello({ incarnation: "run-1", tick: 15_000 });
    without.hello({ incarnation: "run-1", tick: 15_000 });
    expect(framed.sent).toEqual([`event: hello\ndata: ${JSON.stringify({ incarnation: "run-1", tick: 15_000 })}\n\n`]);
    expect(plain.sent).toEqual([]);
    rooms.join("t-1", { name: "alex", room: "task:t-1", connection: withFrames, valid: () => valid });
    rooms.join("t-1", { name: "alex", room: "task:t-1", connection: without, valid: () => true });
    vi.advanceTimersByTime(150); // who is here settles first
    framed.sent = []; plain.sent = [];
    vi.advanceTimersByTime(15_000 - 150);
    expect(framed.sent).toEqual(["event: tick\ndata: {}\n\n"]);
    expect(plain.sent).toEqual([": keep-alive\n\n"]);
    // A lapsed viewer's tick is a delivery like any other: its room goes, and no tick follows.
    valid = false;
    framed.sent = [];
    vi.advanceTimersByTime(15_000);
    // A frames reader's room frames carry the server's order (`seq`, fluid pages 1b); the plain reader's are unchanged.
    expect(framed.sent).toEqual([expect.stringMatching(/^event: gone\ndata: \{"room":"task:t-1","seq":[1-9][0-9]*\}\n\n$/), "event: ended\ndata: {}\n\n"]);
    rooms.close();
  });

  test("a paused real socket ends below Node's drain threshold, leaves the room, and never blocks a fast peer", async () => {
    vi.useRealTimers();
    let print = "a";
    const limit = STREAM_LIMIT_BYTES;
    const rooms = createTaskRooms(() => print, { bus });
    const responses = new Map<string, ServerResponse>();
    const server = createServer((request, reply) => {
      reply.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
      reply.flushHeaders();
      const name = request.url!.slice(1);
      responses.set(name, reply);
      rooms.join("t-1", { name, room: "", connection: new LiveConnection(reply, { limitBytes: limit }), valid: () => true });
    });
    // Keep the slow reader paused, with almost no user-space receive buffer.
    // net.Socket hands its options to stream.Duplex, which @types/node's SocketConstructorOpts leaves out.
    const tiny: DuplexOptions = { readableHighWaterMark: 1 };
    const slow = new Socket(tiny);
    const quick = new Socket();
    let quickText = "";
    quick.on("data", chunk => { quickText = (quickText + chunk.toString()).slice(-65_536); });
    const quickSaw = async (text: string) => {
      while (!quickText.includes(text)) await once(quick, "data");
    };
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no loopback address");
      slow.connect(address.port, "127.0.0.1");
      await once(slow, "connect");
      slow.write("GET /alex HTTP/1.1\r\nHost: localhost\r\n\r\n");
      await once(slow, "readable");
      slow.pause();
      expect(slow.isPaused()).toBe(true);
      quick.connect(address.port, "127.0.0.1");
      await once(quick, "connect");
      quick.write("GET /robin HTTP/1.1\r\nHost: localhost\r\n\r\n");
      await quickSaw('"people":["alex"]');

      const reply = responses.get("alex")!;
      expect(limit).toBeLessThan(reply.writableHighWaterMark);
      const writes = vi.spyOn(reply, "write"), ends = vi.spyOn(reply, "end");
      // Each update fits the application cap. Wait for the fast socket's
      // receipt before the next, so only the paused reader builds a backlog.
      // Bound generated traffic to 16 MiB; no sleeps or synthetic drain.
      for (let index = 0; index < 8_192 && !reply.writableEnded; index += 1) {
        print = `${index}:${"x".repeat(2_000)}`;
        bus.publish({ revision: `v1:${index}` });
        await quickSaw(`"at":"${print}"`);
      }
      expect(reply.writableEnded).toBe(true);
      expect(reply.writableLength).toBeLessThan(reply.writableHighWaterMark);
      expect(writes.mock.results.length).toBeGreaterThan(1);
      expect(writes.mock.results.every(result => result.value === true)).toBe(true);
      expect(reply.listenerCount("drain")).toBe(0);
      expect(ends).toHaveBeenCalledExactlyOnceWith("event: reload\ndata: {}\n\n");
      expect(rooms.size()).toBe(1); // leave before the slow reader resumes
      const sent = writes.mock.calls.length;
      print = "after-overflow";
      bus.publish({ revision: "v1:after" });
      await quickSaw('"at":"after-overflow"');
      await quickSaw('"people":[]');
      expect(writes).toHaveBeenCalledTimes(sent);
      expect(ends).toHaveBeenCalledTimes(1);

      // Resume only after proving the stream ended without a drain. The
      // response's terminal frame and EOF arrive through the actual socket.
      let slowText = "";
      slow.on("data", chunk => { slowText += chunk.toString(); });
      const closed = once(slow, "end");
      slow.resume();
      await closed;
      expect(slowText.match(/event: reload\n/g)).toHaveLength(1);
      expect(slowText).not.toContain("after-overflow");
      rooms.close();
      expect(rooms.size()).toBe(0);
      expect(bus.listeners()).toBe(1); // only the fixture's observer remains
    } finally {
      slow.destroy(); quick.destroy(); rooms.close(); server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe("the bounded write path", () => {
  test.each(["event", "keep-alive"] as const)("%s checks the cap both before and after writing, and ends only once", kind => {
    for (const alreadyOver of [false, true]) {
      const page = new Page(), closed = vi.fn();
      const stream = new LiveStream(response(page), 32, closed);
      page.writableLength = alreadyOver ? 33 : 32;
      const write = vi.spyOn(page, "write").mockImplementation(chunk => {
        page.sent.push(chunk); page.writableLength += Buffer.byteLength(chunk); return true;
      });
      if (kind === "event") stream.send("change", {}); else stream.keepAlive();
      expect(write).toHaveBeenCalledTimes(alreadyOver ? 0 : 1);
      expect(page.events("reload")).toEqual([{}]);
      expect(stream.open).toBe(false);
      expect(page.writableEnded).toBe(true);
      stream.send("change", {}); stream.keepAlive();
      expect(write).toHaveBeenCalledTimes(alreadyOver ? 0 : 1);
      expect(page.events("reload")).toEqual([{}]);
      expect(closed).toHaveBeenCalledTimes(1);
      expect(page.listenerCount("drain")).toBe(0);
    }
  });

  test("overflow during the first frame releases the new room and its subscription", () => {
    const rooms = createTaskRooms(() => "a", { bus });
    const page = new Page();
    page.writableLength = 2;
    rooms.join("t-1", { name: "alex", room: "", connection: new LiveConnection(response(page), { limitBytes: 1 }), valid: () => true });
    expect(page.events("reload")).toEqual([{}]);
    expect(rooms.size()).toBe(0);
    expect(bus.listeners()).toBe(1);
    vi.advanceTimersByTime(30_000);
    expect(page.sent).toHaveLength(1);
  });
});

describe("one connection per page", () => {
  const raw = (page: Page) => page.sent.filter(one => one.startsWith("event: ")).map(one => [one.split("\n")[0]!.slice(7), JSON.parse(one.split("\ndata: ")[1]!.trim())]);

  test.each((["presence", "change"] as const).flatMap(frame =>
    (["expiry", "revocation", "proof failure"] as const).map(reason => ({ frame, reason }))))(
    "delayed $frame rechecks $reason at delivery and preserves other rooms and peers", ({ frame, reason }) => {
      const delay = frame === "presence" ? 150 : 1_000, expiresAt = Date.now() + delay;
      let revoked = false, print = "a";
      const valid = () => {
        if (reason === "proof failure" && revoked) throw new Error("Cannot read the session");
        return reason === "expiry" ? Date.now() < expiresAt : !revoked;
      };
      const rooms = createLiveRooms<string, LiveViewer>(() => print,
        frame === "presence" ? (viewers, me) => viewers.filter(one => one.name !== me).map(one => one.name) : null,
        { bus, minIntervalMs: frame === "change" ? delay : 0 });
      const shared = new Page(), alone = new Page(), peer = new Page();
      const connection = new LiveConnection(response(shared));
      const ended = vi.spyOn(alone, "end");
      try {
        rooms.join("private", { name: "alex", room: "task:private", connection, valid });
        rooms.join("private", { name: "robin", room: "task:private", connection: new LiveConnection(response(alone)), valid });
        rooms.join("private", { name: "sam", room: "task:private", connection: new LiveConnection(response(peer)), valid: () => true });
        rooms.join("other", { name: "alex", room: "task:other", connection, valid: () => true });
        if (frame === "change") {
          print = "b"; bus.publish({ revision: "v1:2" });
          expect(peer.events("change")).toEqual([{ at: "a", revision: null }, { at: "b", revision: "v1:2" }]);
          print = "c"; bus.publish({ revision: "v1:3" });
          print = "d"; bus.publish({ revision: "v1:4" });
          expect(peer.events("change")).toHaveLength(2);
        }
        for (const page of [shared, alone, peer]) page.sent = [];
        vi.advanceTimersByTime(delay - 1);
        expect(shared.sent).toEqual([]);
        expect(alone.sent).toEqual([]);
        expect(peer.sent).toEqual([]);
        revoked = true; // No bus signal: the queued callback must re-prove access itself.
        vi.advanceTimersByTime(1);

        const event = frame === "presence" ? "here" : "change";
        const data = frame === "presence" ? { people: [] } : { at: "d", revision: "v1:4" };
        expect(raw(alone)).toEqual([["gone", { room: "task:private" }], ["ended", {}]]);
        expect(raw(shared)).toEqual([["gone", { room: "task:private" }], [event, { room: "task:other", ...data }]]);
        expect(raw(peer)).toEqual([[event, { room: "task:private", ...data }]]);
        expect(ended).toHaveBeenCalledTimes(1);
        expect(connection.open).toBe(true);
        expect(connection.rooms).toBe(1);
        expect(rooms.size()).toBe(2);

        // The surviving room and peer continue through the next interval; the dropped viewer stays gone.
        print = "e"; bus.publish({ revision: "v1:5" });
        vi.advanceTimersByTime(delay);
        expect(raw(shared).filter(([kind]) => kind === "change").at(-1)).toEqual(["change", { room: "task:other", at: "e", revision: "v1:5" }]);
        expect(peer.events("change").at(-1)).toEqual({ at: "e", revision: "v1:5" });
        expect(raw(alone)).toEqual([["gone", { room: "task:private" }], ["ended", {}]]);
        rooms.close();
        const counts = [shared.sent.length, alone.sent.length, peer.sent.length];
        vi.advanceTimersByTime(30_000);
        expect([shared.sent.length, alone.sent.length, peer.sent.length]).toEqual(counts);
        expect(ended).toHaveBeenCalledTimes(1);
        expect(connection.open).toBe(false);
        expect(rooms.size()).toBe(0);
        expect(bus.listeners()).toBe(1);
      } finally { rooms.close(); }
    });

  test("a refusal nested in another keeps the outer one: the connection it closes still says `ended`", () => {
    const page = new Page();
    const connection = new LiveConnection(response(page));
    connection.refuse(() => { connection.refuse(() => {}); connection.close(); });
    expect(page.sent).toEqual(["event: ended\ndata: {}\n\n"]);
  });

  test.each([false, "throws"] as const)("initial frames fail closed when the proof is %s", proof => {
    const rooms = createTaskRooms(() => "private", { bus });
    const page = new Page();
    const connection = new LiveConnection(response(page));
    try {
      rooms.join("private", { name: "alex", room: "task:private", connection, valid: () => {
        if (proof === "throws") throw new Error("Cannot read the session");
        return proof;
      } });
      expect(raw(page)).toEqual([["gone", { room: "task:private" }], ["ended", {}]]);
      expect(connection.open).toBe(false);
      expect(rooms.size()).toBe(0);
      expect(bus.listeners()).toBe(1);
      vi.advanceTimersByTime(30_000);
      expect(page.sent).toHaveLength(2);
    } finally { rooms.close(); }
  });

  test.each([false, "throws"] as const)("a keep-alive is a delivery: a session that lapses with nothing written (proof %s) hears its room go, never the keep-alive", proof => {
    const expiresAt = Date.now() + 10_000;
    const valid = () => {
      if (Date.now() < expiresAt) return true;
      if (proof === "throws") throw new Error("Cannot read the session");
      return false;
    };
    const tasks = createTaskRooms(() => "a", { bus });
    const flows = createFlowRooms(() => "x", { bus });
    const lapsed = new Page(), shared = new Page(), peer = new Page();
    const alone = new LiveConnection(response(lapsed)), both = new LiveConnection(response(shared));
    try {
      tasks.join("private", { name: "alex", room: "task:private", connection: alone, valid });
      tasks.join("private", { name: "alex", room: "task:private", connection: both, valid });
      flows.join(7, { name: "alex", room: "flow:7", connection: both, valid: () => true, card: null, editing: false });
      tasks.join("private", { name: "sam", room: "task:private", connection: new LiveConnection(response(peer)), valid: () => true });
      vi.advanceTimersByTime(150); // who is here settles while everyone still proves
      for (const page of [lapsed, shared, peer]) page.sent = [];
      // No write and no safety net yet: the first keep-alive after the lapse is the next delivery.
      vi.advanceTimersByTime(15_000 - 150);
      // Its last room refused it: the stream says it ended, so the page stops instead of reconnecting at once.
      expect(lapsed.sent).toEqual([`event: gone\ndata: ${JSON.stringify({ room: "task:private" })}\n\n`, "event: ended\ndata: {}\n\n"]);
      expect(lapsed.writableEnded).toBe(true);
      expect(alone.open).toBe(false);
      // The same session's other room on another page still proves, so that page keeps its stream.
      expect(shared.sent).toEqual([`event: gone\ndata: ${JSON.stringify({ room: "task:private" })}\n\n`, ": keep-alive\n\n"]);
      expect(both.rooms).toBe(1);
      expect(peer.sent).toEqual([": keep-alive\n\n"]);
      vi.advanceTimersByTime(30_000);
      expect(lapsed.sent).toHaveLength(2);
      expect(shared.sent.filter(one => one.includes("task:private"))).toHaveLength(1);
      expect(tasks.size()).toBe(1);
      // A page that goes by itself is never told the stream ended.
      peer.end();
      expect(peer.sent.some(one => one.startsWith("event: ended"))).toBe(false);
      // Nor is one whose earlier room was refused, when its still-valid connection later closes for another reason.
      both.close();
      expect(shared.writableEnded).toBe(true);
      expect(shared.sent.some(one => one.startsWith("event: ended"))).toBe(false);
    } finally { tasks.close(); flows.close(); }
  });

});

describe("latency, on real timers and a real file", () => {
  test("a commit here and a commit from another connection both reach the bus within milliseconds; a rollback never does", async () => {
    vi.useRealTimers();
    const dir = mkdtempSync(join(tmpdir(), "so-live-latency-"));
    const file = join(dir, "orders.db");
    const local = openStore(file), other = openStore(file);
    const live = flowTaskFixture(local, now);
    const revision = prepareWorkspaceRevision(local), heard = createLiveBus(), times: number[] = [];
    let wake: (() => void) | null = null;
    heard.subscribe(() => { times.push(performance.now()); wake?.(); });
    const watched = followWorkspace(local, () => revision.current(), heard, { file });
    const next = (within: number) => new Promise<number>((resolve, reject) => {
      const at = performance.now();
      const timer = setTimeout(() => reject(new Error(`nothing heard within ${within} ms`)), within);
      wake = () => { clearTimeout(timer); wake = null; resolve(performance.now() - at); };
    });
    try {
      // This process: published on the next turn after COMMIT.
      let waiting = next(1_000);
      local.transact(() => local.recordRunActivity(live.run, "command", new Date()));
      expect(await waiting).toBeLessThan(50);
      // Another process (its own wrapped connection): its commit lands in the WAL and moves data_version here. The OS
      // file watch takes a moment to start (a live service's watch is long running), so the write waits for it.
      await new Promise(resolve => setTimeout(resolve, 250));
      waiting = next(2_000);
      other.raw().prepare("UPDATE flow_card SET waiting = 'From the worker' WHERE id = ?").run(live.card);
      expect(await waiting).toBeLessThan(1_000);
      // A rolled-back write says nothing.
      const count = times.length;
      expect(() => other.transact(() => { other.raw().prepare("UPDATE flow_card SET waiting = 'Never' WHERE id = ?").run(live.card); throw new Error("no"); })).toThrow("no");
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(times).toHaveLength(count);
    } finally { watched.close(); other.close(); local.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("a room whose read is costly", () => {
  test("receipts recheck access without rebuilding Work, mixed writes still refresh it", () => {
    let reads = 0, valid = true;
    const rooms = createLiveRooms<string, LiveViewer>(() => String(++reads), null,
      { bus, readSettleMs: 1_000, skipReceipts: store });
    const page = new Page();
    rooms.join("summary", { name: "reader", room: "summary", connection: new LiveConnection(response(page)), valid: () => valid });
    const joined = reads;
    const audit = (outcome: string, action = "chat thread read") => store.savepoint(() => store.recordAction({
      actor: "reader", repo: null, taskId: null, runId: null, action, outcome, source: "request", at: now.toISOString(),
    }));
    const receipt = () => {
      audit("requested");
      store.transact(() => store.handle.prepare("INSERT OR REPLACE INTO thread_read VALUES (?,?,?,?,?)")
        .run("lead:1", "reader", "lm:1", now.toISOString(), now.toISOString()));
      audit("accepted");
    };
    receipt();
    vi.advanceTimersByTime(1_001);
    expect(reads - joined).toBe(0);
    receipt();
    audit("accepted", "another change");
    vi.advanceTimersByTime(1_001);
    expect(reads - joined).toBe(1);
    store.recordRunActivity(fixture.run, "edit", now);
    vi.advanceTimersByTime(1);
    receipt();
    vi.advanceTimersByTime(1_001);
    expect(reads - joined).toBe(2);
    valid = false;
    receipt();
    vi.advanceTimersByTime(1);
    expect(page.events("gone")).toHaveLength(1);
    rooms.close();
  });

  test("reads once per settle window however many signals arrive, while every signal re-proves its viewers at once", () => {
    let reads = 0, proofs = 0, valid = true;
    const rooms = createLiveRooms<string, LiveViewer>(() => { reads += 1; return `print-${Math.floor(reads / 1000)}`; }, null, { bus, readSettleMs: 1_000 });
    const page = new Page();
    rooms.join("summary", { name: "alex", room: "summary", connection: new LiveConnection(response(page)), valid: () => { proofs += 1; return valid; } });
    const joined = reads;
    const proved = proofs;
    for (let index = 0; index < 100; index++) bus.publish({ revision: `v1:${index}` });
    expect(reads).toBe(joined);
    expect(proofs - proved).toBeGreaterThanOrEqual(100);
    vi.advanceTimersByTime(1_000);
    expect(reads - joined).toBe(1);
    // A viewer that stops passing hears gone at the next signal, before any read.
    valid = false;
    bus.publish({ revision: "v1:late" });
    expect(page.events("gone")).toHaveLength(1);
    expect(reads - joined).toBe(1);
    rooms.close();
  });
});

/** Fluid pages 1b: the order a handover compares, and `synced` after every room's first word. */
describe("order and synced, for a page handing over", () => {
  const frames = (page: Page) => page.sent.map(one => ({ event: /^event: (\S+)/.exec(one)?.[1], data: JSON.parse(one.split("\ndata: ")[1]!.trim()) as Record<string, unknown> }));

  test("a room's order is its own: other rooms' reads, presence and other people's activity never move it", () => {
    let state = "s1";
    const mine = createLiveRooms<string, LiveViewer>(() => state, null, { bus });
    const others = createLiveRooms<string, LiveViewer>(key => `${key}:${Math.random()}`, (viewers, me) => viewers.filter(one => one.name !== me).map(one => one.name), { bus });
    const page = new Page();
    mine.join("r", { name: "alex", room: "summary", connection: new LiveConnection(response(page), { frames: true }), valid: () => true });
    const [joined] = frames(page);
    // Twenty other people open and read twenty other rooms (each with presence) in the same instant.
    for (let one = 0; one < 20; one += 1) others.join(`t-${one}`, { name: `p${one}`, room: `task:t-${one}`, connection: new LiveConnection(response(new Page()), { frames: true }), valid: () => true });
    bus.publish({ revision: "v1:2" });
    state = "s2";
    bus.publish({ revision: "v1:3" });
    const [, next] = frames(page);
    // The clock stood still (fake timers): this room's next order is its last plus one, whatever happened elsewhere.
    expect(next!.data).toMatchObject({ at: "s2" });
    expect(next!.data["seq"]).toBe((joined!.data["seq"] as number) + 1);
    mine.close(); others.close();
  });

  test("two streams in one room hear each change with the order of the read it came from: equal for the same read, higher for a later one", () => {
    let state = "s1";
    const rooms = createLiveRooms<string, LiveViewer>(() => state, null, { bus });
    const a = new Page(), b = new Page();
    const first = new LiveConnection(response(a), { frames: true }), second = new LiveConnection(response(b), { frames: true });
    rooms.join("r", { name: "alex", room: "summary", connection: first, valid: () => true });
    vi.advanceTimersByTime(5_000);
    // The second joins later, but is handed the same read: the same order.
    rooms.join("r", { name: "alex", room: "summary", connection: second, valid: () => true });
    const [joinA] = frames(a), [joinB] = frames(b);
    expect(joinA!.data["seq"]).toBe(joinB!.data["seq"]);
    state = "s2";
    bus.publish({ revision: "v1:2" });
    const [, nextA] = frames(a), [, nextB] = frames(b);
    expect(nextA!.data).toMatchObject({ at: "s2" });
    expect(nextA!.data["seq"]).toBe(nextB!.data["seq"]);
    expect(nextA!.data["seq"] as number).toBeGreaterThan(joinA!.data["seq"] as number);
    rooms.close();
  });

  test("`synced` waits for a room's first delivery still on its way (a running reply's first snapshot), then goes once", async () => {
    vi.useRealTimers();
    const page = new Page();
    const connection = new LiveConnection(response(page), { frames: true, conn: "0123456789abcdef01234567" });
    connection.hello({ incarnation: "run-1", tick: 15_000 });
    const written = connection.holdSynced();
    // Chat's sender: one in flight, its standing re-proved first (asynchronously), then the snapshot.
    const sender = createLiveSender<{ text: string }>({ send: view => { connection.send("chat", "turn", view, 7); written(); }, standing: async () => true, spacingMs: 0 });
    sender.offer({ text: "thinking" });
    connection.synced();
    expect(page.sent.map(one => /^event: (\S+)/.exec(one)?.[1])).toEqual(["hello"]);
    await new Promise(done => setTimeout(done, 10));
    expect(frames(page).map(one => one.event)).toEqual(["hello", "turn", "synced"]);
    expect(frames(page)[1]!.data).toEqual({ room: "chat", text: "thinking", seq: 7 });
    // Later holds (a reply that starts after) never send it again.
    connection.holdSynced()();
    connection.synced();
    expect(frames(page).filter(one => one.event === "synced")).toHaveLength(1);
    void sender.close();
    connection.close();
  });

  test("with nothing on its way `synced` follows at once; a first delivery that never comes never lets it go (the page's own deadline decides)", () => {
    const quick = new Page(), stalled = new Page();
    const one = new LiveConnection(response(quick), { frames: true }), two = new LiveConnection(response(stalled), { frames: true });
    one.synced();
    expect(frames(quick).map(frame => frame.event)).toEqual(["synced"]);
    two.holdSynced();
    two.synced();
    vi.advanceTimersByTime(60_000);
    expect(frames(stalled).map(frame => frame.event)).not.toContain("synced");
    one.close(); two.close();
  });
});

test("a summary waits for its reader, coalesces changes, and drops late or revoked deliveries", async () => {
  const pending: Array<(data: string) => void> = [];
  const sources: (string | null)[] = [];
  const rooms = createLiveRooms<string, LiveViewer>({ read: () => {
    sources.push(programSender());
    return new Promise<string>(resolve => pending.push(resolve));
  } }, null, { bus });
  const page = new Page(), connection = new LiveConnection(response(page), { frames: true });
  let valid = true;
  const join = (connection: LiveConnection) => rooms.join("scope", { name: "alex", room: "summary", connection, valid: () => valid });
  try {
    asTokenRequest(() => join(connection), "alex");
    connection.synced();
    expect(page.sent).toEqual([]);
    for (let i = 0; i < 5; i++) bus.publish({ revision: String(i) });
    expect(pending).toHaveLength(1);
    pending[0]!("obsolete");
    await vi.advanceTimersByTimeAsync(0);
    expect(page.sent).toEqual([]);
    expect(pending).toHaveLength(2);
    expect.soft(sources).toEqual([null, null]);
    pending[1]!("current");
    await vi.advanceTimersByTimeAsync(0);
    expect(page.sent.map(one => /^event: (\S+)/.exec(one)?.[1])).toEqual(["change", "synced"]);
    const next = new Page();
    join(new LiveConnection(response(next)));
    expect(next.sent).toEqual([]);
    valid = false;
    pending[2]!("private");
    await vi.advanceTimersByTimeAsync(0);
    expect(next.sent.join("")).not.toMatch(/private|current/);
    expect(rooms.size()).toBe(0);
  } finally { rooms.close(); }
});
