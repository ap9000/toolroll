/**
 * Item 13: the console's form bodies and JSON API. Every form contract survives the JSON Schema round trip, reads
 * every body exactly as `URLSearchParams` did (first value, every value in order, presence, unknown and computed
 * names), and names declared rows of the route table; every console POST row refuses a forged form before it changes
 * anything; the three `?format=json` responses are checked as sent, with their bytes unchanged.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { assertContract, roundTripLoss } from "../../test/contract-test.js";
import { parseContract } from "./contract.js";
import { BODILESS_POSTS, CONSOLE_FORMS, CONSOLE_RESPONSES, checkResponse, formFields, readForm, type ConsoleFormName } from "./console-api.js";
import { ENGINE_REQUESTS, ENGINE_UPDATE_REQUESTS, ENGINE_UPDATE_RESPONSES } from "./engine-api.js";
import { openStore, type Store } from "../store.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { matchRoute, ROUTES } from "../server/route-table.js";
import { flowFromSteps } from "../flows.js";
import { packDigest, type EvidencePack } from "../evidence-pack.js";

const names = Object.keys(CONSOLE_FORMS) as ConsoleFormName[];

/** Bodies a browser, an older page or a script might send: duplicates, blanks, unknown and odd names, encodings. */
function samplesFor(name: ConsoleFormName): { name: string; input: URLSearchParams }[] {
  const contract = CONSOLE_FORMS[name];
  const declared = [...contract.fields, ...contract.prefixes.map(prefix => `${prefix}7`)];
  const every = new URLSearchParams(declared.map((field, index) => [field, `value ${index}`]));
  const twice = new URLSearchParams(declared.flatMap(field => [[field, "first"], [field, "second"]]));
  const blank = new URLSearchParams(declared.map(field => [field, ""]));
  return [
    { name: `${name}: nothing sent`, input: new URLSearchParams() },
    { name: `${name}: every field`, input: every },
    { name: `${name}: every field twice`, input: twice },
    { name: `${name}: every field blank`, input: blank },
    { name: `${name}: unknown fields and csrf`, input: new URLSearchParams("csrf=abc&__proto__=x&constructor=y&later-field=1&later-field=2") },
    { name: `${name}: encoded text`, input: new URLSearchParams(`${declared[0] ?? "x"}=%E2%9C%93+a%0D%0Ab&${declared[0] ?? "x"}`) },
  ];
}

describe("console form contracts", () => {
  test.each(names)("%s survives the JSON Schema round trip and reads every body", name => {
    const contract = CONSOLE_FORMS[name];
    expect(roundTripLoss(contract.schema)).toEqual([]);
    assertContract({
      schema: contract.schema,
      read: input => {
        const parsed = parseContract(contract.schema, input instanceof URLSearchParams ? formFields(input) : input);
        return parsed.ok ? { ok: true } : { ok: false, lines: parsed.issues.map(one => one.line) };
      },
      valid: samplesFor(name),
      // Only a value that is not a form's (a script calling the reader directly) is refused, by the field's name.
      invalid: contract.fields.length === 0 ? [] : [{ name: `${name}: a bare string`, input: { [contract.fields[0]!]: "one" }, paths: [contract.fields[0]!] }],
    });
  });

  test.each(names)("%s reads exactly as URLSearchParams did", name => {
    const contract = CONSOLE_FORMS[name];
    const report = vi.fn();
    for (const { input } of samplesFor(name)) {
      const view = readForm(input, contract, report);
      for (const field of [...contract.fields, ...contract.prefixes.map(prefix => `${prefix}7`), "csrf", "missing"]) {
        const read = view as unknown as { get(name: string): string | null; getAll(name: string): string[]; has(name: string): boolean };
        expect(read.get(field)).toBe(input.get(field));
        expect(read.getAll(field)).toEqual(input.getAll(field));
        expect(read.has(field)).toBe(input.has(field));
      }
      expect([...view.keys()]).toEqual([...input.keys()]);
      expect(view.sent).toBe(input);
    }
    expect(report).not.toHaveBeenCalled();
  });

  test("the projection keeps first-sent order, every value, and a field called __proto__", () => {
    const fields = formFields(new URLSearchParams("b=1&a=&b=2&__proto__=p&a=3"));
    expect(Object.keys(fields)).toEqual(["b", "a", "__proto__"]);
    expect(fields).toEqual(JSON.parse('{"b":["1","2"],"a":["","3"],"__proto__":["p"]}'));
    expect(Object.getPrototypeOf(fields)).toBe(Object.prototype);
  });

  test("a disagreement is reported and the form is still read", () => {
    const report = vi.fn();
    const view = readForm(new URLSearchParams("name=a"), { ...CONSOLE_FORMS.login, schema: z.looseObject({ required: z.array(z.string()) }) as never }, report);
    expect(view.get("name")).toBe("a");
    expect(report).toHaveBeenCalledOnce();
    expect(report.mock.calls[0]![1][0].line).toMatch(/^required: required$/);
  });
});

const consolePosts = ROUTES.filter(row => row.stage === "console" && row.method === "POST");
const partCount = 8;
const partSize = Math.ceil(consolePosts.length / partCount);
const parts = Array.from({ length: partCount }, (_, index) => ({
  part: index + 1, rows: consolePosts.slice(index * partSize, (index + 1) * partSize),
}));

describe("the inventory", () => {
  // The engine API's JSON bodies (a terminal client's, never a browser form) are named by its own contract.
  // The update routes' contracts are held apart from the digest until the client models are regenerated (engine-api.ts).
  const routes = [...Object.values(CONSOLE_FORMS).map(one => one.route), ...BODILESS_POSTS, ...Object.values(ENGINE_REQUESTS).map(one => one.route),
    ...Object.values(ENGINE_UPDATE_REQUESTS).map(one => one.route), ENGINE_UPDATE_RESPONSES.updateActed.route];
  const posts = ROUTES.filter(row => row.method === "POST");
  /** Each `(method, path)` a contract names: `a, b` lists and a trailing `x|y` or `<x|y>` choice. */
  const addresses = (route: string): { method: string; path: string }[] => {
    const match = /^(POST|PUT|PATCH|DELETE) (.+)$/.exec(route);
    const method = match?.[1] ?? "POST";
    const rest = match?.[2] ?? route;
    return rest.split(", ").flatMap(one => {
      const choice = /^(.*\/)<?([a-z-]+(?:\|[a-z-]+)+)>?$/.exec(one);
      const paths = choice === null ? [one] : choice[2]!.split("|").map(last => choice[1] + last);
      return paths.map(path => ({ method, path }));
    });
  };
  const named = routes.filter(route => !route.startsWith("POST (")).flatMap(addresses);
  const example: Record<string, string> = { task: "one", id: "1", run: "1", card: "2", trigger: "2", session: "a".repeat(32), provider: "codex", kit: "support", template: "triage", invite: "abcdefghijklmnop" };
  const any = (address: string) => new RegExp(`^${address.replace(/<[^>]+>/g, "[^/]+")}$`);

  test("every contract names declared write rows, once", () => {
    expect(new Set(routes).size).toBe(routes.length);
    // An address declares itself with example ids, or (a generic `<act>` / `rm-1`) through a row's sample of the same shape.
    const declared = ({ method, path }: { method: string; path: string }) =>
      matchRoute(method, path.replace(/<([a-z]+)>/g, (whole, name: string) => example[name] ?? whole)) !== null
      || ROUTES.some(row => row.method === method && any(path).test(row.sample));
    const undeclared = named.filter(entry => !declared(entry)).map(({ method, path }) => `${method} ${path}`);
    expect(undeclared).toEqual([]);
  });

  test("every console POST goes through the shared form guard and is exercised once", () => {
    expect(consolePosts.length).toBeGreaterThan(0);
    expect(consolePosts.filter(row => row.callerRefusal === undefined)).toEqual(consolePosts);
    expect(parts.flatMap(part => part.rows)).toEqual(consolePosts);
  });

  test("every POST row a browser form reaches is named by a contract", () => {
    const patterns = named.filter(entry => entry.method === "POST").map(entry => any(entry.path));
    // The edge's own protocols (MCP, CLI, sessions, team, OAuth, hooks) are not console forms.
    const forms = posts.filter(row => row.stage === "console" || row.domain === "people");
    expect(forms.filter(row => !patterns.some(pattern => pattern.test(row.sample))).map(row => row.id)).toEqual([]);
  });
});

describe("JSON responses", () => {
  test.each(Object.keys(CONSOLE_RESPONSES) as (keyof typeof CONSOLE_RESPONSES)[])("%s survives the JSON Schema round trip", name => {
    expect(roundTripLoss(CONSOLE_RESPONSES[name].schema)).toEqual([]);
  });

  test("a response that disagrees is reported and returned unchanged", () => {
    const report = vi.fn();
    const odd = { chain: null, entries: [], nextBefore: null };
    expect(checkResponse("ledgerPage", odd, report)).toBe(odd);
    expect(report.mock.calls[0]![1].map((one: { line: string }) => one.line)).toEqual(["chain: required"]);
  });
});

describe("over HTTP", () => {
  const REPO = "/repo/main";
  let dir: string, store: Store, server: Server, base: string, password: string;
  let written: string[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "so-console-api-"));
    store = openStore(join(dir, "orders.db"));
    const alex = addApprover(store, "alex", new Date());
    if (!alex.ok) throw new Error("alex");
    password = alex.token;
    server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repo: REPO });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address !== "object") throw new Error("listen");
    base = `http://127.0.0.1:${address.port}`;
    written = [];
    const write = process.stderr.write.bind(process.stderr);
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      written.push(String(chunk));
      return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const signIn = async () => {
    const answer = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams([["name", "alex"], ["token", password], ["name", "ignored"], ["extra", "1"]]), redirect: "manual" });
    expect(answer.status).toBe(303);
    return answer.headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
  };
  const get = (cookie: string, path: string) => fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" });
  const csrfOf = (html: string) => /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(html)![1]!;
  const post = (cookie: string, path: string, body: URLSearchParams) =>
    fetch(`${base}${path}`, { method: "POST", headers: { cookie, origin: base }, body, redirect: "manual" });
  const disagreements = () => written.filter(line => line.includes("disagrees with its contract"));

  test.each(parts)("every console POST row refuses a missing, duplicated or stale CSRF field before it changes anything (part $part)", async ({ rows: posts }) => {
    const cookie = await signIn();
    const csrf = csrfOf(await (await get(cookie, "/tasks/new")).text());
    // The action ledger records each refused request by design (moving the workspace revision cursor); the request budget counts it.
    // latency_timeline is request timing too: serve.ts keeps any console request slower than a second (keepSlowRequest, on
    // the response's finish), a refused one included — route id, offsets and its 403/400 status, nothing the handler did.
    // On a loaded runner a refused POST (or the GET above, finishing late) crosses that second mid-loop.
    const tables = store.handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
      .map(row => String(row["name"])).filter(name => !["action_ledger", "request_budget_usage", "ledger_chain", "ledger_head", "latency_timeline"].includes(name));
    // Reuse the statements, comparing the exact serialized contents after each row.
    const reads = tables.map(table => ({ table, read: store.handle.prepare(`SELECT * FROM "${table}"`) }));
    const snapshot = () => Object.fromEntries(reads.map(({ table, read }) => {
      // A session's last visit is saved at most once a minute (session.ts): a slow runner crosses that mid-loop.
      const rows = read.all().filter(row => table !== "service_cursor" || row["key"] !== "workspace-content:v1")
        .map(row => (table === "web_session" ? { ...row, last_seen: null } : row));
      return [table, JSON.stringify(rows)];
    }));
    const before = snapshot();
    const fields = { token: password, password, name: "alex", repo: REPO, confirm: "yes" };
    for (const row of posts) {
      const missing = await post(cookie, row.sample, new URLSearchParams(fields));
      const twice = await post(cookie, row.sample, new URLSearchParams([["csrf", csrf], ["csrf", csrf], ...Object.entries(fields)]));
      const stale = await post(cookie, row.sample, new URLSearchParams([["csrf", "0".repeat(64)], ...Object.entries(fields)]));
      expect([row.id, missing.status, await missing.text(), twice.status, await twice.text(), stale.status, await stale.text()]).toEqual([row.id,
        403, expect.stringContaining("stale form"), 400, expect.stringContaining("duplicated csrf field"), 403, expect.stringContaining("stale form")]);
      expect(snapshot(), row.id).toEqual(before);
    }
    // The snapshot sees a write: the same form with its token is accepted and saved.
    expect((await post(cookie, "/onboarding/phone/dismiss", new URLSearchParams({ csrf }))).status).toBe(303);
    expect(snapshot()).not.toEqual(before);
  });

  test("a form with unknown fields, blanks and repeats reads its first value, as before", async () => {
    const cookie = await signIn();
    const csrf = csrfOf(await (await get(cookie, "/tasks/new")).text());
    const answer = await post(cookie, "/settings/appearance", new URLSearchParams([["csrf", csrf], ["theme", "dark"], ["theme", "light"], ["return", "/tasks"], ["return", "/elsewhere"], ["later", ""]]));
    expect(answer.status).toBe(303);
    expect(answer.headers.get("location")).toBe("/tasks");
    expect(await (await get(cookie, "/settings/general?appearance=1")).json()).toMatchObject({ scheme: "dark" });
    const blank = await post(cookie, "/settings/appearance", new URLSearchParams([["csrf", csrf], ["theme", ""]]));
    expect(blank.status).toBe(400);
    expect(disagreements()).toEqual([]);
  });

  test("the ledger, a flow and an evidence pack are sent as built, unversioned, and agree with their contracts", async () => {
    const cookie = await signIn();
    const ledger = await (await get(cookie, "/ledger?format=json")).text();
    const page = JSON.parse(ledger) as Record<string, unknown>;
    expect(Object.keys(page)).toEqual(["chain", "entries", "nextBefore"]);
    expect((page["entries"] as unknown[]).length).toBeGreaterThan(0);

    const flow = store.createFlow({ repo: REPO, name: "Requests", by: "alex", definitionJson: JSON.stringify(flowFromSteps([{ title: "Inbox", kind: "inbox" }], null)) }, new Date());
    const view = JSON.parse(await (await get(cookie, `/flows/${flow}?format=json`)).text()) as Record<string, unknown>;
    expect(view["kind"]).toBe("flow");
    expect(view).not.toHaveProperty("version");

    const made = store.createConsoleTask({ title: "Rotate the signing key", repo: REPO, filedVia: "console", filedBy: { name: "alex", kind: "person" } }, new Date());
    if (!made.ok) throw new Error(made.reason);
    const bytes = await (await get(cookie, `/t/${made.id}/evidence?format=json`)).text();
    const pack = JSON.parse(bytes) as EvidencePack;
    const { digest, ...body } = pack;
    expect(packDigest(body)).toBe(digest);
    expect(bytes).toBe(JSON.stringify(pack, null, 2));
    expect(pack).not.toHaveProperty("version");
    expect(disagreements()).toEqual([]);
  });
});
