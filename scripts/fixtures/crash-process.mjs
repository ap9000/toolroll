/** Deterministic external processes for the real CLI crash harness. Never calls a model. */
import { renameSync, appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

const kind = process.env.SO_CRASH_KIND ?? process.argv[2];
const control = process.env.SO_CRASH_CONTROL ?? process.argv[3];
if (!control) throw new Error("This process only runs inside a crash fixture.");
const config = JSON.parse(readFileSync(join(control, "config.json"), "utf8"));
const event = (name, data = {}) => appendFileSync(join(control, "events.jsonl"), JSON.stringify({ name, pid: process.pid, at: Date.now(), cwd: process.cwd(), ...data }) + "\n");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code !== "ESRCH") throw error; return false; } };
const checkpoint = async (stage, writer = false) => {
  const draft = join(process.cwd(), "result.txt");
  if (stage !== config.stage || existsSync(join(control, "released"))) return;
  writeFileSync(join(control, "checkpoint.tmp"), JSON.stringify({ stage, pid: process.pid, cwd: process.cwd(), at: Date.now() }));
  renameSync(join(control, "checkpoint.tmp"), join(control, "checkpoint.json"));
  while (!existsSync(join(control, "released"))) {
    // Rewritten in place: emptying the file first would let the kill land on an empty draft of the stand-in's own making.
    if (writer) writeFileSync(draft, "recovered\n", { flag: existsSync(draft) ? "r+" : "w" });
    await sleep(25);
  }
};
if (kind === "git") {
  const args = process.argv.slice(2);
  const result = spawnSync(config.git, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status === 0 && args.includes("commit")) {
    event("commit");
    await checkpoint("after-commit");
  }
  process.exit(result.status ?? 1);
}
if (kind === "check" || kind === "setup") {
  event(`${kind}-start`);
  await checkpoint(kind === "check" ? "verification" : "setup", true);
  if (kind === "check" && readFileSync("result.txt", "utf8") !== "recovered\n") process.exit(1);
  event(`${kind}-end`);
  console.log("fixture check passed");
  process.exit(0);
}
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("--help")) { console.log("crash-fixture (not a real provider)"); process.exit(0); }
let prompt = args[args.indexOf("-p") + 1] ?? "";
if (args.includes("--input-format")) {
  for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line);
    if (frame.type !== "user") continue;
    prompt = frame.message.content;
    break;
  }
}
const session = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : randomUUID();
const output = event => console.log(JSON.stringify(event));
output({ type: "system", subtype: "init", session_id: session });
const speak = value => output({ type: "result", subtype: "success", is_error: false, session_id: session, result: typeof value === "string" ? value : JSON.stringify(value), num_turns: 1 });
const phase = /STANDING-ORDERS-DONE-[a-f0-9]{16}\.json/.test(prompt) ? "build" : "plan";
const initial = existsSync(join(control, "checkpoint.json")) ? JSON.parse(readFileSync(join(control, "checkpoint.json"), "utf8")) : null;
const previousGone = initial !== null && initial.pid !== process.pid && !alive(initial.pid);
if (initial !== null && !previousGone && (initial.stage === "building" || !existsSync(join(control, "released")))) {
  event("overlapping-writer", { original: initial.pid, stage: initial.stage });
}
event("provider-start", { phase, session, previousGone, resume: args.includes("--resume") ? session : null,
  draft: phase === "build" && existsSync("result.txt") ? readFileSync("result.txt", "utf8") : null });
if (phase === "plan") {
  await checkpoint("planning");
  const file = /(?<=`)[^`\n]*STANDING-ORDERS-PLAN-[a-f0-9]{16}\.json(?=`)/.exec(prompt)?.[0];
  if (!file) throw new Error("Missing plan nonce");
  writeFileSync(file, JSON.stringify({ goal: "Write the result and verify it.", outOfScope: "No publication.", touches: ["result.txt"], acceptance: config.acceptance, ownerQuestions: [],
    plan: "## Approach\nWrite the result.\n## Milestones\n- Write result.txt.\n## Dependencies\n- None.\n## Risks\n- Interrupted work.\n## Proof\n- c1: Inspect result.txt.\n- c2: Run the approved check." }));
  speak("Plan prepared.");
} else {
  const path = "result.txt";
  if (!existsSync(path)) writeFileSync(path, "recovered\n");
  if (config.stage === "repair" && initial === null) {
    // Leave real edits but no handoff. The builder asks the same session to finish it.
    if (args.includes("--resume")) await checkpoint("repair", true);
    speak("The changes are still in the checkout.");
    event("provider-end", { phase });
    process.exit(0);
  }
  await checkpoint("building", true);
  // The brief names one file. An older one also named the proof's, which shares its nonce, and the criteria's, which doesn't.
  const doneFile = /STANDING-ORDERS-DONE-[a-f0-9]{16}\.json/.exec(prompt)?.[0];
  const rubricFile = readdirSync(".").find(name => name.startsWith("STANDING-ORDERS-RUBRIC-"));
  const rubric = JSON.parse(readFileSync(rubricFile, "utf8"));
  const proofFile = doneFile.replace("-DONE-", "-PROOF-");
  // An honest agent says no-change when an earlier attempt already committed this exact file.
  const committed = spawnSync(config.git, ["show", `HEAD:${path}`], { encoding: "utf8" }).stdout === "recovered\n";
  writeFileSync(proofFile, JSON.stringify({ version: 1, criteria: rubric.map(one => ({ id: one.id, statement: one.statement, verdict: "met", how: "Fixture result and approved check.", evidence: one.evidence.map(kind => ({ kind, ref: kind === "check" ? config.check : path })) })), checks: [{ command: config.check, exitCode: 0, summary: "Fixture expectation; the worker independently runs this command." }], changed: [path], screenshots: [], caveats: [] }));
  writeFileSync(doneFile, JSON.stringify({ version: 2, status: committed ? "no-change" : "completed", conclusion: "The requested result is present.", changes: ["result.txt contains recovered."], verification: [], followUps: [] }));
  speak("Fixture finished.");
}
event("provider-end", { phase });
