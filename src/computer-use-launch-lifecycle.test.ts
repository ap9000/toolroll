import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as broker from "./tool-broker.js";
import { prepareRunTools, prepareChatTools } from "./project-tools.js";
import * as native from "./computer-use/native.js";
import * as transport from "./computer-use/transport.js";
import { expect, test, vi } from "vitest";
import { active, fixture, instanceSecret, term } from "../test/computer-use.js";
import { grant, lease } from "./computer-use/authority.js";
import { computerCall, reconcileComputerUse } from "./computer-use/service.js";
import { interruptMac } from "./computer-use/lifecycle.js";
import { changeComputerPolicy } from "./computer-use/policy.js";

test("a restart pauses, a stopped task revokes, and a finished attempt cannot mint again", () => {
  const { store, db, ref, now, answer, target, launch, header } = active();
  const g = grant(store, answer, now);
  if (!g.ok) throw Error(g.reason);
  expect(lease(store, { ...target, grantId: g.grantId }, now).ok).toBe(true);
  vi.mocked(native.connectedPeer).mockReturnValueOnce(null);
  expect(computerCall(store, header, now, instanceSecret).error).toBe("heartbeat_lost");
  expect(lease(store, { ...target, grantId: g.grantId }, now)).toMatchObject({ reason: "paused" });
  interruptMac(store, "lease_lost", now);
  vi.mocked(native.connectedPeer).mockReturnValueOnce(null);
  expect(computerCall(store, header, now, instanceSecret).error).toBe("lease_lost");
  expect(store.requestRunStop({ runId: launch.runId, taskRef: ref, by: "alex", via: "web" }, now).ok).toBe(true);
  expect(computerCall(store, header, now, instanceSecret).error).toBe("launch_ended");
  expect(lease(store, { ...target, grantId: g.grantId }, now, "alex")).toMatchObject({ reason: "consent_required" });
  expect(db.prepare("SELECT state FROM computer_use_launch").get()).toEqual({ state: "revoked" });
});

test("a worker ending and an operator removing the app both close authority", () => {
  const { store, now, db, launch } = active();
  store.finishRun(launch.runId, { outcome: "failed", reason: "interrupted", now });
  expect(db.prepare("SELECT state FROM computer_use_launch").get()).toEqual({ state: "completed" });
  const other = active();
  const edit = (who: string, action: string, proof: boolean) => changeComputerPolicy(other.store, who, other.repo, other.target.bundleId, action, now, () => proof);
  expect(edit("agent","remove",true)).not.toBeNull();
  expect(edit("alex","remove",false)).toBeNull();
  expect(edit("alex","add",false)).not.toBeNull();
  expect(edit("alex","add",true)).toBeNull();
  expect(other.db.prepare("SELECT state FROM computer_use_launch").get()).toEqual({ state: "revoked" });
});

test("build and detached turn mint distinct credentials only in the broker and a restart loses the turn lease", async () => {
  const { store, db, now, launch, repo } = fixture();
  const calls = vi.spyOn(transport, "callConsole").mockResolvedValue("not connected");
  const start = vi.spyOn(broker, "startToolBroker").mockResolvedValue({
    token: "agent-only", port: 49152, url: name => "http://127.0.0.1:49152/mcp/" + name, pids: () => [], close: () => {},
  });
  const options = { phase: "build", now, containment: { platform: launch.platform, fence: launch.fence } };
  const build = await prepareRunTools(store, launch.runId, "codex", options);
  const turn = { turnId: "b".repeat(32), threadId: "c".repeat(32), person: "alex", repo, agent: "codex" };
  db.exec(`INSERT INTO direct_chat_thread(id,owner,account_generation,title,repo,clone_path,branch,base_sha,provider,model_id,created_at,updated_at)
    VALUES ('${turn.threadId}','alex',1,'Test','/project','/clone','main','base','codex','gpt-5-codex','now','now');
    INSERT INTO direct_chat_turn(id,thread_id,seq,user_prompt,log_path,stderr_path,status,created_at)
    VALUES ('${turn.turnId}','${turn.threadId}',1,'Test','','','running','now');
    INSERT INTO direct_chat_custody(turn_id) VALUES('${turn.turnId}')`);
  const disabled = await prepareChatTools(store, turn, "codex", options);
  expect(disabled.computerUse).toBeUndefined();
  disabled.cleanup();
  vi.spyOn(native, "chatPermission").mockReturnValue(term);
  const chat = await prepareChatTools(store, turn, "codex", options);
  try {
    expect(build.computerUse && chat.computerUse).toBe(true);
    expect(start).toHaveBeenCalledTimes(2);
    for (const [tools] of start.mock.calls) {
      const tool = tools[0];
      if (tool?.kind !== "builtin") throw Error("Missing builtin");
      expect(await tool.call()).toBe("not connected");
    }
    const secrets = calls.mock.calls.map(([,secret]) => secret);
    expect(new Set(secrets).size).toBe(2);
    for (const one of [chat, build]) {
      const files = readFileSync(join(one.privateDir!, "computer-use.json"), "utf8");
      expect(files).toContain("agent-only");
      for (const secret of secrets) expect(files + JSON.stringify(one)).not.toContain(secret);
    }
    const launchId = String(db.prepare("SELECT launch_id FROM computer_use_launch WHERE kind='chat'").get()!.launch_id);
    const g = grant(store, { launchId, uid: 501, sessionId: "login", bundleId: "com.figma.Desktop", windowId: 7, codeRequirement: "team.figma",
      kind: "view", decisionId: randomUUID(), answeredBy: "alex", answeredVia: "mac", windowTitleHash: "a".repeat(64), duration: "launch" }, now);
    expect(g.ok).toBe(true);
    reconcileComputerUse(store, instanceSecret, now, true);
    const header = "Bearer " + secrets[1];
    expect(computerCall(store, header, now, instanceSecret).error).toBe("lease_lost");
    db.exec("UPDATE direct_chat_turn SET stop_requested_at='now'");
    expect(computerCall(store, header, now, instanceSecret).error).toBe("turn_stopped");
    expect(db.prepare("SELECT state FROM computer_use_launch WHERE kind='chat'").get()).toEqual({ state: "revoked" });
  } finally { build.cleanup(); chat.cleanup(); }
});
