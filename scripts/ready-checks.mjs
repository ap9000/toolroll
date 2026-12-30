/**
 * Which pull-request checks `npm run ready` stands for (scripts/ready.mjs), read from .github/workflows.
 *
 * Every job a pull request starts is either named in ADVISORY, or it belongs to a check main requires, and then each
 * command it runs must be known below. mappingProblems() names anything that isn't, and src/ready.test.ts fails on it:
 * a check added to CI can't be forgotten here.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

/**
 * The checks main's protection requires. GitHub holds that list; `ready` compares the two when `gh` can read it.
 * `gap` says what a pass here still leaves open. `none`: nothing here stands for the check.
 */
export const REQUIRED = {
  "node 24 · ubuntu-latest": { gap: "The tests ran on a Mac. A fault only Linux shows can still fail." },
  "node 24 · macos-latest": {},
  "node 26 · SQLite": { gap: "It ran on a Mac, not on Linux." },
  "git 2.41 · debian trixie": { gap: "The Git tests ran with this Mac's Git, not with 2.41." },
  "git 2.47 · debian trixie": { gap: "The Git tests ran with this Mac's Git, not with 2.47." },
  "linux fence · sandbox-runtime": { gap: "The attack tests ran against the Mac's sandbox, not Linux's." },
  "linux native containment · delegated cgroup v2": { none: "It needs Linux control groups." },
  "Windows Job Object containment": { none: "It needs Windows." },
  "journeys · core (scripted)": { gap: "It ran on a Mac, not on Linux." },
  "journeys · flows (scripted)": { gap: "It ran on a Mac, not on Linux." },
  "journeys · roadmap (scripted)": { gap: "It ran on a Mac, not on Linux." },
  "journeys · app (scripted)": { gap: "It ran on a Mac, not on Linux." },
  "gate changes": {},
  "guard checks": {},
  "upgrade path": { gap: "It ran on a Mac, not on Linux." },
  "swift tests": {},
  "node 22 · ubuntu-latest": { nightly: true },
  "node 22 · macos-latest": { nightly: true },
};

/** Jobs a pull request can start that main doesn't require, by workflow file: every job in it, or the ones named. */
const ADVISORY = {
  "install-smoke.yml": true, "mac-bridge.yml": true, "mac-computer-use.yml": true, "mac-screenshots.yml": true, "relay.yml": true, "rust.yml": true,
  "tui-bundle.yml": true, "windows-containment-repeat.yml": true, "wire-budgets.yml": true,
  "ios.yml": ["app-build"],
};

/** ci.yml's required job only waits for this one in another workflow (scripts/ci-native-wait.mjs). */
const WAITS = {
  "ci.yml#linux-native-containment": "native-lanes.yml#linux-native-containment",
  "ci.yml#linux-fence": "native-lanes.yml#linux-fence",
  "ci.yml#native-windows": "native-lanes.yml#native-windows",
};

/**
 * What a job's command is called here. The parts themselves are in ready.mjs. Null: no part runs it.
 * A step counts as known by one command in it, so a second command added inside a known step isn't noticed.
 */
const COMMANDS = [
  [/node_modules\/\.bin\/tsc --noEmit -p \$\{\{ matrix\.project \}\}/, ["types"]],
  [/scripts\/licence-check\.mjs/, ["licences"]],
  [/engine-build\.mjs --(?:bundle|verify)-host/, ["build"]],
  [/swift package --package-path mac --force-resolved-versions/, ["mac-lock"]],
  [/npm run typecheck\b/, ["types"]],
  [/npm run check:clean\b/, ["clean"]],
  [/npm run build(?::dist)?\b/, ["build"]],
  [/scripts\/dist-ready\.mjs/, ["build"]],
  [/npx vitest run src\/sqlite-compat\.test\.ts/, ["node26"]],
  [/npm run test:(?:all|git|attacks)\b/, ["suite"]],
  [/ci-shards\.mjs|ci-no-skips\.mjs/, ["suite"]],
  [/\.trusted-base\/scripts\/guard-checks\.mjs/, ["guards"]],
  [/\.trusted-base\/scripts\/gate-changes\.mjs/, ["gates"]],
  [/containment-(?:native|windows)\.test\.ts/, null],
  [/^swift test\s*$/, ["swift"]],
  [/build-ci\.sh debug/, ["ios-debug"]],
  [/build-ci\.sh device/, ["ios-device"]],
  [/scripts\/upgrade-path\.mjs/, ["upgrade"]],
  [/run --config test\/e2e\/vitest\.config\.ts/, ["contracts"]],
  [/scripts\/decide-deck-e2e\.mjs/, ["deck"]],
  [/scripts\/e2e-parallel\.mjs/, job => [`journeys-${job.lane ?? "app"}`]],
];

/** Steps that only get a runner ready, decide what is skipped, or join results. Each is matched from its first words. */
const SETUP = [
  /^test "\$TYPES" = success/,
  /^node --input-type=module <<'JS'\n(?:import \{ appendFileSync \} from "node:fs";\n)?import \{ (?:headOf|readGit) \} from "\.\/\.trusted-base\/scripts\/deploy-git\.mjs";/,
  /^cp -R --update=none (?:\.trusted-base|ancestor)\/\.git\/objects\/\. candidate\/\.git\/objects\/$/,
  /^(?:git config --global --add safe\.directory "\$GITHUB_WORKSPACE"\n)?test "\$\(git rev-parse HEAD\)" = "\$TESTED_SHA"/,
  /^echo "(?:Reused from proven base commit|Nothing in this change)/,
  /^(?:# .*\n)*(?:if \[ "\$\{\{ inputs\.macos_lane[^]*?\nfi\n)?harness=\.trusted-base\/scripts/,
  /^if \[ "\$ENGINE_CACHE_HIT" = "true" \]/,
  /^(?:"\$RUNNER_TEMP\/candidate" run -- )?npm ci\b/, /^"\$RUNNER_TEMP\/candidate" canary$/,
  /^node - <<'EOF'\nconst fs/, /^pkgs="bubblewrap/, /^sudo sysctl -w kernel\.apparmor/, /^chmod 0755 dist/, /^toolchain="/, /^version="\$\(xcodebuild/,
  /^bash mac\/scripts\/seed-ghostty\.sh/, /^sed -i 's#https:\/\/mirrors/, /^\.trusted-base\/scripts\/ci-git\.sh/, /^runuser -u node -- git --version/,
  /^(?:for attempt in 1 2 3; do\n\s*timeout 140 npx -y playwright)/, /^# Resolve the pinned CLI/,
  /^(?:classifier|reuser|waiter|script)=\.trusted-base/, /^# An older base may not have this command/, /^node \.trusted-base\/scripts\/ci-reuse\.mjs/, /^if \[ "\$BASE_REF" != main \]/,
  /^test "\$SHARDS" = success/, /^for pair in "1:\$S1"/, /^if \[ "\$CORE" != success \]/,
];
/** Workflows a job may hand over to, that check nothing. */
const REUSED = ["./.github/workflows/mac-priority.yml"];

/** Every job a pull request can start, with the commands it runs. */
export function pullRequestJobs(root) {
  const folder = join(root, ".github/workflows"), jobs = [];
  for (const file of readdirSync(folder).filter(name => /\.ya?ml$/.test(name)).sort()) {
    const workflow = parse(readFileSync(join(folder, file), "utf8"));
    const on = workflow.on, names = typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});
    if (!names.includes("pull_request") && !names.includes("pull_request_target")) continue;
    for (const [id, job] of Object.entries(workflow.jobs)) {
      const name = String(job.name ?? id).replace("${{ matrix.node }}", String(job.strategy?.matrix?.node?.[0]));
      jobs.push({
        key: `${file}#${id}`, file, id, name, paths: on.pull_request?.paths ?? null, uses: job.uses, lane: job.env?.LANE, nightly: String(job.if ?? "").includes("github.event_name != 'pull_request'"),
        needs: [job.needs ?? []].flat().map(one => `${file}#${one}`),
        steps: (job.steps ?? []).filter(step => step.run !== undefined).map(step => ({ name: step.name ?? step.run.split("\n")[0], run: step.run, when: String(step.if ?? ""), env: step.env ?? {} })),
      });
    }
  }
  return jobs;
}

/** `job` and everything it waits for. */
function reached(jobs, job) {
  const byKey = new Map(jobs.map(one => [one.key, one])), found = new Map(), todo = [job.key];
  while (todo.length > 0) {
    const key = todo.pop(), one = byKey.get(key);
    if (one === undefined || found.has(key)) continue;
    found.set(key, one);
    todo.push(...one.needs, ...WAITS[key] ? [WAITS[key]] : []);
  }
  return [...found.values()];
}

/** The parts behind one step: a list, null when nothing here runs it, or undefined when nobody has said. */
function partsOf(job, step) {
  // The journey jobs share their steps, and LANE picks between two of them.
  const lane = /^\$\{\{ env\.LANE ([!=])= 'core' \}\}$/.exec(step.when);
  if (lane && (lane[1] === "=") !== (job.lane === "core")) return [];
  const known = COMMANDS.filter(([command]) => command.test(step.run));
  if (known.length === 0) return SETUP.some(setup => setup.test(step.run)) ? [] : undefined;
  if (known.some(([, parts]) => parts === null)) return null;
  return known.flatMap(([, parts]) => typeof parts === "function" ? parts(job) : parts);
}

/** Each required check with the parts that stand for it. */
export function requiredChecks(jobs) {
  return Object.entries(REQUIRED).map(([check, { gap, none, nightly = false }]) => {
    const job = jobs.find(one => one.name === check);
    const parts = job === undefined || nightly ? [] : [...new Set(reached(jobs, job).flatMap(one => one.steps.flatMap(step => partsOf(one, step) ?? [])))];
    return { check, parts: none === undefined ? parts : [], gap, none, nightly };
  });
}

/** Everything in the workflows this file doesn't account for, in words that say what to do. */
export function mappingProblems(jobs) {
  const problems = [], here = "scripts/ready-checks.mjs", counted = new Set();
  for (const [check, { nightly }] of Object.entries(REQUIRED)) {
    const job = jobs.find(one => one.name === check);
    if (job === undefined) { problems.push(`No workflow has a job named "${check}". Remove it from REQUIRED in ${here}, or fix its name.`); continue; }
    if (nightly) { if (!job.nightly) problems.push(`"${check}" now runs on pull requests. Say in ${here} what stands for it.`); }
    for (const one of reached(jobs, job)) {
      counted.add(one.key);
      if (nightly) continue;
      if (one.uses !== undefined && !REUSED.includes(one.uses)) problems.push(`${one.key} runs ${one.uses}, which ${here} doesn't know.`);
      for (const step of one.steps) if (partsOf(one, step) === undefined) problems.push(`${one.key} has a new step, "${step.name}". Add its command to COMMANDS in ${here}, or to SETUP if it checks nothing.`);
    }
  }
  for (const job of jobs) {
    const advisory = ADVISORY[job.file];
    if (!counted.has(job.key) && advisory !== true && !advisory?.includes(job.id)) problems.push(`${job.key} ("${job.name}") is a new check. Add it to REQUIRED or ADVISORY in ${here}.`);
  }
  return problems;
}

/** The app journey groups and the settings a journey job gives them, as its workflow has them. */
export function journeyRun(jobs, id) {
  const job = jobs.find(one => one.id === id), step = job?.steps.find(one => one.run.includes("scripts/e2e-parallel.mjs") && partsOf(job, one)?.length !== 0);
  const groups = step && /(?:--run-groups|groups=)\s*"((?!\$)[^"]+)"/.exec(step.run)?.[1];
  if (!step) throw Error(`No journeys step in ${id}`);
  return { groups, env: Object.fromEntries(Object.entries(step.env).filter(([, value]) => !String(value).includes("${{"))) };
}
