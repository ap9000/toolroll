// Screenshots a project's own check writes (docs/plans/checks-screenshots.md v1): read without following anything,
// validated by signature, at most CHECK_SHOTS_MAX, and described so they never stand in for an acceptance criterion.
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CHECK_SCREENSHOT_CAPTURE, CHECK_SHOTS_MAX, checkScreenshotCapture, collectCheckScreenshots } from "./check-screenshots.js";
import { build } from "./builder.js";
import * as files from "./evidence.js";
import { readInCheckout } from "./prepared-evidence.js";
import { SCREENSHOT_CAPTURE } from "./result-evidence-readers.js";
import { doneFrom, makeFixture, OK, promptOf, T0 } from "../test/build-checkout.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("IHDR-synthetic-pixels")]);
let dir: string, checkout: string, shots: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "check-shots-")));
  checkout = join(dir, "checkout");
  shots = join(checkout, "evidence", "checks");
  mkdirSync(shots, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("a check's screenshots", () => {
  test("valid images are collected in name order; anything else is named, never read", () => {
    writeFileSync(join(shots, "b-phone.png"), PNG);
    writeFileSync(join(shots, "a-desktop.png"), PNG);
    writeFileSync(join(shots, "fake.png"), "not an image");
    writeFileSync(join(shots, "notes.txt"), "ignored: not an image name");
    writeFileSync(join(dir, "outside.png"), PNG);
    symlinkSync(join(dir, "outside.png"), join(shots, "c-link.png"));
    const got = collectCheckScreenshots(checkout);
    expect(got.files.map(one => one.path)).toEqual(["evidence/checks/a-desktop.png", "evidence/checks/b-phone.png"]);
    expect(got.files.every(one => one.kind === "png")).toBe(true);
    expect(got.problems.map(one => one.path).sort()).toEqual(["evidence/checks/c-link.png", "evidence/checks/fake.png"]);
  });

  test("at most the cap, the rest named", () => {
    for (let at = 0; at < CHECK_SHOTS_MAX + 2; at++) writeFileSync(join(shots, `shot-${String(at).padStart(2, "0")}.png`), PNG);
    const got = collectCheckScreenshots(checkout);
    expect(got.files).toHaveLength(CHECK_SHOTS_MAX);
    expect(got.problems).toHaveLength(2);
  });

  test("a folder that is a link, or leads outside the checkout, is never read", () => {
    rmSync(join(checkout, "evidence"), { recursive: true });
    mkdirSync(join(dir, "elsewhere", "checks"), { recursive: true });
    writeFileSync(join(dir, "elsewhere", "checks", "x.png"), PNG);
    symlinkSync(join(dir, "elsewhere"), join(checkout, "evidence"));
    const got = collectCheckScreenshots(checkout);
    expect(got.files).toEqual([]);
    expect(got.problems).toEqual([{ path: "evidence/checks", problem: "the folder isn't a plain folder inside the checkout" }]);
  });

  test("no checkout (a check that never got one): nothing collected, nothing thrown", () => {
    expect(collectCheckScreenshots(join(dir, "missing"))).toEqual({ files: [], problems: [] });
  });

  test("no folder: nothing collected, nothing said", () => {
    rmSync(join(checkout, "evidence"), { recursive: true });
    expect(collectCheckScreenshots(checkout)).toEqual({ files: [], problems: [] });
  });

  test("described as a check's image of one commit, never as an agent's claimed screenshot", () => {
    const capture = checkScreenshotCapture("evidence/checks/a-desktop.png", "a".repeat(40), "png");
    expect(CHECK_SCREENSHOT_CAPTURE.exec(capture)?.slice(1, 3)).toEqual(["evidence/checks/a-desktop.png", "a".repeat(40)]);
    // The result page links acceptance criteria by the agent's capture only: a check's image never ticks one.
    expect(SCREENSHOT_CAPTURE.test(capture)).toBe(false);
  });
});

describe("the screenshots an agent names", () => {
  test("a folder swapped for a link, or a file made beside one, while it's read changes nothing", () => {
    const [folder, elsewhere] = ["evidence", "elsewhere"].map(name => join(dir, name));
    for (const [at, words] of [[folder, "kept"], [elsewhere, "outside"]] as const) { mkdirSync(at!, { recursive: true }); writeFileSync(join(at!, "x.png"), words); }
    const real = files.readMailbox, read: string[] = [];
    const reads = vi.spyOn(files, "readMailbox");
    const meanwhile = (happens: () => void) => reads.mockImplementationOnce((...args) => {
      happens();
      const found = real(...args);
      if (found.ok) read.push(found.raw.toString());
      return found;
    });
    try {
      meanwhile(() => { writeFileSync(join(folder!, "beside.txt"), ""); });
      expect(readInCheckout(dir, "evidence/x.png", 100)).toMatchObject({ ok: true });
      meanwhile(() => { renameSync(folder!, join(dir, "moved")); symlinkSync(elsewhere!, folder!); });
      expect(readInCheckout(dir, "evidence/x.png", 100)).toMatchObject({ ok: true });
      expect(read).toEqual(["kept", "kept"]);
      expect(readInCheckout(dir, "evidence/x.png", 100)).toMatchObject({ ok: false });
    } finally { reads.mockRestore(); }
  });

  test("only those in real folders of its own checkout are kept", async () => {
    const { store, taskRef, runId, wt, evidence } = makeFixture("t-shots");
    try {
      const result = await build(store, { taskId: "t-shots", taskRef, runner: "builder-1", leaseId: "lease-sc", worktree: wt, branch: "feat/a", now: T0, clock: () => T0, runId, evidenceRoot: evidence, agent: async (_, args) => {
        const prompt = promptOf(args);
        writeFileSync(join(wt, "names.ts"), "export const name = 'new';\n");
        mkdirSync(join(wt, "evidence", "phone"), { recursive: true });
        mkdirSync(join(dir, "elsewhere", "phone"), { recursive: true });
        for (const folder of [join(wt, "evidence", "phone"), join(dir, "elsewhere", "phone")]) writeFileSync(join(folder, "x.png"), PNG);
        symlinkSync(join(dir, "elsewhere"), join(wt, "evidence", "linked"));
        writeFileSync(join(wt, /STANDING-ORDERS-PROOF-[0-9a-f]{16}\.json/.exec(prompt)![0]), JSON.stringify({ version: 1,
          screenshots: ["evidence/phone/x.png", "evidence/linked/phone/x.png", "evidence/none/x.png"].map(path => ({ path, caption: "The page" })) }));
        writeFileSync(join(wt, doneFrom(prompt)), JSON.stringify({ version: 2, status: "completed", conclusion: "Updated names." }));
        return { ...OK, stdout: JSON.stringify({ result: "Done" }) };
      } });
      expect(result).toMatchObject({ ok: true, committed: true });
      expect(store.artifactsFor(runId).filter(one => one.kind === "screenshot").map(one => one.capture)).toEqual(["agent-claimed screenshot at evidence/phone/x.png (validated png)"]);
    } finally { store.close(); }
  });
});
