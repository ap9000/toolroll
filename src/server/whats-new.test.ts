import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { serverRequest } from "../../test/server-request.js";
import { mintApiToken } from "../api-tokens.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore } from "../store.js";
import { whatsNewPage } from "../whats-new.js";
import { packagedChangelog } from "./whats-new.js";

test("What's new serves the same packaged pages to every signed-in reader", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "whats-new-")));
  const store = openStore(":memory:");
  const now = new Date("2027-01-01T00:01:00Z");
  const host = "127.0.0.1:8912";
  const server = createDecisionServer({ store, evidenceRoot: root, repos: [root], allowedHosts: [host], clock: () => now });
  try {
    const path = "/engine/whats-new";
    const headers = { host, origin: "http://" + host, accept: "application/json" };
    const signedOut = await serverRequest(server, path, headers);
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("location")).toMatch(/^\/login/);
    const { versions } = packagedChangelog();
    const first = whatsNewPage(versions, null, 2027);
    let owner;
    for (const name of ["operator", "approver", "limited", "viewer"]) {
      const account = addApprover(store, name, now, owner);
      if (!account.ok) throw Error(name);
      if (name === "operator") owner = { name, token: account.token };
      if (name === "limited") expect(store.setAccountProjects(name, [root], "operator", now)).toEqual({ ok: true });
      if (name === "viewer") store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = ?").run(name);
      const login = await serverRequest(server, "/login", { ...headers, "content-type": "application/x-www-form-urlencoded" },
        { method: "POST", body: new URLSearchParams({ name, token: account.token }).toString() });
      const cookie = login.headers.getSetCookie().map(value => value.split(";")[0]!).find(value => value.startsWith("standing-orders_session="))!;
      expect(cookie, name).toBeTruthy();
      const read = (query: string) => serverRequest(server, path + query, { ...headers, cookie });
      const response = await read("");
      expect(response.status, name).toBe(200);
      expect(JSON.parse(response.body)).toEqual(first);
      const before = versions[0]!.version;
      expect(JSON.parse((await read("?before=" + before)).body)).toEqual(whatsNewPage(versions, before, 2027));
      if (name === "viewer") {
        for (const query of ["?extra=1", "?before=2026-01-01", "?before=0.9", "?before=v0.9.2",
          "?before=0.9.2-beta", "?before=0.9.2&before=0.9.1"]) {
          expect((await read(query)).status).toBe(400);
        }
      }
    }
    const key = mintApiToken();
    store.createApiToken({ id: key.id, account: "operator", name: "terminal", secretHash: key.hash, access: "read",
      expiresAt: new Date(now.getTime() + 86_400_000).toISOString(), by: "operator" }, now);
    const remote = await serverRequest(server, path, { ...headers, authorization: "Bearer " + key.token });
    expect(remote.status).toBe(200);
    expect(JSON.parse(remote.body)).toEqual(first);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
