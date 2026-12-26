import { expect, test } from "vitest";
import { parkSecret, readSecretRequest, secretLog } from "../../src/agent-thread/secret-request.js";
import { ALL_CREDENTIAL_ENV } from "../../src/provider.js";
import { LEAD_TOKEN_ENVS, TELEGRAM_TOKEN_ENVS } from "../../src/names.js";

import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { afterEach } from "vitest";
import { fakePid } from "../fake-pid.js";
import { cleanTempDirs, FakeCustody, makeGitRepo, mkTempDir } from "../../src/agent-thread/_test-kit.js";
import { DirectChatHost } from "../../src/agent-thread/direct-host.js";
import { answerSecret, secretView } from "../../src/agent-thread/secret-answer.js";
import { projectSecret, sendGithub, writeProjectEnv } from "../../src/agent-thread/secret-destinations.js";
import { addApprover } from "../../src/scope.js";
import { matchRoute } from "../../src/server/route-table.js";
import { openStore, recordDirectChatTools } from "../../src/store.js";

test("a chat request cannot replace the launcher, sign-in or Toolroll environment, or inject a link", () => {
  const good = { name: "PAYMENTS_KEY", label: "Payments key" };
  expect(readSecretRequest(good)).toEqual(good);
  for (const name of [...ALL_CREDENTIAL_ENV, ...LEAD_TOKEN_ENVS, ...TELEGRAM_TOKEN_ENVS,
    "PATH HOME SHELL NODE_OPTIONS NODE_EXTRA_CA_CERTS LD_PRELOAD DYLD_INSERT_LIBRARIES GIT_DIR SSH_AUTH_SOCK PYTHONPATH PERL5OPT RUBYOPT BASH_ENV ENV IFS npm_config_prefix NPM_CONFIG_USERCONFIG HTTP_PROXY HTTPS_PROXY ALL_PROXY TOOLROLL_TOKEN STANDING_ORDERS_API CLAUDE_CODE CODEX_HOME ANTHROPIC_KEY OPENAI_KEY XDG_CONFIG_HOME GH_TOKEN TMPDIR".split(" ")].flat()) {
    expect(readSecretRequest({ ...good, name }), name).toBeNull();
  }
  for (const text of ["", "x\nSave", "<b>Key</b>", "[key](file:x)", "www.example.invalid", "x\u202e", "a".repeat(161)]) {
    expect(readSecretRequest({ ...good, label: text })).toBeNull();
    expect(readSecretRequest({ ...good, why: text })).toBeNull();
  }
});

test("a split provider frame never writes raw or encoded output to the turn log", () => {
  const value = 'a+"b/&%=café';
  const lines: string[] = [];
  const feed = secretLog(value, line => lines.push(line));
  const data = JSON.stringify({ result: [value, Buffer.from(value).toString("base64"), encodeURIComponent(value)] }) + "\n";
  for (const byte of Buffer.from(data)) feed(Buffer.from([byte]));
  expect(JSON.parse(lines.join(""))).toEqual({ result: ["[secret]", "[secret]", "[secret]"] });
});

const dirs: string[] = [];
afterEach(() => cleanTempDirs(dirs));
const sample = () => randomBytes(20).toString("base64") + "+/%";
const name = "PAYMENTS_KEY";
const clock = () => new Date("2026-11-01T12:00:00Z");

test("only the same-origin chat mutation can receive the answer", () => {
  const path = "/engine/direct-chats/" + "a".repeat(32) + "/messages";
  expect(matchRoute("GET", path)).toBeNull();
  expect(matchRoute("POST", path)).toMatchObject({ id: "direct-chat.send", scope: "step-up" });
});

test("an ignored .env keeps other rows and permissions, refusing a link or changed inode even at publication", async () => {
  const root = mkTempDir(dirs), repo = makeGitRepo(root), path = join(repo, ".env"), value = sample() + " #$\\";
  const put = (replace = false, check = () => {}) => writeProjectEnv(repo, name, value, replace, check);
  await expect(put()).rejects.toThrow();
  writeFileSync(join(repo, ".gitignore"), ".env\n");
  const victim = join(root, "victim");
  writeFileSync(victim, "unchanged");
  symlinkSync(victim, path);
  await expect(put()).rejects.toThrow();
  unlinkSync(path);
  await put();
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
  expect(parseEnv(readFileSync(path, "utf8"))[name]).toBe(value);
  const before = "# keep\r\nPAYMENTS_KEY=old\r\nOTHER=42\r\n";
  writeFileSync(path, before);
  chmodSync(path, 0o640);
  await expect(put()).rejects.toThrow();
  expect(readFileSync(path, "utf8")).toBe(before);
  await put(true);
  expect(readFileSync(path, "utf8")).toBe(before.replace("old", "'" + value + "'"));
  expect(lstatSync(path).mode & 0o777).toBe(0o640);
  const ignore = join(repo, ".gitignore");
  await expect(put(true, () => { writeFileSync(ignore, ""); })).rejects.toThrow();
  writeFileSync(ignore, ".env\n");
  await expect(put(true, () => { unlinkSync(path); symlinkSync(victim, path); })).rejects.toThrow();
  expect(readFileSync(victim, "utf8")).toBe("unchanged");
  expect(readdirSync(repo).filter(f => f.startsWith(".env."))).toEqual([]);
});

test("GitHub receives the requested name and bound repository, with the value only on stdin, even on failure", async () => {
  const root = mkTempDir(dirs), file = join(root, "gh"), value = sample(), store = openStore(":memory:");
  try {
    store.upsertProject(root, "Payments", clock(), { remoteUrl: "https://github.com/shop/payments.git" });
    const send = (repo: string) => sendGithub(store, root, repo, name, value, () => {}, file);
    for (const exit of [0, 1]) {
      writeFileSync(file, `#!/bin/sh
[ "$#" = 5 ] && [ "$*" = "secret set PAYMENTS_KEY --repo shop/payments" ] || exit 2
data="$(cat)"
[ "\${#data}" = "${value.length}" ] || exit 3
printf '%s' "$data" >&2
exit ${exit}
`, { mode: 0o700 });
      await expect(send("shop/elsewhere")).rejects.toThrow();
      if (exit === 0) await expect(send("shop/payments")).resolves.toBeUndefined();
      else await expect(send("shop/payments")).rejects.toThrow(/GitHub didn/);
      expect(readFileSync(file).includes(value)).toBe(false);
    }
  } finally { store.close(); }
});

test.each(["local", "run", "decline", "env", "github"])("one answer, no value in SQLite, public frames, errors or files for %s", async destination => {
  const root = mkTempDir(dirs), repo = makeGitRepo(root), owner = "operator", value = sample();
  writeFileSync(join(repo, ".gitignore"), ".env\n");
  const stateRoot = join(root, "state");
  mkdirSync(stateRoot, { mode: 0o700 });
  const store = openStore(join(stateRoot, "state.db"));
  const host = new DirectChatHost(store, { stateRoot, now: clock });
  try {
    const now = clock(), at = now.toISOString(), turn = "b".repeat(32), threadId = "a".repeat(32);
    expect(addApprover(store, owner, now).ok).toBe(true);
    const generation = store.accountOf(owner)!.generation;
    store.upsertProject(repo, "Payments", now);
    store.handle.prepare(`INSERT INTO direct_chat_thread (id,owner,account_generation,title,repo,clone_path,is_legacy,branch,base_sha,provider,model_id,created_at,updated_at)
      VALUES (?,?,?,'Payments',?,?,0,'main','0','claude','opus',?,?)`).run(threadId,owner,generation,repo,repo,at,at);
    store.handle.prepare(`INSERT INTO direct_chat_turn (id,thread_id,seq,user_prompt,log_path,stderr_path,byte_offset,status,created_at)
      VALUES (?,?,1,'Test','out','err',0,'running',?)`).run(turn,threadId,at);
    store.handle.prepare("INSERT INTO direct_chat_custody (turn_id) VALUES (?)").run(turn);
    const thread = host.getThreadRecord(owner, threadId)!;
    const scope = { turnId: turn, threadId, person: owner, repo, agent: "claude" };
    recordDirectChatTools(store, scope, '{"tools":[]}', now);
    parkSecret(store, scope, { name, label: "Payments key" }, now, undefined, true);
    parkSecret(store, scope, { name: "SECOND_KEY", label: "Another key" }, now);
    expect(secretView(store, thread, turn, now)).toEqual({});
    store.handle.prepare("UPDATE direct_chat_turn SET status='completed', finished_at=?").run(at);
    store.handle.prepare("UPDATE direct_chat_custody SET settled_at=?").run(at);
    const card = secretView(store, thread, turn, now).secretCard!;
    expect(card.name).toBe(name);
    const form = new URLSearchParams({ turn, secretCard: card.id, destination, githubRepo: "other/project" });
    if (destination !== "decline") form.set("secretValue", value);
    const publicData: unknown[] = [card];
    let starts = 0;
    const resume = async (input: Parameters<DirectChatHost["sendMessage"]>[0]) => {
      expect(input.stillAllowed?.()).toBe(true);
      expect(input.secretReply?.grant?.value).toBe(destination === "decline" ? undefined : value);
      publicData.push(input.prompt);
      input.secretReply?.onAdmit?.();
      starts++;
      return { ok: false as const, status: 409, error: value };
    };
    const context = { store, host: { stateRoot, sendMessage: resume, notifyThreadChanged: () => {} }, thread, turn, clock, allowed: () => true };
    for (const changed of [{ allowed: () => false }, { clock: () => new Date(now.getTime() + 3600000) }, { thread: { ...thread, repo: root } }]) {
      const denied = await answerSecret({ ...context, ...changed }, form);
      expect(denied.ok).toBe(false);
      publicData.push(denied);
    }
    store.handle.prepare("UPDATE direct_chat_turn SET stop_requested_at=?").run(at);
    expect((await answerSecret(context, form)).ok).toBe(false);
    store.handle.prepare("UPDATE direct_chat_turn SET stop_requested_at=NULL").run();
    for (const bad of ["", "ab\u0000cd", "x\ry", "x".repeat(4001)]) {
      const invalid = new URLSearchParams(form);
      invalid.set("destination","run");
      invalid.set("secretValue", bad);
      expect((await answerSecret(context, invalid)).ok).toBe(false);
    }
    expect(starts).toBe(0);
    publicData.push(...await Promise.all([answerSecret(context, form), answerSecret(context, form)]));
    expect(starts).toBe(destination === "github" ? 0 : 1);
    expect(await projectSecret(stateRoot, root, name, () => {})).toBeNull();
    expect(await projectSecret(stateRoot, repo, name, () => {})).toBe(destination === "local" ? value : null);
    publicData.push(secretView(store, thread, turn, now));
    for (const table of store.handle.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
      publicData.push(store.handle.prepare('SELECT * FROM "' + String(table["name"]).replaceAll('"','""') + '"').all());
    }
    const output = JSON.stringify(publicData, (_key, v) => typeof v === "bigint" ? String(v) : v);
    for (const variant of [value, encodeURIComponent(value), Buffer.from(value).toString("base64")]) {
      expect(output.includes(variant)).toBe(false);
      for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
        const path = join(root, file);
        if (destination === "env" && path === join(repo, ".env")) continue;
        if (lstatSync(path).isFile()) expect(readFileSync(path).includes(variant)).toBe(false);
      }
    }
  } finally { host.close(); store.close(); }
});

test("a parked chat resumes through fenced admission once, without putting a run value in its launch file or argv", async () => {
  const root = mkTempDir(dirs), repo = makeGitRepo(root), stateRoot = join(root, "state");
  const store = openStore(join(root, "state.db")), custody = new FakeCustody(), owner = "operator";
  const value = sample(), launches: { privateValue: boolean; persisted: boolean }[] = [];
  const host = new DirectChatHost(store, {
    stateRoot, now: clock, custody, bootId: () => "test", locateBinary: () => "/fake/agent",
    cliFence: async () => ({ plan: {
      launch: { kind: "build", fence: ["/denied-for-test"], fenceGrants: { readOnly: [], readable: [], lookup: [] }, confinement: "required" },
      temp: mkTempDir(dirs, "so-net-"), policy: { version: 1, mode: "allowlist", hosts: [], loopback: "proxy-only" } as never, socketRoots: [],
    } }),
    chatTurnCommand: path => ({ file: "/fake/node", args: ["chat-turn", "--spec", path] }),
    spawnTurn: input => {
      const spec = readFileSync(input.args.at(-1)!, "utf8");
      launches.push({ privateValue: input.env["TOOLROLL_TURN_VALUE"] === value, persisted: (spec + JSON.stringify(input.args)).includes(value) });
      const pid = fakePid(700 + launches.length);
      custody.add(pid, pid, "turn-" + pid);
      return { pid, pgid: pid, startIdentity: "turn-" + pid };
    },
  });
  try {
    expect(addApprover(store, owner, clock()).ok).toBe(true);
    store.upsertProject(repo, "Payments", clock());
    const made = await host.createThread({ owner, accountGeneration: store.accountOf(owner)!.generation, localGeneration: null,
      requestId: "a".repeat(32), repo, provider: "claude", prompt: "Check payment status" });
    if (!made.ok) throw Error(made.error);
    const { thread } = made, turn = made.turn.id;
    const scope = { turnId: turn, threadId: thread.id, person: owner, repo, agent: "claude" };
    recordDirectChatTools(store, scope, '{"tools":[]}', clock());
    parkSecret(store, scope, { name, label: "Payments key" }, clock(), () => custody.kill(made.turn.pid!));
    host.reconcileRunningTurns();
    const card = secretView(store, thread, turn, clock()).secretCard!;
    expect(card.result).toBeNull();
    const answer = () => answerSecret({ store, host, thread, turn, clock, allowed: () => true },
      new URLSearchParams({ secretCard: card.id, destination: "run", secretValue: value }));
    expect((await Promise.all([answer(), answer()])).filter(one => one.ok)).toHaveLength(1);
    expect(launches).toEqual([{ privateValue: false, persisted: false }, { privateValue: true, persisted: false }]);
    expect(secretView(store, thread, turn, clock()).secretCard?.result).toBe("This run only");
  } finally { host.close(); await host.drainPendingCleanups(); store.close(); }
});
