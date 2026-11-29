/**
 * Every user-facing "rerun / run it again / try again / restart" outside the release tool's own stops (those are
 * release-stops.ts), in the files that supervise, deploy and recover Toolroll — each with what happens next
 * (self-healing plan: "a typed stop-reason inventory with its recovery policy; text guard supplementary").
 *
 * - `release-waits`: run under `toolroll release`, the release takes it again by itself (an allowed stop, or a deploy
 *   step it settles itself); the words are for a deployment a person ran by hand.
 * - `person`: a security refusal, a process exit or an outcome that can't be proven, or a budget that ran out on
 *   purpose. Asking a person is the safe answer: Toolroll can't make it true by waiting.
 * - `deferred`: Toolroll could take it again by itself and doesn't yet; named here so it isn't forgotten.
 *
 * src/heal-stops.test.ts reads these files: a new manual-step phrase that isn't listed fails it, and so does an entry
 * whose words are gone. A text scan can't prove safety; it keeps the list honest.
 */

export type HealPolicy = "release-waits" | "person" | "deferred";
export type HealStop = { file: string; words: string; policy: HealPolicy; why: string };

/** The files whose words this inventory covers. */
export const HEAL_STOP_FILES: readonly string[] = [
  "scripts/deploy-phases.mjs", "scripts/deploy-browser.mjs", "scripts/deploy-stop.mjs", "scripts/deploy-candidate.mjs", "scripts/deploy-check.mjs",
  "scripts/deploy-recovery.mjs", "scripts/console-probe.mjs", "src/console-instance.ts", "src/desktop-update.ts", "src/desktop-update-recovery.ts",
  "src/up-processes.ts", "src/builder-restart.ts", "src/laptop-background.ts", "src/release-adapters.ts", "src/deploy-rescue.ts", "src/release-gate.ts",
  "src/release-next.ts", "src/release-resume.ts", "src/builder-notice.ts", "src/release-quiet.ts",
];

/** A sentence telling someone to do it again. */
export const MANUAL_STEP = /(then rerun|, rerun|Rerun |\brerun\.|run the deployment again|run it again|[Tt]ry again|[Rr]etry safely|Retry from Update status|run `toolroll up` again|\$\{restart\}|[Rr]un the release again|then run .{0,60}? again|and rerun|restart it)/g;

export const HEAL_STOPS: readonly HealStop[] = [
  { file: "scripts/deploy-phases.mjs", words: "then run the deployment again (\\`toolroll release\\` waits", policy: "release-waits",
    why: "builds, claims, open coding sessions or terminals still running: the release's quiet step waits for builds and its deploy-busy stop runs again by itself; conversations and stops are waited for here (SETTLING_WORK)" },
  { file: "scripts/deploy-phases.mjs", words: "Rerun --phase prepare with --stage", policy: "release-waits",
    why: "killed while preparing, before anything was paused: the release's deploy recovery finds nothing to undo and goes on" },
  { file: "scripts/deploy-phases.mjs", words: "before anything recorded whether it came up", policy: "deferred",
    why: "killed while the new service started: the release's recovery proves it and finishes forward or puts the old one back, but the release stops for a person first (its deploy stop)" },
  { file: "scripts/deploy-phases.mjs", words: "Run the release again to finish the deployment", policy: "deferred",
    why: "the new service came up while recovery waited: finishing forward is proven by the release's recovery, but the release stops for a person first" },
  { file: "scripts/deploy-phases.mjs", words: "If it is running, run the release again", policy: "person",
    why: "the new service is still loaded or has processes: whether it runs isn't proven, so nothing is put back" },
  { file: "scripts/deploy-phases.mjs", words: "but it is not proved stopped", policy: "person", why: "a process exit that isn't proven never authorizes the next step" },
  { file: "scripts/deploy-phases.mjs", words: "launchctl bootout returned an error", policy: "person", why: "it isn't known whether the new service stopped" },
  { file: "scripts/deploy-phases.mjs", words: "but recovery could not record that", policy: "person", why: "the journal couldn't be written: the next step must not run on an unrecorded state" },
  { file: "scripts/deploy-stop.mjs", words: "Service exit is not proved", policy: "person",
    why: "historical PIDs and command lines never authorize signals (Codex: preserve the refusal without an ownership proof)" },
  { file: "src/console-instance.ts", words: "${restart}", policy: "person",
    why: "typed by ATTACH_REFUSAL_POLICY: only damaged, untrusted, identity and build refusals say it; a busy console is asked again instead" },
  { file: "src/console-instance.ts", words: "const restart = \"stop it and run `toolroll up` again\"", policy: "person", why: "the words the person refusals above share" },
  { file: "src/desktop-update-recovery.ts", words: "Retry from Update status", policy: "person",
    why: "macOS refused to register the recovery job: Toolroll can't grant itself that, and nothing was bypassed" },
  { file: "src/desktop-update-recovery.ts", words: "then retry safely", policy: "person",
    why: "three automatic repairs failed: the budget ran out on purpose; the app and data are kept" },
  { file: "src/release-adapters.ts", words: "Remove it from the project's Git config, then rerun", policy: "person",
    why: "a security refusal: Toolroll won't run Git under a configuration that could redirect it" },
  { file: "src/release-adapters.ts", words: "let it finish, then rerun", policy: "deferred",
    why: "a deployment process that is still running clears with time, but recovery reports it as the release's deploy-recovery stop (a person's)" },
  { file: "src/deploy-rescue.ts", words: "Stop them through the service owner, then rerun recovery", policy: "person", why: "the old service's exit isn't proven" },
  { file: "src/deploy-rescue.ts", words: "Fix what it names, then run", policy: "person", why: "recovery failed with a named cause Toolroll can't fix by itself" },
];

/** A source line without its trailing `// comment` (a URL's `://` is not one). */
export function codeOf(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return null;
  return line.replace(/(^|[^:])\/\/ .*$/, "$1").trimEnd();
}
