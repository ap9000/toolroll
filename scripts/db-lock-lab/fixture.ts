/**
 * Experiment (db-lock lab): makes a snapshot directory realistic for harness.ts. Never point it at the live state folder.
 *   npx tsx scripts/db-lock-lab/fixture.ts <snapshot-dir> [worktrees=650]
 * - fixture/repo: a git repository with <worktrees> real checkouts (`git worktree add`, so .git/worktrees has an entry
 *   each), every checkout with a real nested node_modules tree;
 * - the snapshot's worktree rows point at those checkouts (so the console's checkout plan and the housekeeping passes
 *   inspect them, never a live checkout), and every recorded process is marked exited (nothing a pass reads can name a
 *   live process on this machine);
 * - evidence/: every artifact row's file at its recorded size (multi-MB base trees and review contexts included), so
 *   artifact checks read and hash real bytes. Contents are not the originals (their hashes differ): the cost is real,
 *   the verdict is "changed".
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, openSync, writeSync, closeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const snapshot = process.argv[2];
if (snapshot === undefined || snapshot.includes("/.config/standing-orders")) throw new Error("pass a scratch snapshot directory");
const count = Number(process.argv[3] ?? 650);
const repo = join(snapshot, "fixture", "repo");
const pool = join(snapshot, "fixture", "worktrees");
const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=lab", "-c", "user.email=lab@lab", ...args], { stdio: ["ignore", "ignore", "pipe"] });

if (!existsSync(join(repo, ".git"))) {
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "# fixture\n");
  mkdirSync(join(repo, "src"), { recursive: true });
  for (let i = 0; i < 40; i++) writeFileSync(join(repo, "src", `m${i}.ts`), `export const m${i} = ${i};\n`);
  git("add", "-A");
  git("commit", "-q", "-m", "first");
}
mkdirSync(pool, { recursive: true });

/** A node_modules tree like an installed project's: packages with lib folders and a few nested node_modules. */
function nodeModules(at: string): void {
  for (let p = 0; p < 30; p++) {
    const pkg = join(at, "node_modules", `pkg-${p}`);
    mkdirSync(join(pkg, "lib", "sub"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), `{"name":"pkg-${p}"}`);
    for (let f = 0; f < 4; f++) writeFileSync(join(pkg, "lib", `f${f}.js`), "module.exports = 1;\n");
    writeFileSync(join(pkg, "lib", "sub", "x.js"), "\n");
    if (p % 5 === 0) {
      mkdirSync(join(pkg, "node_modules", `dep-${p}`, "lib"), { recursive: true });
      writeFileSync(join(pkg, "node_modules", `dep-${p}`, "lib", "index.js"), "\n");
    }
  }
}

const db = new DatabaseSync(join(snapshot, "orders.db"));
const rows = db.prepare("SELECT path FROM worktree ORDER BY rowid").all() as { path: string }[];
const made: string[] = [];
for (let i = 0; i < Math.min(count, rows.length); i++) {
  const path = join(pool, `checkout-${i}`);
  if (!existsSync(path)) {
    git("worktree", "add", "-q", "-b", `lab/checkout-${i}`, path, "main");
    nodeModules(path);
  }
  made.push(path);
}
for (let i = made.length; i < count; i++) {
  const path = join(pool, `checkout-${i}`);
  if (!existsSync(path)) { git("worktree", "add", "-q", "-b", `lab/checkout-${i}`, path, "main"); nodeModules(path); }
}
db.exec("BEGIN");
const update = db.prepare("UPDATE worktree SET path = ?, repo = ? WHERE path = ?");
made.forEach((path, i) => update.run(path, repo, rows[i]!.path));
// Rows past the fixture's size are dropped: no row may name a live checkout.
db.prepare(`DELETE FROM worktree WHERE path NOT LIKE ?`).run(`${pool}/%`);
db.prepare("UPDATE run_process SET exited_at = COALESCE(exited_at, ?)").run(new Date().toISOString());
db.exec("COMMIT");

const block = randomBytes(1 << 20);
const artifacts = db.prepare("SELECT key, bytes_stored AS bytes FROM artifact").all() as { key: string; bytes: number }[];
let total = 0;
for (const one of artifacts) {
  const file = join(snapshot, "evidence", ...one.key.split("/"));
  if (existsSync(file)) continue;
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(file, "w");
  for (let left = one.bytes; left > 0; left -= block.length) writeSync(fd, block, 0, Math.min(left, block.length));
  closeSync(fd);
  total += one.bytes;
}
db.close();
console.log(JSON.stringify({ worktrees: made.length, evidenceFiles: artifacts.length, evidenceMiB: Math.round(total / 1048576) }));
