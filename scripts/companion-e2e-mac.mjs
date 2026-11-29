/**
 * The entry for the UI journeys' seeded Mac (scripts/companion-e2e-mac.mts). Plain JavaScript on purpose: it checks the
 * world it runs in before anything else is loaded or written, tsx included (whose cache lives in the temp folder), and
 * only then loads tsx and the fixture.
 *
 * It refuses (exit 2, nothing written) unless:
 *   - --dir is an absolute path that doesn't exist in any form (a folder, a file, a symlink): it makes it itself;
 *   - its parent is a real folder (no symlink on the way) under the temp area, and is the world this process runs in:
 *     HOME and the temp folder (TMPDIR) are inside it, and HOME isn't the account's own;
 *   - the environment passes assertIsolated (scripts/isolated-env.mjs): HOME, XDG folders and PATH inside the world.
 * scripts/companion-e2e-macs.mjs starts it that way, in a world built by isolatedEnvironment.
 *
 * Usage (inside a world): node scripts/companion-e2e-mac.mjs --dir <world>/<new folder> --port <port> [--label <name>]
 *   with TOOLROLL_PHONE_PORT and TOOLROLL_RELAY_URL=off.
 */
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, sep } from "node:path";
import { assertIsolated } from "./isolated-env.mjs";

function refuse(why) {
  process.stderr.write(`refused: ${why}\n`);
  process.exit(2);
}
const arg = name => {
  const at = process.argv.indexOf(name);
  const value = at === -1 ? undefined : process.argv[at + 1];
  if (value === undefined || value.startsWith("--")) refuse(`usage: companion-e2e-mac.mjs --dir <new folder> --port <port> (missing ${name})`);
  return value;
};
const inside = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
const realOrNull = path => { try { return realpathSync(path); } catch { return null; } };

const dir = arg("--dir");
const port = Number(arg("--port"));
if (!Number.isInteger(port) || port < 0 || port > 65_535 || port === 4180) refuse(`--port ${port} isn't a port this fixture may use`);
if (!isAbsolute(dir)) refuse(`--dir ${dir} isn't an absolute path`);
// A destination that exists in any form is refused: this run makes its own.
try { lstatSync(dir); refuse(`${dir} already exists; the fixture only runs in a folder it makes`); } catch (error) {
  if (error?.code !== "ENOENT") refuse(`${dir} can't be checked (${error?.code})`);
}
const root = dirname(dir);
const rootStat = (() => { try { return lstatSync(root); } catch { return null; } })();
if (rootStat === null || !rootStat.isDirectory() || rootStat.isSymbolicLink() || realOrNull(root) !== root) refuse(`${root} isn't a real folder (no symlinks on the way)`);
const account = realOrNull(userInfo().homedir);
const temps = ["/tmp", "/var/folders"].map(realOrNull).filter(one => one !== null);
if (!temps.some(base => inside(root, base) && root !== base)) refuse(`${root} isn't under the temp area`);
if (account !== null && inside(root, account)) refuse(`${root} is inside the account's home`);
const home = realOrNull(process.env.HOME ?? "");
if (home === null || !inside(home, root) || home === account) refuse(`HOME (${process.env.HOME ?? "unset"}) isn't inside ${root}, the world this fixture runs in`);
// tsx keeps its cache in the temp folder: it must be the world's too.
const temp = realOrNull(tmpdir());
if (temp === null || !inside(temp, root)) refuse(`the temp folder (${tmpdir()}) isn't inside ${root}`);
try { assertIsolated(process.env, { root, homes: account === null ? [] : [account] }); } catch (error) { refuse(`the environment isn't an isolated world: ${error.message}`); }
// Made here, now, by this process (fails if anything appeared meanwhile).
try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { refuse(`${dir} couldn't be made fresh (${error?.code})`); }

globalThis.__toolrollE2EMacChecked = { dir };
const { register } = await import("tsx/esm/api");
register();
await import("./companion-e2e-mac.mts");
