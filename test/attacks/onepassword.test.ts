import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, readdirSync, lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanTempDirs, makeGitRepo, mkTempDir } from "../../src/agent-thread/_test-kit.js";
import { DirectChatHost } from "../../src/agent-thread/direct-host.js";
import { onePasswordFields, onePasswordItems, onePasswordTool, onePasswordValue } from "../../src/agent-thread/onepassword.js";
import { answerSecret, continueSaved, localItemFor, secretChoices, secretView } from "../../src/agent-thread/secret-answer.js";
import { forgetServiceAccountToken, projectReference, projectSecret, saveServiceAccountToken } from "../../src/agent-thread/secret-destinations.js";
import { parkSecret } from "../../src/agent-thread/secret-request.js";
import { directChatDetailSchema } from "../../src/contracts/engine-api.js";
import { addApprover } from "../../src/scope.js";
import { matchRoute } from "../../src/server/route-table.js";
import { openStore, recordDirectChatTools } from "../../src/store.js";
import { fakeOp, idOf, VAULT } from "../fake-op.mjs";

const dirs: string[] = [];
let root: string, op: ReturnType<typeof fakeOp>, value: string;
const name = "PAYMENTS_KEY", title = "Payments provider", stateOf = () => join(root, "state");
const item = `${VAULT}/${idOf("payments")}`, ref = `${item}/add more/credential`;
const clock = () => new Date("2026-11-01T12:00:00Z");

beforeEach(() => {
  root = mkTempDir(dirs);
  mkdirSync(join(root, "bin"));
  mkdirSync(stateOf(), { mode: 0o700 });
  value = randomBytes(20).toString("base64") + "+/%";
  op = fakeOp(join(root, "bin"), {
    value,
    items: [
      { id: idOf("archive"), title: "Archive" },
      { id: idOf("odd"), title: "Odd\u202e<b>\n\u0000name " + "x".repeat(300), vault: { id: VAULT, name: "Shop\u2066" } },
      { id: idOf("payments"), title },
      { id: "--config=/tmp/x", title: "Not an id" },
    ],
    fields: [
      { id: "username", type: "STRING", purpose: "USERNAME", label: "username", value: "sam" },
      { id: "credential", section: { id: "add more" }, type: "CONCEALED", label: "credential", value: "never-listed" },
      { id: "notesPlain", type: "STRING", purpose: "NOTES", label: "notes", value: "never-listed" },
    ],
  });
  vi.stubEnv("TOOLROLL_PATH_AS_GIVEN", "1");
  vi.stubEnv("PATH", join(root, "bin") + ":" + process.env["PATH"]);
});
afterEach(() => { vi.unstubAllEnvs(); cleanTempDirs(dirs); });

test("names and a secret from 1Password come only from the card's own POST, never by link, token or phone", () => {
  const path = "/engine/direct-chats/" + "a".repeat(32) + "/secret-choices";
  expect(matchRoute("GET", path)).toBeNull();
  expect(matchRoute("POST", path)).toMatchObject({ id: "direct-chat.secret-choices", scope: "step-up", callers: ["cookie"], limited: "deny" });
});

test("op gets fixed arguments and none of our tokens, and its names arrive as one plain line without a value", async () => {
  vi.stubEnv("TOOLROLL_LEAD_TOKEN", "sentinel-lead");
  vi.stubEnv("ANTHROPIC_API_KEY", "sentinel-model");
  vi.stubEnv("OP_SERVICE_ACCOUNT_TOKEN", "sentinel-inherited");
  const input = { root: stateOf() };
  const items = await onePasswordItems(input, "PAYMENTS_KEY Payments key");
  expect(items.map(one => one.id)).toEqual([item, `${VAULT}/${idOf("archive")}`, `${VAULT}/${idOf("odd")}`]);
  expect(items[2]).toMatchObject({ vault: "Shop" });
  expect(items[2]!.name).toMatch(/^Odd <b> name x+$/);
  expect(items[2]!.name.length).toBeLessThanOrEqual(120);
  // The hidden field alone, though the item also has a username and a note.
  expect(await onePasswordFields(input, item)).toEqual([{ id: ref, name: "credential" }]);
  expect(await onePasswordValue(input, ref)).toBe(value);
  expect(op.calls()).toEqual([
    "--cache=false item list --format json",
    `--cache=false item get ${idOf("payments")} --vault ${VAULT} --format json`,
    `--cache=false read --no-newline op://${ref}`,
  ]);
  expect(op.env()).not.toContain("sentinel");
  const asked = op.calls().length;
  for (const bad of ["-h", `op://${ref}`, `${item}/../x`, `${item}/credential?attribute=otp`, `${item}/-x`, `${item}/a\nb`, `${item}/a/b/c`, item]) {
    await expect(onePasswordValue(input, bad), bad).rejects.toThrow(/no longer in 1Password/);
    if (bad !== item) await expect(onePasswordFields(input, bad), bad).rejects.toThrow(/no longer in 1Password/);
  }
  expect(op.calls()).toHaveLength(asked);
});

test.each([
  ["locked", /locked or wasn’t approved/], ["signed-out", /isn’t signed in/], ["gone", /no longer in 1Password/], ["denied", /didn’t give access/],
  ["huge", /too many items/], ["broken", /couldn’t answer/],
])("when op is %s the reason is ours, and the next try works", async (mode, words) => {
  op.mode(mode);
  const failed = await onePasswordItems({ root: stateOf() }, "").then(() => "", (e: Error) => e.message);
  expect(failed).toMatch(words);
  expect(failed).not.toContain(title);
  op.mode("ready");
  expect(await onePasswordValue({ root: stateOf() }, ref)).toBe(value);
});

test("a prompt nobody answers ends, a closed page ends it at once, and only one is open at a time", async () => {
  const input = { root: stateOf() };
  op.mode("hang");
  await expect(onePasswordItems({ ...input, deadlineMs: 700 }, "")).rejects.toThrow(/wasn’t approved in time/);
  await vi.waitFor(() => expect(() => process.kill(op.pid(), 0)).toThrow());
  const gone = new AbortController(), before = op.calls().length;
  const first = onePasswordItems({ ...input, signal: gone.signal }, "").catch(() => "ended");
  const next = onePasswordValue(input, ref);
  const more = onePasswordValue(input, ref);
  await expect(onePasswordValue(input, ref)).rejects.toThrow(/already waiting/);
  await vi.waitFor(() => expect(op.calls()).toHaveLength(before + 1));
  op.mode("ready");
  gone.abort();
  expect([await first, await next, await more]).toEqual(["ended", value, value]);
  chmodSync(join(root, "bin", "op"), 0o600);
  expect(onePasswordTool()).toBeNull();
  await expect(onePasswordItems(input, "")).rejects.toThrow(/isn’t on this computer/);
});

test("a field's own id can't lead to another field", async () => {
  const hidden = (id: unknown, section?: unknown) => ({ id, type: "CONCEALED", label: "Key", ...(section === undefined ? {} : { section: { id: section } }) });
  op.holds([hidden("other section/secret"), hidden("secret", "a/b"), hidden(7), hidden("secret", 7), hidden("credential", "")]);
  expect(await onePasswordFields({ root: stateOf() }, item)).toEqual([{ id: item + "/credential", name: "Key" }]);
});

test("a service account token is sealed, reaches op alone and can be removed", async () => {
  const token = "ops_" + randomBytes(120).toString("base64url");
  for (const bad of ["", "sk-" + "a".repeat(200), "ops_short", token + "\n"]) await expect(saveServiceAccountToken(stateOf(), bad)).rejects.toThrow(/starts with ops_/);
  await expect(onePasswordValue({ root: stateOf(), unattended: true }, ref)).rejects.toThrow(/Approve it on this computer/);
  expect(op.calls()).toEqual([]);
  vi.stubEnv("OP_ACCOUNT", "my.example.com");
  await saveServiceAccountToken(stateOf(), token);
  expect(await onePasswordValue({ root: stateOf(), unattended: true }, ref)).toBe(value);
  expect(op.env()).not.toContain("OP_ACCOUNT");
  expect(op.env()).toContain("OP_SERVICE_ACCOUNT_TOKEN=" + token);
  expect(JSON.stringify(process.env)).not.toContain(token);
  for (const file of readdirSync(stateOf(), { recursive: true, encoding: "utf8" })) {
    if (lstatSync(join(stateOf(), file)).isFile()) expect(readFileSync(join(stateOf(), file), "utf8")).not.toContain(token);
  }
  op.mode("bad-token");
  await expect(onePasswordValue({ root: stateOf() }, ref)).rejects.toThrow(/didn’t accept its service account/);
  op.mode("ready");
  // It must name each vault it lists, and one that can read nothing says what to do.
  expect((await onePasswordItems({ root: stateOf() }, "payments"))[0]!.id).toBe(item);
  expect(op.calls().slice(-2)).toEqual(["--cache=false vault list --format json", `--cache=false item list --vault ${VAULT} --format json`]);
  op.stocks([]);
  await expect(onePasswordItems({ root: stateOf() }, "")).rejects.toThrow(/can’t read any items/);
  await forgetServiceAccountToken(stateOf());
  expect(await onePasswordItems({ root: stateOf() }, "")).toEqual([]);
  await onePasswordValue({ root: stateOf() }, ref);
  expect(op.env()).not.toContain("OP_SERVICE_ACCOUNT_TOKEN");
});

type Sent = Parameters<DirectChatHost["sendMessage"]>[0];
async function world(work: (w: Awaited<ReturnType<typeof open>>) => Promise<void>) {
  const w = await open();
  try { await work(w); } finally { w.host.close(); w.store.close(); }
}
async function open() {
  const repo = makeGitRepo(root), owner = "operator", at = clock().toISOString();
  writeFileSync(join(repo, ".gitignore"), ".env\n");
  const store = openStore(join(stateOf(), "state.db"));
  const host = new DirectChatHost(store, { stateRoot: stateOf(), now: clock });
  expect(addApprover(store, owner, clock()).ok).toBe(true);
  store.upsertProject(repo, "Payments", clock());
  const grants: (string | undefined)[] = [], prompts: string[] = [];
  const sendMessage = async (input: Sent) => {
    if (input.stillAllowed?.() !== true) return { ok: false as const, status: 403, error: "" };
    input.secretReply?.onAdmit?.();
    grants.push(input.secretReply?.grant?.value);
    prompts.push(input.prompt);
    return { ok: false as const, status: 409, error: "" };
  };
  const chat = (id: string) => {
    store.handle.prepare(`INSERT INTO direct_chat_thread (id,owner,account_generation,title,repo,clone_path,is_legacy,branch,base_sha,provider,model_id,created_at,updated_at)
      VALUES (?,?,?,'Payments',?,?,0,'main','0','claude','opus',?,?)`).run(id, owner, store.accountOf(owner)!.generation, repo, repo, at, at);
    const thread = host.getThreadRecord(owner, id)!;
    let seq = 0;
    return async (label = "Payments key", replace = false) => {
      const turn = randomBytes(16).toString("hex");
      store.handle.prepare(`INSERT INTO direct_chat_turn (id,thread_id,seq,user_prompt,log_path,stderr_path,byte_offset,status,created_at)
        VALUES (?,?,?,'Test','out','err',0,'running',?)`).run(turn, id, ++seq, at);
      const scope = { turnId: turn, threadId: id, person: owner, repo, agent: "claude" };
      recordDirectChatTools(store, scope, '{"tools":[]}', clock());
      parkSecret(store, scope, { name, label, replace }, clock(), undefined, true);
      store.handle.prepare("UPDATE direct_chat_turn SET status='completed',finished_at=? WHERE id=?").run(at, turn);
      store.handle.prepare("INSERT INTO direct_chat_custody (turn_id,settled_at) VALUES (?,?)").run(turn, at);
      const context = { store, host: { stateRoot: stateOf(), sendMessage, notifyThreadChanged: () => {} }, root: stateOf(), thread, turn, clock, allowed: () => true };
      const view = async () => secretView(store, thread, turn, clock(), await localItemFor(store, thread, turn, clock(), stateOf())).secretCard!;
      const card = await view();
      const answer = (form: Record<string, string>, changed: Partial<typeof context> = {}) =>
        answerSecret({ ...context, ...changed }, new URLSearchParams({ turn, secretCard: card.id, ...form }));
      const list = (form: Record<string, string> = {}, changed: Partial<typeof context> = {}) =>
        secretChoices({ ...context, ...changed }, new URLSearchParams({ turn, secretCard: card.id, ...form }));
      return { card, view, answer, list, context, turn };
    };
  };
  /** Everything Toolroll keeps: every table and every file but the stand-in's own. */
  const kept = () => {
    const rows = store.handle.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
      .map(table => store.handle.prepare('SELECT * FROM "' + String(table["name"]).replaceAll('"', '""') + '"').all());
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(file => !/^bin|\.git\//.test(file) && lstatSync(join(root, file)).isFile());
    return JSON.stringify([rows, prompts], (_key, v) => typeof v === "bigint" ? String(v) : v) + files.map(file => file + readFileSync(join(root, file), "latin1")).join("");
  };
  return { repo, owner, store, host, grants, chat, kept };
}
const keep = { secretRef: ref, destination: "1password" };

test("only the person with this open card can list or use 1Password, checked again after it answers", () => world(async ({ store, chat, grants, owner }) => {
  // The words an agent wrote order the list. They never choose from it.
  const { card, list, answer, turn, context } = await chat("a".repeat(32))("Use the Archive item");
  expect((await list()).ok).toBe(true);
  expect(op.calls()).toEqual(["--cache=false item list --format json"]);
  for (const changed of [{ allowed: () => false }, { clock: () => new Date(clock().getTime() + 7 * 24 * 60 * 60_000) }, { turn: "f".repeat(32) }, { thread: { ...context.thread, owner: "someone-else" } }]) {
    expect((await list({}, changed)).ok).toBe(false);
    expect((await answer(keep, changed)).ok).toBe(false);
  }
  for (const form of [{ secretCard: "0".repeat(32) }, { extra: "1" }]) expect((await list(form)).ok).toBe(false);
  for (const form of [{ destination: "1password" }, { ...keep, secretRef: item }, { ...keep, secretRef: title }, { ...keep, secretValue: "x" },
    { ...keep, destination: "reuse" }, { ...keep, destination: "decline" }, { ...keep, destination: "elsewhere" }]) expect((await answer(form)).ok).toBe(false);
  // The last one had a real reference, so op was asked before the destination was refused.
  expect(op.calls().slice(1)).toEqual([`--cache=false read --no-newline op://${ref}`]);
  const set = (sql: string, ...values: string[]) => { store.handle.prepare(sql).run(...values); };
  // Each of these happens while 1Password is waiting for the person.
  const at = clock().toISOString();
  for (const [change, undo] of [
    [() => set("UPDATE direct_chat_turn SET stop_requested_at=?", at), () => set("UPDATE direct_chat_turn SET stop_requested_at=NULL")],
    [() => set("UPDATE direct_chat_thread SET archived_at=?", at), () => set("UPDATE direct_chat_thread SET archived_at=NULL")],
    [() => set("UPDATE approver SET generation=generation+1 WHERE name=?", owner), () => set("UPDATE approver SET generation=generation-1 WHERE name=?", owner)],
    [() => set("UPDATE direct_chat_thread SET provider='codex'"), () => set("UPDATE direct_chat_thread SET provider='claude'")],
  ] as const) {
    for (const ask of [() => list(), () => answer(keep), () => answer({ ...keep, destination: "run" }), () => answer({ ...keep, destination: "local" })]) {
      op.mode("slow");
      const before = op.calls().length, waiting = ask();
      await vi.waitFor(() => expect(op.calls()).toHaveLength(before + 1));
      change();
      await op.approve();
      const result = await waiting;
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(title);
      undo();
    }
  }
  op.mode("ready");
  expect(grants).toEqual([]);
  expect(await projectReference(stateOf(), context.thread.repo, name, () => {})).toBeNull();
  expect(await projectSecret(stateOf(), context.thread.repo, name, () => {})).toBeNull();
  expect(card.result).toBeNull();
  expect(store.handle.prepare("SELECT json_extract(tools_json,'$.secret.held') AS held FROM direct_chat_tool_delivery WHERE turn_id=?").get(turn)?.["held"]).toBeNull();
}));

test("a chosen item is used once, kept as a reference without its name or value, and read again each time", () => world(async ({ store, repo, chat, grants, kept }) => {
  const ask = chat("a".repeat(32)), first = await ask();
  expect(first.card).toMatchObject({ onePassword: "Approve in 1Password on this computer", reuse: null, result: null });
  await first.list();
  await first.list({ secretRef: item });
  op.mode("slow");
  // Two clicks while 1Password waits, and what everyone else sees meanwhile.
  const answers = [first.answer(keep), first.answer(keep)];
  expect((await first.view()).result).toBe("Waiting for 1Password…");
  expect((store.handle as unknown as { isTransaction: boolean }).isTransaction).toBe(false);
  await op.approve();
  op.mode("ready");
  await Promise.all(answers);
  expect(grants).toEqual([value]);
  expect(await first.view()).toMatchObject({ result: "1Password" });
  expect((await first.view()).onePassword).toBeUndefined();
  expect(await projectReference(stateOf(), repo, name, () => {})).toBe(ref);
  for (const secret of [value, title, "add more", idOf("payments")]) expect(kept().includes(secret), secret).toBe(false);
  // Asking again opens no 1Password prompt by itself, though this chat already answered for it. A click does, and follows a changed key.
  const changed = value + "2";
  op.give(changed);
  const again = await ask(), before = op.calls().length;
  await continueSaved(again.context);
  expect(op.calls()).toHaveLength(before);
  expect(grants).toEqual([value]);
  expect(await again.view()).toMatchObject({ result: null, reuse: "1Password" });
  await again.answer({ destination: "reuse" });
  expect(grants).toEqual([value, changed]);
  // Locked: nothing is handed over, and the same card works once it is unlocked. Another app sends reuse-local.
  op.mode("locked");
  const locked = await ask();
  expect(await locked.answer({ destination: "reuse" })).toMatchObject({ ok: false, error: expect.stringContaining("locked") });
  op.mode("ready");
  await locked.answer({ destination: "reuse-local" });
  expect(grants).toEqual([value, changed, changed]);
  // A value a typed answer could not have either.
  for (const bad of ["", "two\nlines", "x".repeat(4001)]) {
    op.give(bad);
    expect(await (await ask()).answer(keep)).toMatchObject({ ok: false, error: expect.stringContaining("can’t be used here") });
  }
  op.give(changed);
  // A service account asks nobody, so this chat goes on by itself as it does for other saved copies. If the account
  // goes away in between, nobody is asked either.
  await saveServiceAccountToken(stateOf(), "ops_" + "a".repeat(120));
  await continueSaved((await ask()).context);
  expect(grants).toEqual([value, changed, changed, changed]);
  // The saved copy failed: a request to replace it never reads the same reference again by itself.
  const replace = await ask("Payments key", true);
  expect(replace.card).toMatchObject({ reuse: null, replaceAt: "1Password" });
  await continueSaved(replace.context);
  expect((await replace.answer({ destination: "reuse" })).ok).toBe(false);
  expect(grants).toHaveLength(4);
  // Another chat asks the person first. Someone else's reference isn't offered at all.
  const elsewhere = await chat("e".repeat(32))();
  await continueSaved(elsewhere.context);
  expect(grants).toHaveLength(4);
  expect(elsewhere.card.reuse).toBe("1Password");
  store.recordAction({ at: clock().toISOString(), actor: "someone-else", repo, taskId: null, runId: null, action: "Secret saved", outcome: "1Password", source: "access", detail: name });
  expect((await elsewhere.view()).reuse).toBeNull();
  expect((await elsewhere.answer({ destination: "reuse" })).ok).toBe(false);
  expect(grants).toHaveLength(4);
}));

test.each(["run", "local", "env"])("a chosen item can still go to %s, once, and only there", destination => world(async ({ repo, chat, grants, kept }) => {
  const ask = await chat("a".repeat(32))();
  op.mode("slow");
  const answers = [ask.answer({ secretRef: ref, destination }), ask.answer({ secretRef: ref, destination })];
  await op.approve();
  op.mode("ready");
  await Promise.all(answers);
  expect(grants).toEqual([value]);
  // The second click never reached 1Password either.
  expect(op.calls()).toHaveLength(1);
  expect((await ask.view()).result).toBe({ run: "This run only", local: "This computer", env: "Project .env" }[destination]);
  expect(await projectReference(stateOf(), repo, name, () => {})).toBeNull();
  expect(kept().includes(value)).toBe(destination === "env");
}));

test("an app without the feature gets the card it knows, and one with it gets a declared field", () => world(async ({ chat }) => {
  const { card } = await chat("a".repeat(32))();
  const turn = directChatDetailSchema.shape.turns.element.shape.secretCard.unwrap();
  expect(turn.parse(card)).toEqual(card);
  const { onePassword, ...known } = card;
  expect(onePassword).toBeTruthy();
  expect(turn.parse(known)).toEqual(known);
}));
