import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, fchmodSync, fstatSync, linkSync, lstatSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { githubRepoOf, importEnv, pinnedGh } from "../github-import.js";
import type { Store } from "../store.js";
import { asyncBackend, destroyOwnFile, pathIn, readOwnFile, readSealedAsync, removeValueAsync, seal, secretBackend, secretFolder, serviceOf, unseal, withSecretLockAsync, writeOwnFile, writeSealedAsync } from "../tool-secret-store.js";
import { runHardenedMainGitAsync } from "./git-workspace.js";
import { permittedSecret } from "./secret-request.js";

export class DestinationIssue extends Error {}
export function checkValue(value: string) {
  if (!value || Buffer.byteLength(value) > 4000 || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value)) {
    throw new DestinationIssue("Enter one line of up to 4,000 bytes without control characters.");
  }
}

function keptItem(root: string, account: string) {
  const folder = secretFolder(root);
  return { folder, item: { service: serviceOf(folder), account }, path: pathIn(folder.dir, [account]) };
}
function projectItem(root: string, repo: string, name: string, kind = "chat") {
  if (!permittedSecret(name) || realpathSync(repo) !== repo) throw new Error();
  return keptItem(root, kind + "." + createHash("sha256").update(repo).digest("hex") + "." + name);
}

// A read-only hint for the card. The answer reads again under the item lock.
export const hasProjectSecret = async (root: string, repo: string, name: string) => isKept(projectItem(root, repo, name));
async function isKept({ item, path }: ReturnType<typeof keptItem>) {
  const backend = secretBackend();
  // Never decrypt a value to render a page or wait on a slow keychain prompt.
  return (backend ? await asyncBackend(backend, AbortSignal.timeout(500)).get(item) : readOwnFile(path)) !== null;
}

async function keep({ folder, item, path }: ReturnType<typeof keptItem>, check: () => void, supply?: string, replace?: boolean) {
  return withSecretLockAsync(folder, item.account, async () => {
    const backend = secretBackend();
    const sealed = backend ? null : readOwnFile(path);
    const previous = backend ? await readSealedAsync(asyncBackend(backend), folder, item) : sealed === null ? null : unseal(sealed, item, folder);
    if (supply === undefined) return previous;
    checkValue(supply);
    if (replace !== undefined && (previous !== null) !== replace) throw new DestinationIssue("The saved secret changed. Refresh the chat before saving.");
    check();
    if (backend) {
      const sink = asyncBackend(backend);
      // A multi-part item becomes visible only at the final head write.
      const guarded = { ...sink, set: (...args: Parameters<typeof sink.set>) => { check(); return sink.set(...args); } };
      if (await writeSealedAsync(guarded, folder, item, supply, { create: previous === null }) !== "ok") throw new Error();
    } else writeOwnFile(path, seal(supply, item, folder));
    return supply;
  });
}

export async function projectSecret(root: string, repo: string, name: string, check: () => void, supply?: string, replace = false) {
  return keep(projectItem(root, repo, name), check, supply, replace);
}

/** Where 1Password keeps this project's secret: ids only, never the value or a name. */
export async function projectReference(root: string, repo: string, name: string, check: () => void, supply?: string) {
  return keep(projectItem(root, repo, name, "chat-1password"), check, supply);
}

// A 1Password service account, for a computer nobody is sitting at. Only onepassword.ts reads it, for `op` alone.
const serviceAccount = "1password.service-account";
export const hasServiceAccount = async (root: string) => isKept(keptItem(root, serviceAccount));
export const serviceAccountToken = (root: string) => keep(keptItem(root, serviceAccount), () => {});
export async function saveServiceAccountToken(root: string, token: string) {
  if (!/^ops_[A-Za-z0-9+/_=-]{100,3900}$/.test(token)) throw new DestinationIssue("That isn’t a 1Password service account token. It starts with ops_.");
  await keep(keptItem(root, serviceAccount), () => {}, token);
}
export async function forgetServiceAccountToken(root: string) {
  const { folder, item, path } = keptItem(root, serviceAccount);
  await withSecretLockAsync(folder, item.account, async () => {
    const backend = secretBackend();
    if (backend) await removeValueAsync(asyncBackend(backend), item);
    else destroyOwnFile(path);
  });
}

export function githubTarget(store: Store, repo: string, file = pinnedGh()) {
  const slug = githubRepoOf(store.projectRemote(repo));
  if (!slug || !/^[a-z0-9][a-z0-9_-]*\/[a-z0-9_.-]+$/i.test(slug) || /^\.+$/.test(slug.split("/")[1]!)) return null;
  try { accessSync(file, constants.X_OK); return slug; } catch { return null; }
}

export async function sendGithub(store: Store, repo: string, shown: string, name: string, value: string, check: () => void, file = pinnedGh()) {
  checkValue(value);
  if (!permittedSecret(name) || githubTarget(store, repo, file) !== shown) throw new DestinationIssue("The GitHub repository changed. Refresh the chat.");
  check();
  const ok = await new Promise<boolean>(resolve => {
    const child = spawn(file, ["secret", "set", name, "--repo", shown], {
      cwd: "/", env: importEnv(), stdio: ["pipe", "ignore", "ignore"], timeout: 20_000,
    });
    child.on("error", () => resolve(false));
    child.on("close", code => resolve(code === 0));
    child.stdin.on("error", () => resolve(false));
    child.stdin.end(value);
  });
  if (!ok) throw new DestinationIssue("GitHub didn’t confirm the save. Check the repository and your GitHub sign-in.");
}

const unsafe = () => new DestinationIssue("Check that .env is a regular, unlinked file and Git ignores it. Then refresh the chat.");
function snapshot(repo: string, name: string) {
  if (!permittedSecret(name) || realpathSync(repo) !== repo) throw unsafe();
  const path = join(repo, ".env");
  const info = lstatSync(path, { throwIfNoEntry: false });
  let text = "";
  if (info) {
    if (!info.isFile() || info.nlink !== 1 || info.size > 256 * 1024 || info.uid !== process.getuid?.()) throw unsafe();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const got = fstatSync(fd);
      if (!got.isFile() || got.dev !== info.dev || got.ino !== info.ino) throw unsafe();
      const data = Buffer.alloc(info.size + 1);
      if (readSync(fd, data) !== info.size || fstatSync(fd).ctimeMs !== info.ctimeMs) throw unsafe();
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data.subarray(0, info.size));
    } finally { closeSync(fd); }
  }
  const lines = text.split(/(?<=\n)/);
  const indexes = lines.flatMap((line, index) => new RegExp("^[ \\t]*(?:export[ \\t]+)?" + name + "[ \\t]*=").test(line) ? [index] : []);
  if (indexes.length > 1 || Object.hasOwn(parseEnv(text), name) !== (indexes.length === 1)) throw unsafe();
  return { path, info, text, lines, at: indexes[0] };
}

export function envReplacement(repo: string, name: string) {
  try { return snapshot(repo, name).at !== undefined; } catch { return null; }
}

/** Whether Git ignores .env right now. A check that can't run counts as no. */
export async function envIgnored(repo: string) {
  try { await runHardenedMainGitAsync(["check-ignore", "-q", "--", ".env"], repo); return true; }
  catch { return false; }
}

export async function savedEnv(repo: string, name: string) {
  if (!(await envIgnored(repo))) throw unsafe();
  return parseEnv(snapshot(repo, name).text)[name];
}

// The chat already receives the value in its environment. Only the main project needs a persistent file.
export async function writeProjectEnv(repo: string, name: string, value: string, replace: boolean, check: () => void) {
  checkValue(value);
  const before = snapshot(repo, name);
  if ((before.at !== undefined) !== replace) throw new DestinationIssue("The entry in .env changed. Refresh the chat before saving.");
  const quote = ["'", '"', String.fromCharCode(96)].find(q => !value.includes(q));
  if (!quote) throw new DestinationIssue("This value can’t be quoted safely in .env. Choose another destination.");
  const line = name + "=" + quote + value + quote;
  const newline = before.text.includes("\r\n") ? "\r\n" : "\n";
  if (before.at !== undefined) {
    const old = before.lines[before.at]!;
    if (!Object.hasOwn(parseEnv(old), name) || /^[ \t]*(?:export\s+)?\w+\s*=\s*(['"])[^'"]*(?:\r?\n)?$/.test(old)) throw unsafe();
    before.lines[before.at] = line + (old.match(/\r?\n$/)?.[0] ?? "");
  } else before.lines.push((before.text && !before.text.endsWith("\n") ? newline : "") + line + newline);
  const next = before.lines.join("");
  const parsed = parseEnv(next);
  if (parsed[name] !== value || Object.entries(parseEnv(before.text)).some(([key, prior]) => key !== name && parsed[key] !== prior)) throw unsafe();
  const gitState = () => [".gitignore", ".git/index", ".git/info/exclude"].map(relative => {
    const info = lstatSync(join(repo, relative), { throwIfNoEntry: false });
    if (info && !info.isFile()) throw unsafe();
    return info ? [info.dev, info.ino, info.size, info.ctimeMs].join("/") : "";
  }).join(",");
  const original = gitState();
  if (!(await envIgnored(repo))) throw unsafe();
  const tmp = join(repo, ".env." + randomBytes(16).toString("hex"));
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  const staged = fstatSync(fd);
  try {
    const verify = () => {
      const current = snapshot(repo, name);
      const file = lstatSync(tmp);
      if (gitState() !== original || current.text !== before.text || current.info?.ino !== before.info?.ino || current.info?.dev !== before.info?.dev ||
        current.info?.ctimeMs !== before.info?.ctimeMs || file.ino !== staged.ino || file.dev !== staged.dev || file.nlink !== 1) throw unsafe();
    };
    check();
    verify();
    writeFileSync(fd, next);
    fchmodSync(fd, before.info ? before.info.mode & 0o777 : 0o600);
    verify();
    if (before.info) renameSync(tmp, before.path);
    else linkSync(tmp, before.path);
  } finally {
    closeSync(fd);
    const left = lstatSync(tmp, { throwIfNoEntry: false });
    if (left?.ino === staged.ino && left.dev === staged.dev) unlinkSync(tmp);
  }
}
