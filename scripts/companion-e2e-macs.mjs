/**
 * Starts the seeded Macs the app's UI journeys pair with (scripts/companion-e2e-mac.mts), each in a throwaway world of
 * its own (scripts/isolated-env.mjs): a fresh temp root made here, an environment built from nothing (its own HOME,
 * XDG folders and an allowlisted PATH; never the person's home, provider config or agent CLIs), checked again right
 * before the spawn (checkedEnv). Each Mac runs in its own process group, owned by this run; this process stays up until
 * it is told to stop (SIGTERM / SIGINT), then stops those groups and removes the root.
 *
 * Usage: node scripts/companion-e2e-macs.mjs --out <folder> [--macs A:4451:4251,B:4452:4252]
 *   Writes <out>/macs.json ({"a": {...}, "b": {...}}) once every Mac listens, and each Mac's log to <out>/mac<X>.log.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkedEnv, here, own, ownRoot, refusePort4180 } from "./e2e-kit.mjs";
import { assertIsolated, isolatedEnvironment } from "./isolated-env.mjs";
import { makeTempRoot } from "./suite-lifecycle.mjs";

const option = (name, fallback) => { const at = process.argv.indexOf(name); return at === -1 ? fallback : process.argv[at + 1]; };
const outArg = option("--out", null);
if (outArg === null) { console.error("usage: companion-e2e-macs.mjs --out <folder> [--macs A:4451:4251,B:4452:4252]"); process.exit(2); }
const out = resolve(outArg);
mkdirSync(out, { recursive: true });
const macs = option("--macs", "A:4451:4251,B:4452:4252").split(",").map(one => {
  const [letter, port, phonePort] = one.split(":");
  if (!/^[A-Z]$/.test(letter ?? "") || !/^\d+$/.test(port ?? "") || !/^\d+$/.test(phonePort ?? "")) throw new Error(`--macs entry ${one} isn't LETTER:PORT:PHONEPORT`);
  return { letter, port, phonePort };
});

const root = realpathSync(makeTempRoot("toolroll-ui-macs-"));
const script = join(here, "scripts/companion-e2e-mac.mts");
for (const mac of macs) {
  const world = join(root, `mac${mac.letter}`);
  mkdirSync(world);
  const isolation = isolatedEnvironment({ root: world, owner: root });
  ownRoot(world);
  assertIsolated(isolation.env, { root: world });
  const env = checkedEnv(isolation.env, { TOOLROLL_PHONE_PORT: mac.phonePort, TOOLROLL_RELAY_URL: "off" });
  const log = openSync(join(out, `mac${mac.letter}.log`), "w");
  mac.dir = join(world, "toolroll");
  const argv = refusePort4180(["--import", "tsx", script, "--dir", mac.dir, "--port", mac.port, "--label", `Studio ${mac.letter}`]);
  const child = spawn(process.execPath, argv, { cwd: here, env, detached: true, stdio: ["ignore", log, log] });
  own(child.pid, `Mac ${mac.letter}`);
}

const deadline = Date.now() + 90_000;
while (macs.some(mac => !existsSync(join(mac.dir, "mac.json")))) {
  if (Date.now() > deadline) { console.error(`the Macs didn't start: see ${out}/mac*.log`); process.exit(1); }
  await new Promise(done => setTimeout(done, 300));
}
const all = Object.fromEntries(macs.map(mac => [mac.letter.toLowerCase(), JSON.parse(readFileSync(join(mac.dir, "mac.json"), "utf8"))]));
writeFileSync(join(out, "macs.json"), `${JSON.stringify(all)}\n`, { mode: 0o600 });
console.log(`macs up: ${macs.map(mac => `Studio ${mac.letter} :${mac.port}`).join(", ")}`);
// Stays up; SIGTERM / SIGINT exit (e2e-kit), which stops every owned group and removes the root (suite-lifecycle).
setInterval(() => {}, 60_000);
