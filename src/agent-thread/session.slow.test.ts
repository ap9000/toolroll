import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { admitBeginTurn, insertFakeLaunch } from "./_test-kit.js";
import { defaultCustodyIO, holdLaunch, startIdentityOf, type CustodyIO } from "./custody.js";
import { prepareFlexibleThread } from "./git-workspace.js";
import { flexibleAvailable, flexibleTurn, setFlexibleSetting } from "./guards.js";
import { attachFlexibleAgent, openFlexibleSessions, settleFlexibleStops, startFlexibleThreadSession, type FlexibleSessions } from "./session.js";
import { standInSignIn } from "../../test/flexible-sign-in-kit.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { runOperate, EXIT } from "../operate.js";
import { seedFlexibleTerms, threadWorld, until, type ThreadWorld } from "../../test/flexible-thread-world.js";
import { fakePid } from "../../test/fake-pid.js";

const NOW = new Date(), io = defaultCustodyIO(), children: ChildProcess[] = [];
let world: ThreadWorld, password: string, digest: string, thread: string;
beforeEach(async () => {
  world = threadWorld();
  const alex = addApprover(world.store, "alex", NOW); if (!alex.ok) throw new Error("alex"); password = alex.token;
  ({ digest } = seedFlexibleTerms(world.store, world.project, "alex", NOW));
  standInSignIn(world.store, world.state, "alex"); setFlexibleSetting(world.store, true, "alex", NOW);
  const made = await prepareFlexibleThread(world.store, { repo: world.project, base: "HEAD", by: "alex", now: NOW });
  if (!made.ok) throw new Error(made.message); thread = made.thread.id;
});
afterEach(() => { for (const c of children.splice(0)) { try { process.kill(-c.pid!, "SIGKILL"); } catch {} } world.store.close(); rmSync(world.dir, { recursive: true, force: true }); });

const agent = () => { const c = spawn("/bin/sh", ["-c", "sleep 60 & wait"], { cwd: join(world.state, "threads", thread, "repo"), detached: true, stdio: ["pipe", "pipe", "ignore"] }); children.push(c); return c; };
function launched(child: ChildProcess, holder: string) {
  const turn = admitBeginTurn(world.store, { thread, starter: { name: "alex", generation: world.store.accountOf("alex")!.generation }, digest, holder, freshProof: true, clock: () => NOW });
  const start = startIdentityOf(child.pid!, io); if (start === null) throw new Error("start identity missing");
  const launch = insertFakeLaunch(world.store, { thread, turn, pid: child.pid!, start, holder, now: NOW, updateThread: true });
  return { turn, launch };
}
const groupGone = (pid: number) => { try { process.kill(-pid, 0); return false; } catch { return true; } };
const launchState = (id: string) => world.store.handle.prepare("SELECT state FROM flexible_thread_launch WHERE id = ?").get(id)?.["state"];
const consoleHolder = () => `console:${process.pid}:${createHash("sha256").update(startIdentityOf(process.pid, io)!, "utf8").digest("hex").slice(0, 16)}`;

describe("turned off while an agent runs", () => {
  test("console 5s upkeep stops running tree: gone, launch exited, turn interrupted", async () => {
    const child = agent(), { turn, launch } = launched(child, consoleHolder()); holdLaunch(launch, child);
    const server: Server = createDecisionServer({ store: world.store, evidenceRoot: join(world.dir, "evidence"), repos: [world.project], clock: () => new Date() });
    try {
      expect(groupGone(child.pid!)).toBe(false); setFlexibleSetting(world.store, false, "alex", new Date());
      await until(() => launchState(launch) === "exited", "the launch to exit"); await until(() => groupGone(child.pid!), "the process group to go");
      expect(flexibleTurn(world.store, turn)!.status).toBe("interrupted");
    } finally { await new Promise<void>(r => server.close(() => r())); }
  }, 60_000);

  test("unverified stop keeps retry target; subsequent upkeep stops tree", async () => {
    let blocked = true;
    const flaky: CustodyIO = { ...io, signal: (t, s) => blocked ? new Map(t.map(o => [o.pid, "unavailable" as const])) : io.signal(t, s) };
    const opened = openFlexibleSessions(world.store, { io: flaky }); if (!opened.ok) throw new Error(opened.message);
    const sessions: FlexibleSessions = opened.sessions;
    try {
      const child = agent(), { turn, launch } = launched(child, sessions.holder); holdLaunch(launch, child);
      expect(await startFlexibleThreadSession(world.store, sessions, { thread })).toMatchObject({ ok: true });
      expect(attachFlexibleAgent(world.store, sessions, { thread, turn, launch, stdout: child.stdout ?? new PassThrough(), stdin: child.stdin!, exited: l => { child.once("exit", l); } })).toEqual({ ok: true });
      setFlexibleSetting(world.store, false, "alex", new Date());
      expect(await settleFlexibleStops(world.store, sessions)).toEqual({ ok: true, stopped: 0, pending: 1 });
      expect(groupGone(child.pid!)).toBe(false); expect(launchState(launch)).toBe("unresolved"); expect(sessions.threads.has(thread)).toBe(true);
      blocked = false;
      expect(await settleFlexibleStops(world.store, sessions)).toEqual({ ok: true, stopped: 1, pending: 0 });
      await until(() => groupGone(child.pid!), "the process group to go");
      expect(launchState(launch)).toBe("exited"); expect(sessions.threads.has(thread)).toBe(false); expect(flexibleTurn(world.store, turn)!.status).toBe("interrupted");
    } finally { for (const o of sessions.threads.values()) await o.relay?.close(); sessions.catalog.close(); }
  }, 60_000);

  test("`toolroll config set flexible off` with crashed console stops by recorded identity", async () => {
    const child = agent(), { turn, launch } = launched(child, `console:${fakePid(9)}:${"0".repeat(16)}`); const lines: string[] = [], words: string[] = [];
    expect(await runOperate("config", ["set", "flexible", "off", "--json", "--as", "alex", "--token", password], l => lines.push(l), { databaseFile: world.databaseFile })).toBe(EXIT.ok);
    expect(JSON.parse(lines.join("\n"))).toMatchObject({ ok: true, flexible: { on: false }, stopped: [{ thread, network: false }], survivors: [] });
    expect(flexibleAvailable(world.store)).toBe(false); await until(() => groupGone(child.pid!), "the process group to go");
    expect(launchState(launch)).toBe("exited"); expect(flexibleTurn(world.store, turn)!.status).toBe("interrupted");
    expect(await runOperate("config", ["set", "flexible", "off", "--as", "alex", "--token", password], l => words.push(l), { databaseFile: world.databaseFile })).toBe(EXIT.ok);
    expect(words.join("\n")).toContain("Interactive agent threads (beta) are off.");
  }, 60_000);
});
