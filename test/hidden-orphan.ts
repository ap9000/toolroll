/**
 * A terminal's own daemon whose folder can't be read, for src/live-terminal.test.ts (Linux): started from the terminal
 * by typing, in a session of its own, its parents gone, still running when the terminal is closed. The real program that
 * hides its folder is Toolroll's engine.
 */
import { execFileSync, spawn as run } from "node:child_process";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { resolveEngineBinary } from "../src/engine-launch.js";
import { loadPtySpawn, readProcessTable, TerminalHost, type PtySpawn } from "../src/live-terminal.js";

export const waitUntil = async (check: () => boolean): Promise<void> => {
  const end = Date.now() + 20_000;
  while (!check()) { if (Date.now() > end) throw new Error("timed out"); await new Promise(resolve => setTimeout(resolve, 20)); }
};
/** Gone, or ended and not yet collected by its parent. */
export const over = (pid: number): boolean => {
  try { return /\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return true; }
};
export const parentOf = (pid: number): number => Number(/\) \S (\d+) /.exec(readFileSync(`/proc/${pid}/stat`, "utf8"))![1]);
export const folderOf = (pid: number): string => {
  try { return readlinkSync(`/proc/${pid}/cwd`); } catch (error) { return (error as NodeJS.ErrnoException).code ?? "unknown"; }
};

/** A process and those above it, as the kernel tells: pid (name) state parent group session. */
export const lineOf = (pid: number): string => {
  const line: string[] = [];
  for (let up = pid; up > 0;) {
    let stat: string;
    try { stat = readFileSync(`/proc/${up}/stat`, "utf8"); } catch { line.push(`${up} gone`); break; }
    const end = stat.lastIndexOf(")") + 2, field = stat.slice(end).split(" ");
    line.push(stat.slice(0, end) + field.slice(0, 4).join(" "));
    up = Number(field[1]);
  }
  return line.join(" < ");
};

export type OrphanFacts = { folder: string; adopter: number; cleanup: string | null; refused: string; pid: number; alive: boolean; kept: boolean; removedOnceGone: boolean };

export async function hiddenOrphan(dir: string, repo: string): Promise<OrphanFacts> {
  let hide = false;
  // A real terminal without the guard, which ends such a daemon with the terminal by itself.
  const spawn: PtySpawn = (...start) => loadPtySpawn()!(...start);
  const host = new TerminalHost({ spawn, worktreeRoot: join(dir, "orphan"), closeGraceMs: 300, programs: { shell: { file: "/bin/sh", args: [] } },
    env: () => ({ PATH: process.env["PATH"] ?? "", HOME: dir }),
    // Unreadable while the daemon still has its parents: noted by then, it would be the terminal's known process, and ended with it.
    processes: () => hide ? null : readProcessTable() });
  let pid = 0;
  try {
    const started = await host.start({ name: "alex", generation: 1 }, repo, "shell");
    hide = true;
    const at = (name: string) => join(dir, name);
    host.input(started.id, `mkfifo ${at("config")}; (setsid sh -c 'echo $$ > ${at("pid")}; exec ${resolveEngineBinary()} serve 3<>${at("config")} 4>${at("ready")}' > /dev/null 2>&1 < /dev/null &); echo $$ > ${at("shell")}\r`);
    await waitUntil(() => existsSync(at("ready")) && readFileSync(at("ready"), "utf8").includes("protected") && existsSync(at("shell")) && readFileSync(at("shell"), "utf8") !== "");
    pid = Number(readFileSync(at("pid"), "utf8"));
    const shell = Number(readFileSync(at("shell"), "utf8"));
    // Its parent exited: whoever adopts orphans here has it now.
    await waitUntil(() => { const parent = parentOf(pid); return parent !== shell && (parent <= 1 || parentOf(parent) !== shell); });
    const folder = folderOf(pid), adopter = parentOf(pid);
    hide = false;
    await host.close(started.id);
    const cleanup = host.get(started.id)!.cleanup;
    const refused = await host.remove(started.id).then(() => "", (error: Error) => error.message);
    const alive = !over(pid), kept = existsSync(started.worktree);
    process.kill(pid, "SIGKILL");
    await waitUntil(() => over(pid));
    if (refused !== "") await host.remove(started.id);
    return { folder, adopter, cleanup, refused, pid, alive, kept, removedOnceGone: !existsSync(started.worktree) };
  } finally {
    if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    hide = false;
    await host.stop();
  }
}

/** The same with this console under a process that adopts orphans and is older than the terminal, as `systemd --user` is. */
export async function hiddenOrphanUnderSubreaper(dir: string, repo: string): Promise<{ subreaper: number; facts: OrphanFacts }> {
  const { pid, facts } = await consoleUnder<OrphanFacts>("hiddenOrphan", ["python3", "-c", "import ctypes, subprocess, sys\nassert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0\nsys.exit(subprocess.call(sys.argv[1:], start_new_session=True))"], dir, repo);
  return { subreaper: pid, facts };
}

export type NeighbourFacts = { session: number; folder: string; kept: string[]; cleanup: string | null };

/** A worker of this console's, started after the terminal opened, and the engine it keeps, which hides its folder. */
export async function hiddenNeighbour(dir: string, repo: string): Promise<NeighbourFacts> {
  const spawn: PtySpawn = (...start) => loadPtySpawn()!(...start);
  const host = new TerminalHost({ spawn, worktreeRoot: join(dir, "neighbour"), closeGraceMs: 300, programs: { shell: { file: "/bin/sh", args: [] } }, env: () => ({ PATH: process.env["PATH"] ?? "", HOME: dir }) });
  const started = await host.start({ name: "alex", generation: 1 }, repo, "shell");
  // `ps` gives a start up to two seconds early: from here a new process is listed as newer than the terminal.
  await waitUntil(() => Date.parse(execFileSync("/bin/sh", ["-c", "ps -o lstart= -p $$"], { encoding: "utf8" })) >= Date.parse(started.startedAt));
  const worker = run(process.execPath, ["-e", `const engine = require("node:child_process").spawn(process.argv[1], ["serve"], { cwd: "/", detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    engine.stdio[4].once("data", () => console.log(engine.pid));`, resolveEngineBinary()!], { stdio: ["ignore", "pipe", "inherit"] });
  let engine = 0;
  try {
    engine = Number(await new Promise(resolve => worker.stdout.once("data", resolve)));
    const session = Number(/\) \S \d+ \d+ (\d+) /.exec(readFileSync(`/proc/${process.pid}/stat`, "utf8"))![1]), folder = folderOf(engine);
    await host.close(started.id);
    const kept = [...(host as unknown as { sessions: Map<string, { residentsSeen: Map<number, string> }> }).sessions.get(started.id)!.residentsSeen.keys()].map(lineOf);
    return { session, folder, kept, cleanup: host.get(started.id)!.cleanup };
  } finally {
    if (engine > 0) process.kill(engine, "SIGKILL");
    worker.kill("SIGKILL");
    await host.stop();
  }
}

/** The same with this console in a pid namespace of its own, in a session led from outside it, as `docker exec` starts one. */
export async function hiddenNeighbourInOutsideSession(dir: string, repo: string): Promise<NeighbourFacts> {
  return (await consoleUnder<NeighbourFacts>("hiddenNeighbour", ["bwrap", "--dev-bind", "/", "/", "--unshare-pid", "--proc", "/proc", "--"], dir, repo)).facts;
}

/** Run one of the above in a console of its own, started by `wrap`; `pid` is that program's. */
async function consoleUnder<Facts>(name: "hiddenOrphan" | "hiddenNeighbour", wrap: readonly string[], dir: string, repo: string): Promise<{ pid: number; facts: Facts }> {
  const script = `import { ${name} } from ${JSON.stringify(import.meta.url)}; process.stdout.write("facts " + JSON.stringify(await ${name}(...process.argv.slice(-2))) + "\\n");`;
  const child = run(wrap[0]!, [...wrap.slice(1), process.execPath, "--import", import.meta.resolve("tsx"), "--input-type=module", "-e", script, dir, repo], { detached: true, stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (data: Buffer) => { out += data.toString(); });
  const code = await new Promise<number | null>((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
  const facts = /^facts (.+)$/m.exec(out);
  if (code !== 0 || facts === null) throw new Error(`the console under ${wrap[0]} ended with ${code}: ${out}`);
  return { pid: child.pid!, facts: JSON.parse(facts[1]!) as Facts };
}
