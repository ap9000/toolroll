import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import * as kit from "./ui/kit/index.js";
import { KitGallery, samples } from "./views/kit-gallery.js";

test("every exported kit component has a gallery sample and both appearances render", () => {
  const components = Object.entries(kit).filter(([name, value]) => /^(?:K[A-Z]|RowStatusGlyph)/.test(name) && typeof value === "function");
  expect(Object.keys(samples).sort()).toEqual(components.map(([name]) => name).sort());
  for (const theme of ["light", "dark"] as const) {
    expect(() => renderToStaticMarkup(createElement(KitGallery, { theme }))).not.toThrow();
  }
});

test("the gallery is signed in, sets no appearance cookie and preserves starter kit errors", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { serverRequest } = await import("../../test/server-request.js");
  const { createDecisionServer } = await import("../serve.js");
  const { openStore } = await import("../store.js");
  const { addApprover } = await import("../scope.js");
  const dir = mkdtempSync(join(tmpdir(), "gallery-"));
  const store = openStore(join(dir, "orders.db"));
  const server = createDecisionServer({ store, configDir:dir, evidenceRoot:dir, allowedHosts:["127.0.0.1:4180"] });
  try {
    expect(addApprover(store, "lee", new Date()).ok).toBe(true);
    expect((await serverRequest(server, "/kits")).status).toBe(303);
    const login = await serverRequest(server, server.mintSignInLink("lee")!);
    const cookie = login.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    for (const theme of ["light", "dark", "auto"]) {
      const page = await serverRequest(server, "/kits?theme="+theme, { cookie });
      expect(page.status).toBe(200);
      expect(page.headers.get("set-cookie") ?? "").not.toMatch(/so-(?:theme|accent)=/);
      expect(page.body).toContain('"kind":"kit-gallery"');
      expect(page.body).toContain(`"theme":"${theme}"`);
      expect(page.body).toMatch(/chunk-kit-gallery\.[0-9a-f]+\.css/);
    }
    const error = await serverRequest(server, "/kits?problem=Retry", {cookie});
    expect(error.headers.get("location")).toBe("/flows/new?group=kits&problem=Retry");
  } finally {
    server.close();
    store.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
