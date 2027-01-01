import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { V224_SHAPE_SHA256, V223_SHAPE_SHA256, v223Schema } from "../test/schema-history.js";
import { adoptAppearance, appearanceShapeProblem } from "./appearance-schema.js";
import { schemaShape } from "./store-baseline.js";
import { defaults, parseAppearance, savedAppearance } from "./appearance.js";
import type { Store } from "./store.js";

test("v223 gains one independent appearance per account without changing existing view settings", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(v223Schema());
    expect(schemaShape(db)).toBe(V223_SHAPE_SHA256);
    db.exec("INSERT INTO view_preference VALUES ('alex',1,'person',NULL)");
    adoptAppearance(db);
    adoptAppearance(db);
    expect(appearanceShapeProblem(db)).toBeNull();
    expect(schemaShape(db)).toBe(V224_SHAPE_SHA256);
    expect(db.prepare("SELECT advanced FROM view_preference").get()?.["advanced"]).toBe(1);
    db.exec("INSERT INTO appearance_preference VALUES ('alex','retired','dark','classic','theme')");
    expect(savedAppearance({ handle: db } as unknown as Store, "alex")).toEqual({ ...defaults, scheme: "dark", interface: "classic" });
    db.exec("INSERT INTO appearance_preference VALUES ('apricot','apricot-press','dark','glass','theme')");
    expect(savedAppearance({ handle: db } as unknown as Store, "apricot")).toEqual({ theme: "flexoki", scheme: "dark", interface: "glass", accent: "theme" });
    db.exec("INSERT INTO appearance_preference VALUES ('orchard','orchard-blush','light','classic','auto')");
    expect(savedAppearance({ handle: db } as unknown as Store, "orchard")).toEqual({ theme: "rose-pine", scheme: "light", interface: "classic", accent: "auto" });
    expect(parseAppearance({ ...defaults, theme: "__proto__" })).toBeNull();
  } finally { db.close(); }
});

test("a local owner's quiet appearance save returns a complete JSON acknowledgement", async () => {
  const { openLocalWorld } = await import("../test/local-owner-world.js");
  const { cookieOf, csrfOf, deliveredKey } = await import("../test/loopback-key-kit.js");
  const world = await openLocalWorld({ browserKey: true });
  try {
    const delivery = await world.send(world.server.mintLocalLink()!, "GET");
    const cookie = cookieOf(delivery), key = deliveredKey(delivery)!.key;
    const csrf = await csrfOf(world.port, cookie);
    const look = { ...defaults, scheme: "dark" };
    const response = await fetch(world.origin + "/settings/appearance", {
      method: "POST", redirect: "error",
      headers: { cookie, origin: world.origin, accept: "application/json", "x-toolroll-key": key, "accept-encoding": "gzip, deflate, br" },
      body: new URLSearchParams({ ...look, csrf, quiet: "1" }),
      signal: AbortSignal.timeout(5_000), // guard: bound a response that sends headers but never ends
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ...look, saved: true });
    expect(savedAppearance(world.store, "alex")).toEqual(look);
  } finally { await world.close(); }
});

test("a paired native console shares its own look and only act access saves it", async () => {
  const { serverRequest } = await import("../test/server-request.js");
  const { mintApiToken } = await import("./api-tokens.js");
  const { createDecisionServer } = await import("./serve.js");
  const { openStore } = await import("./store.js");
  const { addApprover } = await import("./scope.js");
  const store = openStore(":memory:");
  try {
    const now = new Date();
    expect(addApprover(store, "alex", now).ok).toBe(true);
    const server = createDecisionServer({ store, evidenceRoot: "/nowhere", allowedHosts: ["127.0.0.1:4180"], terminalHost: null });
    const identity = store.workspaceIdentity();
    const headers = (access: "act" | "read") => {
      const minted = mintApiToken();
      store.createApiToken({ id: minted.id, account: "alex", name: access, secretHash: minted.hash, access,
        projects: ["/sample"], expiresAt: new Date(now.getTime() + 86_400_000).toISOString(), by: "alex" }, now);
      return { authorization: `Bearer ${minted.token}`, "x-toolroll-client": "terminal-remote",
        "x-toolroll-workspace": identity.id, "x-toolroll-recovery": identity.recoveryGeneration };
    };
    const act = headers("act"), read = headers("read");
    const save = (auth: Record<string, string>, body: string) => serverRequest(server, "/settings/appearance",
      { ...auth, "content-type": "application/x-www-form-urlencoded" }, { method: "POST", body: "quiet=1&" + body });
    const full = "theme=fern-print&accent=system&scheme=dark&interface=classic";
    expect((await save(read, full)).status).toBe(403);
    expect((await save(act, "swipeDecide=on")).status).toBe(403);
    expect((await save({ ...act, "x-toolroll-workspace": "other" }, full)).status).not.toBe(200);
    expect(savedAppearance(store, "alex")).toBeNull();
    expect((await save(act, full + "&account=someone")).status).toBe(400);
    expect((await save(act, full)).status).toBe(200);
    expect((await save(act, "palette=violet-index")).status).toBe(200);
    expect(savedAppearance(store, "alex")).toEqual({ theme: "violet-index", accent: "system", scheme: "dark", interface: "classic" });
    expect((await save(act, "palette=night-ferry")).status).toBe(200);
    const lookup = await serverRequest(server, "/settings/general?appearance=1", read);
    expect(lookup.status).toBe(200);
    expect(JSON.parse(lookup.body)).toMatchObject({ theme: "night-ferry", scheme: "dark", interface: "classic", accent: "system" });
    expect(savedAppearance(store, "someone")).toBeNull();
  } finally { store.close(); }
});
