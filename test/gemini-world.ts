import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fakePid } from "./fake-pid.js";
import { launchOf } from "../src/acp-attest.js";
import { NO_GRANTS } from "../src/agent-fence.js";
import { NETWORK_POLICY_VERSION } from "../src/egress.js";
import { register } from "../src/runner.js";
import { openStore } from "../src/store.js";
import { FakeCustody, makeGitRepo, mkTempDir } from "../src/agent-thread/_test-kit.js";
import { acpChatModels, acpTurnSpecFrom, type AcpTurnSpec } from "../src/agent-thread/acp-chat.js";
import { DirectChatHost } from "../src/agent-thread/direct-host.js";
import type { DirectChatAcpFenceFn } from "../src/agent-thread/fence.js";
import { oneGeminiModels } from "../src/agent-thread/gemini-chat.js";
import { listDirectChatSubscriptionModels } from "../src/agent-thread/providers.js";

const FIXTURE = join(import.meta.dirname, "fixtures", "fake-acp-agent.mjs");
export const OFFERED = ["gemini-4-neon", "gemini-4-preview"];

export function geminiWorld(dirs: string[], atTime: Date) {
  const root = mkTempDir(dirs, "dc-gemini-"), repo = makeGitRepo(root), store = openStore(join(root, "state.db")), stateRoot = join(root, "state");
  store.setProjectNetwork(repo, { mode: "allowlist", hosts: [], loopback: "any" }, "test", atTime);
  register(store, { name: "laptop", host: hostname(), capacity: 1, repos: [repo], now: atTime, newToken: () => "tok-laptop" });
  mkdirSync(join(root, "agent"));
  const agent = join(root, "agent", "fake-agy");
  copyFileSync(FIXTURE, agent); chmodSync(agent, 0o755);
  const custody = new FakeCustody(), specs: AcpTurnSpec[] = [], cli: string[][] = [], fenced: string[] = [];
  let next = 900;
  const acpFence: DirectChatAcpFenceFn = async input => {
    fenced.push(input.provider);
    const temp = realpathSync(mkdtempSync(join(tmpdir(), "so-net-")));
    dirs.push(temp);
    return { plan: { launch: { kind: "build", fence: ["/denied"], fenceGrants: { ...NO_GRANTS, guard: { databaseFile: store.databaseFile()!, checkout: input.clone } }, confinement: "required" }, temp, policy: { version: NETWORK_POLICY_VERSION, mode: "open", hosts: [], loopback: "any" }, socketRoots: [input.clone, temp] } };
  };
  const host = new DirectChatHost(store, { testOnlyInProcessLaunch: true, now: () => atTime,
    stateRoot, custody, bootId: () => "boot-1", locateBinary: () => "/fake/agy", acpFence,
    spawnTurn: i => {
      const at = i.args.indexOf("--spec");
      if (at >= 0) { const spec = acpTurnSpecFrom(JSON.parse(readFileSync(i.args[at + 1]!, "utf8"))); if (spec === null) throw new Error("unreadable spec"); specs.push(spec); }
      else cli.push([i.binary, ...i.args]);
      const pid = fakePid(next++); custody.add(pid, pid, `start-${pid}`); return { pid, pgid: pid, startIdentity: `start-${pid}` };
    },
  });
  const checkGemini = (models = OFFERED) => {
    const launch = launchOf(realpathSync(agent), process.env["PATH"] ?? "");
    if ("problem" in launch) throw new Error(launch.problem);
    return store.recordAcpAttestation({ provider: "antigravity", runner: "laptop", launch, agent: { name: "FakeCode", version: "1.0.0" }, cliVersion: "1.0.0", models, checks: ["test"], recordedBy: "test" }, atTime);
  };
  const finish = () => { for (const pid of [...custody.rows.keys()]) custody.kill(pid); host.reconcileRunningTurns(); };
  let request = 0;
  const start = (modelId = "", effort?: string) => host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: (++request).toString(16).padStart(32, "0"), repo, provider: "gemini", modelId, ...(effort ? { effort } : {}), prompt: "Hello" });
  const send = (threadId: string) => host.sendMessage({ owner: "alex", threadId, requestId: (++request).toString(16).padStart(32, "0"), prompt: "Again" });
  const geminiModels = () => oneGeminiModels(listDirectChatSubscriptionModels(store), acpChatModels(store));
  const threads = () => store.handle.prepare("SELECT COUNT(*) AS n FROM direct_chat_thread").get();
  return { root, repo, store, host, custody, stateRoot, acpFence, specs, cli, fenced, checkGemini, finish, start, send, geminiModels, threads };
}
