import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { addShellPath, withShellFolders } from "./shell-path.js";

const dirs: string[] = [];
afterEach(() => { for (const one of dirs.splice(0)) rmSync(one, { recursive: true, force: true }); });

describe("the person's program folders", () => {
  test("only what's missing is added, after the worker's own, and never a project's or a relative folder", () => {
    expect(withShellFolders("/usr/bin:/bin", "/opt/pg/bin:/usr/bin:.:bin:/gone:/w/node_modules/.bin:/opt/go/bin", path => path !== "/gone")).toBe("/usr/bin:/bin:/opt/pg/bin:/opt/go/bin");
  });

  test.skipIf(process.platform === "win32")("read from the login shell, whatever its profile prints; another kind of shell is never run", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-shell-path-")));
    dirs.push(dir);
    mkdirSync(join(dir, "pg"));
    const shell = join(dir, "bash");
    writeFileSync(shell, `#!/bin/sh\necho "Welcome back"\nPATH="${dir}/pg:$PATH"\neval "$2"\necho bye\n`);
    chmodSync(shell, 0o755);
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", SHELL: shell };
    await addShellPath(env, process.platform, []);
    expect(env["PATH"]).toBe(`/usr/bin:/bin:${dir}/pg`);
    const other: NodeJS.ProcessEnv = { PATH: "/usr/bin", SHELL: join(dir, "fish") };
    await addShellPath(other, process.platform, []);
    expect(other["PATH"]).toBe("/usr/bin");
    // A throwaway test world keeps exactly its own PATH: the login shell isn't asked, no Homebrew folder is added (#654).
    const world: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", SHELL: shell, TOOLROLL_PATH_AS_GIVEN: "1" };
    await addShellPath(world, process.platform);
    expect(world["PATH"]).toBe("/usr/bin:/bin");
  });
});
