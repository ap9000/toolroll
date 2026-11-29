/**
 * One verified view per automatic-approval check (release-auto.ts changeProblem, commit-extract.ts verifiedView): it
 * reads exactly what the one-shot verified readers read, never keeps a refused read as an answer, and never fetches a
 * partial clone's missing blob. Same partial-clone setup as checkout-git-verified-reader.test.ts (copied, not imported,
 * so that existing file stays unchanged), on the installed git and with the old-git path forced.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { readVerifiedCommit, verifiedBlobs, verifiedView } from "../../src/commit-extract.js";
import { lazyFetchSupported, setLazyFetchSupportedForTest } from "../../src/teardown-git.js";

let root: string, source: string, partial: string, missing: string, head: string;
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (at: string, ...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", at, ...args], { env, stdio: "pipe", encoding: "utf8" });
/** Whether the partial clone holds the blob, asked with every transport refused (so the asking fetches nothing). */
const holds = (id: string) => { try { execFileSync("git", ["-C", partial, "-c", "protocol.allow=never", "cat-file", "-e", id], { env: { ...env, GIT_NO_LAZY_FETCH: "1" }, stdio: "pipe" }); return true; } catch { return false; } };

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-verified-reader-")));
  source = join(root, "source"); partial = join(root, "partial");
  execFileSync("git", ["init", "-q", "-b", "main", source], { env });
  writeFileSync(join(source, "a.txt"), "one\n");
  writeFileSync(join(source, "big.txt"), "a blob the partial clone leaves behind\n");
  git(source, "add", "-A");
  git(source, "commit", "-qm", "one");
  git(source, "config", "uploadpack.allowFilter", "true");
  // A real partial clone, checked out (a checkout's .git, as Toolroll records projects): blobs stay at the source.
  execFileSync("git", ["-c", "protocol.file.allow=always", "clone", "-q", "--no-local", "--no-checkout", "--filter=blob:none", `file://${source}`, partial], { env, stdio: "pipe" });
  missing = git(source, "rev-parse", "HEAD:big.txt").trim();
  head = git(source, "rev-parse", "HEAD").trim();
});
afterEach(() => { setLazyFetchSupportedForTest(null); rmSync(root, { recursive: true, force: true }); });

for (const road of ["the installed git", "a git without --no-lazy-fetch (forced)"] as const) {
  describe(road, () => {
    beforeEach(() => { if (road !== "the installed git") setLazyFetchSupportedForTest(false); });

    test("a plain repository opens one view that reads what the one-shot readers read", () => {
      const view = verifiedView(join(source, ".git"));
      expect(view.ok).toBe(true);
      if (!view.ok) return;
      const tree = git(source, "rev-parse", "HEAD^{tree}").trim();
      expect(view.value.commit(head)).toEqual(readVerifiedCommit(join(source, ".git"), head));
      expect(view.value.blobs(tree, ["a.txt"])).toEqual(verifiedBlobs(join(source, ".git"), tree, ["a.txt"]));
      // Asked again through the same view: the same answer.
      expect(view.value.blobs(tree, ["a.txt"])).toEqual(verifiedBlobs(join(source, ".git"), tree, ["a.txt"]));
    });

    test("attack: a partial clone's missing blob is refused through one view, every time, and never fetched", () => {
      expect(holds(missing)).toBe(false);
      const tree = git(source, "rev-parse", "HEAD^{tree}").trim();
      const view = verifiedView(join(partial, ".git"));
      // A view opens on a partial clone only where git itself refuses lazy fetches (--no-lazy-fetch); an older git
      // (the CI floor is 2.41.0) runs the frozen-view road, which refuses the partial clone when the view opens.
      if (road === "the installed git" && lazyFetchSupported()) {
        expect(view.ok).toBe(true);
        if (!view.ok) return;
        expect(view.value.blobs(tree, ["big.txt"]).ok).toBe(false);
        expect(view.value.blobs(tree, ["big.txt"]).ok).toBe(false);
      } else {
        // The old-git road (forced, or an installed git without --no-lazy-fetch) refuses the partial clone before any
        // read, when the view opens.
        expect(view.ok).toBe(false);
      }
      expect(holds(missing)).toBe(false);
    });
  });
}
