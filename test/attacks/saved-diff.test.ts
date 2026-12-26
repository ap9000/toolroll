import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { runAssignmentCommand } from "../../src/assignment-adapters.js";
import { resultDiffFileOf, runDiffContextOf, runDiffFileOf, runDiffOf } from "../../src/engine-reads.js";
import { captureTerminalDiff, readDisplayArtifact, storeEvidence, writeEvidenceFile } from "../../src/evidence.js";
import { executeLeadTool } from "../../src/lead-tools.js";
import { verifyApproverStanding } from "../../src/principal.js";
import { terminalDiffView } from "../../src/result-evidence-readers.js";
import { addApprover } from "../../src/scope.js";
import { openStore } from "../../src/store.js";
import { keyMaterialIn } from "../../src/diff-keys.js";
import { bareLegacy } from "../route-fixture.js";
import { marker, sha256, useScratch } from "./harness.js";

const scratch = useScratch("saved-diff");
const now = new Date("2026-01-01");
const fence = "-".repeat(5);
const begin = fence + "BEGIN PRIVATE KEY" + fence;
const task = "change";
const safe = "diff --git a/note b/note\n@@ -1 +1 @@\n-old\n+Round once\n";

function fixture(repo: string) {
  const store = openStore(":memory:");
  store.createTask({ id: task, title: "Round once" }, now);
  const taskRef = store.refFor("built-in", task).id;
  store.placeTask(taskRef, repo);
  const run = store.startRun({ taskRef, leaseId: task, runner: "local", branch: task, worktree: repo, ...bareLegacy("build"), now });
  return { store, run };
}

test.each([
  ["PEM", "+" + begin],
  ["PuTTY", "+" + ["PuTTY", "User-Key-File-3: ssh-rsa"].join("-")],
  ["tail edit", " " + fence + "END PRIVATE KEY" + fence],
  ["body only", "-" + "K3bZ".repeat(16)],
  ["JWK", ' "kty": "RSA",'],
])("saved %s bodies never leave a finished run, including older evidence", async (kind, line) => {
  const root = scratch(), { store, run } = fixture(root);
  try {
    const secret = kind === "body only" ? "x9Aa".repeat(16) : marker("body");
    const range = line.startsWith("+") ? "-0,0 +1,2" : line.startsWith("-") ? "-1 +1" : "-1 +1,2";
    const patch = ["diff --git a/file b/file", `@@ ${range} @@`, line, kind === "JWK" ? `+"d": "${secret}"` : "+" + secret, ""].join("\n") + safe;
    const gitRead = async (_file: string, args: readonly string[]) => ({ code: 0, stderr: "", stdout: args.includes("--numstat") ? "2\t0\tfile\0" : patch, timedOut: false, notFound: false });
    const legacy = patch.replace("+" + begin, ["[redacted:", "private-key detected on this line]"].join(" "));
    const key = writeEvidenceFile(root, run, "old.patch", Buffer.from(legacy));
    const size = Buffer.byteLength(legacy);
    store.saveArtifact({ run, key, kind: "terminal-diff", bytesOriginal: size, bytesStored: size, truncated: false, sha256: sha256(legacy), capture: "git diff (exit 0)" }, now);
    store.finishRun(run, { outcome: "built", committed: true, now });
    const finished = store.getRun(run)!, options = { local: true, repo: root };
    addApprover(store, "reader", now);
    const actor = verifyApproverStanding(store, "reader", store.accountOf("reader")!.generation, [root]);
    if (!actor.ok) throw Error(actor.reason);
    const ctx = { store, who: actor.who, now, evidenceRoot: root, draft: () => null, step: 1, readDecisions: new Map() };
    const output: string[] = [];
    expect(runAssignmentCommand(["show", task], new Map(), { store, now, json: true, evidenceRoot: root, write: line => output.push(line) })).toBe(0);
    expect(output.join("")).toContain("+Round once");
    const views = [
      terminalDiffView(store.artifactsFor(run), root)?.patch,
      resultDiffFileOf(store, root, task, finished, 0),
      runDiffFileOf(store, root, finished, 0, options),
      executeLeadTool(ctx, "get_diff", { task, run, file: "file" }),
      executeLeadTool(ctx, "get_result", { task, run }),
      output,
    ];
    for (const view of views) {
      expect(view).toBeTruthy();
      expect.soft(JSON.stringify(view)).not.toContain(secret);
    }
    if (kind !== "body only") {
      expect(runDiffContextOf(store, root, finished, 0, 1, 1, options)).toMatchObject({ lines: [], problem: expect.stringMatching(/private key/) });
    }
    expect(views[3]).toMatchObject({ ok: true, body: { file: "file" } });
    expect(views[4]).toMatchObject({ ok: true, body: { changes: expect.stringContaining("+Round once") } });
    expect(runDiffOf(store, root, finished, options).files).toMatchObject([
      { path: "file", additions: line.startsWith("+") ? 2 : 1 }, { path: "note", additions: 1, deletions: 1 },
    ]);
    expect(JSON.stringify(runDiffFileOf(store, root, finished, 1, options))).toContain("Round once");
    const { diffId } = await captureTerminalDiff(store, gitRead, root, "base", "head", root, run, now);
    const saved = readFileSync(join(root, store.getArtifact(diffId)!.key), "utf8");
    expect(store.getArtifact(diffId)?.redacted).toBe(true);
    expect(saved).not.toContain(secret);
    expect(saved).toContain(safe);
  } finally { store.close(); }
});

test.each(["\u200b", "\u2060", "\x1b[0m"])("a marker split by %j blocks context inside the key", split => {
  expect(keyMaterialIn(begin.replace("KEY", "K" + split + "EY") + "\nshortTail==")).toBe(true);
  expect(keyMaterialIn('{"kty":"RSA","n":"public"}')).toBe(false);
});

test("older full-file review evidence cannot download a private key body", () => {
  const root = scratch(), { store, run } = fixture(root);
  try {
    const secret = marker("body");
    const bytes = Buffer.from(JSON.stringify({ items: [{ content: begin + "\n" + secret }] }));
    const id = storeEvidence(store, root, run, "review-context", "context.json", bytes, "review", now);
    const read = readDisplayArtifact(root, store.getArtifact(id)!);
    expect(read.ok && read.content.toString().includes(secret)).toBe(false);
  } finally { store.close(); }
});
