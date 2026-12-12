import { expect, test } from "vitest";
import { WORKSPACE_STYLE } from "../browser-shell.js";
import { serveInstallAsset } from "../server/pages-assets.js";
import { ServerResponse, IncomingMessage } from "node:http";
import { Socket } from "node:net";

test("the workspace paints with system fonts and serves no bundled faces", () => {
  const request = new IncomingMessage(new Socket());
  let sheet = "";
  WORKSPACE_STYLE.serve(request, Object.assign(new ServerResponse(request), {
    writeHead() {}, end(body: Buffer) { sheet = body.toString(); },
  }));
  expect(sheet.length).toBeGreaterThan(0);
  expect(sheet).not.toMatch(/@font-face|\/fonts\/|data-font-wait|url\([^)]*\.woff2?/);
  const response = new ServerResponse(new IncomingMessage(new Socket()));
  for (const face of ["sans", "mono"]) for (const weight of [400, 500, 600]) {
    expect(serveInstallAsset(response, `/fonts/geist-${face}-${weight}.woff2`, () => {})).toBe(false);
  }
});
