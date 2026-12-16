import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { tempEnv } from "./temp-env.js";

const zsh = "/bin/zsh";
const sandbox = "/usr/bin/sandbox-exec";

test.skipIf(!existsSync(zsh) || !existsSync(sandbox))("a fenced zsh here-document is written in the run's own temp folder", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-temp-env-")));
  const fence = '(version 1)(allow default)(deny file-write* (subpath "/private/tmp"))';
  const run = (env: Record<string, string>) =>
    execFileSync(sandbox, ["-p", fence, zsh, "-fc", "cat <<E\nwritten\nE"], { env: { PATH: "/usr/bin:/bin", ...env }, encoding: "utf8", stdio: "pipe" });
  expect(() => run({ TMPDIR: dir })).toThrow();
  expect(run(tempEnv(dir))).toBe("written\n");
});
