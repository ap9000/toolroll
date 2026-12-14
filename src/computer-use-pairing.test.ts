import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { expect, test } from "vitest";
import { pairComputer } from "./computer-use/pairing.js";
import { connectedPeer } from "./computer-use/native.js";
import { addApprover } from "./scope.js";
import { openStore } from "./store.js";
import { matchRoute } from "./server/route-table.js";
import { FULL_SESSION, type Who } from "./server/session.js";

test("only the current keyed approver Settings action pairs this build and never connects it", () => {
  expect(matchRoute("POST", "/settings/computer-use/pair")).toMatchObject({
    local: "deny", callers: ["cookie"], role: "approver", roleBrowser: true,
  });
  const store = openStore(":memory:"), db = store.handle, now = new Date();
  try {
    const secret = "ab".repeat(32), csrf = "cd".repeat(32), build = "ab".repeat(20);
    db.prepare(`INSERT INTO console_instance(id,secret,pid,port,build,socket,cu_socket,started_at)
      VALUES(1,?,?,4321,'test','0000000000000001.sock','0000000000000002.sock','start')`).run(secret, process.pid);
    expect(addApprover(store, "alex", now).ok).toBe(true);
    const who = { name: "alex", role: "approver", via: "cookie", authority: "full", session: {
      ...FULL_SESSION, name: "alex", csrf, role: "approver", generation: store.accountOf("alex")!.generation,
      createdAt: now.getTime(), lastSeen: now.getTime(), project: null, projectRevision: 0, sawBoardAt: null,
    } } satisfies Who;
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const form = (previous = "") => {
      const digest = createHmac("sha256", Buffer.from(secret, "hex"))
        .update(["cu.v1/pair", "start", csrf, previous, "44", build, spki].join("\n")).digest();
      return new URLSearchParams({ previous, csrf, sessionId: "44", build, spki,
        signature: sign("sha256", digest, privateKey).toString("hex") });
    };
    const pair = (actor: Who = who, body = form(), live = true) => pairComputer(store, actor, body, now, secret, () => live);
    expect(pair({ ...who, authority: "local-owner" })).toBe(false);
    expect(pair({ ...who, role: "viewer" })).toBe(false);
    expect(pair({ ...who, session: { ...who.session, generation: 0 } })).toBe(false);
    expect(pair(who, form(), false)).toBe(false);
    for (const [field, value] of [["sessionId", "45"], ["build", "ff".repeat(20)], ["spki", "a".repeat(124)]] as const) {
      const invalid = form();
      invalid.set(field, value);
      expect(pair(who, invalid)).toBe(false);
    }
    const saved = () => db.prepare("SELECT * FROM computer_use_peer").get();
    expect(saved()).toBeUndefined();
    const first = form();
    expect(pair(who, first)).toBe(true);
    expect(pair(who, first)).toBe(false);
    expect(saved()).toMatchObject({ public_key: spki, registered_by: "alex", session_id: "44", code_directory_hash: build });
    const old = String(saved()!["id"]);
    expect(pair(who, form(old))).toBe(true);
    expect(saved()!["id"]).not.toBe(old);
    expect(connectedPeer(store)).toBeNull();
    store.recordInstallationFact("demo", "yes", now);
    expect(pair(who, form(String(saved()!["id"])))).toBe(false);
  } finally { store.close(); }
});
