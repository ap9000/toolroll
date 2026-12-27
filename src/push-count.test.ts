/** The number a web push puts on the app icon is the one the console's own badge shows: linked tasks once, and only work
 * the person may open. */
import { expect, test } from "vitest";
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOrCreateVapidKeys, pushPass } from "./push.js";
import { addApprover, propose } from "./scope.js";
import { openStore } from "./store.js";

const T0 = new Date("2026-12-26T10:00:00Z"), later = new Date("2026-12-26T10:00:05Z");

/** What the browser reads from an aes128gcm body (RFC 8291). */
function opened(body: Buffer, browser: ReturnType<typeof createECDH>, auth: Buffer): unknown {
  const salt = body.subarray(0, 16), sender = body.subarray(21, 86), sealed = body.subarray(86);
  const derive = (key: Buffer, from: Buffer, info: Buffer, size: number) => Buffer.from(hkdfSync("sha256", key, from, info, size));
  const key = derive(browser.computeSecret(sender), auth, Buffer.concat([Buffer.from("WebPush: info\0"), browser.getPublicKey(), sender]), 32);
  const open = createDecipheriv("aes-128-gcm", derive(key, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16), derive(key, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  open.setAuthTag(sealed.subarray(-16));
  return JSON.parse(Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]).subarray(0, -1).toString());
}

test("a web push counts a failure and the tasks that repeat it once, and nothing from a project the person can't see", async () => {
  const dir = mkdtempSync(join(tmpdir(), "so-push-count-")), store = openStore(":memory:");
  try {
    const alex = addApprover(store, "alex", T0);
    if (!alex.ok || !addApprover(store, "bea", T0, { name: "alex", token: alex.token }).ok) throw Error("accounts");
    const place = (id: string, repo: string, after: string | null = null) => {
      store.createTask({ id, title: id }, T0);
      store.placeTask(store.refFor("built-in", id, "ours").id, repo);
      propose(store, { taskId: id, goal: id, touches: ["src/"], acceptance: [], now: T0 });
      if (after !== null) expect(store.addEdge(id, after)).toEqual({ ok: true });
    };
    place("payments", "/repo/shop");
    for (const id of ["refunds", "tips"]) place(id, "/repo/shop", "payments");
    store.setTaskState("payments", "failed", T0);
    place("receipts", "/repo/shop");
    place("secret", "/repo/hidden");
    expect(store.setAccountProjects("bea", ["/repo/shop"], "alex", T0)).toEqual({ ok: true });
    const auth = randomBytes(16), phones = ["alex", "bea"].map(approver => {
      const browser = createECDH("prime256v1");
      browser.generateKeys();
      store.enrollPushSubscription({ endpoint: `https://fcm.googleapis.com/fcm/send/${approver}`, p256dh: browser.getPublicKey("base64url"), auth: auth.toString("base64url"), approver,
        approverGeneration: store.accountOf(approver)!.generation, uaWords: "a phone", vapidFingerprint: loadOrCreateVapidKeys(dir).fingerprint }, T0);
      return [approver, browser] as const;
    });
    store.enqueueNotification({ dedupeKey: "budget:1", kind: "budget-alert", subject: "Spend", body: "80%", pushClass: "attention" }, later);
    const sent = new Map<string, unknown>();
    await pushPass(store, { configDir: dir, clock: () => later, fetchImpl: async (url, init) => {
      const [name, browser] = phones.find(([approver]) => url.endsWith(approver))!;
      sent.set(name, opened(init["body"] as Buffer, browser, auth));
      return { status: 201, headers: { get: () => null } };
    } });
    expect(sent.get("bea")).toMatchObject({ waiting: 2 });
    expect(sent.get("alex")).toMatchObject({ waiting: 3 });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
