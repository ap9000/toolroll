import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { canvasProjectId } from "../src/canvas-reads.js";
import { canvasIdKey } from "../src/companion/canvas.js";
import type { PairedDevicePrincipal } from "../src/companion/daemon.js";
import { terminalAccess } from "../src/companion/terminal-access.js";
import { TerminalHost } from "../src/live-terminal.js";
import type { ServerRuntime } from "../src/server/runtime.js";
import type { Store } from "../src/store.js";
import { teardownGit } from "../src/teardown-git.js";
import { fakePid } from "./fake-pid.js";

/** Real host, disposable repositories, controllable PTY and a hook inside worktree preparation. */
export function phoneTerminal(store: Store, clock = () => new Date()) {
  const root = realpathSync(dirname(store.databaseFile()!));
  const repo = join(root, "terminal-project"), other = join(root, "other-project");
  for (const path of [repo, other]) {
    mkdirSync(path);
    execFileSync("git", ["init", "-q", "-b", "main", path]);
    execFileSync("git", ["-C", path, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base"]);
  }
  const input: string[] = [];
  const exits: (() => void)[] = [];
  let output: (data: string) => void = () => {};
  const hook = { prepared: () => {}, spawned: () => {}, pending: 0, drop: true };
  const git = teardownGit();
  const host = new TerminalHost({
    worktreeRoot: join(root, "worktrees"), processes: () => new Map(), env: () => ({ HOME: root, PATH: "/usr/bin:/bin" }),
    programs: { shell: { file: "/bin/sh", args: [] } },
    git: async (cwd, args, before) => {
      const result = await git(cwd, args, before);
      if (args[0] === "worktree" && args[1] === "add") hook.prepared();
      return result;
    },
    spawn: () => ({
      pid: fakePid(exits.length), tty: null, pendingInput: () => hook.pending, dropInput() { if (hook.drop) hook.pending = 0; },
      onData(fn) { output = fn; }, onExit(fn) { exits.push(() => fn({ exitCode: 42 })); hook.spawned(); },
      write(s) { input.push(s); }, resize() {}, kill() {},
    }),
  });
  const projects = [repo, other];
  const runtime = { store, clock, liveCeiling: () => ({ repos: projects, roots: [] }), consoleProjects: () => projects,
    codingActorAllowed: () => true, codingProjectAllowed: () => true, visible: () => true } as unknown as ServerRuntime;
  const access = terminalAccess(runtime, host);
  const handlers = { host, access, store, label: () => "Test" };
  function enable(relay: string | null = null, by = "alex") {
    store.handle.prepare("INSERT OR REPLACE INTO companion_access VALUES (1,1,?,?,?,NULL)").run(by, clock().toISOString(), relay);
  }
  const project = () => canvasProjectId(repo, canvasIdKey(store));
  function change(p: PairedDevicePrincipal, level: "off" | "watch" | "control", relay: string | null = null, confirm = true) {
    const a = access.project(p, project());
    access.change(p, { project: a.id, principal: a.principal, device: p.deviceId, revision: a.revision, before: a.level,
      previousRelay: a.relay, level, relay }, wider => !wider || confirm);
  }
  return { handlers, host, repo, other, projects, input, output: (s: string) => output(s), hook, exits, enable, change, project,
    stop: async () => { for (const end of exits.splice(0)) end(); await host.stop(); } };
}
