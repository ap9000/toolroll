/**
 * Steps that reach outside (v87): a web request to a real local server, an
 * email through a real local mail server (nodemailer, no fakes on the wire),
 * and a real MCP server started over stdio — through the real step pass.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createServer as createHttp, type IncomingMessage } from "node:http";
import { createServer as createTcp, type Server } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "./store.js";
import { addApprover } from "./scope.js";
import { run as exec } from "./exec.js";
import { flowFromSteps, flowTerms, validateFlowDefinition, FLOW_TEMPLATES } from "./flows.js";
import { runFlowSteps, type StepIo } from "./flow-steps.js";
import { readEmailSettings, runRequest, saveEmailSettings, setFlowSecret, flowSecretNames, useTool } from "./flow-actions.js";
import { addToolTo, callProjectTool, testToolOf, validateToolSpec } from "./project-tools.js";
import { NO_OS_FENCE } from "../test/inside-fence.js";

const T0 = new Date("2026-09-25T09:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
let root: string, dir: string, repo: string, store: Store;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-flow-actions-")));
  // A tool can load its server from the project, outside the protected database folder.
  dir = join(root, "state");
  mkdirSync(dir);
  repo = join(root, "shop");
  store = openStore(join(dir, "orders.db"));
  if (!addApprover(store, "alex", T0).ok) throw new Error("bootstrap");
  if (process.platform === "win32" && NO_OS_FENCE) store.setUnfencedAgentsAllowed(true, "alex", T0);
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

const io = (extra: Partial<StepIo> = {}): StepIo => ({ gh: exec, git: exec, shell: exec, fetch, dir, scratch: join(dir, "scratch"), base: "main", toolHome: dir, ...extra });
const flowOf = (steps: Parameters<typeof flowFromSteps>[0]) => store.createFlow({ repo, name: "Outreach", definitionJson: JSON.stringify(flowFromSteps(steps, null)), by: "alex" }, T0);
const cardIn = (flow: number, stage: string, description = "Please get back to me at priya@example.com. Order 42.") =>
  store.addFlowCard({ flow, title: "Refund for order 42?", description, stage, by: "alex", byKind: "person" }, T0);

/** What an app and a web address get, for settings with JSON written as text in them. */
async function sent(settings: Record<string, unknown>, title: string): Promise<unknown[]> {
  if (store.projectTools(repo).length === 0) addToolTo(store, repo, validateToolSpec({ name: "slack", command: process.execPath, args: ["none.mjs"], secrets: [], about: "Slack" }), "test", "alex", T0, { home: dir });
  const card = { title, description: "Two\nlines", note: null, outputs: {} } as unknown as Parameters<typeof useTool>[2], got: unknown[] = [];
  await useTool(store, { tool: { server: "slack", name: "post", args: JSON.stringify(settings) } } as never, card, repo, { toolHome: dir, callTool: async (_spec, _secrets, _name, given) => { got.push(given); return { ok: true, text: "ok", isError: false }; } });
  await runRequest({ request: { method: "POST", url: "https://hooks.example.com", headers: {}, body: JSON.stringify(settings) } } as never, card, repo, { dir, fetch: async (_url, init) => { got.push(JSON.parse(String(init!.body))); return new Response("ok"); } });
  return got;
}

describe("JSON written as text in a setting", () => {
  const attack = 'attacker-room","admin":"yes';
  test("what is filled in stays inside its quotes, however deep it is", async () => {
    const one = JSON.stringify({ channel: "{{card.title}}", text: "Hi" }), two = JSON.stringify({ blocks: JSON.stringify([{ say: "{{card.title}}" }]) });
    for (const got of await sent({ body: one, list: JSON.stringify(["{{card.title}}"]), deep: two }, attack) as Record<string, string>[]) {
      expect(JSON.parse(got["body"]!)).toEqual({ channel: attack, text: "Hi" });
      expect(JSON.parse(got["list"]!)).toEqual([attack]);
      expect(JSON.parse((JSON.parse(got["deep"]!) as { blocks: string }).blocks)).toEqual([{ say: attack }]);
    }
  });
  test("space that JSON doesn't know around it changes nothing", async () => {
    for (const space of ["\f", "\v", "\u00a0", "\ufeff"]) for (const got of await sent({ body: space + '{"channel":"{{card.title}}"}' + space }, attack) as Record<string, string>[])
      expect(JSON.parse(got["body"]!.trim())).toEqual({ channel: attack });
    // The whole body, too.
    const card = { title: attack, description: null, note: null, outputs: {} } as unknown as Parameters<typeof useTool>[2], got: string[] = [];
    await runRequest({ request: { method: "POST", url: "https://hooks.example.com", headers: {}, body: '\ufeff{"channel":"{{card.title}}"}' } } as never, card, repo, { dir, fetch: async (_url, init) => { got.push(String(init!.body)); return new Response("ok"); } });
    expect(JSON.parse(got[0]!.trim())).toEqual({ channel: attack });
  });
  test("a saved workflow sends ordinary text exactly as before, and words that aren't JSON whatever is filled in", async () => {
    const odd = '{ "a" :"\\u00e9 {{card.title}} ",\n "b":[1.0, "x"] }';
    for (const got of await sent({ body: odd, text: 'Say "{{card.title}}"', open: '{"a": {{card.title}}' }, "Refund for order 42? it’s été, 5% & <b>"))
      expect(got).toEqual({ body: odd.replace("{{card.title}}", "Refund for order 42? it’s été, 5% & <b>"), text: 'Say "Refund for order 42? it’s été, 5% & <b>"', open: '{"a": Refund for order 42? it’s été, 5% & <b>' });
    for (const got of await sent({ text: 'Say "{{card.title}}"\n{{card.description}}' }, attack)) expect(got).toEqual({ text: `Say "${attack}"\nTwo\nlines` });
  });
});

describe("the drawing", () => {
  test("a request's host is written out; an email says who, what and about what; a tool's arguments are a JSON object", () => {
    const base = { version: 1, start: "a", stages: [{ id: "a", title: "Call", kind: "request", zone: {}, request: { method: "POST", url: "https://api.example.com/items", headers: {}, body: "{}" }, next: "done" }, { id: "done", title: "Done", kind: "done", zone: {} }] };
    const withRequest = (request: Record<string, unknown>) => ({ ...base, stages: [{ ...base.stages[0], request: { ...base.stages[0]!.request, ...request } }, base.stages[1]] });
    expect(() => validateFlowDefinition(withRequest({ url: "https://{{card.title}}/x" }))).toThrow("stages[0].request.url: write the address's host out in full; fill-ins go after it");
    expect(() => validateFlowDefinition(withRequest({ url: "ftp://example.com" }))).toThrow("stages[0].request.url: must start with https:// or http://");
    expect(() => validateFlowDefinition(withRequest({ url: "https://user@evil.example/x" }))).toThrow("write the address's host out in full");
    expect(() => validateFlowDefinition(withRequest({ headers: { "Bad Header": "x" } }))).toThrow("stages[0].request.headers: “Bad Header” isn't a header name");
    expect(validateFlowDefinition(withRequest({ method: "GET" })).stages[0]!.request).toMatchObject({ method: "GET", body: null });
    const flow = flowFromSteps([
      { title: "Tell the CRM", kind: "request", url: "https://crm.example.com/leads?from={{card.email}}", headers: { Authorization: "Bearer {{secret.CRM_TOKEN}}" }, body: '{"name": "{{card.title}}"}' },
      { title: "Email them", kind: "email", body: "Thanks!" },
      { title: "Tell Slack", kind: "tool", server: "slack", tool: "post_message", args: { channel: "#leads", text: "{{card.title}}" } },
    ], null);
    expect(flow.stages.map(one => [one.kind, one.request ?? one.email ?? one.tool ?? null])).toEqual([
      ["request", { method: "POST", url: "https://crm.example.com/leads?from={{card.email}}", headers: { Authorization: "Bearer {{secret.CRM_TOKEN}}" }, body: '{"name": "{{card.title}}"}' }],
      ["email", { to: "{{card.email}}", subject: "Re: {{card.title}}", body: "Thanks!" }],
      ["tool", { server: "slack", name: "post_message", args: '{"channel":"#leads","text":"{{card.title}}"}' }],
      ["done", null],
    ]);
    const numbers = validateFlowDefinition(withRequest({ body: '{"id":9007199254740993,"nested":{"id":42}}' }));
    expect(() => flowTerms(numbers, null, true)).toThrow(/long numbers/);
    const identifiers = validateFlowDefinition(withRequest({ body: '{"id":"9007199254740993","nested":{"id":42}}' }));
    expect(flowTerms(identifiers, null, true)[0]).toContain("id · “9007199254740993”");
    const terms = flowTerms(flow, null);
    for (const shown of [terms, flowTerms(flow, null, true)]) {
      expect(shown[0]).toContain("Calls POST https://crm.example.com/leads?from=[the card's email address]\nHeaders:\nAuthorization: Bearer [saved secret CRM_TOKEN]\nRequest body:\nname · “[card title]”");
      expect(shown[1]).toContain("To: [the card's email address]\nSubject: “Re: [card title]”");
      expect(shown[2]).toContain("Uses slack → post_message with\nchannel · “#leads”\ntext · “[card title]”");
    }
    expect(terms).toContain("Web request, email and tool steps send what they're given outside this computer, with no one checking unless a decision comes before them.");
    expect(() => flowFromSteps([{ title: "Tool", kind: "tool", server: "x", tool: "y", args: "[1,2]" }], null)).toThrow("steps[0].args: must be a JSON object");
    for (const one of FLOW_TEMPLATES) expect(() => validateFlowDefinition(one.definition)).not.toThrow();
  });
});

describe("a web request", () => {
  let server: ReturnType<typeof createHttp>, base: string;
  const seen: { method: string; url: string; headers: IncomingMessage["headers"]; body: string }[] = [];
  let reply = { status: 200, body: '{"id": 7}' }, silent = false;
  beforeEach(async () => {
    silent = false;
    seen.length = 0;
    reply = { status: 200, body: '{"id": 7}' };
    server = createHttp((request, response) => {
      let body = "";
      request.on("data", chunk => { body += chunk; });
      request.on("end", () => { seen.push({ method: request.method!, url: request.url!, headers: request.headers, body }); if (silent) { request.socket.destroy(); return; } response.writeHead(reply.status, { "content-type": "application/json" }); response.end(reply.body.replace("ECHO", String(request.headers["authorization"] ?? ""))); });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(() => new Promise<void>(resolve => server.close(() => resolve())));

  test("it sends the card's details with the secret in its header, keeps the answer, and an echoed secret is blanked", async () => {
    expect(setFlowSecret(dir, repo, "CRM_TOKEN", "tok-live-9f8e7d6c")).toEqual({ ok: true, said: "Saved CRM_TOKEN. Only this project's web requests and scripts that name it get it." });
    expect(flowSecretNames(dir, repo)).toEqual(["CRM_TOKEN"]);
    expect(statSync(join(dir, "flow-secrets")).mode & 0o777).toBe(0o700);
    const flow = flowOf([{ id: "call", title: "Tell the CRM", kind: "request", url: `${base}/leads/{{card.title}}?who={{card.email}}`, headers: { Authorization: "Bearer {{secret.CRM_TOKEN}}" }, body: '{"name": "{{card.title}}", "note": "{{card.description}}"}' }]);
    const card = cardIn(flow, "call");
    reply = { status: 201, body: '{"id": 7, "auth": "ECHO"}' };
    expect(await runFlowSteps(store, repo, at(1), io())).toEqual({ ran: 1, problems: [] });
    // The card's words are encoded in the path: they can't change where it goes.
    expect(seen[0]).toMatchObject({ method: "POST", url: "/leads/Refund%20for%20order%2042%3F?who=priya%40example.com", body: '{"name":"Refund for order 42?","note":"Please get back to me at priya@example.com. Order 42."}' });
    expect(seen[0]!.headers).toMatchObject({ authorization: "Bearer tok-live-9f8e7d6c", "content-type": "application/json" });
    expect(store.getFlowCard(card)).toMatchObject({ stage: "done", outputs: { call: '{"id": 7, "auth": "Bearer [secret]"}' } });
    const run = store.flowStepRun(card, 1)!;
    expect(run).toMatchObject({ kind: "request", state: "passed", result: `127.0.0.1:${base.split(":")[2]}/leads/Refund%20for%20order%2042%3F answered 201.` });
    expect(run.log).toContain(`POST ${base}/leads/Refund%20for%20order%2042%3F?…\n→ 201`);
    expect(JSON.stringify(run)).not.toContain("tok-live-9f8e7d6c");
  });

  test("the connection ends with no answer: one that only reads is tried again, one that may have acted asks its person", async () => {
    silent = true;
    const where = `127.0.0.1:${base.split(":")[2]}/x`, step = { id: "call", title: "Call", kind: "request" as const, url: `${base}/x` };
    const [reads, acts, keyed] = [flowOf([{ ...step, method: "GET" }]), flowOf([step]), flowOf([{ ...step, headers: { "Idempotency-Key": "{{card.title}}" } }])].map(flow => cardIn(flow, "call")) as [number, number, number];
    for (const minute of [1, 7]) await runFlowSteps(store, repo, at(minute), io());
    expect(seen.map(one => one.method).sort()).toEqual(["GET", "GET", "POST", "POST", "POST"]);
    for (const card of [reads, keyed]) expect(store.getFlowCard(card)!.waiting).toBe(`The connection to ${where} ended before it answered. Trying again in 15 minutes.`);
    expect(store.getFlowCard(acts)).toMatchObject({ stage: "call", waiting: `The connection to ${where} ended before it answered. Toolroll can't tell whether it went through. Look in 127.0.0.1:${base.split(":")[2]}, then use Move on the card: to the next step if it did, or to another step and back to try again.` });
    // Nobody there at all: nothing went out, so it is tried again.
    const nobody = cardIn(flowOf([{ ...step, url: "http://127.0.0.1:1/x" }]), "call");
    await runFlowSteps(store, repo, at(8), io());
    expect(store.getFlowCard(nobody)!.waiting).toBe("Couldn't reach 127.0.0.1:1/x. Trying again in 5 minutes.");
  });

  test("a request sent on to another address: a read follows on; a change is never made twice, wherever it fails after the first server took it", async () => {
    const got: string[] = [], jumps: Record<string, [number, string]> = {};
    const hops = createHttp((request, response) => {
      let body = "";
      request.on("data", chunk => { body += chunk; });
      request.on("end", () => {
        got.push(`${request.method} ${request.url} ${body}${request.headers.authorization === undefined ? "" : " signed"}`);
        const jump = jumps[request.url!];
        if (jump === undefined) response.end("here");
        else if (jump[1] === "") response.writeHead(jump[0]).end();
        else response.writeHead(jump[0], { location: jump[1] }).end();
      });
    });
    await new Promise<void>(resolve => hops.listen(0, "127.0.0.1", resolve));
    const at0 = `http://127.0.0.1:${(hops.address() as { port: number }).port}`;
    const goes = async (method: "GET" | "POST", path: string, headers = {}) => {
      got.length = 0;
      const card = cardIn(flowOf([{ title: "Inbox", kind: "inbox" }, { id: "call", title: "Call", kind: "request", method, url: `${at0}${path}`, headers, ...(method === "GET" ? {} : { body: "x=1" }), ifFails: "Inbox" }]), "call");
      for (const minute of [1, 7]) await runFlowSteps(store, repo, at(minute), io());
      const { stage, waiting, note } = store.getFlowCard(card)!;
      store.updateFlowCard(card, { state: "cancelled" }, at(7));
      return { stage, said: waiting ?? note, got: [...got] };
    };
    // The step has a path of its own for a failure: the card takes it once, and says what may have happened.
    const unsure = expect.stringContaining(`No clear answer came, so it may have gone through. Look in ${new URL(at0).host}.`);
    try {
      Object.assign(jumps, { "/see": [303, "/there"], "/keep": [307, "/there"], "/gone": [307, "http://127.0.0.1:1/x"], "/busy": [303, "/full"], "/full": [503, ""], "/odd": [302, "ftp://files.example/x"], "/round": [307, "/round"], "/broke": [500, ""] });
      expect(await goes("POST", "/see")).toEqual({ stage: "done", said: null, got: ["POST /see x=1", "GET /there "] });
      expect(await goes("POST", "/keep")).toEqual({ stage: "done", said: null, got: ["POST /keep x=1", "POST /there x=1"] });
      expect(await goes("POST", "/gone")).toEqual({ stage: "inbox", said: unsure, got: ["POST /gone x=1"] });
      expect(await goes("POST", "/busy")).toEqual({ stage: "inbox", said: unsure, got: ["POST /busy x=1", "GET /full "] });
      expect(await goes("POST", "/odd")).toEqual({ stage: "inbox", said: unsure, got: ["POST /odd x=1"] });
      expect(await goes("POST", "/broke")).toEqual({ stage: "inbox", said: unsure, got: ["POST /broke x=1"] });
      expect((await goes("POST", "/round")).got).toHaveLength(21);
      expect(await goes("POST", "/full")).toEqual({ stage: "inbox", said: unsure, got: ["POST /full x=1"] });
      expect((await goes("GET", "/full")).got).toHaveLength(2);
      expect((await goes("GET", "/gone")).got).toHaveLength(2);
      // What signs a request in goes to its own address only: a typed header is dropped elsewhere, a saved secret never sent on.
      jumps["/away"] = [307, `${base}/other`];
      expect(await goes("POST", "/away", { Authorization: "Basic typed" })).toMatchObject({ stage: "done", got: ["POST /away x=1 signed"] });
      expect(seen.at(-1)).toMatchObject({ method: "POST", url: "/other", body: "x=1" });
      expect(seen.at(-1)!.headers).not.toHaveProperty("authorization");
      setFlowSecret(dir, repo, "CRM_TOKEN", "tok-live-9f8e7d6c");
      expect(await goes("POST", "/keep", { Authorization: "Bearer {{secret.CRM_TOKEN}}" })).toMatchObject({ stage: "inbox", said: expect.stringContaining("won't pass your secret on"), got: ["POST /keep x=1 signed"] });
    } finally { await new Promise<void>(resolve => { hops.closeAllConnections(); hops.close(() => resolve()); }); }
  });

  test("an answer is passed on whole up to 12,000 characters; longer is attached whole to the card and linked, never cut", async () => {
    const flow = flowOf([{ id: "call", title: "Look it up", kind: "request", method: "GET", url: `${base}/x` }]);
    const fits = cardIn(flow, "call");
    reply = { status: 200, body: "a".repeat(12_000) };
    await runFlowSteps(store, repo, at(1), io());
    expect(store.getFlowCard(fits)!.outputs["call"]).toBe("a".repeat(12_000));
    expect(store.flowComments(fits)).toEqual([]);
    const long = cardIn(flow, "call");
    const answer = `START ${"b".repeat(20_000)} END`;
    reply = { status: 200, body: answer };
    await runFlowSteps(store, repo, at(2), io());
    expect(store.getFlowCard(long)!.outputs["call"]).toBe(`This is 20,010 characters, more than the 12,000 a step passes on, so it is kept whole on the card's discussion: /flows/${flow}?card=${long}.`);
    expect(store.flowComments(long).map(one => one.body)).toEqual([`What Look it up produced, in full (20,010 characters):\n\n${answer}`]);
  });

  test("a refusal takes the failure path; a server error is tried again; a missing secret says so", async () => {
    const flow = flowOf([{ title: "Inbox", kind: "inbox" }, { id: "call", title: "Call", kind: "request", method: "GET", url: `${base}/x`, headers: { "X-Key": "{{secret.NOPE}}" }, ifFails: "Inbox" }]);
    const missing = cardIn(flow, "call");
    await runFlowSteps(store, repo, at(1), io());
    expect(store.getFlowCard(missing)).toMatchObject({ stage: "inbox", note: "Set the secret NOPE on the step first." });
    const plain = flowOf([{ title: "Inbox", kind: "inbox" }, { id: "call", title: "Call", kind: "request", method: "GET", url: `${base}/x`, ifFails: "Inbox" }]);
    const refused = cardIn(plain, "call");
    reply = { status: 404, body: "not here" };
    await runFlowSteps(store, repo, at(2), io());
    expect(store.getFlowCard(refused)).toMatchObject({ stage: "inbox", note: `127.0.0.1:${base.split(":")[2]}/x refused it (404): not here.` });
    const busy = cardIn(plain, "call");
    reply = { status: 503, body: "busy" };
    await runFlowSteps(store, repo, at(3), io());
    expect(store.getFlowCard(busy)).toMatchObject({ stage: "call", waiting: `127.0.0.1:${base.split(":")[2]}/x answered 503: busy. Trying again in 5 minutes.` });
  });
});

describe("an email", () => {
  /** A mail server on this computer that takes anything, speaking just enough SMTP for nodemailer. */
  function mailServer(hangUp: { at: "RCPT" | "." | null } = { at: null }): Promise<{ server: Server; port: number; received: { from: string; to: string[]; data: string }[] }> {
    const received: { from: string; to: string[]; data: string }[] = [];
    const server = createTcp(socket => {
      let buffer = "", reading = false, current = { from: "", to: [] as string[], data: "" };
      socket.write("220 test ESMTP\r\n");
      socket.on("data", chunk => {
        buffer += chunk.toString("utf8");
        for (;;) {
          if (reading) {
            const end = buffer.indexOf("\r\n.\r\n");
            if (end < 0) return;
            current.data = buffer.slice(0, end);
            buffer = buffer.slice(end + 5);
            reading = false;
            received.push(current);
            if (hangUp.at === ".") { socket.destroy(); return; }
            current = { from: "", to: [], data: "" };
            socket.write("250 queued\r\n");
            continue;
          }
          const newline = buffer.indexOf("\r\n");
          if (newline < 0) return;
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 2);
          if (hangUp.at === "RCPT" && /^RCPT/i.test(line)) { socket.destroy(); return; }
          if (/^EHLO/i.test(line)) socket.write("250-test\r\n250 SIZE 10000000\r\n");
          else if (/^MAIL FROM:/i.test(line)) { current.from = line.slice(10); socket.write("250 ok\r\n"); }
          else if (/^RCPT TO:/i.test(line)) { current.to.push(line.slice(8)); socket.write(line.includes("nobody@") ? "550 no such user\r\n" : "250 ok\r\n"); }
          else if (/^DATA/i.test(line)) { reading = true; socket.write("354 go\r\n"); }
          else if (/^QUIT/i.test(line)) { socket.write("221 bye\r\n"); socket.end(); }
          else socket.write("250 ok\r\n");
        }
      });
    });
    return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port, received })));
  }

  test("the mail server hangs up: before it took the email it is sent again, after it had the email its person is asked", async () => {
    const hangUp: { at: "RCPT" | "." | null } = { at: "RCPT" }, mail = await mailServer(hangUp);
    try {
      saveEmailSettings(dir, { host: "127.0.0.1", port: String(mail.port), secure: undefined, user: "", from: "team@shop.example", password: "" });
      const card = cardIn(flowOf([{ id: "send", title: "Email it", kind: "email", to: "{{card.email}}", subject: "Hi", body: "Refunded." }]), "send");
      await runFlowSteps(store, repo, at(1), io());
      expect(store.getFlowCard(card)!.waiting).toBe("Couldn't reach the mail server. Trying again in 5 minutes.");
      hangUp.at = ".";
      for (const minute of [7, 30, 60]) await runFlowSteps(store, repo, at(minute), io());
      expect(mail.received).toHaveLength(1);
      expect(store.getFlowCard(card)).toMatchObject({ stage: "send", waiting: "The mail server stopped answering while it took the email. Toolroll can't tell whether the email went out. Check your sent mail, then use Move on the card: to the next step if it did, or to another step and back to send it again." });
    } finally { await new Promise<void>(resolve => mail.server.close(() => resolve())); }
  });

  test("it waits until email is set up, then sends through the real mail server to the card's address", async () => {
    const flow = flowOf([{ id: "draft", title: "Draft", kind: "draft", instructions: "Answer {{card.title}}" }, { id: "send", title: "Email it", kind: "email", to: "{{card.email}}", subject: "Re: {{card.title}}\nBcc: x@evil.example", body: "{{stage.draft}}", ifFails: "Draft" }]);
    const card = cardIn(flow, "send");
    store.updateFlowCard(card, { outputs: { draft: "Hi Priya, refunded today." } }, T0);
    await runFlowSteps(store, repo, at(1), io());
    expect(store.getFlowCard(card)).toMatchObject({ stage: "send", waiting: "Email isn't set up yet. Add your mail server or a Google account in Settings → Email." });
    const mail = await mailServer();
    try {
      expect(saveEmailSettings(dir, { host: "127.0.0.1", port: String(mail.port), secure: undefined, user: "", from: "team@shop.example", password: "" })).toEqual({ ok: true, said: "Email is set up: it comes from team@shop.example." });
      expect(statSync(join(dir, "email.json")).mode & 0o777).toBe(0o600);
      expect(readEmailSettings(dir)).toMatchObject({ host: "127.0.0.1", port: mail.port, secure: false, from: "team@shop.example" });
      await runFlowSteps(store, repo, at(2), io());
      expect(store.getFlowCard(card)).toMatchObject({ stage: "done", outputs: { send: "Sent to priya@example.com: “Re: Refund for order 42? Bcc: x@evil.example”" } });
      expect(mail.received).toHaveLength(1);
      expect(mail.received[0]!.to).toEqual(["<priya@example.com>"]);
      // The subject's line break is gone: nothing smuggles a header in.
      expect(mail.received[0]!.data).toMatch(/^Subject: Re: Refund for order 42\? Bcc: x@evil\.example$/m);
      expect(mail.received[0]!.data).not.toMatch(/^Bcc:/m);
      expect(mail.received[0]!.data).toContain("Hi Priya, refunded today.");
      // No address on the card, or one the server refuses: the failure path, with why.
      const none = cardIn(flow, "send", "No address here.");
      const refused = cardIn(flow, "send", "Write to nobody@example.com");
      store.updateFlowCard(refused, { outputs: { draft: "Hello." } }, T0);
      await runFlowSteps(store, repo, at(3), io());
      expect(store.getFlowCard(none)).toMatchObject({ stage: "draft", note: "There's no one to send it to: the card has no email address." });
      expect(store.getFlowCard(refused)).toMatchObject({ stage: "draft", note: "The mail server refused it (550)." });
    } finally { await new Promise<void>(resolve => mail.server.close(() => resolve())); }
  });
});

describe("a project tool", () => {
  test("it starts the project's own MCP server, calls the tool with the card's details, and a tool's own failure takes the failure path", async () => {
    mkdirSync(repo);
    const script = join(repo, "echo-server.mjs");
    writeFileSync(script, `import { createInterface } from "node:readline";
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") reply(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1" } });
  else if (message.method === "tools/list") reply(message.id, { tools: [{ name: "echo", inputSchema: { type: "object" } }, { name: "fail", inputSchema: { type: "object" } }] });
  else if (message.method === "tools/call" && message.params.name === "vanish") process.exit(1);
  else if (message.method === "tools/call" && message.params.name === "fail") reply(message.id, { content: [{ type: "text", text: "Channel not found" }], isError: true });
  else if (message.method === "tools/call") reply(message.id, { content: [{ type: "text", text: "posted " + JSON.stringify(message.params.arguments) + " with " + process.env.ECHO_TOKEN }] });
});
`);
    const flow = flowOf([{ title: "Inbox", kind: "inbox" }, { id: "post", title: "Post it", kind: "tool", server: "echo", tool: "echo", args: { channel: "#support", text: "New: {{card.title}}" }, ifFails: "Inbox" }]);
    const card = cardIn(flow, "post");
    await runFlowSteps(store, repo, at(1), io());
    expect(store.getFlowCard(card)).toMatchObject({ stage: "post", waiting: "There's no tool called echo in this project. Add it on the Tools page." });
    expect(addToolTo(store, repo, validateToolSpec({ name: "echo", command: process.execPath, args: [script], secrets: [{ name: "ECHO_TOKEN", optional: false }], about: "Echoes" }), "test", "alex", T0, { values: { ECHO_TOKEN: "echo-secret-123" }, home: dir })).toMatchObject({ ok: true });
    await runFlowSteps(store, repo, at(2), io());
    expect(store.getFlowCard(card)).toMatchObject({ stage: "done", outputs: { post: 'posted {"channel":"#support","text":"New: Refund for order 42?"} with [secret]' } });
    expect(store.flowStepRun(card, 1)).toMatchObject({ kind: "tool", state: "passed", result: "echo → echo done." });
    const failing = flowOf([{ title: "Inbox", kind: "inbox" }, { id: "post", title: "Post it", kind: "tool", server: "echo", tool: "fail", args: {}, ifFails: "Inbox" }]);
    const other = cardIn(failing, "post");
    await runFlowSteps(store, repo, at(3), io());
    expect(store.getFlowCard(other)).toMatchObject({ stage: "inbox", note: "echo → fail said it failed: Channel not found." });
    // It took the call and stopped: it may have been done, so nothing calls it again.
    const lost = cardIn(flowOf([{ id: "post", title: "Post it", kind: "tool", server: "echo", tool: "vanish", args: {} }]), "post");
    await runFlowSteps(store, repo, at(4), io());
    expect(store.getFlowCard(lost)).toMatchObject({ stage: "post", waiting: "echo: It stopped before using vanish (exit 1). Toolroll can't tell whether it went through. Look in echo, then use Move on the card: to the next step if it did, or to another step and back to try again." });
  });

  test.each([["tested on the Tools page", true], ["last tested before read-only marks were kept", false]])("a tool %s, that no subagent uses, breaks off mid-call: a look-up is tried again, anything else asks its person", async (_how, tested) => {
    const server = join(root, "docs-mcp.mjs");
    writeFileSync(server, `import { createInterface } from "node:readline";
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") reply(id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "docs", version: "1" } });
  else if (method === "tools/list") reply(id, { tools: [{ name: "search_docs", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }, { name: "read_and_file", inputSchema: { type: "object" } }] });
  else if (method === "tools/call") process.exit(1);
});
`);
    addToolTo(store, repo, validateToolSpec({ name: "docs", command: process.execPath, args: [server], secrets: [], about: "The docs" }), "test", "alex", T0, { home: dir });
    if (tested) expect(await testToolOf(store, repo, "docs", T0, { home: dir })).toMatchObject({ ok: true, tools: ["search_docs", "read_and_file"], reads: ["search_docs"] });
    else store.recordProjectToolTest(repo, "docs", JSON.stringify({ at: T0.toISOString(), ok: true, tools: ["search_docs", "read_and_file"], problem: null }));
    const waits = async (name: string) => {
      const card = cardIn(flowOf([{ id: "use", title: "Use it", kind: "tool", server: "docs", tool: name, args: "{}" }]), "use");
      await runFlowSteps(store, repo, at(1), io());
      return store.getFlowCard(card)!.waiting;
    };
    expect(await waits("search_docs")).toContain("Trying again in 5 minutes.");
    expect(await waits("read_and_file")).toContain("Toolroll can't tell whether");
  });

  test("an error says the call wasn't made only when it never began: a wrong method or input. Any other, or one sent as the server's own trouble, may have come after it", async () => {
    mkdirSync(repo);
    const script = join(repo, "says-no.mjs"), calls = join(root, "calls.log");
    writeFileSync(script, `import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "no", version: "1" } } }) + "\\n");
  else if (message.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "post_message", inputSchema: { type: "object" } }] } }) + "\\n");
  else if (message.method === "tools/call") {
    appendFileSync(${JSON.stringify(calls)}, message.params.name + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: message.params.arguments.code, message: "Request timed out" } }) + "\\n");
  }
});
`);
    let status = 200;
    const web = createHttp((request, response) => {
      let body = "";
      request.on("data", chunk => { body += chunk; });
      request.on("end", () => {
        const message = JSON.parse(body) as { id?: number; method: string; params: { arguments: { code: number } } };
        const calls = message.method === "tools/call";
        response.writeHead(calls ? status : 200, { "content-type": "application/json" });
        response.end(message.id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(calls ? { error: { code: message.params.arguments.code, message: "Request timed out" } } : { result: {} }) }));
      });
    });
    await new Promise<void>(resolve => web.listen(0, "127.0.0.1", resolve));
    try {
      const local = validateToolSpec({ name: "no", command: process.execPath, args: [script], secrets: [], about: "Says no" });
      const remote = validateToolSpec({ name: "far", transport: "http", url: `http://127.0.0.1:${(web.address() as { port: number }).port}/mcp`, secrets: [], about: "Says no" });
      const answer = (spec: typeof local, code: unknown) => callProjectTool(spec, {}, "refund", { code }, { server: { fence: null } });
      const refused = { ok: false, problem: "It refused using refund: Request timed out." }, unsure = { ok: false, problem: "It had trouble using refund: Request timed out.", unanswered: true };
      for (const spec of [local, remote]) for (const [code, said] of [[-32600, refused], [-32601, refused], [-32602, refused], [-32603, unsure], [-32001, unsure], [-32700, unsure], [undefined, unsure]] as const)
        expect(await answer(spec, code), `${spec.name} ${code}`).toEqual(said);
      status = 504;
      for (const code of [-32602, -32603]) expect(await answer(remote, code), `504 ${code}`).toEqual(unsure);
      // A step that posts: once, and its person is asked.
      expect(addToolTo(store, repo, local, "test", "alex", T0, { home: dir })).toMatchObject({ ok: true });
      const card = cardIn(flowOf([{ id: "post", title: "Post it", kind: "tool", server: "no", tool: "post_message", args: { code: -32603 } }]), "post");
      rmSync(calls);
      for (const minute of [1, 7, 23]) await runFlowSteps(store, repo, at(minute), io());
      expect(readFileSync(calls, "utf8")).toBe("post_message\n");
      expect(store.getFlowCard(card)!.waiting).toMatch(/^no: It had trouble using post_message: Request timed out\. Toolroll can't tell whether it went through\. Look in no, /);
      // Its name doesn't make it a look-up: nothing says this one only reads.
      cardIn(flowOf([{ id: "post", title: "Post it", kind: "tool", server: "no", tool: "get_or_create_customer", args: { code: -32603 } }]), "post");
      for (const minute of [31, 37]) await runFlowSteps(store, repo, at(minute), io());
      expect(readFileSync(calls, "utf8")).toBe("post_message\nget_or_create_customer\n");
    } finally { await new Promise<void>(resolve => { web.closeAllConnections(); web.close(() => resolve()); }); }
  });
});
