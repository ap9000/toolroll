/** A cold visit and a returning visit must have no font dependency on the network. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, test } from "vitest";
import { WORKSPACE_STYLE } from "../browser-shell.js";

test("the workspace has no webfont requests", () => {
  let body = "";
  WORKSPACE_STYLE.serve({ headers: {}, method: "GET" } as IncomingMessage, {
    writeHead() {},
    end(bytes: Buffer) { body = bytes.toString(); },
  } as unknown as ServerResponse);
  expect(body.length).toBeGreaterThan(0);
  expect(body.match(/url\([^)]*\.woff2?/g)).toBeNull();
});
