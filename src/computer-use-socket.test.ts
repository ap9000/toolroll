import { chmodSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { shortTempDir } from "../test/short-temp.js";
import { askSocket, claimInstance, clearInstance, instanceRunDir, openComputerSocket, readInstance } from "./console-instance.js";
import { openStore } from "./store.js";

test("CU1/3/21: only the binding console closes its socket, even a repeated hello gets no answer", async () => {
  const dir = shortTempDir("cu-"), file = join(dir, "db"), run = instanceRunDir(file);
  const store = openStore(file);
  const old = await openComputerSocket(file), fresh = await openComputerSocket(file);
  try {
    if (!old.ok || !fresh.ok) throw Error("Socket unavailable");
    const facts = { port: 4000, pid: process.pid, build: "test", socket: "0000000000000001.sock" };
    for (const cuSocket of ["../" + old.name, facts.socket, "abcd.sock"]) {
      expect(await claimInstance(store, file, { ...facts, cuSocket }, new Date())).toBeNull();
    }
    const first = await claimInstance(store, file, { ...facts, cuSocket: old.name }, new Date());
    expect(first).toBeTruthy();
    await claimInstance(store, file, { ...facts, cuSocket: fresh.name }, new Date(), async () => "gone");
    clearInstance(store, first!);
    expect(readInstance(store)?.cuSocket).toBe(fresh.name);
    const hello = { verb: "hello", secret: readInstance(store)?.secret, id: 1, replyId: 2 };
    for (const msg of [hello, hello, { ...hello, replyId: 3 }]) {
      expect(await askSocket(join(run, fresh.name), msg)).toHaveProperty("none");
    }
    expect(existsSync(join(run, old.name))).toBe(true);
    chmodSync(run, 0o755);
    expect(await openComputerSocket(file)).toMatchObject({ ok: false });
    expect(await openComputerSocket(join(dir, "ü".repeat(60), "db"))).toMatchObject({ ok: false, problem: expect.stringContaining("too deep") });
  } finally {
    if (fresh.ok) fresh.close();
    if (old.ok) old.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
