/**
 * Process identity and inspection (process-identity.ts): routed through native Rust `toolroll-engine liveness`
 * (macOS libproc / Linux /proc, zero `/bin/ps` subprocesses). Each identity is tagged by its provider, and anything
 * unreadable or unknown stays "unknown", never "other": a provider or format change can't prove a live process gone.
 */
import { spawn } from "node:child_process";
import { expect, test } from "vitest";
import {
  identityProvider,
  lstartToIso,
  processGroupId,
  processGroupRss,
  processIdentity,
  processIdentityProblem,
  processParentId,
  sameProcess,
} from "./process-identity.js";
import { fakePid } from "../test/fake-pid.js";

const BOOT = "0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b";

test("providers are told apart by format; lstartToIso validates exact C-locale UTC timestamps", () => {
  expect(identityProvider(`proc:${BOOT}:1`)).toBe("proc");
  expect(identityProvider(`darwin:${BOOT}:1700000000:123456`)).toBe("darwin");
  expect(identityProvider("2026-10-29T13:11:05.000Z")).toBe("ps");
  expect(identityProvider("Thu Oct 29 13:11:05 2026")).toBe("ps");
  expect(identityProvider("proc:not-a-boot-id:1")).toBeNull();
  expect(identityProvider("boot:7:4242")).toBeNull();
  expect(lstartToIso("Fri Oct  9 07:05:01 2026")).toBe("2026-10-09T07:05:01.000Z");
  expect(lstartToIso("Thu Oct  9 07:05:01 2026")).toBeNull();
  expect(lstartToIso("Feb 30 2026")).toBeNull();
  expect(processIdentityProblem("win32")).toMatch(/Windows/);
});

test("native engine inspects this process and a live child: identity, sameProcess, ppid, pgid, and group RSS", async () => {
  expect(processIdentityProblem()).toBeNull();
  const selfId = processIdentity(process.pid);
  expect(selfId).toMatch(
    process.platform === "linux"
      ? /^proc:[0-9a-f-]{36}:\d+$/
      : process.platform === "darwin"
        ? /^darwin:[0-9a-f-]{36}:\d+:\d{1,6}$/
        : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/,
  );
  expect(sameProcess(process.pid, selfId!)).toBe("same");
  if (process.platform === "darwin") {
    const [, boot, sec, usecRaw] = selfId!.split(":");
    const usec = Number(usecRaw);
    const sameSecondOtherUsec = `darwin:${boot}:${sec}:${usec === 0 ? 1 : usec - 1}`;
    const otherBoot = boot === BOOT ? "11111111-2222-4333-8444-555555555555" : BOOT;
    expect(sameProcess(process.pid, sameSecondOtherUsec)).toBe("other");
    expect(sameProcess(process.pid, `darwin:${otherBoot}:${sec}:${usecRaw}`)).toBe("other");
  }
  expect(sameProcess(process.pid, "2000-01-01T00:00:00.000Z")).toBe("other");
  expect(sameProcess(process.pid, "boot:7:4242")).toBe("unknown");
  expect(sameProcess(fakePid(7), selfId!)).toBe("unknown");
  expect(processIdentity(1)).toBeNull();
  expect(processParentId(1)).toBeNull();
  expect(processGroupId(1)).toBeNull();

  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  try {
    await new Promise<void>(resolve => child.once("spawn", () => resolve()));
    const pid = child.pid!;
    const id = processIdentity(pid);
    expect(id).not.toBeNull();
    expect(sameProcess(pid, id!)).toBe("same");
    expect(sameProcess(pid, "2001-02-03T04:05:06.000Z")).toBe("other");
    expect(processParentId(pid)).toBe(process.pid);
    expect(processGroupId(pid)).toBe(pid);
    const rss = processGroupRss(pid);
    expect(rss).not.toBeNull();
    expect(rss!).toBeGreaterThan(0);

    child.kill("SIGKILL");
    await new Promise<void>(resolve => child.once("exit", () => resolve()));
    expect(processIdentity(pid)).toBeNull();
    expect(sameProcess(pid, id!)).toBe("unknown");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ }
    }
  }
});
