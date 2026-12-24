import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { gitIn } from "../test/warm-pool.js";
import { historyReader, pageProjectId } from "./page-history.js";
import { createPage } from "./pages.js";
import { setActiveGitEngineClient } from "./teardown-git.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function world(subfolder = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "page-history-")));
  roots.push(root);
  const repo = join(root, "shop"), project = subfolder ? join(repo, "apps", "sales [site]") : repo;
  mkdirSync(project, { recursive: true });
  const git = (...args: string[]) => gitIn(repo, ...args);
  git("init", "-q", "-b", "main");
  const page = createPage(project, "receipt", { title: "Receipt", actor: "Test", rationale: "Start", now: new Date(0), body: "Local\n" });
  if (!page.ok) throw Error(page.message);
  const file = join(project, page.page.path), original = readFileSync(file, "utf8");
  const save = (text: string | Buffer) => {
    writeFileSync(file, text);
    git("add", ".");
    git("commit", "-qm", "Save");
  };
  const history = historyReader();
  const id = pageProjectId(project)!;
  const read = (ref = "list", check = () => {}, reader = "reader") =>
    history(project, "receipt", id, reader, { history: ref, digest: page.page.digest }, check);
  return { root, repo, git, file, original, save, read };
}

test("the first parent includes the merge result, skips unrelated commits and keeps the literal subproject", async () => {
  const { git, file, original, save, read } = world(true);
  save(original.replace("Local", "First"));
  git("checkout", "-qb", "side");
  save(original.replace("Local", "Private draft"));
  save(original.replace("Local", "Merged").replace("Receipt", "Totals"));
  git("checkout", "-q", "main");
  git("commit", "--allow-empty", "-qm", "Other");
  git("merge", "--no-ff", "-qm", "Join", "side");
  writeFileSync(file, original);
  const list = await read();
  if (list?.state !== "list") throw Error(JSON.stringify(list));
  expect(list.entries.map(e => e.commit)).toEqual([git("rev-parse", "HEAD"), git("rev-parse", "HEAD~2")]);
  const entry = list.entries[0]!;
  expect(await read(entry.commit)).toBeNull();
  expect(await read(entry.ref, undefined, "other")).toEqual({ state: "expired" });
  expect(await read(entry.ref)).toEqual({ state: "version", ref: entry.ref, title: "Totals", body: "Merged\n" });
  git("commit", "--allow-empty", "-qm", "Moved");
  expect(await read(entry.ref)).toEqual({ state: "moved" });
});

test("deleted, linked, malformed, non-UTF8 and oversized versions never return text", async () => {
  const { git, file, original, save, read } = world();
  save("Invalid");
  save(Buffer.concat([Buffer.from(original), Buffer.from([0xff])]));
  save("a".repeat(256 * 1024 + 1));
  save(original + "\u0001".repeat(200_000));
  rmSync(file);
  symlinkSync("../../README.md", file);
  git("add", ".");
  git("commit", "-qm", "Link");
  rmSync(file);
  git("commit", "-qam", "Delete");
  writeFileSync(file, original);
  const list = await read();
  if (list?.state !== "list") throw Error(JSON.stringify(list));
  expect(list.entries).toHaveLength(6);
  expect(list.entries[0]?.deleted).toBe(true);
  const states = ["expired", "invalid", "oversized", "oversized", "invalid", "invalid"];
  for (const [i, entry] of list.entries.entries()) expect(await read(entry.ref)).toEqual({ state: states[i] });
});

test.each(["replacement", "edit", "revocation"])("a Git wait fails closed on %s", async change => {
  const { repo, file, original, save, read } = world();
  save(original);
  const result = read();
  if (change === "replacement") {
    renameSync(repo, repo + "-old");
    mkdirSync(join(repo, "docs", "pages"), { recursive: true });
    gitIn(repo, "init", "-q");
    writeFileSync(file, original);
  } else if (change === "edit") writeFileSync(file, original + "Changed");
  if (change === "revocation") {
    const list = await result;
    if (list?.state !== "list") throw Error(JSON.stringify(list));
    let allowed = true;
    const pending = read(list.entries[0]!.ref, () => { if (!allowed) throw Error(); });
    allowed = false;
    expect(await pending).toBeNull();
  } else expect(await result).toBeNull();
});

test.each(["deadline", "objects/info/alternates", "objects/info/http-alternates", "info/grafts", "shallow"])(
  "history checks the checkout through the final Git read (%s)", async change => {
    const { repo, read, save, original } = world();
    save(original);
    writeFileSync(join(repo, ".lfsconfig"), "");
    const budgets: number[] = [];
    let pins = 0;
    setActiveGitEngineClient({
      onEvent: () => () => {},
      request: async (_method, path, _body, timeout) => {
        budgets.push(timeout ?? Infinity);
        // HEAD, log, diff-tree, HEAD each check the repository before and after Git.
        if (path === "/v1/git/pinned" && ++pins === 8 && change !== "deadline") {
          writeFileSync(join(repo, ".git", change), "");
        }
        const body = path.endsWith("/pinned") ? { ok: true, swapped: [] }
          : path.endsWith("/config-include") ? { found: null } : { unsafe: false };
        return { status: 200, body: body as never };
      },
    });
    try {
      const result = await read();
      expect(pins).toBe(8);
      if (change === "deadline") {
        expect(result?.state).toBe("list");
        expect(Math.max(...budgets)).toBeLessThanOrEqual(5000);
        expect(budgets).toEqual([...budgets].sort((a, b) => b - a));
        expect(budgets.at(-1)).toBeLessThan(budgets[0]!);
      } else expect(result).toEqual({ state: "unreadable" });
    } finally { setActiveGitEngineClient(null); }
  });

test("bounded windows retain extra matches, consume continuations once and stop at 1,000", async () => {
  const { repo, original, read } = world();
  let input = "";
  for (let i = 0; i < 1001; i++) {
    input += "commit refs/heads/main\ncommitter Test <test@example.com> 1700000000 +0000\ndata 1\nx\n";
    if (i === 0 || i >= 979) {
      const text = original + i;
      input += "M 100644 inline docs/pages/receipt.md\ndata " + Buffer.byteLength(text) + "\n" + text + "\n";
    }
    input += "\n";
  }
  execFileSync("git", ["fast-import", "--quiet"], { cwd: repo, input, env: { HOME: repo, GIT_CONFIG_NOSYSTEM: "1" } });
  let ref = "list";
  for (let i = 0; i < 11; i++) {
    const list = await read(ref);
    if (list?.state !== "list") throw Error(JSON.stringify(list));
    expect(list.entries).toHaveLength(i === 0 ? 20 : i === 1 ? 2 : 0);
    expect(list.limited).toBe(i === 10);
    if (i === 1) expect(await read(ref)).toEqual({ state: "expired" });
    if (i === 10) expect(list.next).toBeUndefined();
    else expect(list.next).toBeTruthy();
    ref = list.next!;
  }
});
