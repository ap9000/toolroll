import { createHmac, createPublicKey, randomUUID, verify } from "node:crypto";
import { z } from "zod";
import { readInstance } from "../console-instance.js";
import { sessionWithinLifetime, type Who } from "../server/session.js";
import type { Store } from "../store.js";
import { toolrollApp } from "./events.js";
import { transition } from "./lifecycle.js";

const registration = z.strictObject({
  csrf: z.string().regex(/^[a-f0-9]{64}$/),
  previous: z.union([z.literal(""), z.uuid()]),
  sessionId: z.string().regex(/^[1-9][0-9]{0,9}$/).refine(s => Number(s) < 0xffffffff),
  build: z.string().regex(/^[0-9a-f]{40}$/),
  spki: z.string().length(124),
  signature: z.string().regex(/^(?:[0-9a-f]{2}){8,72}$/),
});

export function pairComputer(store: Store, who: Who, form: URLSearchParams, now: Date,
  owner: string | null, authenticated: () => boolean): boolean {
  const data = registration.safeParse(Object.fromEntries(form)).data;
  if (!data || form.size !== Object.keys(data).length || who.via !== "cookie" || who.authority !== "full" ||
      who.role !== "approver" || who.session.csrf !== data.csrf || !owner) return false;
  const { previous, sessionId, build, spki, signature } = data;
  let key;
  try {
    key = createPublicKey({ key: Buffer.from(spki, "base64"), type: "spki", format: "der" });
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
        key.export({ type: "spki", format: "der" }).toString("base64") !== spki) return false;
  } catch { return false; }

  return store.transact(() => {
    const active = readInstance(store), account = store.accountOf(who.name), uid = process.geteuid?.();
    if (!active?.cuSocket || active.pid !== process.pid || active.secret !== owner || uid === undefined ||
        store.isDemo() || account?.role !== "approver" || account.revokedAt !== null ||
        account.generation !== who.session.generation || !sessionWithinLifetime(who.session, now.getTime()) ||
        !authenticated()) return false;
    const message = ["cu.v1/pair", active.startedAt, data.csrf, previous, sessionId, build, spki].join("\n");
    const digest = createHmac("sha256", Buffer.from(owner, "hex")).update(message).digest();
    if (!verify("sha256", digest, key, Buffer.from(signature, "hex"))) return false;

    const db = store.handle;
    const existing = db.prepare("SELECT id,uid FROM computer_use_peer WHERE public_key=?").get(spki);
    if (existing ? existing["id"] !== previous || existing["uid"] !== uid : previous !== "") return false;
    if (existing) {
      for (const row of db.prepare("SELECT launch_id FROM computer_use_launch WHERE peer_id=? AND state='active'").all(previous)) {
        transition(store, String(row["launch_id"]), "access_revoked", now);
      }
      db.prepare("DELETE FROM computer_use_peer WHERE id=?").run(previous);
    }
    db.prepare(`INSERT INTO computer_use_peer
      (id,public_key,team_id,bundle_id,code_directory_hash,registered_by,registered_at,uid,session_id)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(randomUUID(), spki, toolrollApp.teamId, toolrollApp.bundleId, build,
        who.name, now.toISOString(), uid, sessionId);
    store.recordAction({ at: now.toISOString(), actor: who.name, repo: null, taskId: null, runId: null,
      source: "policy", action: "Computer use", outcome: "paired", detail: "Toolroll for Mac" });
    return true;
  });
}
