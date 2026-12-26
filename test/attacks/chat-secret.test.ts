import { expect, test } from "vitest";
import { parkSecret, readSecretRequest, secretLog, secretScrubber } from "../../src/agent-thread/secret-request.js";
import { ALL_CREDENTIAL_ENV } from "../../src/provider.js";
import { LEAD_TOKEN_ENVS, TELEGRAM_TOKEN_ENVS } from "../../src/names.js";

import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { afterEach } from "vitest";
import { fakePid } from "../fake-pid.js";
import { cleanTempDirs, FakeCustody, makeGitRepo, mkTempDir } from "../../src/agent-thread/_test-kit.js";
import { DirectChatHost } from "../../src/agent-thread/direct-host.js";
import { answerSecret, continueSaved, localItemFor, secretView } from "../../src/agent-thread/secret-answer.js";
import { projectSecret, sendGithub, writeProjectEnv } from "../../src/agent-thread/secret-destinations.js";
import { runTrustedCloneGit } from "../../src/agent-thread/git-workspace.js";
import { addApprover } from "../../src/scope.js";
import { matchRoute } from "../../src/server/route-table.js";
import { openStore, recordDirectChatTools } from "../../src/store.js";

test("a chat request cannot replace the launcher, sign-in or Toolroll environment, or inject a link", () => {
  const good = { name: "PAYMENTS_KEY", label: "Payments key" };
  expect(readSecretRequest(good)).toEqual(good);
  for (const replace of [true, false]) expect(readSecretRequest({ ...good, replace })).toEqual({ ...good, replace });
  for (const replace of [1, "true", null, {}]) expect(readSecretRequest({ ...good, replace })).toBeNull();
  for (const name of [...ALL_CREDENTIAL_ENV, ...LEAD_TOKEN_ENVS, ...TELEGRAM_TOKEN_ENVS,
    "PATH HOME SHELL NODE_OPTIONS NODE_EXTRA_CA_CERTS LD_PRELOAD DYLD_INSERT_LIBRARIES GIT_DIR SSH_AUTH_SOCK PYTHONPATH PERL5OPT RUBYOPT BASH_ENV ENV IFS npm_config_prefix NPM_CONFIG_USERCONFIG HTTP_PROXY HTTPS_PROXY ALL_PROXY TOOLROLL_TOKEN STANDING_ORDERS_API CLAUDE_CODE CODEX_HOME ANTHROPIC_KEY OPENAI_KEY XDG_CONFIG_HOME GH_TOKEN TMPDIR".split(" ")].flat()) {
    expect(readSecretRequest({ ...good, name }), name).toBeNull();
  }
  for (const text of ["", "x\nSave", "<b>Key</b>", "[key](file:x)", "www.example.invalid", "x\u202e", "a".repeat(161)]) {
    expect(readSecretRequest({ ...good, label: text })).toBeNull();
    expect(readSecretRequest({ ...good, why: text })).toBeNull();
  }
});

test.each(['a+"b/&%=café', 'a+\\"b/&%=café'])("a split provider frame never writes raw or encoded output to the turn log", value => {
  const lines: string[] = [];
  const feed = secretLog(value, line => lines.push(line));
  const escape = (s: string) => JSON.stringify(s).slice(1, -1);
  const hex = Buffer.from(value).toString("hex");
  const result = [value, Buffer.from(value).toString("base64"), encodeURIComponent(value), escape(value), escape(escape(value)), hex, hex.toUpperCase()];
  const data = JSON.stringify({ result }) + "\n";
  for (const byte of Buffer.from(data)) feed(Buffer.from([byte]));
  expect(JSON.parse(lines.join(""))).toEqual({ result: result.map(() => "[secret]") });
});

test("a value inside longer base64 text never reaches the turn log", () => {
  const value = 'k~?>' + randomBytes(24).toString("hex") + "~?>";
  for (const before of ["", "a", "ab", "user:"]) for (const after of ["", "z", "zz"]) for (const encoding of ["base64", "base64url"] as const) {
    const lines: string[] = [];
    secretLog(value, line => lines.push(line))(Buffer.from(JSON.stringify({ result: "Basic " + Buffer.from(before + value + after).toString(encoding) }) + "\n"));
    expect(lines.join("")).toContain("[secret]");
    expect(lines.join("").length).toBeLessThan(48);
  }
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
    const week = 7 * 24 * 60 * 60_000;
    expect(secretView(store, thread, turn, new Date(now.getTime() + week - 1)).secretCard?.result).toBeNull();
    for (const changed of [{ allowed: () => false }, { clock: () => new Date(now.getTime() + week) }, { thread: { ...thread, repo: root } }]) {
      const denied = await answerSecret({ ...context, ...changed }, form);
      expect(denied.ok).toBe(false);
      publicData.push(denied);
    }
    store.handle.prepare("UPDATE direct_chat_thread SET archived_at=?").run(at);
    expect((await answerSecret({ ...context, clock: () => new Date(now.getTime() + 3600000) }, form)).ok).toBe(false);
    store.handle.prepare("UPDATE direct_chat_thread SET archived_at=NULL").run();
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
    if (destination === "local" || destination === "env") {
      const variable = "BACKUP_KEY", grants: (string | undefined)[] = [];
      const recovery = { ...context, host: { ...context.host, sendMessage: async (input: Parameters<DirectChatHost["sendMessage"]>[0]) => {
        grants.push(input.secretReply?.grant?.value);
        return { ok: false as const, status: 409, error: value };
      } } };
      const stored = () => destination === "local" ? projectSecret(stateRoot, repo, variable, () => {}) : parseEnv(readFileSync(join(repo, ".env"), "utf8"))[variable];
      const view = async () => secretView(store, thread, recovery.turn, now, await localItemFor(store, thread, recovery.turn, now, stateRoot)).secretCard!;
      let seq = 1;
      const again = async (replace: boolean, ignored = true) => {
        recovery.turn = randomBytes(16).toString("hex");
        store.handle.prepare(`INSERT INTO direct_chat_turn (id,thread_id,seq,user_prompt,log_path,stderr_path,byte_offset,status,created_at)
          VALUES (?,?,?,'Test','out','err',0,'running',?)`).run(recovery.turn,threadId,++seq,at);
        const next = { ...scope, turnId: recovery.turn };
        recordDirectChatTools(store, next, '{"tools":[]}', now);
        parkSecret(store, next, { name: variable, label: "Backup key", replace }, now, undefined, ignored);
        store.handle.prepare("UPDATE direct_chat_turn SET status='completed',finished_at=? WHERE id=?").run(at, recovery.turn);
        store.handle.prepare("INSERT INTO direct_chat_custody (turn_id,settled_at) VALUES (?,?)").run(recovery.turn, at);
        return view();
      };
      const first = await again(false);
      // Interrupt the receipt transaction after the real write, then restore the dead writer's claim.
      store.handle.exec("CREATE TEMP TRIGGER stop_save BEFORE INSERT ON action_ledger WHEN NEW.action='Secret saved' BEGIN SELECT RAISE(ABORT,'stop'); END");
      await answerSecret(recovery, new URLSearchParams({ secretCard: first.id, destination, secretValue: value }));
      store.handle.exec("DROP TRIGGER stop_save");
      expect(await stored()).toBe(value);
      store.handle.prepare("UPDATE direct_chat_tool_delivery SET tools_json=json_set(tools_json,'$.secret.held',?) WHERE turn_id=?")
        .run(fakePid() + ":" + "c".repeat(32), recovery.turn);
      const recovered = await view();
      expect(recovered.result).toBeNull();
      expect(recovered.reuse).toBe(destination === "local" ? card.local : "Project .env");
      await continueSaved(recovery);
      expect(grants).toEqual([]);
      const use = new URLSearchParams({ secretCard: first.id, destination: "reuse-" + destination });
      await answerSecret(recovery, use);
      expect(grants).toEqual([value]);
      const retry = await again(true);
      expect(retry.reuse).toBeNull();
      await continueSaved(recovery);
      use.set("secretCard", retry.id);
      expect((await answerSecret(recovery, use)).ok).toBe(false);
      expect(grants).toEqual([value]);
      use.set("destination", "decline");
      await answerSecret(recovery, use);
      expect((await view()).result).toBe("Declined");
      expect(await stored()).toBe(value);
      const fresh = sample();
      const replace = new URLSearchParams({ secretCard: (await again(true)).id, destination, secretValue: fresh });
      expect((await answerSecret(recovery, replace)).ok).toBe(false);
      expect(await stored()).toBe(value);
      replace.set("replace", "yes");
      await answerSecret(recovery, replace);
      expect(grants).toEqual([value, undefined, fresh]);
      expect(await stored()).toBe(fresh);
      expect((await view()).result).toBe(recovered.reuse);
      expect(JSON.stringify(await view())).not.toContain(fresh);
      expect((await again(true)).replaceAt).toBe(recovered.reuse);
      await continueSaved(recovery);
      expect(grants).toHaveLength(3);
      for (const actor of ["someone-else", owner]) {
        store.recordAction({ at, actor, repo, taskId: null, runId: null, action: "Secret saved", outcome: recovered.reuse!, source: "access", detail: variable });
        expect((await again(false)).reuse).toBe(recovered.reuse);
        await continueSaved(recovery);
        expect(grants).toHaveLength(actor === owner ? 4 : 3);
      }
      // Another chat of the same person: the agent's request alone hands over nothing. One click there does, until a decline.
      const otherId = "e".repeat(32), before = grants.length;
      store.handle.prepare(`INSERT INTO direct_chat_thread (id,owner,account_generation,title,repo,clone_path,is_legacy,branch,base_sha,provider,model_id,created_at,updated_at)
        VALUES (?,?,?,'Elsewhere',?,?,0,'main','0','claude','opus',?,?)`).run(otherId, owner, generation, repo, repo, at, at);
      const other = { ...recovery, thread: host.getThreadRecord(owner, otherId)! };
      const ask = async (seqThere: number) => {
        other.turn = randomBytes(16).toString("hex");
        store.handle.prepare(`INSERT INTO direct_chat_turn (id,thread_id,seq,user_prompt,log_path,stderr_path,byte_offset,status,created_at)
          VALUES (?,?,?,'Test','out','err',0,'running',?)`).run(other.turn, otherId, seqThere, at);
        const next = { ...scope, threadId: otherId, turnId: other.turn };
        recordDirectChatTools(store, next, '{"tools":[]}', now);
        parkSecret(store, next, { name: variable, label: "Backup key" }, now, undefined, true);
        store.handle.prepare("UPDATE direct_chat_turn SET status='completed',finished_at=? WHERE id=?").run(at, other.turn);
        store.handle.prepare("INSERT INTO direct_chat_custody (turn_id,settled_at) VALUES (?,?)").run(other.turn, at);
        const asked = secretView(store, other.thread, other.turn, now).secretCard!;
        await continueSaved(other);
        return asked;
      };
      const elsewhere = await ask(1);
      expect([elsewhere.reuse, elsewhere.result]).toEqual([recovered.reuse, null]);
      expect(grants).toHaveLength(before);
      await answerSecret(other, new URLSearchParams({ secretCard: elsewhere.id, destination: "reuse-" + destination }));
      expect(grants).toHaveLength(before + 1);
      await ask(2);
      expect(grants).toHaveLength(before + 2);
      // A decline, once given, is the latest answer: the next request asks again.
      store.handle.prepare("UPDATE direct_chat_tool_delivery SET tools_json=json_set(tools_json,'$.secret.outcome','Declined') WHERE turn_id=?").run(other.turn);
      await ask(3);
      expect(grants).toHaveLength(before + 2);
      grants.length = before;
      // The saved copy is gone, or its .env is no longer ignored: the card offers every place that still works.
      if (destination === "local") {
        const kept = readdirSync(stateRoot, { recursive: true, encoding: "utf8" }).filter(file => file.includes("chat.") && file.includes(variable));
        expect(kept).toHaveLength(1);
        rmSync(join(stateRoot, kept[0]!));
        const gone = await again(false);
        expect(gone.reuse).toBeNull();
        await answerSecret(recovery, new URLSearchParams({ secretCard: gone.id, destination: "run", secretValue: fresh }));
        expect(grants.at(-1)).toBe(fresh);
      } else {
        const shown = await again(false, false);
        expect([shown.reuse, shown.replaceAt, shown.replace]).toEqual([null, null, null]);
        await continueSaved(recovery);
        expect(grants).toHaveLength(4);
        // It stopped being ignored while the card was already waiting.
        const waiting = await again(false), ignore = readFileSync(join(repo, ".gitignore"), "utf8");
        expect(waiting.reuse).toBe("Project .env");
        writeFileSync(join(repo, ".gitignore"), "");
        const live = await view();
        expect([live.reuse, live.replaceAt, live.replace]).toEqual([null, null, null]);
        await answerSecret(recovery, new URLSearchParams({ secretCard: waiting.id, destination: "run", secretValue: fresh }));
        expect(grants).toHaveLength(5);
        expect(grants.at(-1)).toBe(fresh);
        writeFileSync(join(repo, ".gitignore"), ignore);
      }
      await again(true);
      const previous = recovery.turn;
      await again(false);
      expect(secretView(store, thread, previous, now).secretCard?.result).toBe("Expired");
      expect(host.rewindThread({ owner, threadId, turnId: previous, mode: "conversation" }).ok).toBe(true);
      expect(secretView(store, thread, previous, now).secretCard?.result).toBe("Expired");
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
    const granted = host.getThread(owner, thread.id)!.turns.at(-1)!;
    const retryScope = { ...scope, turnId: granted.id, requestedName: name };
    recordDirectChatTools(store, retryScope, '{"tools":[]}', clock());
    const hex = Buffer.from(value).toString("hex").toUpperCase();
    const ask = (variable: string, replace: boolean) => parkSecret(store, retryScope, { name: variable, label: "Key", why: "Rejected", replace }, clock());
    ask("OTHER_KEY", true);
    ask(name, false);
    ask(name, true);
    const parked = store.handle.prepare("SELECT tools_json FROM direct_chat_tool_delivery WHERE turn_id=?").get(granted.id)!;
    expect(JSON.parse(String(parked["tools_json"])).secret).toMatchObject({ name, label: "Payments key", replace: true });
    expect(parked["tools_json"]).not.toContain("Rejected");
    writeFileSync(join(thread.clonePath, "README.md"), "changed " + value + " " + hex + "\n");
    writeFileSync(join(thread.clonePath, hex), "change");
    const live = host.inspectThreadDiff(owner, thread.id);
    expect(live.ok && live.diff.diffText.includes("changed")).toBe(true);
    expect(JSON.stringify(live)).not.toContain(value);
    expect(JSON.stringify(host.getThreadRecord(owner, thread.id)?.diffCache)).not.toContain(hex);
    writeFileSync(granted.logPath, JSON.stringify({ acpTurn: 1, kind: "failed", message: "refused " + value + " " + hex }) + "\n");
    custody.kill(granted.pid!);
    host.reconcileRunningTurns();
    const failed = host.getThread(owner, thread.id)!.turns.at(-1)!;
    expect(failed.status).toBe("failed");
    expect(failed.failedPatch).toContain("changed");
    expect(failed.errorText).toContain("refused");
    expect(host["secretScrubbers"].has(granted.id)).toBe(false);
    // The turn is over and nothing in memory knows the value: only the person's own page may still show the file.
    await host.drainPendingCleanups();
    const record = () => host.getThreadRecord(owner, thread.id)!;
    const stored = () => String(store.handle.prepare("SELECT diff_cache_json FROM direct_chat_thread").get()!["diff_cache_json"]);
    const sketch = join(thread.clonePath, "sketch-" + value.replaceAll("/", "-") + ".txt");
    writeFileSync(sketch, "x");
    expect(host.getThread(owner, thread.id)!.diff.diffText).toContain(value);
    const lead = host.inspectThreadDiff(owner, thread.id);
    expect(lead.ok && lead.diff.changedFiles).toContain("README.md");
    for (const text of [JSON.stringify(lead), JSON.stringify(host.refreshDiffCache(record())), stored()]) {
      expect(text).not.toContain("changed " + value.slice(0, 8));
      expect(text).not.toContain("sketch-");
      expect(text).not.toContain(hex);
    }
    unlinkSync(sketch);
    // It counts as gone only when no file holds it, ignored files included. One gone value never clears another.
    const settle = async () => {
      host["secretScrubbers"].set(granted.id, secretScrubber(value));
      await host["settleSecret"](record(), granted.id);
      host["secretScrubbers"].clear();
      return host.refreshDiffCache(record()).diffText;
    };
    const readme = readFileSync(join(thread.clonePath, "README.md"));
    writeFileSync(join(thread.clonePath, "README.md"), "safe\n");
    unlinkSync(join(thread.clonePath, hex));
    writeFileSync(join(thread.clonePath, ".gitignore"), "notes.local\n");
    writeFileSync(join(thread.clonePath, "notes.local"), "key " + value);
    expect(await settle()).toBe("");
    unlinkSync(join(thread.clonePath, "notes.local"));
    symlinkSync("nowhere-" + value, join(thread.clonePath, "link"));
    expect(await settle()).toBe("");
    unlinkSync(join(thread.clonePath, "link"));
    const inner = join(thread.clonePath, "inner"), clone = host.bindingOf(record())!;
    mkdirSync(inner);
    makeGitRepo(inner);
    const nested = join(inner, readdirSync(inner)[0]!);
    writeFileSync(join(nested, "key.txt"), value);
    expect(await settle()).toBe("");
    runTrustedCloneGit(clone, ["add", "inner"]);
    expect(await settle()).toBe("");
    runTrustedCloneGit(clone, ["rm", "-r", "-f", "-q", "--cached", "inner"]);
    rmSync(inner, { recursive: true });
    host["setSecretsLeft"](thread.id, 2);
    host["secretScrubbers"].set(granted.id, secretScrubber(value));
    expect(host.refreshDiffCache(record()).diffText).toBe("");
    expect(await settle()).toBe("");
    expect(await settle()).toContain("safe");
    writeFileSync(join(thread.clonePath, "README.md"), readme);
    const snapshot = readFileSync(join(stateRoot, "direct-chat", "turns", thread.id, granted.id + ".diff.json"), "utf8");
    for (const text of [snapshot, failed.failedPatch!, failed.errorText!, JSON.stringify(host.readTurnDiff(owner, thread.id, granted.id))]) {
      expect(text.includes(value) || text.includes(hex)).toBe(false);
    }
  } finally { host.close(); await host.drainPendingCleanups(); store.close(); }
});
