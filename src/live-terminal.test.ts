/**
 * Live terminals (docs/plans/live-terminal.md): a real pty in its own worktree, scrollback replay, strict frames,
 * the session cap, and a close that takes the whole process group.
 */
import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { terminalDatabase } from "../test/terminal-database.js";
import { execFileSync, spawn as spawnChild } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { fakePid } from "../test/fake-pid.js";
import { createRequire } from "node:module";
import { CLOSE_GRACE_MS, dropPendingInput, MIRROR_PAUSE_CHARS, VIEWER_PAUSE_BYTES, resolveLoginShell, takeOverAgentEnvironment, trustedPath, loadPtySpawn, MAX_PENDING_INPUT, membersOf, parseTerminalFrame, pendingInputOf, readProcessTable, ScreenMirror, TerminalHost, type PtySpawn, type TerminalControl, type TerminalLedger } from "./live-terminal.js";
import { resolveEngineBinary } from "./engine-launch.js";
import { folderOf, hiddenNeighbourInOutsideSession, hiddenOrphan, hiddenOrphanUnderSubreaper, lineOf, over, parentOf, waitUntil, type OrphanFacts } from "../test/hidden-orphan.js";
import { INSIDE_FENCE } from "../test/inside-fence.js";

const ALEX = { name: "alex", generation: 1 };
let spawn: PtySpawn | null = null;
beforeAll(() => { spawn = loadPtySpawn(); });

describe("frames", () => {
  test("input and resize, exactly", () => {
    expect(parseTerminalFrame(JSON.stringify({ t: "in", d: "ls\r" }))).toEqual({ t: "in", d: "ls\r" });
    expect(parseTerminalFrame(JSON.stringify({ t: "resize", cols: 80, rows: 24 }))).toEqual({ t: "resize", cols: 80, rows: 24 });
  });
  test("anything else is refused", () => {
    for (const bad of ["", "nope", "[]", "null", '{"t":"in"}', '{"t":"in","d":1}', '{"t":"in","d":"x","x":1}', '{"t":"resize","cols":1,"rows":24}',
      '{"t":"resize","cols":80,"rows":201}', '{"t":"resize","cols":80.5,"rows":24}', '{"t":"kill"}']) expect(parseTerminalFrame(bad)).toBeNull();
    expect(parseTerminalFrame(JSON.stringify({ t: "in", d: "x".repeat(70_000) }))).toBeNull();
  });
});

describe("the screen a later page gets", () => {
  test("phone replay shortens history without changing the mirror and separates blank from serialization failure", async () => {
    const mirror = new ScreenMirror(500, 200, 300);
    const snapshot = () => new Promise<[string | null, boolean]>(resolve =>
      mirror.phoneSnapshot((screen, shortened) => resolve([screen, shortened])));
    try {
      expect(await snapshot()).toEqual(["", false]);
      for (let i = 0; i < 460; i++) mirror.write("x".repeat(499) + "\r\n");
      const [screen, shortened] = await snapshot();
      expect(shortened).toBe(true);
      expect(Buffer.byteLength(screen!)).toBeLessThanOrEqual(192 * 1024);
      expect((await new Promise<string>(done => mirror.snapshot(done))).length).toBeGreaterThan(192 * 1024);
      const serializer = (mirror as unknown as { serializer: { serialize(): string } }).serializer;
      vi.spyOn(serializer, "serialize").mockImplementation(() => { throw new Error("bad screen"); });
      expect((await snapshot())[0]).toBeNull();
    } finally { mirror.dispose(); }
  });

  test("the visible screen reads a hint in an empty prompt as empty, and typed text as typed", async () => {
    const draw = async (text: string) => {
      const mirror = new ScreenMirror(60, 3, 10);
      mirror.write(text);
      await vi.waitFor(() => expect(mirror.pending).toBe(0));
      const seen = mirror.visibleText().split("\n")[0]!.trimEnd();
      mirror.dispose();
      return seen;
    };
    expect(await draw("❯ \x1b[7mT\x1b[27m\x1b[2mry \"fix lint errors\"\x1b[22m")).toBe("❯");
    expect(await draw("❯ \x1b[2mTry \"fix lint errors\"\x1b[22m")).toBe("❯");
    expect(await draw("❯ fix it\x1b[7m \x1b[27m")).toBe("❯ fix it");
    expect(await draw("❯ \x1b[7mf\x1b[27mix it")).toBe("❯ fix it");
    expect(await draw("❯ \x1b[7mf\x1b[27m")).toBe("❯ f");
    expect(await draw("❯ fix\x1b[2m it with tests\x1b[22m")).toBe("❯ fix it with tests");
  });

  test("is the screen and its kept lines, with an escape sequence written in pieces whole", async () => {
    const mirror = new ScreenMirror(20, 3, 10);
    for (let n = 0; n < 30; n += 1) mirror.write(`row-${n}\r\n`);
    mirror.write("\u001b[3");
    mirror.write("1mred\u001b[0m");
    const screen = await new Promise<string>(done => mirror.snapshot(done));
    expect(screen).toContain("row-29");
    expect(screen).not.toContain("row-5\r");
    expect(screen).toContain("\u001b[31mred");
    mirror.dispose();
  });

  test("shadow-tracks Kitty keyboard stacks across normal and alternate buffers without adding bytes when inactive", async () => {
    const mirror = new ScreenMirror(80, 10, 50);
    const snap = () => new Promise<string>(done => mirror.snapshot(done));
    const phone = () => new Promise<[string | null, boolean]>(done => mirror.phoneSnapshot((s, short) => done([s, short])));
    try {
      mirror.write("plain\r\n");
      const plain = await snap();
      expect(plain).not.toContain("\x1b[>");
      expect(plain).not.toContain("\x1b[=");

      mirror.write("\x1b]0;title [>1u ignored\x07");
      expect(await snap()).not.toContain("\x1b[>1u");

      mirror.write("\x1b[>1");
      mirror.write("u");
      expect(await snap()).toContain("\x1b[>1u");

      mirror.write("\x1b[=2;2u");
      expect(await snap()).toContain("\x1b[>3u");

      mirror.write("\x1b[?1049h\x1b[>5u");
      const altSnap = await snap();
      expect(altSnap).toContain("\x1b[>5u");
      expect(altSnap).toContain("\x1b[>3u");
      expect(altSnap.indexOf("\x1b[>3u")).toBeLessThan(altSnap.indexOf("\x1b[?1049h"));

      mirror.write("\x1b[?1049l");
      const backSnap = await snap();
      expect(backSnap).toContain("\x1b[>3u");
      expect(backSnap).not.toContain("\x1b[>5u");

      for (let i = 1; i <= 20; i += 1) mirror.write(`\x1b[>${i}u`);
      mirror.write("\x1b[<16u");
      expect(await snap()).toContain("\x1b[=4u");

      mirror.write("\x1b[<u");
      expect(await snap()).not.toContain("\x1b[=4u");
      mirror.write("\x1b[>7u\x1bc");
      const resetSnap = await snap();
      expect(resetSnap).not.toContain("\x1b[>");
      expect(resetSnap).not.toContain("\x1b[=");

      mirror.write("\x1b[>1u");
      for (let i = 0; i < 40; i += 1) mirror.write("y".repeat(79) + "\r\n");
      const [phoneScreen] = await phone();
      expect(phoneScreen).not.toBeNull();
      expect(Buffer.byteLength(phoneScreen!)).toBeLessThanOrEqual(192 * 1024);
      expect(phoneScreen!).toContain("\x1b[>1u");
    } finally { mirror.dispose(); }
  });
});

describe.skipIf(process.platform === "win32")("a terminal host", () => {
  let dir: string, repo: string, databaseFile: string, host: TerminalHost;
  const events: string[] = [];
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-term-")));
    databaseFile = terminalDatabase(dir);
    repo = join(dir, "repo");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base"]);
    events.length = 0;
    host = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "live"), closeGraceMs: 300,
      programs: { shell: { file: "/bin/sh", args: [] }, claude: { file: "/bin/cat", args: [] } },
      env: () => ({ PATH: process.env["PATH"] ?? "", HOME: dir }), record: (event, one) => events.push(`${event}:${one.program}`) });
  });
  afterEach(async () => { await host.stop(); rmSync(dir, { recursive: true, force: true }); });

  const watcher = () => {
    const seen = { out: "", controls: [] as TerminalControl[] };
    return { seen, viewer: { output: (data: Buffer) => { seen.out += data.toString(); }, control: (message: TerminalControl) => { seen.controls.push(message); } } };
  };
  const until = async (check: () => boolean, ms = 4000) => {
    const end = Date.now() + ms;
    while (!check()) { if (Date.now() > end) throw new Error("timed out"); await new Promise(resolve => setTimeout(resolve, 20)); }
  };

  test("passive replay precedes a concurrent grid change and only one same-account claim wins", async () => {
    const { id } = await host.start(ALEX, repo, "claude");
    const events: number[] = [];
    const phone = () => ({ ...watcher().viewer, passive: {
      replay: (g: { revision: number }) => events.push(g.revision),
      grid: (g: { revision: number }) => events.push(g.revision),
      failed: () => events.push(-1),
    } });
    const a = phone(), b = phone(), mac = watcher();
    const detach = host.attach(id, a);
    host.resize(id, 121, 25);
    await until(() => events.length >= 2);
    expect(events).toEqual([1, 2]);
    expect(host.writerState(id)).toEqual({ epoch: 1, identity: null });
    expect(host.takeControl(id, a)).toBe(false);
    host.attach(id, mac.viewer);
    expect(host.isController(id, mac.viewer)).toBe(true);
    host.attach(id, b);
    const expected = host.writerState(id)!;
    expect(host.claim(id, a, { ...expected, identity: null })).toBe(false);
    expect([a, b].map(v => host.claim(id, v, expected))).toEqual([true, false]);
    expect(host.writerLive(id, a, expected.epoch)).toBe(false);
    detach();
    expect(host.controlState(id)?.controller).toBeNull();
    expect(host.claim(id, b, expected)).toBe(false);
  });

  test("one-use reservations pin the commit and a revoked start never spawns", async () => {
    const ticket = host.reserveStart(host.reviewedCommit(repo));
    let checks = 0;
    const attempt = () => host.start(ALEX, repo, "shell", undefined, () => ++checks === 2 ? "revoked" : null, null, ticket);
    await expect(attempt()).rejects.toThrow("revoked");
    await expect(attempt()).rejects.toThrow(/reservation/);
    expect(events).toEqual([]);
    expect(host.get(ticket.id)).toBeNull();
  });

  test("runs in its own worktree on its own branch, and echoes what is typed", async () => {
    const started = await host.start(ALEX, repo, "claude");
    expect(started.branch).toMatch(/^toolroll\/live-[0-9a-f]{12}$/);
    expect(existsSync(started.worktree)).toBe(true);
    expect(execFileSync("git", ["-C", started.worktree, "branch", "--show-current"]).toString().trim()).toBe(started.branch);
    const { seen, viewer } = watcher();
    host.attach(started.id, viewer);
    await until(() => seen.controls.length > 0);
    expect(seen.controls[0]).toMatchObject({ t: "hello", program: "claude", ended: false });
    host.input(started.id, "hello there\r");
    await until(() => seen.out.includes("hello there"));
    expect(events).toEqual(["start:claude"]);
  });

  test("a page that attaches later gets the screen first, then hello", async () => {
    const started = await host.start(ALEX, repo, "shell");
    host.input(started.id, "echo mark-$((6*7))\n");
    const first = watcher();
    host.attach(started.id, first.viewer);
    await until(() => first.seen.out.includes("mark-42"));
    const late = watcher();
    host.attach(started.id, late.viewer);
    await until(() => late.seen.controls.length > 0);
    expect(late.seen.out).toContain("mark-42");
    expect(late.seen.controls[0]?.t).toBe("hello");
  });

  test("a full-screen program comes back as its screen: alternate screen and modes, nothing cut mid-sequence", async () => {
    const started = await host.start(ALEX, repo, "shell");
    const first = watcher();
    host.attach(started.id, first.viewer);
    // Lots of history, then a full-screen program's alternate screen with bracketed paste on.
    host.input(started.id, "i=0; while [ $i -lt 3000 ]; do echo history-line-$i; i=$((i+1)); done; printf '\\033[?1049h\\033[2J\\033[Hfull-screen-app\\033[?2004h'\n");
    // The program's own switch to its alternate screen (the typed command's echo holds only its spelling, not the byte).
    await until(() => first.seen.out.includes("\u001b[?1049h") && first.seen.out.includes("\u001b[?2004h"), 10_000);
    const late = watcher();
    host.attach(started.id, late.viewer);
    await until(() => late.seen.controls.length > 0);
    expect(late.seen.out).toContain("\u001b[?1049h");
    expect(late.seen.out).toContain("full-screen-app");
    expect(late.seen.out).toContain("\u001b[?2004h");
    expect(late.seen.out).toContain("history-line-2999");
  });

  // The release check runs inside the plane's macOS fence, which can't nest a sandbox or observe other processes; CI (Linux, and the tag's macOS jobs) runs these unfenced.
  test.skipIf(INSIDE_FENCE)("close ends the whole process group, and says so", async () => {
    const started = await host.start(ALEX, repo, "shell");
    const { seen, viewer } = watcher();
    host.attach(started.id, viewer);
    // A background child that ignores SIGHUP is still in the group: SIGKILL after the grace takes it.
    host.input(started.id, "trap '' HUP; sleep 60 & echo child=$!\n");
    await until(() => /child=\d+/.test(seen.out));
    const child = Number(/child=(\d+)/.exec(seen.out)![1]);
    await host.close(started.id);
    await until(() => { try { process.kill(child, 0); return false; } catch { return true; } });
    expect(seen.controls.at(-1)?.t).toBe("exit");
    expect(host.get(started.id)).toMatchObject({ endedBy: "owner" });
    expect(host.list("alex")).toHaveLength(1);
    expect(host.list("someone-else")).toHaveLength(0);
  });

  // The release check runs inside the plane's macOS fence, which can't nest a sandbox or observe other processes; CI (Linux, and the tag's macOS jobs) runs these unfenced.
  test.skipIf(INSIDE_FENCE)("a program that ignores SIGHUP is killed after the grace", async () => {
    const started = await host.start(ALEX, repo, "shell");
    const { seen, viewer } = watcher();
    host.attach(started.id, viewer);
    // The shell works the number out, so the terminal's echo of this line is not its answer.
    host.input(started.id, "trap '' HUP; echo armed-$((6*7))\n");
    await until(() => seen.out.includes("armed-42"));
    const at = performance.now();
    await host.close(started.id);
    expect(performance.now() - at).toBeGreaterThanOrEqual(250);
    expect(host.get(started.id)).toMatchObject({ cleanup: "clean" });
    expect(host.get(started.id)!.exit).not.toBeNull();
  });

  test("a sustained stream keeps both sides bounded: the program pauses while a page is backed up or attaching, resumes once drained", async () => {
    const flowHost = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "live-flow"), closeGraceMs: 300,
      programs: { shell: { file: "/usr/bin/yes", args: ["a sustained stream of output, line after line"] } }, env: () => ({ PATH: process.env["PATH"] ?? "", HOME: dir }) });
    try {
      const started = await flowHost.start(ALEX, repo, "shell");
      let received = 0, backlog = 0, overflowed = 0;
      // A page whose connection takes nothing while `backlog` says so (a socket's buffered amount).
      flowHost.attach(started.id, { output: data => { received += data.byteLength; backlog += data.byteLength; }, control: () => {}, backlog: () => backlog, overflow: () => { overflowed += 1; } });
      // Paused because the page is backed up (the fact this checks; not the brief pause while it attaches, after which
      // the program rightly resumes for a page that has taken nothing yet): the page holds past the high mark.
      await until(() => flowHost.paused(started.id) && backlog > VIEWER_PAUSE_BYTES);
      // What reached the page is bounded by the mark plus the one read that crossed it (a pty read is at most 64 KiB).
      expect(backlog).toBeLessThanOrEqual(VIEWER_PAUSE_BYTES + 64 * 1024);
      // Paused: nothing more arrives while it stays backed up, and the mirror's unparsed output stays under its mark.
      const held = received;
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(flowHost.paused(started.id)).toBe(true);
      expect(received - held).toBeLessThan(256 * 1024);
      expect(flowHost.mirrorPending(started.id)).toBeLessThanOrEqual(MIRROR_PAUSE_CHARS + 1024 * 1024);
      // Drained: it resumes, and with a page that keeps up the stream flows while the mirror stays bounded.
      // More than one full mark arrives only if it resumed; a look at `paused` can miss it, as the page fills again at once.
      let peak = 0;
      const resumed = received;
      backlog = 0;
      const drain = setInterval(() => { backlog = 0; peak = Math.max(peak, flowHost.mirrorPending(started.id)); }, 5);
      await until(() => received - resumed > 2 * VIEWER_PAUSE_BYTES).catch(error => { clearInterval(drain); throw error; });
      const before = received;
      await new Promise(resolve => setTimeout(resolve, 400));
      clearInterval(drain);
      expect(received).toBeGreaterThan(before);
      expect(peak).toBeLessThanOrEqual(MIRROR_PAUSE_CHARS + 1024 * 1024);
      expect(overflowed).toBe(0);
    } finally {
      await flowHost.stop();
    }
  });

  test("a page attaching is never held without bound: past the hold, it is closed plainly", async () => {
    const loud = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "live-hold"), closeGraceMs: 300,
      programs: { shell: { file: "/usr/bin/yes", args: ["output while a page attaches"] } }, env: () => ({ PATH: process.env["PATH"] ?? "", HOME: dir }) });
    try {
      const started = await loud.start(ALEX, repo, "shell");
      // A page whose screen is never ready, on a pty that ignores pause (one that wrote it all before the pause took).
      const session = (loud as unknown as { sessions: Map<string, { pty: { pause?: () => void } | null; screen: { snapshot: (done: (s: string) => void) => void } }> }).sessions.get(started.id)!;
      session.screen.snapshot = () => { /* never ready */ };
      session.pty!.pause = () => { /* ignored */ };
      let overflowed = 0;
      loud.attach(started.id, { output: () => {}, control: () => {}, overflow: () => { overflowed += 1; } });
      await until(() => overflowed === 1, 8000);
      expect(loud.viewerCount(started.id)).toBe(0);
    } finally {
      await loud.stop();
    }
  });

  test("at most four pages attach to one terminal", async () => {
    const started = await host.start(ALEX, repo, "shell");
    for (let n = 0; n < 4; n += 1) host.attach(started.id, watcher().viewer);
    expect(() => host.attach(started.id, watcher().viewer)).toThrow(/open in 4 places/);
  });

  test("a project whose git config can run a command starts nothing (hardened git)", async () => {
    execFileSync("git", ["-C", repo, "config", "core.pager", "touch /tmp/so-pwned"]);
    await expect(host.start(ALEX, repo, "shell")).rejects.toThrow(/won't run git in this project: .*core\.pager/);
    expect(host.list("alex")).toHaveLength(0);
    expect(execFileSync("git", ["-C", repo, "worktree", "list"]).toString().trim().split("\n")).toHaveLength(1);
  });

  const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

  // The release check runs inside the plane's macOS fence, which can't nest a sandbox or observe other processes; CI (Linux, and the tag's macOS jobs) runs these unfenced.
  test.skipIf(INSIDE_FENCE)("a program that ends on its own takes its jobs with it, so its worktree can go (round 2, finding 2)", async () => {
    const started = await host.start(ALEX, repo, "shell");
    const { seen, viewer } = watcher();
    host.attach(started.id, viewer);
    host.input(started.id, "(trap '' HUP; exec sleep 60) & echo child=$! ; sleep 1; exit\n");
    await until(() => /child=\d+/.test(seen.out));
    const child = Number(/child=(\d+)/.exec(seen.out)![1]);
    await until(() => host.get(started.id)!.cleanup !== null);
    expect(host.get(started.id)).toMatchObject({ cleanup: "clean", endedBy: null });
    expect(gone(child)).toBe(true);
    await host.remove(started.id);
  });

  // The release check runs inside the plane's macOS fence, which can't nest a sandbox or observe other processes; CI (Linux, and the tag's macOS jobs) runs these unfenced.
  test.skipIf(INSIDE_FENCE)("a child started during the close is caught too (round 2, finding 3)", async () => {
    // Once the terminal's programs were told to end, the list of processes is read only when the job has started its
    // child, however long a loaded machine takes to run its trap.
    let hungUp = false, late = "";
    const slow = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "slow"), closeGraceMs: 300, programs: { shell: { file: "/bin/sh", args: [] } }, env: () => ({ PATH: process.env["PATH"] ?? "", HOME: dir }),
      processes: () => {
        if (hungUp) execFileSync("/bin/sh", ["-c", 'until [ -s "$0" ]; do sleep 0.02; done', late], { timeout: 30_000 });
        return readProcessTable();
      } });
    try {
      const started = await slow.start(ALEX, repo, "shell");
      late = join(started.worktree, "late.txt");
      const { seen, viewer } = watcher();
      slow.attach(started.id, viewer);
      // "armed-42" is printed by the job itself once its trap is set: the terminal's echo of the typed line says
      // "armed-$((6*7))", so a close can't start before the shell has run the line (it once did, and raced it).
      slow.input(started.id, `(trap 'sleep 61 & echo $! > ${late}' HUP; echo armed-$((6*7)); while :; do sleep 0.1; done) &\n`);
      await until(() => seen.out.includes("armed-42"));
      const kill = process.kill.bind(process);
      vi.spyOn(process, "kill").mockImplementation((pid, name) => { if (name === "SIGHUP") hungUp = true; return kill(pid, name); });
      await slow.close(started.id).finally(() => vi.restoreAllMocks());
      expect(gone(Number(readFileSync(late, "utf8")))).toBe(true);
      expect(slow.get(started.id)).toMatchObject({ cleanup: "clean" });
    } finally { await slow.stop(); }
  });

  test.skipIf(INSIDE_FENCE).each([["", 0], [", though the computer's clock jumps meanwhile", 60_000]])("a job that saves as its terminal closes gets the whole grace, though the shell is gone at once%s", async (_, jump) => {
    const slow = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "saving"), closeGraceMs: CLOSE_GRACE_MS, programs: { shell: { file: "/bin/sh", args: [] } }, env: () => ({ PATH: process.env["PATH"] ?? "", HOME: dir }) });
    try {
      const started = await slow.start(ALEX, repo, "shell");
      const { seen, viewer } = watcher();
      slow.attach(started.id, viewer);
      // Beside it, one that never leaves on its own: it is ended when the grace is over, and with it the terminal.
      slow.input(started.id, `(trap '' HUP; while :; do sleep 0.1; done) & (trap 'sleep 1; echo saved > saved.txt; exit' HUP; echo armed-$((6*7)); while :; do sleep 0.1; done) &\n`);
      await until(() => seen.out.includes("armed-42"));
      const now = Date.now, at = now();
      if (jump > 0) vi.spyOn(Date, "now").mockImplementation(() => now() + (now() > at + 400 && now() < at + 900 ? jump : 0));
      await slow.close(started.id).finally(() => vi.restoreAllMocks());
      expect(readFileSync(join(started.worktree, "saved.txt"), "utf8")).toBe("saved\n");
      expect(slow.get(started.id)).toMatchObject({ cleanup: "clean" });
    } finally { await slow.stop(); }
  });

  // A real process stands in for "someone else's": the injected table says what the sweep sees of it. Never signalled.
  type Inner = { sessions: Map<string, { id: string; leader: number; tty: string | null; known: Map<number, string> }> };
  const bystander = () => spawnChild("/bin/sleep", ["30"], { stdio: "ignore" });
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  test.skipIf(INSIDE_FENCE)("a pid used again between the read and the signal is never signalled, and the close is uncertain", async () => {
    const other = bystander();
    let phase: "running" | "observed" | "reused" = "running";
    const real = await import("./live-terminal.js");
    const host2 = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "reused-pid"), closeGraceMs: 200, programs: { shell: { file: "/bin/sleep", args: ["30"] } }, env: () => ({ PATH: "" }),
      processes: () => {
        const table = real.readProcessTable();
        if (table === null || phase === "running") return table;
        const session = [...(host2 as unknown as Inner).sessions.values()][0]!;
        // First read of the close: the program's child. Every read after: the same pid, started later, nobody's child.
        table.set(other.pid!, phase === "observed" ? { ppid: session.leader, uid: process.getuid!(), tty: "??", started: "Tue Oct 20 10:00:00 2026" } : { ppid: 1, uid: process.getuid!(), tty: "??", started: "Tue Oct 20 11:00:00 2026" });
        phase = "reused";
        return table;
      } });
    try {
      const started = await host2.start(ALEX, repo, "shell");
      phase = "observed";
      await host2.close(started.id);
      expect(alive(other.pid!)).toBe(true);
      expect(host2.get(started.id)).toMatchObject({ cleanup: "uncertain" });
    } finally { await host2.stop(); other.kill("SIGKILL"); }
  });

  test.skipIf(INSIDE_FENCE)("a process on its terminal's device after the program ended, never noted, is never signalled; the close is uncertain", async () => {
    const other = bystander();
    let ended = false;
    const real = await import("./live-terminal.js");
    const host2 = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "reused-tty"), closeGraceMs: 200, programs: { shell: { file: "/bin/sh", args: ["-c", "exit 0"] } }, env: () => ({ PATH: "" }),
      processes: () => {
        const table = real.readProcessTable();
        if (table === null || !ended) return table;
        const session = [...(host2 as unknown as Inner).sessions.values()][0]!;
        // The device given out again: someone else's process, on it, started just after the program ended.
        table.set(other.pid!, { ppid: 1, uid: process.getuid!(), tty: session.tty ?? "ttys999", started: new Date().toString() });
        return table;
      } });
    try {
      const started = await host2.start(ALEX, repo, "shell");
      const session = (host2 as unknown as Inner).sessions.get(started.id)!;
      expect(session.tty).not.toBeNull();
      ended = true;
      await until(() => host2.get(started.id)?.cleanup != null, 10_000);
      expect(alive(other.pid!)).toBe(true);
      expect(host2.get(started.id)).toMatchObject({ cleanup: "uncertain" });
    } finally { await host2.stop(); other.kill("SIGKILL"); }
  });

  const LONG_AGO = "Tue Oct 20 10:00:00 2026", LATER = "Tue Oct 20 11:00:00 2100", LATEST = "Tue Oct 20 12:00:00 2100";

  test.skipIf(INSIDE_FENCE)("a new terminal given the closed one's device never keeps the closed one from being clean and removed", async () => {
    // One more of its own processes, listed until the second terminal is there: the close is still going by then. That one
    // is real; the system gives it whichever device is free, usually the closed one's, and here it is always listed on that.
    let held = true;
    const own = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "next-tty"), closeGraceMs: 10_000,
      programs: { shell: { file: "/bin/sh", args: [] } }, env: () => ({ PATH: process.env["PATH"] ?? "" }),
      processes: () => {
        const table = readProcessTable();
        const [first, second] = (own as unknown as Inner).sessions.values();
        if (table === null || first === undefined) return table;
        if (held) table.set(fakePid(7), { ppid: first.leader, uid: process.getuid!(), tty: "??", started: LATER });
        if (second !== undefined) for (const row of table.values()) if (row.tty === second.tty) row.tty = first.tty!;
        return table;
      } });
    try {
      const first = await own.start(ALEX, repo, "shell");
      const { seen, viewer } = watcher();
      own.attach(first.id, viewer);
      await until(() => seen.out !== "");
      const closed = own.close(first.id);
      await until(() => own.get(first.id)!.endedAt !== null);
      const second = await own.start(ALEX, repo, "shell");
      held = false;
      await closed;
      expect(own.get(first.id)).toMatchObject({ cleanup: "clean" });
      expect(alive((own as unknown as Inner).sessions.get(second.id)!.leader)).toBe(true);
      expect(own.get(second.id)).toMatchObject({ endedAt: null });
      await own.remove(first.id);
      expect(existsSync(first.worktree)).toBe(false);
    } finally { await own.stop(); }
  });

  // Who holds the device after the program ended, as the process table shows their parents. Never signalled either way.
  test.skipIf(INSIDE_FENCE).each([
    ["whose parents were there before it, is someone else's", [[9, LATER], [1, LONG_AGO]], process.platform === "darwin" ? "clean" : "uncertain"],
    ["of a server started since, whose own parent is gone, may come from it", [[9, LATER], [1, LATER]], "uncertain"],
    ["whose parent's number was used again, may come from it", [[9, LATER], [9, LATEST], [1, LONG_AGO]], "uncertain"],
    ["whose parent isn't listed, may come from it", [[9, LATER]], "uncertain"],
  ] as const)("a process on its device after it ended, %s", async (_, chain, cleanup) => {
    const other = bystander();
    const uid = process.getuid!();
    const host2 = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "device"), closeGraceMs: 200, programs: { shell: { file: "/bin/sh", args: ["-c", "read x"] } }, env: () => ({ PATH: "" }),
      processes: () => {
        const table = readProcessTable();
        const session = [...(host2 as unknown as Inner).sessions.values()][0];
        if (table === null || session === undefined || host2.get(session.id)!.endedAt === null) return table;
        const pids = [other.pid!, ...chain.map((_row, at) => fakePid(at))];
        chain.forEach(([parent, started], at) => table.set(pids[at]!, { ppid: parent === 1 ? 1 : pids[at + 1]!, uid, tty: at === 0 ? session.tty! : "??", started }));
        return table;
      } });
    try {
      const started = await host2.start(ALEX, repo, "shell");
      host2.input(started.id, "\n");
      await until(() => host2.get(started.id)?.cleanup != null, 10_000);
      expect(host2.get(started.id)).toMatchObject({ cleanup });
      expect(alive(other.pid!)).toBe(true);
    } finally { await host2.stop(); other.kill("SIGKILL"); }
  });

  test("an unreadable process table is uncertain, never clean: the worktree stays and stop says so (round 2, findings 4 and 6)", async () => {
    let readable = true;
    const blind = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "blind"), closeGraceMs: 200, programs: { shell: { file: "/bin/sh", args: [] } },
      env: () => ({ PATH: process.env["PATH"] ?? "" }), processes: () => readable ? undefined as never : null });
    // The table reads normally until the close, then fails.
    const real = await import("./live-terminal.js");
    (blind as unknown as { processes: () => unknown }).processes = () => readable ? real.readProcessTable() : null;
    const started = await blind.start(ALEX, repo, "shell");
    readable = false;
    expect(await blind.stop()).toEqual({ clean: false });
    expect(blind.get(started.id)).toMatchObject({ cleanup: "uncertain" });
    await expect(blind.remove(started.id)).rejects.toThrow(/may still be running .*\(the list of running programs couldn't be read\)/);
    expect(existsSync(started.worktree)).toBe(true);
  });

  test("a process table that can't be read for a moment is read again: the close is clean, and a program that ignores it still ends", async () => {
    for (const program of ["read x", "trap '' HUP; while :; do sleep 0.05; done"]) {
      let failures = 0;
      const host2 = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, `moment-${program.length}`), closeGraceMs: 200, programs: { shell: { file: "/bin/sh", args: ["-c", program] } },
        env: () => ({ PATH: process.env["PATH"] ?? "" }), processes: () => failures > 0 && (failures -= 1) % 2 === 0 ? null : readProcessTable() });
      const started = await host2.start(ALEX, repo, "shell");
      failures = 6;
      await host2.close(started.id);
      expect(failures).toBeLessThan(6);
      expect(host2.get(started.id)).toMatchObject({ cleanup: "clean" });
      await host2.remove(started.id);
      expect(existsSync(started.worktree)).toBe(false);
    }
  });

  test("removing a closed terminal waits a moment for a program that is ending, and not for one that stays", async () => {
    let looks = Infinity;
    const host2 = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "ending"), closeGraceMs: 200, programs: { shell: { file: "/bin/sh", args: ["-c", "read x"] } },
      env: () => ({ PATH: process.env["PATH"] ?? "" }), residents: () => looks > 0 && looks-- > 0 ? new Set([4242]) : new Set() });
    looks = 0;
    const started = await host2.start(ALEX, repo, "shell");
    await host2.close(started.id);
    expect(host2.get(started.id)).toMatchObject({ cleanup: "clean" });
    looks = Infinity;
    await expect(host2.remove(started.id)).rejects.toThrow(/may still be running .*\(process 4242\)/);
    expect(existsSync(started.worktree)).toBe(true);
    looks = 3;
    await Promise.all([host2.remove(started.id), host2.remove(started.id)]);
    expect(existsSync(started.worktree)).toBe(false);
  });

  test("closing a terminal waits a moment for a program that is ending, and not for one that stays", async () => {
    for (const [name, busy, cleanup] of [["leaving", 3, "clean"], ["staying", Infinity, "uncertain"]] as const) {
      let looks = 0;
      const host2 = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, name), closeGraceMs: 200, programs: { shell: { file: "/bin/sh", args: ["-c", "read x"] } },
        env: () => ({ PATH: process.env["PATH"] ?? "" }), residents: () => looks > 0 && looks-- > 0 ? new Set([4242]) : new Set() });
      const started = await host2.start(ALEX, repo, "shell");
      looks = busy;
      await host2.close(started.id);
      expect(host2.get(started.id), name).toMatchObject({ cleanup });
      looks = 0;
      await host2.remove(started.id);
      expect(existsSync(started.worktree)).toBe(false);
    }
  });

  test.each([["the first two reads", 2, "clean"], ["every read until its program had to be ended", 6, "uncertain"]] as const)(
    "a program's own children are listed before it is ended, though %s fail", async (_, count, cleanup) => {
      // The child leaves the terminal and its session: only its parent, while it is there, shows whose it is.
      const child = `require("node:child_process").spawn("/bin/sleep", ["60"], { detached: true, stdio: "ignore", cwd: "/" }); require("node:fs").writeFileSync("ready", ""); setInterval(() => {}, 1000)`;
      let failures = 0;
      let pid = 0;
      const host2 = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, `children-${count}`), closeGraceMs: 200, programs: { shell: { file: process.execPath, args: ["-e", child] } },
        env: () => ({ PATH: "" }), processes: () => failures > 0 && failures-- > 0 ? null : readProcessTable() });
      try {
        const started = await host2.start(ALEX, repo, "shell");
        await until(() => existsSync(join(started.worktree, "ready")), 10_000);
        const inner = [...(host2 as unknown as Inner).sessions.values()][0]!;
        const family = [...readProcessTable()!];
        const under = (one: number): number[] => family.filter(([, row]) => row.ppid === one).flatMap(([at]) => [at, ...under(at)]);
        pid = under(inner.leader).find(one => execFileSync("ps", ["-o", "command=", "-p", String(one)], { encoding: "utf8" }).includes("/bin/sleep"))!;
        inner.known.clear();
        failures = count;
        await host2.close(started.id);
        expect(host2.get(started.id)).toMatchObject({ cleanup });
        // On Linux the guard ends everything of a launch with its program, a moment after it.
        if (cleanup === "uncertain" && process.platform === "darwin") expect(alive(pid)).toBe(true);
        else await until(() => !alive(pid), 5_000);
      } finally { if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL"); await host2.stop(); }
    });

  test("typing into a program that doesn't read stops at the cap (round 2, finding 5); what it never read is let go at close, never written to a closed terminal", async () => {
    const deaf = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "deaf"), closeGraceMs: 200, programs: { shell: { file: "/bin/sleep", args: ["30"] } }, env: () => ({ PATH: "" }) });
    // node-pty reports a failed queued write (EIO, EBADF once the terminal closed) with console.error, unhandled.
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args[0]); });
    try {
      const started = await deaf.start(ALEX, repo, "shell");
      const chunk = "x".repeat(60_000);
      let refused = false;
      for (let n = 0; n < 40 && !refused; n += 1) refused = !deaf.input(started.id, chunk);
      expect(refused).toBe(true);
      await deaf.stop();
      // The retries node-pty had scheduled would have run by now.
      await new Promise(resolve => setImmediate(resolve));
      expect(errors.filter(one => String(one).includes("pty write"))).toEqual([]);
    } finally { spy.mockRestore(); await deaf.stop(); }
  });

  test("a program's unread input is dropped from the pinned pty's queue, its next retry cancelled", () => {
    const native = (createRequire(import.meta.url)("@lydell/node-pty") as typeof import("@lydell/node-pty")).spawn("/bin/sleep", ["5"], { cols: 80, rows: 24, env: { PATH: "" } });
    try {
      for (let n = 0; n < 40; n += 1) native.write("x".repeat(60_000));
      expect(pendingInputOf(native)).toBeGreaterThan(0);
      expect(dropPendingInput(native)).toBe(true);
      expect(pendingInputOf(native)).toBe(0);
      expect((native as unknown as { _writeStream: { _writeImmediate?: unknown } })._writeStream._writeImmediate).toBeUndefined();
      // Another shape is never touched.
      expect(dropPendingInput({})).toBe(false);
    } finally { native.kill(); }
  });

  test("the pinned pty's write queue is measurable (an upgrade that hides it fails here, and input is refused)", () => {
    const native = (createRequire(import.meta.url)("@lydell/node-pty") as typeof import("@lydell/node-pty")).spawn("/bin/sleep", ["5"], { cols: 80, rows: 24, env: { PATH: "" } });
    try {
      expect(pendingInputOf(native)).toBe(0);
      expect(pendingInputOf({})).toBe(Infinity);
      expect(MAX_PENDING_INPUT).toBe(1024 * 1024);
    } finally { native.kill(); }
  });

  // The release check runs inside the plane's macOS fence, which can't nest a sandbox or observe other processes; CI (Linux, and the tag's macOS jobs) runs these unfenced.
  test.skipIf(INSIDE_FENCE)("a start is reserved first, refused while an update owns admission, and released after its sweep (round 2, finding 7)", async () => {
    const calls: string[] = [];
    let paused = true;
    const ledger: TerminalLedger = { reserve: id => { if (paused) throw new Error("Toolroll is updating."); calls.push(`reserve:${id.length}`); }, running: () => { calls.push("running"); }, release: (_id, cleanup) => { calls.push(`release:${cleanup}`); }, forget: () => { calls.push("forget"); } };
    const led = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "led"), closeGraceMs: 200, programs: { shell: { file: "/bin/sh", args: [] } }, env: () => ({ PATH: process.env["PATH"] ?? "" }), ledger });
    await expect(led.start(ALEX, repo, "shell")).rejects.toThrow(/updating/);
    expect(execFileSync("git", ["-C", repo, "worktree", "list"]).toString().trim().split("\n")).toHaveLength(1);
    paused = false;
    const started = await led.start(ALEX, repo, "shell");
    await led.close(started.id);
    expect(calls).toEqual(["reserve:32", "running", "release:clean"]);
  });

  test("an access check that fails right before spawn starts nothing (round 2, finding 8)", async () => {
    await expect(host.start(ALEX, repo, "shell", undefined, () => "That project is no longer available to your account.")).rejects.toThrow(/no longer available/);
    expect(host.list("alex")).toHaveLength(0);
    expect(execFileSync("git", ["-C", repo, "worktree", "list"]).toString().trim().split("\n")).toHaveLength(1);
    expect(execFileSync("git", ["-C", repo, "branch", "--list", "toolroll/live-*"]).toString().trim()).toBe("");
  });

  test("membership: noted by start time, the leader only while it runs, its terminal only while it runs", () => {
    const [P0, P1, P2, P3, P4, P5] = [0, 1, 2, 3, 4, 5].map(fakePid) as [number, number, number, number, number, number];
    const table = new Map([
      [P0, { ppid: 1, uid: 0, tty: "ttys009", started: "Tue Oct 20 10:00:00 2026" }],
      [P1, { ppid: P0, uid: 0, tty: "??", started: "Tue Oct 20 10:00:01 2026" }],
      [P2, { ppid: 1, uid: 0, tty: "??", started: "Tue Oct 20 10:00:02 2026" }],
      [P3, { ppid: 1, uid: 0, tty: "ttys009", started: "Tue Oct 20 11:00:00 2026" }],
      [P4, { ppid: 1, uid: 0, tty: "??", started: "Tue Oct 20 12:00:00 2026" }],
      [P5, { ppid: 1, uid: 0, tty: "??", started: "Tue Oct 20 10:10:00 2026" }],
    ]);
    const ended = Date.parse("Tue Oct 20 10:30:00 2026");
    // Running: its terminal, its leader and their descendants, and what was noted.
    expect([...membersOf(table, { leader: P4, tty: "ttys009", known: new Map([[P2, "Tue Oct 20 10:00:02 2026"]]), exitedAt: null }).keys()].sort()).toEqual([P0, P1, P2, P3, P4]);
    // Ended: only what was noted (by start time) and its descendants. The terminal's name proves nothing any more, even
    // for a process that started before the end (the device may be someone else's by now): ambiguous, never a member.
    const ambiguous = new Set<number>();
    expect([...membersOf(table, { leader: P4, tty: "ttys009", known: new Map([[P2, "Tue Oct 20 10:00:02 2026"]]), exitedAt: ended }, ambiguous).keys()]).toEqual([P2]);
    expect([...ambiguous].sort()).toEqual([P0, P3]);
    // Noted under another start time: a pid used again, not a member.
    expect([...membersOf(table, { leader: P4, tty: null, known: new Map([[P2, "a different start"]]), exitedAt: null }).keys()]).toEqual([P4]);
  });

  // The release check runs inside the plane's macOS fence, which can't nest a sandbox or observe other processes; CI (Linux, and the tag's macOS jobs) runs these unfenced.
  test.skipIf(INSIDE_FENCE)("someone else working in the worktree is never signalled; it keeps the worktree until they leave (round 3)", async () => {
    const started = await host.start(ALEX, repo, "shell");
    const outsider = spawnChild("/bin/sleep", ["30"], { cwd: started.worktree, stdio: "ignore" });
    try {
      await until(() => outsider.pid !== undefined);
      await host.close(started.id);
      expect(gone(outsider.pid!)).toBe(false);
      expect(host.get(started.id)).toMatchObject({ cleanup: "uncertain" });
      await expect(host.remove(started.id)).rejects.toThrow(/may still be running/);
      expect(existsSync(started.worktree)).toBe(true);
    } finally { outsider.kill("SIGKILL"); }
    await until(() => gone(outsider.pid!));
    await host.remove(started.id);
    expect(existsSync(started.worktree)).toBe(false);
  });

  // The release check runs inside the plane's macOS fence, which can't nest a sandbox or observe other processes; CI (Linux, and the tag's macOS jobs) runs these unfenced.
  test.skipIf(INSIDE_FENCE)("a process seen in the worktree must exit, not just leave the folder, before removal (round 4)", async () => {
    const started = await host.start(ALEX, repo, "shell");
    // It starts in the worktree, then moves out while it keeps running. It moves when told, not on a clock: a timed
    // move raced the close's sweep, which on a loaded machine read the folder after the mover had already left.
    const mover = spawnChild("/bin/sh", ["-c", "read go; cd /; echo moved; exec sleep 30"], { cwd: started.worktree, stdio: ["pipe", "pipe", "ignore"] });
    let said = "";
    mover.stdout!.on("data", (data: Buffer) => { said += data.toString(); });
    try {
      await until(() => mover.pid !== undefined);
      await host.close(started.id);
      expect(host.get(started.id)).toMatchObject({ cleanup: "uncertain" });
      mover.stdin!.write("go\n");
      // "moved" is printed after the cd: from here it works outside the worktree, the same process (exec keeps the pid
      // and its start time).
      await until(() => said.includes("moved"));
      await expect(host.remove(started.id)).rejects.toThrow(/may still be running/);
    } finally { mover.kill("SIGKILL"); }
    await until(() => gone(mover.pid!));
    await host.remove(started.id);
  });

  // Linux only: there Toolroll's own engine hides its working directory from everyone.
  test.skipIf(process.platform !== "linux")("another program's process that hides its folder never keeps a terminal's worktree", async () => {
    const plain = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "elsewhere"), closeGraceMs: 300, programs: { shell: { file: "/bin/sh", args: [] } }, env: () => ({ PATH: process.env["PATH"] ?? "", HOME: dir }) });
    const started = await plain.start(ALEX, repo, "shell");
    // From here a new process is listed as newer than the terminal: `ps` gives a start up to two seconds early.
    await waitUntil(() => Date.parse(execFileSync("/bin/sh", ["-c", "ps -o lstart= -p $$"], { encoding: "utf8" })) >= Date.parse(started.startedAt));
    // A worker started again after the terminal opened, and the engine it keeps: in a session of its own, saying so once its folder is hidden.
    const worker = spawnChild(process.execPath, ["-e", `const engine = require("node:child_process").spawn(process.argv[1], ["serve"], { cwd: "/", detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
      engine.stdio[4].once("data", () => console.log(engine.pid));`, resolveEngineBinary()!], { stdio: ["ignore", "pipe", "inherit"] });
    let engine = 0;
    try {
      engine = Number(await new Promise(resolve => worker.stdout!.once("data", resolve)));
      expect([folderOf(engine), parentOf(engine)]).toEqual(["EACCES", worker.pid]);
      await plain.close(started.id);
      // What kept the worktree, if anything did: this test's own engine, or another program on this computer.
      const kept = [...(plain as unknown as { sessions: Map<string, { residentsSeen: Map<number, string> }> }).sessions.get(started.id)!.residentsSeen.keys()];
      expect(kept.map(pid => `${pid === engine ? "its engine" : "another program"}: ${lineOf(pid)}`)).toEqual([]);
      expect(plain.get(started.id)).toMatchObject({ cleanup: "clean" });
      await plain.remove(started.id);
      expect(existsSync(started.worktree)).toBe(false);
      expect(over(engine)).toBe(false);
    } finally {
      if (engine > 0) process.kill(engine, "SIGKILL");
      worker.kill("SIGKILL");
      await plain.stop();
    }
  });

  test.skipIf(process.platform !== "linux")("nor when this console's session is led from outside its container, as docker exec starts it", async () => {
    expect(await hiddenNeighbourInOutsideSession(dir, repo)).toEqual({ session: 0, folder: "EACCES", kept: [], cleanup: "clean" });
  });

  test.skipIf(process.platform !== "linux")("a terminal's own daemon that hides its folder, its parents gone, keeps the worktree until it ends, whoever adopted it", async () => {
    const own = (facts: OrphanFacts) => ({ folder: "EACCES", cleanup: "uncertain", refused: expect.stringContaining(`may still be running in this terminal's worktree (process ${facts.pid})`), alive: true, kept: true, removedOnceGone: true });
    const orphan = await hiddenOrphan(dir, repo);
    expect(orphan).toMatchObject(own(orphan));
    mkdirSync(join(dir, "under"));
    const { subreaper, facts } = await hiddenOrphanUnderSubreaper(join(dir, "under"), repo);
    expect(facts).toMatchObject({ ...own(facts), adopter: subreaper });
  });

  test("an unreadable list of who works in the worktree is uncertain", async () => {
    const unsure = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "unsure"), closeGraceMs: 200, programs: { shell: { file: "/bin/sh", args: [] } },
      env: () => ({ PATH: process.env["PATH"] ?? "" }), residents: () => null });
    const started = await unsure.start(ALEX, repo, "shell");
    expect(await unsure.stop()).toEqual({ clean: false });
    await expect(unsure.remove(started.id)).rejects.toThrow(/may still be running/);
  });

  // The release check runs inside the plane's macOS fence, which can't nest a sandbox or observe other processes; CI (Linux, and the tag's macOS jobs) runs these unfenced.
  test.skipIf(INSIDE_FENCE)("remove drops an ended session and its worktree, keeps the branch", async () => {
    const started = await host.start(ALEX, repo, "shell");
    await expect(host.remove(started.id)).rejects.toThrow(/Close the terminal/);
    await host.close(started.id);
    await host.remove(started.id);
    expect(host.get(started.id)).toBeNull();
    expect(existsSync(started.worktree)).toBe(false);
    expect(execFileSync("git", ["-C", repo, "branch", "--list", started.branch]).toString()).toContain(started.branch);
  });

  test("at most the cap run at once; a missing program or a non-root folder starts nothing", async () => {
    const small = new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "small"), maxSessions: 1, closeGraceMs: 300, programs: { shell: { file: "/bin/sh", args: [] } }, env: () => ({ PATH: "" }) });
    try {
      expect(small.startLimit()).toBeNull();
      await small.start(ALEX, repo, "shell");
      expect(small.startLimit()).toBe("running_limit");
      await expect(small.start(ALEX, repo, "shell")).rejects.toThrow(/At most 1/);
      await expect(new TerminalHost({ spawn: spawn!, databaseFile, worktreeRoot: join(dir, "x"), env: () => ({ PATH: "" }) }).start(ALEX, repo, "codex")).rejects.toThrow(/isn't installed/);
      execFileSync("mkdir", ["-p", join(repo, "sub")]);
      await expect(host.start(ALEX, join(repo, "sub"), "shell")).rejects.toThrow(/root of a Git project/);
    } finally { await small.stop(); }
  });
  test("single-controller lease: first viewer controls, second observes, take-control hands over cleanly", async () => {
    const started = await host.start(ALEX, repo, "shell");
    const controlsA: unknown[] = [];
    const controlsB: unknown[] = [];
    const viewerA = { actor: "alex", output: () => {}, control: (m: unknown) => { controlsA.push(m); } };
    const viewerB = { actor: "sam", output: () => {}, control: (m: unknown) => { controlsB.push(m); } };
    const detachA = host.attach(started.id, viewerA);
    const detachB = host.attach(started.id, viewerB);
    expect(host.isController(started.id, viewerA)).toBe(true);
    expect(host.isController(started.id, viewerB)).toBe(false);
    expect(host.controlState(started.id)).toMatchObject({ controller: "alex", viewers: ["alex", "sam"] });
    expect(parseTerminalFrame('{"t":"take-control"}')).toEqual({ t: "take-control" });
    expect(parseTerminalFrame('{"t":"release-control"}')).toEqual({ t: "release-control" });
    expect(parseTerminalFrame('{"t":"take-control","extra":1}')).toBeNull();
    expect(host.takeControl(started.id, viewerB)).toBe(true);
    expect(host.isController(started.id, viewerA)).toBe(false);
    expect(host.isController(started.id, viewerB)).toBe(true);
    expect(host.controlState(started.id)).toMatchObject({ controller: "sam", viewers: ["alex", "sam"] });
    host.releaseControl(started.id, viewerB);
    expect(host.isController(started.id, viewerB)).toBe(false);
    expect(host.controlState(started.id)?.controller).toBeNull();
    detachA();
    detachB();
    await host.close(started.id);
  });

  test("keeps the login shell and profile location without installing startup files", async () => {
    for (const name of ["zsh", "bash", "fish"]) {
      const file = join(dir, name);
      writeFileSync(file, "");
      const root = join(dir, `prompt-${name}`);
      let untouched = false;
      const probe = new TerminalHost({
        worktreeRoot: root,
        env: () => ({ PATH: "", HOME: dir, SHELL: file, ZDOTDIR: dir }),
        spawn: (program, args, options) => {
          untouched = program === file && args.length === 1 && args[0] === "-l" && options.env["ZDOTDIR"] === dir;
          throw new Error("fixture");
        },
      });
      try {
        await expect(probe.start(ALEX, repo, "shell")).rejects.toThrow(/fixture/);
        expect(untouched).toBe(true);
        expect(existsSync(join(root, ".shell-integration"))).toBe(false);
      } finally {
        await probe.stop();
      }
    }
  });
});

describe("a take-over's PATH", () => {
  test("keeps only absolute folders outside every build-writable root, as written and as real paths", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-path-")));
    try {
      const project = join(dir, "shop"), state = join(dir, "state");
      for (const one of [join(project, "node_modules", ".bin"), join(state, "live-worktrees", "abc", "bin"), join(dir, "tools")]) mkdirSync(one, { recursive: true });
      // A link elsewhere that resolves into a project is build-writable too.
      symlinkSync(join(project, "node_modules", ".bin"), join(dir, "sneaky"));
      const path = ["/usr/bin", join(project, "node_modules", ".bin"), "", ".", "bin", join(state, "live-worktrees", "abc", "bin"), join(dir, "sneaky"), join(dir, "tools"), `${dir}/tools/../shop`, "/bin"].join(":");
      expect(trustedPath(path, [project, state])).toBe(["/usr/bin", join(dir, "tools"), "/bin"].join(":"));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("takeOverAgentEnvironment keeps agent auth vars while scrubbing build-writable PATH entries", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-agent-env-")));
    try {
      const project = join(dir, "shop");
      mkdirSync(join(project, "bin"), { recursive: true });
      const env = takeOverAgentEnvironment(
        { HOME: dir, ANTHROPIC_API_KEY: "sk-test", OPENAI_API_KEY: "oa-test", PATH: `/usr/bin:${join(project, "bin")}:/bin` },
        [project],
      );
      expect(env["ANTHROPIC_API_KEY"]).toBe("sk-test");
      expect(env["OPENAI_API_KEY"]).toBe("oa-test");
      expect(env["PATH"]).toBe("/usr/bin:/bin");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("login shell selection", () => {
  test("prefers valid $SHELL, then account login shell, then bash on PATH, then /bin/sh", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-shell-")));
    try {
      const binDir = join(dir, "bin");
      mkdirSync(binDir, { recursive: true });
      const zsh = join(binDir, "zsh");
      const fish = join(binDir, "fish");
      const bash = join(binDir, "bash");
      const nologin = join(binDir, "nologin");
      const falseShell = join(binDir, "false");
      const nologinLink = join(binDir, "custom-shell");
      writeFileSync(zsh, "");
      writeFileSync(fish, "");
      writeFileSync(bash, "");
      writeFileSync(nologin, "");
      writeFileSync(falseShell, "");
      symlinkSync(nologin, nologinLink);

      expect(resolveLoginShell({ SHELL: fish, PATH: binDir }, () => zsh)).toBe(fish);
      expect(resolveLoginShell({ PATH: binDir }, () => zsh)).toBe(zsh);
      expect(resolveLoginShell({ SHELL: "zsh", PATH: binDir }, () => zsh)).toBe(zsh);
      expect(resolveLoginShell({ SHELL: join(dir, "missing"), PATH: binDir }, () => zsh)).toBe(zsh);
      expect(resolveLoginShell({ SHELL: binDir, PATH: binDir }, () => zsh)).toBe(zsh);
      expect(resolveLoginShell({ SHELL: nologin, PATH: binDir }, () => zsh)).toBe(zsh);
      expect(resolveLoginShell({ PATH: binDir }, () => nologin)).toBe(bash);
      expect(resolveLoginShell({ PATH: binDir }, () => falseShell)).toBe(bash);
      expect(resolveLoginShell({ PATH: binDir }, () => nologinLink)).toBe(bash);
      expect(resolveLoginShell({ PATH: binDir }, () => null)).toBe(bash);
      expect(resolveLoginShell({ PATH: binDir }, () => join(dir, "nope"))).toBe(bash);
      expect(resolveLoginShell({ PATH: "" }, () => null)).toBe("/bin/sh");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
