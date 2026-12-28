import { expect, test } from "vitest";
import { join } from "node:path";
import { canvasWorld, dropCanvasWorld, writePin } from "../test/canvas-fixture.js";
import { serverRequest } from "../test/server-request.js";
import { mintApiToken } from "./api-tokens.js";
import { setCanvasFsHookForTest } from "./canvas-fs.js";
import { mintCoordinator } from "./coordinator.js";
import { ENVELOPE_VERSION } from "./envelope.js";
import { MODERN } from "./mcp-core.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { openStore } from "./store.js";

const modernMeta = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} };

test("Canvas on HTTP uses the same published data for coordinators and read tokens, and drops it on revocation", async () => {
  const w = canvasWorld();
  const store = openStore(join(w.base, "orders.db"));
  let admitted = [w.repo];
  const server = createDecisionServer({ store, admittedRepos: () => admitted, evidenceRoot: join(w.base, "evidence"), configDir: w.base, allowedHosts: ["127.0.0.1:4180"] });
  const realClient = (bearer: string) => {
    const send = async (method: string, params: Record<string, unknown>) => {
      const response = await serverRequest(server, "/mcp", { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, {
        method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { _meta: modernMeta, ...params } }),
      });
      expect(response.status).toBe(200);
      return JSON.parse(response.body).result;
    };
    return {
      async canvasTools() {
        const { tools } = await send("tools/list", {}) as { tools: { name: string }[] };
        return tools.map(one => one.name).filter(name => name.startsWith("canvas_"));
      },
      call: (name: string, args: Record<string, unknown>) =>
        send("tools/call", { name, arguments: args }) as Promise<{ content: { text: string }[]; isError?: boolean }>,
    };
  };
  try {
    const now = new Date();
    const alex = addApprover(store, "alex", now);
    if (!alex.ok) throw new Error("alex");
    expect(addApprover(store, "sam", now, { name: "alex", token: alex.token }).ok).toBe(true);
    expect(store.setAccountProjects("sam", ["/repo/shop"], "alex", now).ok).toBe(true);
    const token = (account: string) => {
      const minted = mintApiToken();
      store.createApiToken({ id: minted.id, account, name: "canvas", secretHash: minted.hash, access: "read",
        expiresAt: new Date(now.getTime() + 86_400_000).toISOString(), by: account }, now);
      return minted;
    };
    store.upsertProject(w.repo, "Studio", new Date());
    writePin(w.repo, "r-0000000001", { route: "/work", body: "Increase spacing", linkedTaskId: "t-1" });
    writePin(w.repo, "r-0000000002", { route: "/work", body: "Keep private" });
    const coordinator = mintCoordinator(store, { name: "studio-bot", repos: [w.repo], by: "alex", now: new Date() });
    if (!coordinator.ok) throw new Error("mint");
    const scoped = token("alex");
    const person = realClient(scoped.token), bot = realClient(coordinator.token);
    expect(await person.canvasTools()).toEqual(["canvas_list_screens", "canvas_read_pins"]);
    // A coordinator looks them up, and the caller reads the same screens as a call by the tool's own name.
    const found = JSON.parse((await bot.call("find_tools", { query: "canvas_list_screens, canvas_read_pins" })).content[0]!.text) as { tools: { name: string; call: string }[] };
    expect(found.tools.map(one => [one.name, one.call])).toEqual([["canvas_list_screens", "call_read_tool"], ["canvas_read_pins", "call_read_tool"]]);
    const args = { repo: "Studio", screen: "web:work" };
    const direct = await bot.call("canvas_read_pins", args);
    expect(direct.isError).toBeUndefined();
    expect(await bot.call("call_read_tool", { name: "canvas_read_pins", arguments: args })).toEqual(direct);
    const denied = await realClient(token("sam").token).call("canvas_read_pins", args);
    expect(denied.isError).toBe(true);
    const listing = await person.call("canvas_list_screens", { repo: w.repo });
    expect(JSON.parse(listing.content[0]!.text)).toMatchObject({ ok: true, command: "canvas list",
      screens: expect.arrayContaining([expect.objectContaining({ id: "web:work", pins: 1 })]) });
    const call = () => person.call("canvas_read_pins", args);
    const mine = await call();
    const data = JSON.parse((await bot.call("canvas_read_pins", args)).content[0]!.text);
    expect(data).toMatchObject({ pins: [{ author: null, body: "| Increase spacing", task: null }] });
    expect(JSON.parse(mine.content[0]!.text)).toEqual({ envelopeVersion: ENVELOPE_VERSION, ok: true, command: "canvas pins", ...data });
    expect(mine.content[0]!.text).not.toContain("Keep private");
    const remote = async () => {
      const http = await serverRequest(server, "/api/cli", { authorization: `Bearer ${scoped.token}`, "content-type": "application/json" },
        { method: "POST", body: JSON.stringify({ argv: ["canvas", "pins", "--repo", "Studio", "--screen", "web:work", "--json"] }) });
      expect(http.status).toBe(200);
      return JSON.parse(JSON.parse(http.body).stdout);
    };
    expect(await remote()).toEqual(JSON.parse(mine.content[0]!.text));
    expect(store.actionLedger({ repos: null, instance: true, limit: 100 }).filter(row => row.source === "mcp" || row.source === "api")).toEqual([]);
    setCanvasFsHookForTest(() => { setCanvasFsHookForTest(null); admitted = []; });
    expect((await bot.call("canvas_read_pins", args)).isError).toBe(true);
    expect((await call()).isError).toBe(true);
    expect(await remote()).toMatchObject({ ok: false, reason: "not-found" });
    admitted = [w.repo];
    setCanvasFsHookForTest((moment, kind) => {
      if (moment === "opened" && kind === "file") {
        setCanvasFsHookForTest(null);
        store.revokeApiToken(scoped.id, "alex", new Date());
      }
    });
    const revoked = await call();
    expect(revoked.isError).toBe(true);
    expect(JSON.parse(revoked.content[0]!.text)).toMatchObject({ ok: false, reason: "unauthenticated" });
    expect(revoked.content[0]!.text).not.toContain("Increase spacing");
  } finally { setCanvasFsHookForTest(null); server.close(); store.close(); dropCanvasWorld(w); }
});
