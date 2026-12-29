/** This worker never sends a status command's stdout, stderr, launch or environment back to the console. */
import { delimiter, isAbsolute } from "node:path";
import { openExclusionRecords, type ExclusionRecords } from "./exclusion-records.js";
import { resolveExecutable } from "./program-folders.js";
import { signInFacts } from "./sign-in-facts.js";
import type { StatusAnswer, StatusJob } from "./status-executor.js";
import type { SetupJob } from "./agent-pty.js";
import { npmCommand } from "./toolroll-guard.js";
import { ownStart, prepareCommand, excludedFolders, statusBinaryDiagnosis, statusProbe } from "./status-probe.js";
import { agentTrustWords } from "./trust-repair.js";
import { boundedAcl } from "./trusted-path.js";

const stop = new AbortController();
function send(message: object) {
  if (process.connected) process.send?.(message);
}
async function admit(job: StatusJob | SetupJob, store: ExclusionRecords | null): Promise<boolean> {
  if (Date.now() >= job.deadline || stop.signal.aborted || !process.connected || (store && !store.databaseFileCurrent())) return false;
  const answer = new Promise<boolean>(done => process.once("message", accepted => done(accepted === true)));
  send({ kind: "admit" });
  return await answer && process.connected && !stop.signal.aborted && Date.now() < job.deadline;
}

const notStarted = "The terminal didn't start.";
const unreadable = "Toolroll couldn't read its own records, so it won't start a program.";
function refused(message: string, late = false): void {
  send({ kind: "error", message, ...(late ? { late } : {}) });
  if (process.connected) process.disconnect?.();
}

async function run(job: StatusJob | SetupJob): Promise<StatusAnswer | null | void> {
  if (Date.now() >= job.deadline || stop.signal.aborted) return "pane" in job ? refused(notStarted, true) : null;
  const store = job.database === null ? null : openExclusionRecords(job.database, job.identity, job.schema);
  try {
    if (job.database !== null && !store) {
      return "pane" in job ? refused(unreadable) : null;
    }
    const source = store ? { store } : { databaseFile: ":memory:" };
    const { binary, env, deadline } = job;
    // A project, worktree, registry or symlink can change while the ACL checks run.
    const unchanged = async (before: string[]) => {
      const now = await excludedFolders(source, job.extra);
      return now !== null && now.length === before.length && now.every((path, index) => path === before[index])
        && (!store || store.databaseFileCurrent());
    };
    if ("pane" in job) {
      const { runAgentPty } = await import("./agent-pty-worker.js");
      const untrusted = await excludedFolders(source, job.extra);
      if (!untrusted) return refused(unreadable);
      // Only a check that ran out of time makes a refusal late. Anything found wrong keeps its own words, however slow.
      let late = false;
      const launch = prepareCommand(binary, env, untrusted, deadline, process.getuid?.(), at => {
        const read = boundedAcl(at);
        return read && (path => { const verdict = read(path); if (!verdict.ok && verdict.late) late = true; return verdict; });
      });
      const changed = `\`${binary}\` changed while it was being checked. Try again.`;
      if (!launch.ok) return refused(launch.missing ? `\`${binary}\` isn't installed on this computer.` : `Toolroll won't run \`${binary}\`: ${launch.why}.`, late);
      const found = launch.confirm();
      if (!found) return refused(changed, late);
      if (!await unchanged(untrusted)) return refused(changed);
      if (Date.now() >= deadline) return refused(changed, true); // wall-clock: the console's deadline, read in another process
      const at = { cwd: job.pane.cwd, terminal: true };
      const start: ReturnType<typeof npmCommand> = binary === "npm" ? npmCommand(job.args, { ...at, env: { ...found.env, PATH: env["PATH"] } }) : ownStart(binary, found, job.args, at);
      const command = { ...start, env: { ...start.env, TERM: "xterm-256color", COLORTERM: "truecolor",
        ...(job.browser === false ? { BROWSER: "/usr/bin/true" } : {}) } };
      return await runAgentPty({ ...job, pane: { ...job.pane, cwd: start.cwd ?? job.pane.cwd } }, command, () => admit(job, store));
    }
    const { provider } = job;
    const probe = statusProbe({
      ...source, untrusted: () => job.extra, env, deadline, signal: stop.signal,
      group: (pid, cwd, timedOut = false) => send({ kind: "group", pid, cwd, timedOut }),
      admit: () => admit(job, store), unchanged: async before => await unchanged(before) && Date.now() < deadline,
    });
    const result = await probe(binary, job.args);
    const value = signInFacts(provider, result);
    if (Date.now() >= deadline || stop.signal.aborted) return null;
    const path = (env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
    const installed = resolveExecutable(binary, path) !== null;
    let problem = null;
    if (value.state === "unverified" && !value.launchIssue) {
      const untrusted = await excludedFolders(source, job.extra);
      if (untrusted !== null) problem = agentTrustWords(statusBinaryDiagnosis(binary, {
        path, uid: process.getuid?.(), untrusted, acl: boundedAcl(deadline),
      }, deadline));
    }
    return { value, installed, problem, failed: result.timedOut || result.code === 126 || result.code < 0 };
  } finally { store?.close(); }
}

process.once("disconnect", () => stop.abort());
process.on("message", function receive(job: StatusJob | SetupJob | "stop" | boolean) {
  if (job === "stop") { stop.abort(); return; }
  if (typeof job === "boolean") return;
  if ("pane" in job) {
    process.off("message", receive);
    void run(job).catch(async error => refused(notStarted, error instanceof (await import("./agent-pty-worker.js")).Late));
  } else {
    void run(job).catch(() => null).then(answer => send({ kind: "result", answer }));
  }
});
