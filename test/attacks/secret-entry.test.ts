/**
 * A person's own ways to hand over a key in Direct Chat: `/secret`, and the choice when a message holds one.
 * Tried by an agent that wants a card opened, and by a value that wants to be saved anywhere before the person chose.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanTempDirs, FakeCustody, listenLocal, makeGitRepo, mkTempDir } from "../../src/agent-thread/_test-kit.js";
import { DirectChatHost } from "../../src/agent-thread/direct-host.js";
import { secretName } from "../../src/agent-thread/secret-entry.js";
import { permittedSecret } from "../../src/agent-thread/secret-request.js";
import { directChatDetailSchema, directChatStartedSchema } from "../../src/contracts/engine-api.js";
import { mintCoordinator } from "../../src/coordinator.js";
import { declareNewInstallSolo } from "../../src/install-mode.js";
import { addApprover } from "../../src/scope.js";
import { cutSecret } from "../../src/browser/direct-chat/secret-entry.js";
import { keepText, keptText } from "../../src/browser/kept-text.js";
import { findSecret, secretCommand } from "../../src/secret-shapes.js";
import { createDecisionServer } from "../../src/serve.js";
import { openStore } from "../../src/store.js";
import { fakePid } from "../fake-pid.js";

const id = () => randomBytes(16).toString("hex");
// Made while the test runs, so no key shape is ever committed.
const letters = (n: number) => "a1B2" + randomBytes(n).toString("base64").replace(/[^A-Za-z0-9]/g, "k").slice(0, n - 4);
const cut = (...parts: string[]) => parts.join("");
const stripe = () => cut("sk_", "live_") + letters(28);
const pem = (kind: string) => ["-----BEGIN " + kind + "-----", letters(64), letters(64), letters(20) + "==", "-----END " + kind + "-----"].join("\n");

test("a key is found exactly where it sits, whatever is around it", () => {
  const keys: [string, string][] = [
    [stripe(), "STRIPE_KEY"], [cut("rk_", "test_") + letters(30), "STRIPE_KEY"], ["whsec_" + letters(32), "STRIPE_WEBHOOK_SECRET"],
    [cut("gh", "p_") + letters(36), "REPO_TOKEN"], [cut("github", "_pat_") + letters(40), "REPO_TOKEN"], [cut("AK", "IA", "Q3EGRZ7TWYDL2MNB"), "AWS_ACCESS_KEY_ID"],
    [cut("xox", "b-", "7391") + letters(24), "SLACK_TOKEN"], [cut("sk", "-proj-") + letters(48), "AI_API_KEY"], [cut("AI", "za") + letters(35), "API_KEY"],
    [cut("glpat", "-") + letters(20), "GITLAB_TOKEN"], ["postgres://shop:" + letters(12) + "@db.internal:5432/orders?ssl=1", "DATABASE_URL"],
    ["https://deploy:" + letters(12) + "@builds.internal/x", "SERVICE_URL"], [pem("RSA PRIVATE KEY"), "PRIVATE_KEY"], [pem("OPENSSH PRIVATE KEY"), "PRIVATE_KEY"],
  ];
  for (const [key, name] of keys) for (const [before, after] of [["", ""], ["Use ", " to list customers.\nThen stop."], ["{\"key\": \"", "\"}"], ["one\ntwo `", "` three"]] as const) {
    const spot = findSecret(before + key + after)!;
    expect([spot?.start, spot?.end], name + before).toEqual([before.length, before.length + key.length]);
    expect(permittedSecret(name === "AI_API_KEY" ? name : secretName(before + key + after, spot))).toBe(true);
  }
  const key = stripe();
  expect(secretName("PAYMENTS_LIVE=" + key, findSecret("PAYMENTS_LIVE=" + key)!)).toBe("PAYMENTS_LIVE");
  // A name the engine keeps for itself is never suggested.
  expect(permittedSecret(secretName("NODE_OPTIONS=" + key, findSecret("NODE_OPTIONS=" + key)!))).toBe(true);
});

test("ordinary code, hashes, ids, paths and example keys never stop a message", () => {
  const sha = randomBytes(20).toString("hex"), sha256 = randomBytes(32).toString("hex");
  for (const text of [
    "Why does `const token = process.env.STRIPE_KEY!` throw?", "Rename API_KEY to PAYMENTS_KEY and update .env.example", "password=hunter2 is in the old docs",
    "git show " + sha, "sha256-" + randomBytes(32).toString("base64"), "Expected digest " + sha256, "integrity sha512-" + randomBytes(64).toString("base64"),
    "9b2f0c1e-4a57-4d0e-9d6f-0d5c1a8b7e21", "task t-ab12cd34 on branch toolroll/chat-" + sha.slice(0, 8), "/Users/sam/dev/shop/src/server/secret-store/password-in-url.test.ts:42:7",
    "node_modules/.pnpm/sk-loading-spinner-container-wrapper-large@1.0.0/index.js", ".sk-chasing-dot-wrapper-with-a-long-modifier-name { color: red }",
    "AKIAIOSFODNN7EXAMPLE", "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "sk-" + "x".repeat(48), "ghp_" + "x".repeat(36), "sk-your-api-key-goes-here-0123456789abc",
    "sk-1234567890abcdef1234567890abcdef", "sk_test_" + "0".repeat(24), "postgres://postgres:postgres@db:5432/app", "postgres://user:password@db/app", "mysql://root:${DB_PASS}@db/app",
    "redis://default:<password>@cache:6379", "https://user:s3cretpass@example.com/x", "postgres://app:apppass@localhost/dev", "git@github.com:shop/payments.git", "http://localhost:3000/@fs/x",
    "if (!pem.startsWith(\"-----BEGIN PRIVATE KEY-----\")) return null;\nconst body = pem.split(\"\\n\");", "//registry.npmjs.org/:_authToken=${NPM_TOKEN}", "_authToken = readToken()",
    "eyJhbGciOiJIUzI1NiJ9 is only a header", "data:image/png;base64," + randomBytes(60).toString("base64"), "1234567890:AAPL", "Use /secret to add it", "C:\\keys\\id_rsa.pub",
  ]) expect(findSecret(text), text).toBeNull();
});

test("nothing typed after the name is read as anything but a value to drop", () => {
  const value = letters(24);
  for (const [text, name, extra] of [
    ["/secret", null, false], ["  /SECRET  ", null, false], ["/secret STRIPE_KEY", "STRIPE_KEY", false], ["/secret STRIPE_KEY " + value, "STRIPE_KEY", true], ["/secret STRIPE_KEY=" + value, "STRIPE_KEY", true],
    ["/secret STRIPE_KEY\n" + value, "STRIPE_KEY", true], ["/secret " + value, null, true], ["/secret: " + value, null, true], ["/secret=" + value, null, true],
    [cut("/secret ", "AK", "IA", "Q3EGRZ7TWYDL2MNB"), null, true], ["/secret JBSWY3DPEHPK3PXPJBSWY3DP", null, true], ["/secret stripe_key", null, true],
  ] as const) expect(secretCommand(text), text).toEqual({ name, extra });
  for (const text of ["/secrets", "/secret-manager x", "/src/secret", "say /secret STRIPE_KEY", "/model x"]) expect(secretCommand(text), text).toBeNull();
});

test("a tab never keeps a key a person typed, however it sits in what is saved", () => {
  const saved = new Map<string, string>(), key = stripe();
  vi.stubGlobal("sessionStorage", { getItem: (at: string) => saved.get(at) ?? null, setItem: (at: string, text: string) => saved.set(at, text), removeItem: (at: string) => saved.delete(at) });
  const none = () => expect([...saved.values()].join().includes(key)).toBe(false);
  try {
    for (const text of [key, "\t" + key, "Line one\n" + key, JSON.stringify({ token: key }), "/secret PAYMENTS_KEY " + key]) {
      for (const value of [{ text }, { comments: [{ path: "a.ts", code: text, note: "" }] }, { comments: [{ path: text, code: "", note: "" }] }, { comments: [{ path: "", code: "", note: text }] }]) {
        keepText("one", { text: "before" });
        expect(keepText("one", value), JSON.stringify(Object.keys(value))).toBe(false);
        expect(saved.has("one")).toBe(false);
        // Kept by an older version: this page may show it, the tab forgets it.
        saved.set("one", JSON.stringify(value));
        expect(keptText("one")).toEqual(value);
        none();
      }
    }
    // Parts that only make a key together.
    expect(keepText("one", { comments: [{ note: key.slice(0, 12) }, { note: key.slice(12) }] }, "Use " + key)).toBe(false);
    expect(keepText("one", { text: "Use STRIPE_KEY", undo: ["Use", "Use\n" + key], redo: ["\t" + key] })).toBe(true);
    expect(keptText("one")).toEqual({ text: "Use STRIPE_KEY", undo: ["Use"], redo: [] });
    none();
  } finally { vi.unstubAllGlobals(); }
  // One helper keeps it all, so a new composer can't forget. These read and write the tab nowhere else.
  const files = [...readdirSync("src/browser/direct-chat").map(name => "direct-chat/" + name), "views/steer-composer.tsx", "team-chat.tsx"];
  for (const file of files.filter(name => !name.includes(".test."))) expect(readFileSync("src/browser/" + file, "utf8"), file).not.toMatch(/(?:session|local)Storage\s*[.[]/);
});

test("a header someone only quotes doesn't take the words after it with the key", () => {
  for (const kind of ["PRIVATE KEY", "RSA PRIVATE KEY"]) for (const quoted of ["Look for `-----BEGIN " + kind + "-----` in the docs.\n\nThen fix it.\n", "-----BEGIN " + kind + "-----\nis how it starts:\n"]) {
    const key = pem(kind), text = quoted + key + "\nThanks";
    expect(findSecret(text)).toMatchObject({ start: quoted.length, end: quoted.length + key.length });
  }
  // One pasted from JSON has its new lines spelled out.
  const json = pem("PRIVATE KEY").replaceAll("\n", "\\n");
  expect(findSecret('{"private_key": "' + json + '"}')).toMatchObject({ start: 17, end: 17 + json.length });
});

test("the check grows with the message, not with its square", () => {
  const key = stripe(), head = "-----BEGIN PRIVATE KEY-----\n", many = (text: string, size: number) => text.repeat(Math.ceil(size / text.length));
  const shapes: Record<string, (size: number) => string> = {
    "empty addresses": n => many("://", n), "addresses without a host": n => many("://a:abc", n), "a long dashed word": n => many("a-", n) + " https://unpkg.com/@scope/pkg",
    "a long dashed address": n => many("a-", n) + "://user:" + letters(9) + "@", "spaces in a private key": n => head + many(" ", n) + "!", "a private key that never ends": n => head + many("A", n) + "!",
    "headers and no key": n => many(head, n), "file headers and no key": n => many("PuTTY-User-Key-File-3:\n", n), "a long word before a key": n => many("A", n) + " " + key,
    "a long name before a key": n => many("A_", n) + "=" + key, "a token setting": n => "_authToken=" + many("a=", n) + "!", "token settings": n => many("_authToken = a!", n),
    "a long name after /secret": n => "/secret " + many("A_", n), "spaces after /secret": n => "/secret" + many(" ", n) + "x",
  };
  const slow = (text: string, times: number) => {
    const from = process.hrtime.bigint();
    for (let i = 0; i < times; i++) { const spot = findSecret(text); if (spot) secretName(text, spot); secretCommand(text); }
    return Number(process.hrtime.bigint() - from);
  };
  // The largest form the console reads is 64 KiB. Four times the text once, against a quarter of it four times: the same
  // work when it grows with the message, four times the work when it grows with its square.
  for (const [name, make] of Object.entries(shapes)) {
    const big = make(65_536), small = make(16_384), ratios: number[] = [];
    for (let round = 0; round < 7 && !(Math.min(...ratios) < 2.5); round++) ratios.push(slow(big, 4) / slow(small, 16));
    expect(Math.min(...ratios), name).toBeLessThan(2.5);
  }
}, 60_000);

test("a second key's name stays one a card can take", () => {
  const long = "A".repeat(39) + "B", at = { start: 0, length: 9, sendAnyway: "" };
  const { name } = cutSecret("the value", { ...at, name: long, words: "" }, [long]);
  expect([name, permittedSecret(name!)]).toEqual(["A".repeat(38) + "_2", true]);
  expect(cutSecret("the value", { ...at, name: "STRIPE_KEY", words: "" }, ["STRIPE_KEY", "STRIPE_KEY_2"]).name).toBe("STRIPE_KEY_3");
});

const dirs: string[] = [], servers: Server[] = [];
let world: Awaited<ReturnType<typeof open>>;
async function open() {
  const root = mkTempDir(dirs), repo = makeGitRepo(root), stateRoot = join(root, "dc-state"), custody = new FakeCustody();
  const store = openStore(join(root, "state.db")), now = new Date(), launches: { env: NodeJS.ProcessEnv; written: string }[] = [];
  const owner = addApprover(store, "alex", now);
  if (!owner.ok) throw Error();
  declareNewInstallSolo(store, "alex", now);
  const seams = {
    stateRoot, custody, bootId: () => "boot", locateBinary: () => "/fake/agent",
    cliFence: async () => ({ plan: {
      launch: { kind: "build", fence: ["/denied-for-test"], fenceGrants: { readOnly: [], readable: [], lookup: [] }, confinement: "required" },
      temp: mkTempDir(dirs, "so-net-"), policy: { version: 1, mode: "allowlist", hosts: [], loopback: "proxy-only" } as never, socketRoots: [],
    } }) as never,
    planLogin: null,
    chatTurnCommand: (path: string) => ({ file: "/fake/node", args: ["chat-turn", "--spec", path] }),
    spawnTurn: (input: { env: NodeJS.ProcessEnv; args: string[] }) => {
      launches.push({ env: input.env, written: readFileSync(input.args.at(-1)!, "utf8") });
      const pid = fakePid(900 + launches.length);
      custody.add(pid, pid, "turn-" + pid);
      return { pid, pgid: pid, startIdentity: "turn-" + pid };
    },
  };
  const server = createDecisionServer({ store, evidenceRoot: join(root, "evidence"), repo, admittedRepos: () => [repo], configDir: root, directChatSeams: seams });
  const origin = "http://127.0.0.1:" + await listenLocal(server, servers);
  const send = (path: string, init: RequestInit = {}) => fetch(origin + path, { redirect: "manual", ...init });
  const type = { "content-type": "application/x-www-form-urlencoded" };
  const login = await send("/login", { method: "POST", headers: type, body: new URLSearchParams({ name: "alex", token: owner.token }) });
  const cookie = login.headers.getSetCookie().map(one => one.split(";")[0]).join("; ");
  const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(await (await send("/projects", { headers: { cookie } })).text())![1]!;
  const post = async (path: string, form: Record<string, string>, headers: Record<string, string> = {}) => {
    const res = await send(path, { method: "POST", headers: { ...type, cookie, origin, "sec-fetch-site": "same-origin", ...headers }, body: new URLSearchParams({ csrf, ...form }) });
    return { status: res.status, body: await res.text() };
  };
  const said = (body: string) => { const value = JSON.parse(body); expect(directChatStartedSchema.parse(value)).toEqual(value); return value; };
  const start = async (form: Record<string, string>) => said((await post("/engine/direct-chats", { project: repo, provider: "claude", request: id(), ...form })).body);
  const chat = (thread: string) => "/engine/direct-chats/" + thread;
  const message = async (thread: string, form: Record<string, string>) => said((await post(chat(thread) + "/messages", { request: id(), queueIfRunning: "1", ...form })).body);
  const turns = async (thread: string) => directChatDetailSchema.parse(await (await send(chat(thread) + "?inline=1", { headers: { cookie } })).json());
  /** The running reply ends, as it does when the agent is done. */
  const settle = (thread: string) => {
    const at = new Date().toISOString();
    store.handle.prepare("UPDATE direct_chat_turn SET status='completed', finished_at=? WHERE thread_id=? AND status='running'").run(at, thread);
    store.handle.prepare("UPDATE direct_chat_custody SET settled_at=? WHERE settled_at IS NULL").run(at);
  };
  /** Everything Toolroll wrote: every row, and every file under its folder. */
  const holds = (value: string) => {
    const found = store.handle.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(one => String(one["name"]))
      .filter(name => JSON.stringify(store.handle.prepare(`SELECT * FROM "${name}"`).all(), (_k, v) => typeof v === "bigint" ? String(v) : v).includes(value));
    for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      const path = join(root, file);
      if (lstatSync(path).isFile() && readFileSync(path).includes(value)) found.push(file);
    }
    return found;
  };
  return { root, repo, store, stateRoot, seams, launches, origin, cookie, csrf, send, post, type, said, start, message, chat, turns, settle, holds,
    host: (over = {}) => new DirectChatHost(store, { ...seams, ...over } as never) };
}
beforeEach(async () => { world = await open(); });
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>(done => server.close(() => done()));
  world.store.close();
  cleanTempDirs(dirs);
});

test("a key in a message is saved nowhere, sent nowhere and never repeated until its person chooses", async () => {
  const { start, message, launches, holds, turns, settle, store } = world, key = stripe();
  const text = "Use " + key + " to list customers";
  const count = () => Number(store.handle.prepare("SELECT count(*) AS n FROM direct_chat_turn").get()!["n"]);
  const check = (reply: { ok: boolean; pastedSecret?: { start: number; length: number; name?: string; sendAnyway: string } }, key: string) => {
    expect(reply.ok).toBe(false);
    expect(reply.pastedSecret).toMatchObject({ start: 4, length: key.length, name: "STRIPE_KEY" });
    for (let at = 0; at + 12 <= key.length; at++) expect(JSON.stringify(reply)).not.toContain(key.slice(at, at + 12));
    expect(holds(key)).toEqual([]);
    return reply.pastedSecret!.sendAnyway;
  };
  // A new chat: its title and its copy of the project wait for the choice too.
  check(await start({ prompt: text, askSecrets: "1" }), key);
  expect([count(), launches.length]).toEqual([0, 0]);
  const { threadId } = await start({ prompt: "List customers" });
  // While the agent works, a queued message is asked about before it is queued.
  check(await message(threadId, { prompt: text, askSecrets: "1" }), key);
  expect((await turns(threadId)).queuedFollowUp).toBeNull();
  settle(threadId);
  const request = id(), token = check(await message(threadId, { prompt: text, askSecrets: "1", request }), key);
  // The yes is for this text, this chat and this one message. Anything else is asked again.
  const other = await start({ prompt: "Another" });
  settle(other.threadId);
  for (const [thread, form] of [
    [threadId, { prompt: text, request: id(), sendAnyway: token }], [threadId, { prompt: text + "!", request, sendAnyway: token }], [other.threadId, { prompt: text, request, sendAnyway: token }],
    ...["1", "true", "", "0".repeat(64), token.slice(1)].map(sendAnyway => [threadId, { prompt: text, request, sendAnyway }] as const),
  ] as const) check(await message(thread, { ...form, askSecrets: "1" }), key);
  expect(launches).toHaveLength(2);
  const form = { prompt: text, askSecrets: "1", request, sendAnyway: token };
  const sent = await message(threadId, form);
  expect(sent.ok).toBe(true);
  // A lost reply is tried again: the same message, once.
  expect((await message(threadId, form)).turnId).toBe(sent.turnId);
  expect(launches).toHaveLength(3);
  settle(threadId);
  // One yes doesn't turn the check off: the next key is asked about too.
  const next = stripe();
  check(await message(threadId, { prompt: "Use " + next, askSecrets: "1" }), next);
  // A client that can't show the choice sends as it always did.
  expect((await message(threadId, { prompt: "Use " + next })).ok).toBe(true);
}, 30_000);

test("the page's plain form asks for the key to come out, and gives the words back", async () => {
  const { start, post, settle, holds, launches } = world, key = stripe(), text = "Use " + key + " to list <b>customers</b>";
  const { threadId } = await start({ prompt: "List customers" }), path = "/direct-chats/" + threadId + "/reply", request = id();
  settle(threadId);
  // Nobody can choose without the page's script, so nothing the form adds makes the choice either.
  for (const form of [{}, { askSecrets: "0" }, { sendAnyway: "1" }] as Record<string, string>[]) {
    const { status, body } = await post(path, { prompt: text, request, ...form });
    expect([status, holds(key), launches.length]).toEqual([409, [], 1]);
    expect(body).toContain("This looks like a key, so it wasn’t sent.");
    expect(/<textarea[^>]*>([^<]*)</.exec(body)?.[1]).toBe("Use " + key + " to list &lt;b&gt;customers&lt;/b&gt;");
    expect(body.split("<title>")[1]!.split("</title>")[0]).not.toContain(key.slice(0, 12));
  }
  expect((await post(path, { prompt: "List customers again", request })).status).toBe(303);
  expect(launches).toHaveLength(2);
}, 30_000);

test("a name no card can take is refused, and nothing is made of it", async () => {
  const { start, message, settle, turns, holds, store, launches } = world, token = Array.from({ length: 6 }, () => randomBytes(4).toString("hex").toUpperCase().replace(/^[0-9]/, "K")).join("_");
  const count = () => ["direct_chat_thread", "direct_chat_turn", "direct_chat_tool_delivery"].map(name => Number(store.handle.prepare("SELECT count(*) AS n FROM " + name).get()!["n"]));
  expect(token.length).toBeGreaterThan(40);
  const { threadId } = await start({ prompt: "List customers" });
  settle(threadId);
  const before = [count(), launches.length];
  for (const name of ["NODE_OPTIONS", "PATH", "GITHUB_TOKEN", "A".repeat(41), token]) {
    for (const reply of [await message(threadId, { prompt: "/secret " + name }), await start({ prompt: "/secret " + name })]) {
      expect(reply, name).toMatchObject({ ok: false, error: expect.stringMatching(/^Use a name like STRIPE_KEY/) });
      expect(JSON.stringify(reply)).not.toContain(name);
    }
  }
  expect([count(), launches.length]).toEqual(before);
  expect((await turns(threadId)).turns).toHaveLength(1);
  expect(holds(token)).toEqual([]);
  // The page keeps a long one to itself too.
  expect(secretCommand("/secret " + token)).toMatchObject({ name: null, extra: true });
  expect(secretCommand("/secret " + "A".repeat(40))).toMatchObject({ name: "A".repeat(40), extra: false });
}, 30_000);

test("only a signed-in person opens a card, in their own chat, and what follows the name is dropped", async () => {
  const { start, message, post, send, turns, settle, holds, origin, csrf, cookie, type, store, repo, chat, launches } = world;
  const value = letters(30), text = "/secret PAYMENTS_KEY " + value;
  const { threadId } = await start({ prompt: "List customers" }), path = chat(threadId) + "/messages";
  const cards = async () => (await turns(threadId)).turns.filter(one => one.secretCard);
  expect((await message(threadId, { prompt: text })).error).toMatch(/^Wait for the reply/);
  settle(threadId);
  const agent = mintCoordinator(store, { by: "alex", name: "lead", repos: [repo], now: new Date() });
  if (!agent.ok) throw Error(agent.reason);
  const body = new URLSearchParams({ csrf, prompt: text, request: id() });
  const refused = await Promise.all([
    send(path, { method: "POST", headers: { ...type, authorization: "Bearer " + agent.token }, body }),
    send(path, { method: "POST", headers: { ...type, origin }, body }),
    send(path, { headers: { cookie } }),
    ...[[path, { csrf: "0".repeat(64) }, {}], [path, {}, { origin: "http://127.0.0.1:1", "sec-fetch-site": "cross-site" }], [chat("f".repeat(32)) + "/messages", {}, {}]]
      .map(([at, form, headers]) => post(at as string, { prompt: text, request: id(), ...form as object }, headers as Record<string, string>)),
  ]);
  for (const [index, one] of refused.entries()) {
    expect(one.status, String(index)).not.toBe(200);
    expect(typeof one.body === "string" ? one.body : await (one as Response).text(), String(index)).not.toContain(value);
  }
  // An agent's words reach the same host without a person: a card the lead wrote, a reply, a queued follow-up.
  const host = world.host();
  try {
    expect(await host.sendMessage({ owner: "alex", threadId, requestId: id(), prompt: text })).toMatchObject({ ok: false, status: 403 });
    expect(await host.sendMessage({ owner: "sam", threadId, requestId: id(), prompt: text, typed: { asks: true } })).toMatchObject({ ok: false });
    expect(await host.sendMessage({ owner: "alex", threadId, requestId: id(), prompt: text, typed: { asks: true }, stillAllowed: () => false })).toMatchObject({ ok: false, status: 403 });
    store.handle.prepare("UPDATE direct_chat_turn SET assistant_text=? WHERE thread_id=?").run("/secret PAYMENTS_KEY", threadId);
  } finally { host.close(); }
  expect(await cards()).toEqual([]);
  expect(holds(value)).toEqual([]);

  const before = launches.length, opened = await message(threadId, { prompt: text });
  expect(opened).toMatchObject({ ok: true, slashCommand: { command: "secret" } });
  const [turn] = await cards();
  expect([turn!.id, turn!.userPrompt, turn!.assistantText, turn!.secretCard]).toMatchObject([opened.turnId, "", "", { name: "PAYMENTS_KEY", label: "Secret", result: null, reuse: null }]);
  expect([holds(value), launches.length]).toEqual([[], before]);
  // Saying no to your own card is not a message to the agent.
  const no = await post(path, { turn: turn!.id, secretCard: turn!.secretCard!.id, destination: "decline" });
  expect([no.status, launches.length, (await cards())[0]!.secretCard!.result]).toEqual([200, before, "Declined"]);
  // A new chat can begin with one, and its title keeps nothing.
  const fresh = await start({ prompt: text });
  const made = await turns(fresh.threadId);
  expect([made.thread.title, made.turns[0]!.secretCard!.name, holds(value)]).toEqual(["Direct Chat", "PAYMENTS_KEY", []]);
  expect((await start({ prompt: text, provider: "gemini" })).ok).toBe(false);
}, 30_000);

test("a card without a name takes a name, never a value, and then answers like any other", async () => {
  const { start, message, post, turns, chat, holds, launches, settle, store } = world, value = letters(32);
  const { threadId } = await start({ prompt: "/secret " + value });
  const path = chat(threadId) + "/messages", card = async () => (await turns(threadId)).turns[0]!;
  const first = await card(), ask = { turn: first.id, secretCard: first.secretCard!.id };
  expect(first.secretCard).toMatchObject({ name: "", askName: true, result: null });
  for (const form of [{ destination: "run", secretValue: value }, { destination: "local", secretValue: value }, { destination: "reuse" },
    ...[value, stripe(), cut("AK", "IA", "Q3EGRZ7TWYDL2MNB"), "NODE_OPTIONS", "", "a b", "X".repeat(41)].map(secretName => ({ secretName })),
    { secretName: "PAYMENTS_KEY", secretValue: value }, { secretName: "PAYMENTS_KEY", secretCard: "0".repeat(32) }] as Record<string, string>[]) {
    const refused = await post(path, { ...ask, ...form });
    expect(refused.status, JSON.stringify(Object.keys(form))).toBe(409);
    expect(refused.body).not.toContain(value);
  }
  expect((await card()).secretCard).toEqual(first.secretCard);
  expect((await post(path, { ...ask, secretName: "PAYMENTS_KEY" })).status).toBe(200);
  expect((await post(path, { ...ask, secretName: "OTHER_KEY" })).status).toBe(409);
  const named = (await card()).secretCard!;
  expect(named).toMatchObject({ id: ask.secretCard, name: "PAYMENTS_KEY", result: null });
  expect(named.askName).toBeUndefined();
  expect((await post(path, { ...ask, destination: "run", secretValue: value })).status).toBe(200);
  expect((await card()).secretCard!.result).toBe("This run only");
  // The agent learns what it learns from any card: the name, and that it is there.
  const [launch] = launches.slice(-1);
  expect(launch!.env["TOOLROLL_TURN_VALUE"]).toBe(value);
  expect(JSON.stringify(launch!.written)).toContain("PAYMENTS_KEY is in this turn’s environment.");
  expect([launch!.written.includes(value), launch!.written.includes("/secret"), holds(value)]).toEqual([false, false, []]);
  settle(threadId);
  // A card from before its person's sign-in changed stays shut.
  const again = await message(threadId, { prompt: "/secret PAYMENTS_KEY" });
  const late = (await turns(threadId)).turns.at(-1)!.secretCard!;
  store.handle.prepare("UPDATE approver SET generation=generation+1").run();
  expect((await post(path, { turn: again.turnId, secretCard: late.id, destination: "run", secretValue: value })).status).not.toBe(200);
  expect(launches.at(-1)).toBe(launch);
}, 30_000);
