/** Installer evidence comes from the host. Display instructions never authorize execution. */
import { accessSync, constants, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { z } from "zod";
import baseline from "./model-requirements.json" with { type: "json" };

export const cliTools = ["claude", "codex", "gemini", "agy", "opencode", "pi"] as const;
export type CliTool = typeof cliTools[number];
export const packages: Record<CliTool, readonly string[]> = {
  claude: ["@anthropic-ai/claude-code"], codex: ["@openai/codex"], gemini: ["@google/gemini-cli"],
  agy: [], opencode: ["opencode-ai", "@opencode/cli"], pi: ["@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"],
};
const brewNames: Record<CliTool, readonly string[]> = {
  claude: ["claude-code"], codex: ["codex"], gemini: ["gemini-cli"], agy: ["antigravity"],
  opencode: ["opencode"], pi: ["pi-coding-agent"],
};

const stable = /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/;
export const stableVersion = (value: unknown): value is string => typeof value === "string" && stable.test(value);
export function compareVersions(a: string, b: string): number {
  if (!stableVersion(a) || !stableVersion(b)) throw Error("Unverified version");
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!;
}

const rule = z.strictObject({
  tool: z.enum(cliTools), id: z.string().regex(/^[a-zA-Z0-9_./-]{1,160}$/), name: z.string().min(1).max(100),
  listedFrom: z.string().regex(stable).nullable(), runsFrom: z.string().regex(stable).nullable(),
});
type Rule = z.infer<typeof rule>;
export function loadModelRequirements(input: unknown): Rule[] {
  const { models } = z.strictObject({ schema: z.literal(1), models: z.array(rule).max(1000) }).parse(input);
  if (new Set(models.map(m => m.tool + ":" + m.id)).size !== models.length) throw Error("Duplicate model requirement");
  return models;
}
// Only the release's own bundled data can set a floor. No remote metadata or commands.
const requirements = loadModelRequirements(baseline);
export function modelRequirements(tool: CliTool, id: string, installed: string | null, latest: string | null,
  discovered: boolean, rules: readonly Rule[] = requirements) {
  const entry = rules.find(r => r.tool === tool && r.id === id);
  if (!entry) return { blocked: false, state: discovered ? "reported" : "unknown", hint: null };
  if (!stableVersion(installed)) return { blocked: false, state: "check-cli", hint: "Check the installed CLI version." };
  const { runsFrom, listedFrom, name } = entry;
  if (runsFrom && compareVersions(installed, runsFrom) < 0) {
    const state = !stableVersion(latest) ? "check-channel" : compareVersions(latest, runsFrom) < 0 ? "channel-behind" : "update-required";
    return { blocked: true, state, hint: `${name} needs CLI ${runsFrom} or newer.${state === "channel-behind" ? " Your install channel does not offer it yet." : ""}` };
  }
  if (!discovered && listedFrom && compareVersions(installed, listedFrom) < 0) {
    return { blocked: false, state: "listing-advisory", hint: `CLI ${listedFrom} adds ${name} to the model list.` };
  }
  return { blocked: false, state: discovered ? "reported" : "check-access", hint: null };
}

export const hasModelRequirements = (tool: CliTool) => requirements.some(r => r.tool === tool);
export function runtimeModelHints(tool: CliTool, installed: string | null, latest: string | null, reported: readonly string[]): string[] {
  return requirements.filter(m => m.tool === tool).flatMap(m => {
    const { hint } = modelRequirements(tool, m.id, installed, latest, reported.includes(m.id));
    return hint ? [hint] : [];
  });
}

export type InstallMethod = "claude-native" | "codex-native" | "cask" | "formula" | "npm" | "volta" | "mise" | "nix" | "bundled" | "unknown";
export type CliInstall = {
  tool: CliTool; method: InstallMethod; launcher: string; real: string; writable: boolean;
  command: string[] | null; instructions: string; feed: string | null; pkg: string | null;
};
function claudeFeed(home: string): string | null {
  let channel = "latest";
  const file = join(home, ".claude", "settings.json");
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile() || stat.size > 512_000) return null;
      channel = JSON.parse(readFileSync(file, "utf8")).autoUpdatesChannel ?? channel;
    }
    if (channel !== "latest" && channel !== "stable") return null;
    return "https://downloads.claude.ai/claude-code-releases/" + channel;
  } catch { return null; }
}

export function classifyCliInstall(tool: CliTool, launcher: string, version: string | null, home = homedir(), codexUpdate = false): CliInstall {
  let real = "", writable = false;
  const result = (method: InstallMethod, instructions: string, command: string[] | null = null, feed: string | null = null, pkg: string | null = null): CliInstall =>
    ({ tool, launcher, real, method, writable, feed, pkg, command: writable ? command : null,
      instructions: command && !writable ? "Ask the installation owner to run " + command.join(" ") + "." : instructions });
  const unknown = () => result("unknown", tool === "agy"
    ? "Check the Antigravity installer for CLI updates." : "Check which installer owns this command before updating it.");
  if (!isAbsolute(launcher) || normalize(launcher) !== launcher || basename(launcher) !== tool) return unknown();
  try {
    real = realpathSync(launcher);
    accessSync(real, constants.X_OK);
    if (!statSync(real).isFile()) return unknown();
    try {
      for (const dir of [dirname(real), dirname(launcher)]) {
        accessSync(dir, constants.W_OK);
        if (!(statSync(dir).mode & 0o222)) throw Error("Read only");
      }
      writable = true;
    } catch { /* Still identify manager-owned and read-only installations. */ }
  } catch { return unknown(); }
  const paths = [launcher, real];
  if (real.startsWith("/nix/store/") || paths.some(p => p.includes("/.nix-profile/"))) return result("nix", "Update the package in your Nix configuration and rebuild the profile.");
  if (paths.some(p => p.includes("/.volta/"))) return result("volta", packages[tool][0] ? `Run volta install ${packages[tool][0]}@latest and check project pins.` : "Update the pinned package with Volta.");
  if (paths.some(p => /\/mise\/(shims|installs)\//.test(p))) return result("mise", `Check mise current and update the pin for ${tool} in mise.toml.`);
  const brew = /\/(Caskroom|Cellar)\/([^/]+)\//.exec(real);
  if (brew) {
    const name = brew[2]!;
    if (!brewNames[tool].includes(name)) return unknown();
    const method = brew[1] === "Caskroom" ? "cask" : "formula";
    const command = ["brew", "upgrade", "--" + method, name];
    return result(method, "Run " + command.join(" ") + ".", command, `https://formulae.brew.sh/api/${method}/${name}.json`);
  }
  if (real.includes(".app/Contents/")) return result("bundled", "Update the app that provides this command.");
  for (const pkg of packages[tool]) {
    const root = join(dirname(dirname(launcher)), "lib/node_modules", pkg);
    if (basename(dirname(launcher)) === "bin" && real.startsWith(root + "/")) {
      const command = ["npm", "install", "-g", pkg + "@latest"];
      return result("npm", "Run " + command.join(" ") + ".", command, `https://registry.npmjs.org/${pkg}/latest`, pkg);
    }
  }
  if (tool === "claude" && stableVersion(version) && basename(launcher) === tool && dirname(launcher) === join(home, ".local/bin") &&
      real === join(home, ".local/share/claude/versions", version)) {
    return result("claude-native", "Run claude update in a terminal.", ["claude", "update"], claudeFeed(home));
  }
  if (tool === "codex" && real.startsWith(join(home, ".codex/packages/standalone") + "/") && basename(real) === "codex") {
    return result("codex-native", codexUpdate ? "Run codex update in a terminal." : "Update Codex with its standalone installer.",
      codexUpdate ? ["codex", "update"] : null, "https://releases.openai.com/codex/channels/latest");
  }
  return unknown();
}

export function maintenanceEnv(path: string, home: string): NodeJS.ProcessEnv {
  return { PATH: path, HOME: home, LANG: "C", CI: "1", npm_config_userconfig: "/dev/null", npm_config_ignore_scripts: "true" };
}

/** Snapshot every ancestor on both sides of the launcher link. A chain through another
 * link, an untrusted directory, a hard link or an unavailable stat cannot qualify. */
export function installIdentity(install: CliInstall): string | null {
  const uid = process.getuid?.();
  if (!uid || !install.real || !install.writable) return null;
  const stamps: string[] = [];
  try {
    if (realpathSync(install.launcher) !== install.real) return null;
    for (const file of new Set([install.launcher, install.real])) {
      const s = lstatSync(file, { bigint: true });
      if (s.uid !== BigInt(uid) || s.nlink !== 1n) return null;
      if (s.isSymbolicLink()) {
        const target = readlinkSync(file);
        if (file !== install.launcher || normalize(target) !== target || resolve(dirname(file), target) !== install.real) return null;
      } else if (!s.isFile() || !(s.mode & 0o100n) || (s.mode & 0o6022n)) return null;
      stamps.push([file, s.dev, s.ino, s.ctimeNs, s.size].join(":"));
      for (let path = dirname(file); ; path = dirname(path)) {
        const parent = lstatSync(path, { bigint: true });
        if (!parent.isDirectory() || (parent.uid !== 0n && parent.uid !== BigInt(uid)) || (parent.mode & 0o022n)) return null;
        stamps.push([path, parent.dev, parent.ino, parent.ctimeNs].join(":"));
        if (path === dirname(path)) break;
      }
    }
  } catch { return null; }
  return JSON.stringify(stamps);
}

const DAY = 86_400_000;
export function updateWindowReady(nowMs: number, firstSeenMs: number, lastFailureMs: number | null): boolean {
  return Number.isSafeInteger(nowMs) && Number.isSafeInteger(firstSeenMs) && firstSeenMs >= 0 && nowMs - firstSeenMs >= DAY &&
    (lastFailureMs === null || (Number.isSafeInteger(lastFailureMs) && lastFailureMs >= 0 && nowMs - lastFailureMs >= DAY));
}

/** Admission only. No automatic writer is enabled without a trusted guard and a current authorization. */
export function isAutoUpdateSafe(install: CliInstall, policy: {
  approved: boolean; policyCurrent: boolean; exactTarget: boolean; managedRoot: boolean;
  guardReady: boolean; pinned: boolean; verifiedIdentity: string | null;
  installed: string; target: string; firstSeenMs: number; lastFailureMs: number | null; nowMs: number;
}): boolean {
  if (!install.command || install.command.length !== 2 || install.command[0] !== install.tool || install.command[1] !== "update") return false;
  return ((install.method === "claude-native" && install.tool === "claude") || (install.method === "codex-native" && install.tool === "codex")) &&
    policy.approved === true && policy.guardReady === true && policy.pinned === false && policy.policyCurrent === true &&
    policy.exactTarget === true && policy.managedRoot === true &&
    stableVersion(policy.installed) && stableVersion(policy.target) && compareVersions(policy.target, policy.installed) > 0 &&
    policy.target.split(".")[0] === policy.installed.split(".")[0] &&
    updateWindowReady(policy.nowMs, policy.firstSeenMs, policy.lastFailureMs) &&
    !!policy.verifiedIdentity && installIdentity(install) === policy.verifiedIdentity;
}
