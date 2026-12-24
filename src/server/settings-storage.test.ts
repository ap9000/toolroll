import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { closeServer } from "../../test/test-world.js";
import { serverRequest } from "../../test/server-request.js";
import { chatControlHref } from "../chat-controls.js";
import * as storage from "../protected-storage.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore } from "../store.js";

test("app folder checks require a browser operator step-up, run once and discard a result if authority changes", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-storage-")));
  const home = join(dir, "home");
  mkdirSync(home);
  vi.stubEnv("HOME", home);
  const store = openStore(join(dir, "orders.db"));
  const alex = addApprover(store, "alex", new Date());
  if (!alex.ok) throw new Error("bootstrap");
  const server = createDecisionServer({ allowedHosts: ["127.0.0.1:4180"], repo: dir, store, platform: "darwin", evidenceRoot: dir, repos: [dir], configDir: dir, terminalHost: null });
  const headers = { origin: "http://127.0.0.1:4180", "content-type": "application/x-www-form-urlencoded" };
  const target = join(dir, "private-session");
  const app = join(home, "Library/Containers/com.tinyspeck.slackmacgap/Data");
  mkdirSync(app, { recursive: true });
  symlinkSync(target, join(app, "Stash"));
  try {
    const login = await serverRequest(server, "/login", headers, { method: "POST", body: new URLSearchParams({ name: "alex", token: alex.token }).toString() });
    expect(login.status).toBe(303);
    const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
    const page = () => serverRequest(server, "/settings/storage?format=workspace", { cookie });
    const initial = await page();
    expect(initial.status).toBe(200);
    const { csrf } = JSON.parse(initial.body) as { csrf: string };
    expect(csrf).toBeTruthy();
    const post = (password: string, proof = csrf) => serverRequest(server, "/settings/storage/deep-check", { ...headers, cookie }, {
      method: "POST", body: new URLSearchParams({ csrf: proof, password, home: "/unexpected", targets: "/unexpected" }).toString(),
    });
    expect(chatControlHref("appFolders", "")).toBe("/settings/storage#app-folders");
    const check = vi.spyOn(storage, "deepCheckAppFolders");
    await page();
    expect((await post(alex.token, "wrong")).status).toBe(403);
    for (const password of ["", "wrong"]) expect((await post(password)).headers.get("location")).toContain("problem=");
    expect(check).not.toHaveBeenCalled();
    store.raw().prepare("UPDATE approver SET projects_json = ? WHERE name = 'alex'").run(JSON.stringify([dir]));
    expect((await post(alex.token)).status).toBe(403);
    store.raw().prepare("UPDATE approver SET projects_json = NULL WHERE name = 'alex'").run();
    expect(check).not.toHaveBeenCalled();
    expect((await post(alex.token)).status).toBe(303);
    expect(check).toHaveBeenCalledWith();
    expect(storage.appFolderCheck(store)).toMatchObject({ targets: [target], added: [target] });
    expect((await page()).body).toContain(target);
    expect(check).toHaveBeenCalledTimes(1);
    const competing = join(dir, "other-session");
    check.mockImplementationOnce(async () => {
      expect((await post(alex.token)).headers.get("location")).toContain("problem=");
      storage.recordAppFolderCheck(store, { status: "complete", targets: [competing] }, "alex", new Date());
      return { status: "complete", targets: [] };
    });
    expect((await post(alex.token)).headers.get("location")).toContain("problem=");
    expect(check).toHaveBeenCalledTimes(2);
    expect(storage.appFolderCheck(store)?.targets).toEqual([competing]);
    check.mockImplementationOnce(async () => {
      store.raw().prepare("UPDATE approver SET generation = generation + 1 WHERE name = 'alex'").run();
      return { status: "complete", targets: [] };
    });
    expect((await post(alex.token)).headers.get("location")).toContain("problem=");
    expect(check).toHaveBeenCalledTimes(3);
    expect(storage.appFolderCheck(store)?.targets).toEqual([competing]);
  } finally {
    vi.restoreAllMocks();
    await closeServer(server);
    vi.unstubAllEnvs();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
