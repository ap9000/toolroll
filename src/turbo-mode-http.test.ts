import type { Server } from "node:http";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { register } from "./runner.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { openStore, type Store } from "./store.js";
import { applyTurboApproval, turboCriteria, turboMode } from "./turbo-mode.js";
import { T0 } from "../test/serve-kit.js";

let store: Store;
let server: Server;
let baseUrl: string;
let repo: string;
let dirs: string[];
let alexCookie: string;
let veraCookie: string;
let alexToken: string;
let csrf: string;

const post = (fields: Record<string, string>, headers: Record<string, string>) =>
  fetch(`${baseUrl}/engine/turbo`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", ...headers }, body: new URLSearchParams(fields), redirect: "manual" });

beforeAll(async () => {
  store = openStore(":memory:");
  for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", T0);
  const ev = realpathSync(mkdtempSync(join(tmpdir(), "turbo-ev-")));
  repo = realpathSync(mkdtempSync(join(tmpdir(), "turbo-repo-")));
  dirs = [ev, repo];
  const alex = addApprover(store, "alex", T0, undefined, undefined, {}, "pw-alex-1234");
  if (!alex.ok) throw new Error("alex");
  alexToken = alex.token;
  const vera = addApprover(store, "vera", T0, { name: "alex", token: "pw-alex-1234" }, undefined, {}, "pw-vera-1234");
  if (!vera.ok) throw new Error("vera");
  store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'vera'").run();
  register(store, { name: "builder-1", host: "here", capacity: 8, repos: [repo], now: T0, newToken: () => "tok-b1" });
  store.upsertProject(repo, "Repo", T0);
  server = createDecisionServer({ store, evidenceRoot: ev, repos: [repo], clock: () => T0 });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr !== null ? addr.port : 0}`;
  const signIn = async (name: string, password: string) => {
    const res = await fetch(`${baseUrl}/login`, { method: "POST", body: new URLSearchParams({ name, token: password }), redirect: "manual" });
    expect(res.status).toBe(303);
    return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  };
  alexCookie = await signIn("alex", "pw-alex-1234");
  veraCookie = await signIn("vera", "pw-vera-1234");
  const page = await fetch(`${baseUrl}/?format=workspace`, { headers: { cookie: alexCookie, accept: "application/json" } });
  csrf = ((await page.json()) as { csrf: string }).csrf;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("POST /engine/turbo", () => {
  test("the header pill is drawn on the desktop header and the phone bar", async () => {
    const page = await fetch(`${baseUrl}/`, { headers: { cookie: alexCookie, accept: "text/html" } });
    const html = await page.text();
    expect(html).toContain(`data-turbo-pill="manual"`);
    const frag = await fetch(`${baseUrl}/?format=workspace`, { headers: { cookie: alexCookie, accept: "application/json" } });
    expect(await frag.text()).not.toContain("data-turbo-pill");
  });
  test("starts Manual; anonymous, bearer tokens and viewers cannot change it", async () => {
    const anon = await post({ op: "read" }, {});
    expect([303, 401, 403]).toContain(anon.status);
    const read = await post({ csrf, op: "read" }, { cookie: alexCookie });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ ok: true, mode: "manual", criteria: [], feed: [], canChange: true });

    const bearer = await post({ op: "on", password: "pw-alex-1234" }, { authorization: `Bearer ${alexToken}` });
    expect([303, 401, 403]).toContain(bearer.status);
    const vcsrf = ((await (await fetch(`${baseUrl}/?format=workspace`, { headers: { cookie: veraCookie, accept: "application/json" } })).json()) as { csrf: string }).csrf;
    const viewer = await post({ csrf: vcsrf, op: "on", password: "pw-vera-1234" }, { cookie: veraCookie });
    expect(viewer.status).toBe(403);
    const noCsrf = await post({ op: "on", password: "pw-alex-1234" }, { cookie: alexCookie });
    expect(noCsrf.status).toBeGreaterThanOrEqual(400);
    expect(turboMode(store)).toBe("manual");
  });

  test("criteria and turning on need the password typed now; pause is one tap", async () => {
    const criteria = JSON.stringify([{ repo, surface: "roadmap_triage", label: "Triage small items" }]);
    expect((await post({ csrf, op: "criteria", criteria }, { cookie: alexCookie })).status).toBe(403);
    expect(turboCriteria(store)).toEqual([]);
    const saved = await post({ csrf, op: "criteria", criteria, password: "pw-alex-1234" }, { cookie: alexCookie });
    expect(saved.status).toBe(200);
    expect(turboCriteria(store)).toMatchObject([{ repo, surface: "roadmap_triage", label: "Triage small items" }]);

    expect((await post({ csrf, op: "on", password: "wrong" }, { cookie: alexCookie })).status).toBe(403);
    expect(turboMode(store)).toBe("manual");
    const on = await post({ csrf, op: "on", password: "pw-alex-1234" }, { cookie: alexCookie });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ ok: true, mode: "turbo" });

    const approved = applyTurboApproval(store, { repo, surface: "roadmap_triage", summary: "Triage item 3" }, T0);
    expect(approved.allowed).toBe(true);
    const feed = await (await post({ csrf, op: "read" }, { cookie: alexCookie })).json() as { feed: { id: number; summary: string }[] };
    expect(feed.feed).toMatchObject([{ summary: "Triage item 3" }]);

    const undone = await post({ csrf, op: "undo", approval: String(feed.feed[0]!.id) }, { cookie: alexCookie });
    expect(undone.status).toBe(200);
    expect(await undone.json()).toMatchObject({ ok: true, mode: "manual", feed: [{ undone: true }] });

    expect((await post({ csrf, op: "on", password: "pw-alex-1234" }, { cookie: alexCookie })).status).toBe(200);
    const paused = await post({ csrf, op: "pause" }, { cookie: alexCookie });
    expect(paused.status).toBe(200);
    expect(await paused.json()).toMatchObject({ mode: "manual" });
  });


  test("the pill's plain form posts criteria, turns Turbo on with the password, and returns to the page", async () => {
    const form = (fields: Record<string, string> | [string, string][]) => fetch(`${baseUrl}/engine/turbo`, { method: "POST", redirect: "manual",
      headers: { cookie: alexCookie, "content-type": "application/x-www-form-urlencoded", accept: "text/html" }, body: new URLSearchParams(fields) });
    const saved = await form([["csrf", csrf], ["back", "/tasks"], ["op", "criteria"], ["password", "pw-alex-1234"], ["repo", repo], ["surface", "page_doc_update"], ["label", "Docs"], ["repo", ""], ["surface", "roadmap_triage"], ["label", ""]]);
    expect(saved.status).toBe(303);
    expect(saved.headers.get("location")).toBe("/tasks");
    expect(turboCriteria(store)).toMatchObject([{ repo, surface: "page_doc_update", label: "Docs" }]);
    const wrong = await form({ csrf, back: "//evil.example", op: "on", password: "nope" });
    expect(wrong.status).toBe(303);
    expect(wrong.headers.get("location")).toMatch(/^\/\?turboProblem=/);
    expect(turboMode(store)).toBe("manual");
    const on = await form({ csrf, back: "/", op: "on", password: "pw-alex-1234" });
    expect(on.headers.get("location")).toBe("/");
    expect(turboMode(store)).toBe("turbo");
    const page = await (await fetch(`${baseUrl}/`, { headers: { cookie: alexCookie, accept: "text/html" } })).text();
    expect(page).toContain('data-turbo-pill="turbo"');
    const pause = await form({ csrf, back: "/", op: "pause" });
    expect(pause.status).toBe(303);
    expect(turboMode(store)).toBe("manual");
  });

});
