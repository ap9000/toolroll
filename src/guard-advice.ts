/**
 * Why Toolroll can't protect its files on this computer, and what fixes it, for a first start (easy-start.ts) and
 * `toolroll doctor`. A denial never names a cause: a setting this machine shows may be its host's, while a container's
 * own profile is what denies. So settings are listed as what may be denying it. Everything shown is escaped.
 */
import { existsSync, readFileSync } from "node:fs";
import { shownText } from "./shown-text.js";
import { guardCheck, ownFilesRepair } from "./toolroll-guard.js";
import { trustRepairLines } from "./trust-repair.js";

export type GuardAdvice = { problem: string | null; kind?: "trust" | "denied"; lines: string[] };
/** What is read of the computer (a test's stand-in). */
type Look = { read?: (file: string) => string; exists?: (file: string) => boolean };

/** The settings that can deny an ordinary user a namespace, as this machine shows them, each with who changes what. */
const SETTINGS: readonly { file: string; off: string; words: string; fix: string }[] = [
  { file: "/proc/sys/kernel/apparmor_restrict_unprivileged_userns", off: "1", words: "kernel.apparmor_restrict_unprivileged_userns = 1",
    fix: "an administrator can give bubblewrap an AppArmor profile that allows it (a profile for /usr/bin/bwrap with `userns,`), rather than lifting the restriction for every program" },
  { file: "/proc/sys/kernel/unprivileged_userns_clone", off: "0", words: "kernel.unprivileged_userns_clone = 0",
    fix: "an administrator can turn it on: `sudo sysctl -w kernel.unprivileged_userns_clone=1`, kept in a file under /etc/sysctl.d/" },
  { file: "/proc/sys/user/max_user_namespaces", off: "0", words: "user.max_user_namespaces = 0",
    fix: "an administrator can allow them: `sudo sysctl -w user.max_user_namespaces=15000`, kept in a file under /etc/sysctl.d/" },
];

/** What to do where bubblewrap is installed and can't start. `said` is its own words. */
export function deniedLines(said: string, look: Look = {}): string[] {
  const read = (file: string) => { try { return (look.read ?? (one => readFileSync(one, "utf8")))(file).trim(); } catch { return ""; } };
  const exists = look.exists ?? existsSync, words = shownText(said.trim()).slice(0, 300);
  return [
    ...(words === "" ? [] : [`(bubblewrap said: ${words})`]),
    ...SETTINGS.filter(one => read(one.file) === one.off).map(one => `This machine shows ${one.words}, which may be what denies it; if so, ${one.fix}.`),
    ...(exists("/.dockerenv") || exists("/run/.containerenv") || /^Seccomp:\s*2$/m.test(read("/proc/self/status"))
      ? ["In a container (Docker, a devcontainer, Codespaces) its seccomp or AppArmor profile usually denies it: an administrator can allow user namespaces with a profile for this container. Starting it with `--security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined` also works, but weakens the container's own protection."] : []),
  ];
}

/** This computer now. `problem` is null where the guard works. */
export function guardAdvice(): GuardAdvice {
  const repair = ownFilesRepair();
  if (repair !== null) return { problem: "Toolroll's own files can't be trusted, because others can change them", kind: "trust", lines: trustRepairLines(repair) };
  const check = guardCheck();
  if (check.ok) return { problem: null, lines: [] };
  if (process.platform !== "linux") return { problem: "Toolroll can't protect its files here (is it already running inside a sandbox?)", kind: "denied", lines: [] };
  return { problem: "this system denied what bubblewrap needs to protect Toolroll's files (a user namespace)", kind: "denied", lines: deniedLines(check.said) };
}
