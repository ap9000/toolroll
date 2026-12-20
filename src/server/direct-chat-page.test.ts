/** Verifies pageDetail passes tools, attachments, timestamps, status, and optional mode on pageShipReview in SSR HTML. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { CustodyIO, ProcRow } from "../agent-thread/custody.js";
import { declareNewInstallSolo } from "../install-mode.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore } from "../store.js";

const T0 = new Date("2026-12-20T10:00:00.000Z");
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};
const cleanups: Array<() => Promise<void>> = [];

class FakeCustody implements CustodyIO {
  readonly platform: NodeJS.Platform = "darwin";
  readonly self = 1;
  readonly identityBound = false;
  readonly rows = new Map<number, ProcRow>();
  add(pid: number, pgid = pid, start = "s1764028800"): void {
    this.rows.set(pid, { pid, ppid: 1, pgid, uid: 501, start, zombie: false });
  }
  table(): ProcRow[] { return [...this.rows.values()]; }
  signal() { return { ok: true as const }; }
  spawnedAt(pid: number) { return this.rows.get(pid)?.start ?? null; }
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function openWorld() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tr-dc-page-")));
  const repo = join(dir, "shop");
  const configDir = join(dir, "config");
  mkdirSync(configDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main", repo], { env: GIT_ENV, stdio: "ignore" });
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"], { env: GIT_ENV, stdio: "ignore" });
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.test"], { env: GIT_ENV, stdio: "ignore" });
  writeFileSync(join(repo, "tax.js"), "export const RATE = 0.0825;\n");
  execFileSync("git", ["-C", repo, "add", "."], { env: GIT_ENV, stdio: "ignore" });
  execFileSync("git", ["-C", repo, "commit", "-m", "init"], { env: GIT_ENV, stdio: "ignore" });

  const store = openStore(join(dir, "orders.db"));
  const approver = addApprover(store, "alex", T0);
  if (!approver.ok) throw new Error(approver.reason);
  declareNewInstallSolo(store, T0);
  const custody = new FakeCustody();
  let nextPid = 9100;
  const server = createDecisionServer({
    store,
    evidenceRoot: join(dir, "evidence"),
    clock: () => T0,
    repo,
    admittedRepos: () => [repo],
    configDir,
    directChatSeams: {
      stateRoot: join(dir, "state"),
      custody,
      bootId: () => "boot-page-test",
      locateBinary: () => "/fake/claude",
      testOnlyInProcessLaunch: true,
      spawnTurn: input => {
        mkdirSync(dirname(input.logPath), { recursive: true });
        writeFileSync(input.logPath, `${JSON.stringify({ type: "result", result: "Tax is **8.25%** in `tax.js`." })}\n`, { mode: 0o600 });
        const pid = nextPid++;
        custody.add(pid, pid, `start-${pid}`);
        return { pid, pgid: pid, startIdentity: `start-${pid}` };
      },
    },
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const signInLink = server.mintSignInLink("alex")!;
  const signed = await fetch(base + signInLink, { redirect: "manual" });
  const cookie = signed.headers.getSetCookie().map(one => one.split(";")[0]).join("; ");
  const home = await fetch(`${base}/direct-chats`, { headers: { cookie } });
  const homeHtml = await home.text();
  const csrf = /name="csrf"\s+value="([^"]+)"/.exec(homeHtml)?.[1]
    ?? /"csrf":"([^"]+)"/.exec(homeHtml)?.[1] ?? "";

  cleanups.push(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return { base, cookie, csrf, store, repo };
}

describe("Direct Chat pageDetail SSR view data", () => {
  test("includes tools, attachments, status, and timestamps on /direct-chats/<id>", async () => {
    const w = await openWorld();
    const startRes = await fetch(`${w.base}/engine/direct-chats`, {
      method: "POST",
      headers: { cookie: w.cookie, "content-type": "application/x-www-form-urlencoded", origin: w.base },
      body: new URLSearchParams({
        csrf: w.csrf,
        project: w.repo,
        provider: "claude",
        model: "opus",
        prompt: "What is the tax rate?",
        request: "a".repeat(32),
      }).toString(),
    });
    const started = await startRes.json() as { ok: true; threadId: string; turnId: string };
    expect(started.ok).toBe(true);

    w.store.handle.prepare(
      "INSERT INTO direct_chat_tool (id, turn_id, ordinal, name, detail, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("tool-1", started.turnId, 1, "Read", "tax.js", "done", "2026-12-20T10:00:05.000Z");
    w.store.handle.prepare(
      "UPDATE direct_chat_turn SET status = 'completed', assistant_text = ?, created_at = ?, finished_at = ? WHERE id = ?",
    ).run("Tax is **8.25%** in `tax.js`.", "2026-12-20T10:00:00.000Z", "2026-12-20T10:00:12.000Z", started.turnId);

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const attRes = await fetch(`${w.base}/engine/direct-chats/${started.threadId}/attachments`, {
      method: "POST",
      headers: { cookie: w.cookie, "content-type": "application/x-www-form-urlencoded", origin: w.base },
      body: new URLSearchParams({
        csrf: w.csrf,
        filename: "checkout.png",
        mimeType: "image/png",
        dataBase64: png.toString("base64"),
      }).toString(),
    });
    expect(attRes.status).toBe(200);

    const pageRes = await fetch(`${w.base}/direct-chats/${started.threadId}`, { headers: { cookie: w.cookie } });
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    expect(html).toContain("Worked for 12s, 1 step");
    expect(html).toContain("Read tax.js");
    expect(html).toContain("<strong>8.25%</strong>");
    expect(html).toContain("<code>tax.js</code>");
    expect(html).toContain("checkout.png");
    expect(html).toContain("data-direct-chat-changes-panel");
  });
});
