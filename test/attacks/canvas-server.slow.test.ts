import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { renderLive } from "../../src/canvas-browser.js";
import { withCanvasServer } from "../../src/canvas-server.js";
import { captureTarget, installedCaptureBrowser } from "../../src/canvas-target.js";
import { canvasServerFence } from "../../src/invoke.js";
import { openStore } from "../../src/store.js";
import { approveServer } from "../canvas-capture-fixture.js";
import { canvasWorld, dropCanvasWorld } from "../canvas-fixture.js";
import { needs, seatbelt } from "./harness.js";

async function bind(server: Server, port = 0) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  return address.port;
}

test("only the approved server answers, has no other loopback or project writes and stops even on failure", async ctx => {
  needs(ctx, seatbelt());
  const w = canvasWorld();
  const store = openStore(join(w.home, "orders.db"));
  let contacts = 0;
  const consoleStandIn = createServer(socket => { contacts++; socket.destroy(); });
  const portProbe = createServer(socket => { contacts++; socket.destroy(); });
  try {
    vi.stubEnv("TOOLROLL_LEAD_TOKEN", "synthetic-canvas");
    vi.stubEnv("CANVAS_TEST_PARENT", "synthetic-parent");
    store.upsertProject(w.repo, "Canvas", new Date());
    const consolePort = await bind(consoleStandIn);
    const port = await bind(portProbe);
    writeFileSync(join(w.repo, "server.cjs"), `
      const fs = require("node:fs");
      const http = require("node:http");
      const net = require("node:net");
      try { fs.writeFileSync("changed", "unexpected"); } catch {}
      if (process.env.TOOLROLL_LEAD_TOKEN || process.env.CANVAS_TEST_PARENT) process.exit(2);
      const other = net.connect(${consolePort}, "127.0.0.1");
      other.once("error", () => {
        http.createServer((req, res) => res.end(req.url + " " + process.env.PORT))
          .listen(Number(process.env.PORT), "127.0.0.1");
      });
    `);
    approveServer(w.home, w.repo, { port, command: "node server.cjs", script: "" });
    const target = captureTarget(w.home, w.repo, consolePort);
    if (!target || !("port" in target)) throw new Error("Missing server approval");
    const start = () => withCanvasServer(w.repo, target, (...args) => canvasServerFence(store, ...args),
      () => expect(captureTarget(w.home, w.repo, consolePort)?.digest).toBe(target.digest),
      new AbortController().signal, async read => {
        const response = await read("/work");
        expect(response.body.toString()).toBe("/work " + port);
        throw new Error("Synthetic renderer failure");
      });
    await expect(start()).rejects.toThrow("unavailable");
    await new Promise<void>(resolve => portProbe.close(() => resolve()));
    await expect(start()).rejects.toThrow("Synthetic renderer failure");
    expect(contacts).toBe(0);
    expect(existsSync(join(w.repo, "changed"))).toBe(false);
    expect(await bind(portProbe, port)).toBe(port);
  } finally {
    if (portProbe.listening) portProbe.close();
    if (consoleStandIn.listening) consoleStandIn.close();
    vi.unstubAllEnvs();
    store.close();
    dropCanvasWorld(w);
  }
});

test("Chrome runs the app's scripts but a subresource and redirect cannot contact a different listener", async ctx => {
  needs(ctx, seatbelt());
  const browser = installedCaptureBrowser();
  needs(ctx, { available: browser !== null, note: "The installed Chrome is required for live web rendering." });
  const w = canvasWorld();
  const store = openStore(join(w.home, "orders.db"));
  let contacts = 0;
  const other = createServer(socket => { contacts++; socket.destroy(); });
  const probe = createServer(socket => socket.destroy());
  try {
    const consolePort = await bind(other);
    const port = await bind(probe);
    const outside = "http://127.0.0.1:" + consolePort + "/";
    const doc = '<!doctype html><img src="' + outside + '"><img src="/redirect"><script>fetch("/app-ready")</script>';
    writeFileSync(join(w.repo, "app.cjs"), `
      require("node:http").createServer((req, res) => {
        if (req.url === "/redirect") return res.writeHead(302, { Location: ${JSON.stringify(outside)} }).end();
        res.setHeader("Content-Type", "text/html");
        res.end(req.url === "/" ? ${JSON.stringify(doc)} : "ok");
      }).listen(Number(process.env.PORT), "127.0.0.1");
    `);
    store.upsertProject(w.repo, "Canvas", new Date());
    approveServer(w.home, w.repo, { port, command: "node app.cjs", script: "" });
    const target = captureTarget(w.home, w.repo, consolePort);
    if (!target || !("port" in target)) throw new Error("Missing server approval");
    const signal = new AbortController().signal;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    await withCanvasServer(w.repo, target, (...args) => canvasServerFence(store, ...args),
      () => expect(captureTarget(w.home, w.repo, consolePort)?.digest).toBe(target.digest), signal, async read => {
        const paths: string[] = [];
        const bytes = await renderLive(browser!, port, "/", "390,844", path => {
          paths.push(path);
          return read(path);
        }, signal);
        expect(bytes.readUInt32BE(16)).toBe(390);
        expect(paths).toEqual(expect.arrayContaining(["/", "/redirect", "/app-ready"]));
        await expect(renderLive(browser!, port, "/redirect", "1440,900", read, signal)).rejects.toThrow();
      });
    expect(contacts).toBe(0);
    expect(await bind(probe, port)).toBe(port);
  } finally {
    if (probe.listening) probe.close();
    if (other.listening) other.close();
    store.close();
    dropCanvasWorld(w);
  }
});
