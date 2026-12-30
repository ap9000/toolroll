import { fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../src/exec.js";
import { land, readLanding } from "../src/local-landing.js";
import { verifyApproverStanding } from "../src/principal.js";
import { openStore } from "../src/store.js";

type Point = "before ref" | "after ref" | "before files" | "after files";
const entry = fileURLToPath(import.meta.url);

export async function crashLanding(dir: string, task: string, now: Date, point: Point, undo = false, whileAlive?: () => Promise<void>) {
  const child = fork(entry, [dir, task, now.toISOString(), point, String(undo)], {
    execArgv: ["--import", import.meta.resolve("tsx")], stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exit = once(child, "exit");
  try {
    const [reached] = await Promise.race([once(child, "message"), exit]);
    if (reached !== point) throw Error("Landing stopped before " + point);
    await whileAlive?.();
  } finally {
    child.kill("SIGKILL");
    await exit;
  }
  if (child.signalCode !== "SIGKILL") throw Error("Landing did not die at " + point);
}

if (process.argv[1] === entry) {
  const [, , dir, task, stamp, point, reversing] = process.argv;
  const store = openStore(join(dir!, "orders.db")), now = new Date(stamp!);
  const repo = store.lookupRef(task!)!.repo!, access = { repos: [repo] }, root = join(dir!, "evidence");
  const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, access.repos);
  if (!verified.ok) throw Error("Missing fixture approver");
  const undo = reversing === "true", into = "main";
  const read = await readLanding(store, task!, access, now, { root, into, undo });
  if (!read.ok || !("plan" in read)) throw Error("Missing landing plan");
  const stop = async () => {
    process.once("disconnect", () => process.exit(1));
    process.send!(point);
    await once(process, "message");
  };
  await land(store, task!, { key: read.plan.key, into, undo }, { kind: "person", who: verified.who }, access, now, {
    root, git: async (file, args, options) => {
      const step = args.includes("update-ref") && args.includes("refs/heads/main") ? "ref" : args.includes("read-tree") ? "files" : null;
      if (point === "before " + step) await stop();
      const result = await run(file, args, options);
      if (result.code === 0 && point === "after " + step) await stop();
      return result;
    },
  });
  throw Error("Missed crash point");
}
