import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test } from "vitest";
import { PAGE_APP_CSP } from "../../src/contracts/canvas-page.js";
import { PageCopy } from "../../src/browser/canvas/export.js";
import { executeLeadTool, type LeadToolContext } from "../../src/lead-tools.js";
import { libraryActor } from "../../src/library/access.js";
import { indexLibrary } from "../../src/library/indexer.js";
import { libraryList } from "../../src/library/search.js";
import { createPage, listPages, pageProjectId, readPage, updatePage } from "../../src/pages.js";
import { verifyApproverStanding } from "../../src/principal.js";
import { addApprover } from "../../src/scope.js";
import { createDecisionServer } from "../../src/serve.js";
import { openStore } from "../../src/store.js";
import { serverRequest } from "../server-request.js";

const now = new Date("2026-12-28T12:00:00Z");
const slug = "counter";
const html = `<!doctype html><html><head><style>button { padding: 1em }</style></head>
<body><button>Count</button><script>
parent.document.body.textContent = "escapedCanary";
fetch("api/pages", {method: "POST"});
/*
## Option A: escapedCanary
[[live:tasks limit=1]]
[[roadmap:board=global view=board]]
[[another-page]]
*/
</script></body></html>`;
const input = { genre: "app", actor: "alex", rationale: "Count orders", now, body: html };
const dirs: string[] = [];
function folder() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "page-app-")));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("only a current, project-scoped app read carries the hostile document", async () => {
  const repo = folder(), other = folder(), base = folder(), store = openStore(":memory:");
  const host = "127.0.0.1:12345";
  for (const path of [repo, other]) {
    mkdirSync(join(path, ".git"));
    store.upsertProject(path, path === repo ? "Shop" : "Other", now);
  }
  const owner = addApprover(store, "alex", now);
  if (!owner.ok) throw Error("owner");
  const guest = addApprover(store, "guest", now, { name: "alex", token: owner.token });
  if (!guest.ok) throw Error("guest");
  store.handle.prepare("UPDATE approver SET role='viewer', projects_json=? WHERE name='guest'").run(JSON.stringify([repo]));
  const server = createDecisionServer({ store, repos: [repo, other], clock: () => now, configDir: base,
    evidenceRoot: base, allowedHosts: [host], readWorkers: 0 });
  try {
    const auth = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo, other]);
    if (!auth.ok) throw Error(auth.reason);
    const ctx: LeadToolContext = { store, who: auth.who, now, step: 1, readDecisions: new Map(), draft: () => null };
    const call = (name: string, fields = {}) => executeLeadTool(ctx, name, { repo: "r1", slug, ...fields });
    const created = call("page_create", { genre: "app", title: "Count orders", rationale: input.rationale, body: html });
    if (!created.ok) throw Error(created.message);
    expect(JSON.stringify(created)).not.toContain("escapedCanary");
    const saved = readPage(repo, slug);
    if (!saved.ok) throw Error(saved.message);
    const { path, digest, body } = saved.page;
    expect(body).toMatch(/app/i);
    expect(readFileSync(join(repo, path), "utf8").endsWith(html)).toBe(true);
    expect(createPage(other, slug, { ...input, body: html.replaceAll("escapedCanary", "privateCanary") }).ok).toBe(true);

    const login = await serverRequest(server, "/login", { host, "content-type": "application/x-www-form-urlencoded" },
      { method: "POST", body: new URLSearchParams({ name: "guest", token: guest.token }).toString() });
    const cookie = login.headers.getSetCookie().map(s => s.split(";")[0]!).find(s => s.startsWith("standing-orders_session="))!;
    const project = pageProjectId(repo)!;
    const address = "/engine/canvas/pages/" + slug + "?project=" + project;
    const get = (url: string) => serverRequest(server, url, { host, cookie });
    const ordinary = await get(address);
    expect(ordinary.status).toBe(200);
    const detail = JSON.parse(ordinary.body);
    expect(detail).toMatchObject({ page: { body, digest }, options: [], links: [], canEdit: false });
    const exported = renderToStaticMarkup(createElement(PageCopy, { title: detail.page.frontmatter.title, body: detail.page.body }));
    expect(exported).toContain(body);
    const list = listPages(repo);
    expect(list.pages).toMatchObject([{ preview: body, options: [] }]);
    indexLibrary(store, base, () => true);
    const actor = libraryActor(store, "guest", store.accountOf("guest")!.generation, () => true)!;
    expect(libraryList(actor, { q: "escapedCanary" }, now).count).toBe(0);
    const library = libraryList(actor, { kind: "page" }, now);
    expect(library.count).toBe(1);
    const pageURL = "/library?page=" + slug + "&project=" + project;
    const consolePage = await get(pageURL);
    const workspace = await get(pageURL + "&format=workspace");
    expect(consolePage.status).toBe(200);
    expect(workspace.body).toContain(body);
    expect(JSON.stringify([ordinary.body, list, exported, library, workspace.body, consolePage.body])).not.toMatch(/escapedCanary|parent\.document/);

    const url = address + "&digest=" + digest + "&app=1";
    const response = await get(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    const payload = JSON.parse(response.body);
    expect(payload).toEqual({ digest, csp: PAGE_APP_CSP, htmlBase64: Buffer.from(html).toString("base64") });
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const fixture = JSON.parse(readFileSync(new URL("../fixtures/page-app.json", import.meta.url), "utf8"));
    expect(payload.csp).toBe(fixture.csp);
    expect(payload.csp).not.toContain("navigate-to");
    expect(response.body).not.toMatch(/<|escapedCanary/);
    expect((await serverRequest(server, url, { host })).status).not.toBe(200);
    const hidden = readPage(other, slug);
    if (!hidden.ok) throw Error(hidden.message);
    const denied = await get(url.replace(project, pageProjectId(other)!).replace(digest, hidden.page.digest));
    expect(denied.status).toBe(404);
    expect(denied.body).toEqual((await get(url.replace(project, "0".repeat(64)))).body);
    for (const bad of [url + "&base=head", url + "&app=1", address + "&app=1", url.replace("app=1", "app=2")]) {
      expect((await get(bad)).status).toBe(400);
    }
    const change = { expected_digest: digest, body: html.replace("Count", "Total"), rationale: "Show the total" };
    expect(call("page_write", change).ok).toBe(false);
    expect(call("page_read")).toMatchObject({ ok: true, body: { page: { body: html }, sections: [] } });
    expect(call("page_write", change)).toMatchObject({ ok: true });
    expect((await get(url)).status).toBe(404);
    expect(readFileSync(join(repo, path), "utf8").endsWith(change.body)).toBe(true);
    const privateText = html.replace("api/pages", "/private/project/settings");
    const privatePage = createPage(repo, "private", { ...input, body: privateText });
    if (!privatePage.ok) throw Error(privatePage.message);
    const read = call("page_read", { slug: "private" });
    expect(read.ok).toBe(true);
    expect(JSON.stringify(read)).not.toContain("/private/project");
    expect(call("page_write", { ...change, slug: "private", expected_digest: privatePage.page.digest }).ok).toBe(false);
    for (const [slug, content] of [
      ["quoted", '<script>const re = /foo/g; const path = "/foo/g";</script>'],
      ["string-path", '<script>el.innerHTML = "<p>Total</p>"; const path = "/private/project";</script>'],
      ["template-path", '<script>el.innerHTML = `<div>${v}</div>`; const path = `</private/project>`;</script>'],
      ["same-literal", '<script>el.innerHTML = `<p>${v}</p> /foo/g`;</script>'],
      ["tag-path", "<p>/private/project/settings</p>"],
      ["string-tag-path", '<script>el.innerHTML = "<p>/private/project</p>";</script>'],
      ["template-tag-path", '<script>el.innerHTML = `<b>x</b>/private/project`;</script>'],
      ["fake-image", '<img src="data:image/jpeg;base64,/private/project/settings">'],
      ["later", "x".repeat(18000) + '<script>const folder = "/private/project/settings"</script>'],
    ] as const) {
      const guarded = createPage(repo, slug, { ...input, body: "<html>" + content + "</html>" });
      if (!guarded.ok) throw Error(guarded.message);
      const guardedRead = call("page_read", { slug });
      expect(guardedRead).toMatchObject({ ok: true, body: { truncated: true } });
      expect(guardedRead).not.toHaveProperty("body.page.body");
      expect(guardedRead).not.toHaveProperty("body.nextOffset");
      expect(call("page_write", { ...change, slug, expected_digest: guarded.page.digest }).ok).toBe(false);
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
});

test("an app must be one inline document on disk and at publication", () => {
  const repo = folder();
  const made = createPage(repo, slug, input);
  if (!made.ok) throw Error(made.message);
  const path = join(repo, made.page.path);
  const original = readFileSync(path, "utf8"), header = original.slice(0, -html.length);
  const edit = { ...input, expectedDigest: made.page.digest };
  const document = (content: string) => "<html><body>" + content + "</body></html>";
  for (const body of [
    "", "# Heading", "app.html", "../outside.html", "data:text/html,hello", "<svg></svg>", html + html,
    "<html>unfinished", html + "\0", html + "<script>alert(1)</script>",
    ...[
      '<a href="../other.html">Leave</a>', '<BASE HREF="//outside.invalid/">', '<img src="/private">',
      '<script src="file:///tmp/x.js"></script>', '<img srcset="a.png 2x">', '<link rel="stylesheet" href="app.css">',
      '<iframe srcdoc="test"></iframe>', '<object data="local.html"></object>', '<form action="/">',
      '<META HTTP-EQUIV="refresh" content="0;url=/">', '<style>@import "app.css"</style>',
      '<p style="background: u&#114;l(../private)">', '<svg><use xlink:href="outside.svg"/></svg>',
      '<style/><br>{}body{background:url(../outside)}</style>', '<STYLE media="all" / >',
      '<script/>', '<script type="module" />alert(1)</script>',
      '<svg><style>body{background:u&#114;l(../private)}</style></svg>',
      '<math><mrow><style>body{background:u&#x72;l(../private)}</style></mrow></math>',
      '<svg><svg></svg><style>p { margin: 0 }</style></svg>',
      // Where a browser and the parser disagree about the drawing's end, by tag, integration point or implied close.
      '<svg><desc><p></svg></p><style>body{background:u&#114;l(../private)}</style></desc></svg>',
      '<svg><foreignObject><div></svg><style>body{background:u&#x72;l(../private)}</style></div></foreignObject></svg>',
      '<div><svg></div><style>body{background:url&lpar;../private)}</style></svg>',
      '<div><svg></div><style>body{background:u<!-- -->rl(../private)}</style></svg>',
      '<div><svg></div><style>body{background:u<b></b>rl(../private)}</style></svg>',
      '<div><table><tr><td><svg></div><style>body{background:u&#114;l(../private)}</style></svg></table></div>',
    ].map(document),
  ]) {
    expect(updatePage(repo, slug, { ...edit, body }), body).toMatchObject({ ok: false, error: "bad-app" });
    expect(readFileSync(path, "utf8")).toBe(original);
    writeFileSync(path, header + body);
    expect(readPage(repo, slug), body).toMatchObject({ ok: false });
    writeFileSync(path, original);
  }
  expect(createPage(repo, "wrong", { ...input, body: ["app.html"] as unknown as string })).toMatchObject({ ok: false });
  expect(updatePage(repo, slug, { ...edit, genre: "note" })).toMatchObject({ ok: false });
  expect(updatePage(repo, slug, { ...edit, chosenOption: "A" })).toMatchObject({ ok: false });
  expect(updatePage(repo, slug, { ...edit, textOnly: true })).toMatchObject({ ok: false });
  const room = 256 * 1024 - Buffer.byteLength(header + document(""));
  const padded = "é".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
  expect(updatePage(repo, slug, { ...edit, body: document(padded + "x") })).toMatchObject({ status: 413 });
  expect(updatePage(repo, slug, { ...edit, body: document(padded) })).toMatchObject({ ok: true });
  expect(readFileSync(path).length).toBe(256 * 1024);
  writeFileSync(path, header + document(padded + "x"));
  expect(readPage(repo, slug).ok).toBe(false);
});

test("app names and file replacements cannot follow a link out of Pages", () => {
  const repo = folder(), outside = folder();
  const made = createPage(outside, slug, input);
  if (!made.ok) throw Error(made.message);
  const path = join(outside, made.page.path);
  const original = readFileSync(path);
  const local = join(repo, made.page.path);
  const dir = join(repo, "docs", "pages");
  mkdirSync(dir, { recursive: true });
  for (const name of ["../counter", "..\\counter", path, "counter.html", "%2e%2e%2fcounter"]) {
    expect(createPage(repo, name, input).ok).toBe(false);
    expect(readPage(repo, name).ok).toBe(false);
  }
  for (const kind of ["file", "hard", "folder"]) {
    if (kind === "folder") {
      rmSync(dir, { recursive: true });
      symlinkSync(join(outside, "docs", "pages"), dir);
    } else if (kind === "hard") linkSync(path, local);
    else symlinkSync(path, local);
    expect(readPage(repo, slug).ok).toBe(false);
    expect(createPage(repo, slug, input).ok).toBe(false);
    expect(updatePage(repo, slug, { ...input, expectedDigest: made.page.digest, title: "Changed" }).ok).toBe(false);
    expect(readFileSync(path)).toEqual(original);
    if (kind !== "folder") rmSync(local);
  }
});
