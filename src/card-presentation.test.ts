// @vitest-environment happy-dom
/**
 * Card hygiene & visual comparison guard:
 * - Runs `PLAIN_WORDS` (`bannedWordsIn`) plus raw CLI flag, raw worktree path,
 *   reverse-DNS Mach ID, and `c1`/`c2` ID checks across Approval, Question,
 *   Permission, Ready/Review, and Attention/Error card faces.
 * - Verifies `profileWordsPlain`, `PlanSheet`, `TaskControlCard`, `TaskLeadCard`,
 *   and `TaskSectionBody` keep internal plumbing folded under `Details` and hide
 *   inline password clutter under low-friction / Passwordless sessions.
 * - Verifies `<BeforeAfterProof />` defaults to Side-by-Side, toggles to interactive
 *   Wipe (`clip-path`), and supports zoomable Lightbox with Left/Right flip.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { BrowserPlanSheet, BrowserTaskControl, BrowserTaskLeadBlock, BrowserTaskSection } from "./browser-workspace.js";
import { BeforeAfterProof } from "./browser/ui/before-after-proof.js";
import { PlanSheet } from "./browser/ui/plan-sheet.js";
import { FormToken, Passwordless } from "./browser/ui/post-form.js";
import { TaskControlCard } from "./browser/ui/task-parts.js";
import { SummaryView } from "./browser/views/result-panel-parts.js";
import { TaskLeadCard, TaskSectionBody } from "./browser/views/task-view-parts.js";
import {
  pairBeforeAfterShots,
  plainPermissionSummary,
  presentApprovalCard,
  presentAttentionCard,
  presentPermissionCard,
  presentQuestionCard,
  presentReadyCard,
  sanitizeCardCopy,
} from "./card-presentation.js";
import { bannedWordsIn } from "./plain-words.js";
import type { ExecutionProfile } from "./scope.js";
import { profileWordsPlain } from "./server/task-view-data.js";

const RAW_LEAKS = /--dangerously-skip-permissions|--approval-mode\s+(?:yolo|auto_edit)|\bacceptEdits\b|\bworkspace-write\b|\bdanger-full-access\b|\bmaxTurns\b|\btimeoutSeconds\b|\brepairMaxTurns\b|Anthropic['’]s sandbox runtime|\bcom\.[a-z0-9-]+(?:\.[a-z0-9-]+)+\b|\/Users\/[^\s]+|\bPlan version\s+[0-9a-f]{8,}\b|\bc[0-9]+\s*\(/i;

function assertCleanCardFace(label: string, fields: readonly (string | null | undefined)[]): void {
  const text = fields.filter((part): part is string => typeof part === "string" && part.trim() !== "").join("\n");
  expect(bannedWordsIn(text), `${label} leaked PLAIN_WORDS:\n${text}`).toEqual([]);
  expect(text, `${label} leaked internal plumbing`).not.toMatch(RAW_LEAKS);
}

const CLAUDE_BYPASS: ExecutionProfile = {
  provider: "claude",
  model: "sonnet",
  permissionArgv: "bypassPermissions",
  maxTurns: 1000,
  timeoutSeconds: 1200,
  timeoutKind: "idle",
  repairModel: "inherit",
  repairMaxTurns: 4,
  repairTimeoutSeconds: 300,
  writes: "workspace",
  fencePolicy: 2,
};

const CLAUDE_AUTO: ExecutionProfile = {
  ...CLAUDE_BYPASS,
  permissionArgv: "auto",
};

const CLAUDE_EDITS: ExecutionProfile = {
  ...CLAUDE_BYPASS,
  permissionArgv: "acceptEdits",
};

const GEMINI_YOLO: ExecutionProfile = {
  provider: "gemini",
  model: "gemini-2.5-pro",
  approvalArgv: "yolo",
  maxTurns: "unsupported",
  repairMaxTurns: "unsupported",
  timeoutSeconds: 1800,
  timeoutKind: "idle",
  repairModel: "inherit",
  repairTimeoutSeconds: 600,
  writes: "workspace",
  fencePolicy: 2,
};

const CODEX_WS: ExecutionProfile = {
  provider: "codex",
  model: "gpt-5-codex",
  sandboxMode: "workspace-write",
  maxTurns: "unsupported",
  repairMaxTurns: "unsupported",
  timeoutSeconds: 1200,
  timeoutKind: "idle",
  repairModel: "inherit",
  repairTimeoutSeconds: 300,
  writes: "workspace",
  fencePolicy: 2,
};

describe("card presentation PLAIN_WORDS & leak guard", () => {
  test("Approval card face stays clean and folds technical limits under Details", () => {
    const card = presentApprovalCard({
      project: "shop",
      title: "Fix checkout spacing",
      modelLabel: "Claude Sonnet",
      goal: "Align the checkout button with the order summary card using --dangerously-skip-permissions in /Users/alex/worktree/shop",
      changes: ["Update checkout footer grid", "Prevent 390px overflow"],
      doneWhen: [
        { statement: "c1 (CTA aligns with summary card)", how: "screenshot" },
        { statement: "[c2] No horizontal overflow on 390px", how: "check" },
      ],
      profile: CLAUDE_BYPASS,
      versionShort: "a9c3f102",
      whyModel: "Chosen for routine UI work in shop",
      usualRows: [{ label: "Writes", value: "Only its checkout" }],
    });

    assertCleanCardFace("Approval card", [
      card.face.stateLabel,
      card.face.project,
      card.face.title,
      card.face.modelLabel,
      card.face.goal,
      ...card.face.changes,
      ...card.face.doneWhen,
      card.face.scopeNotice,
      card.face.primaryActionLabel,
    ]);
    expect(card.face.scopeNotice).toBe("Full access: runs any command without asking");
    expect(card.face.primaryActionLabel).toBe("Approve & build");
    expect(card.details.map(row => row.label)).toEqual(
      expect.arrayContaining(["Permissions", "Time limit", "Fixes", "Why this model", "Writes", "Plan version"]),
    );
  });

  test("Question card face stays clean and carries consistent irreversible guards", () => {
    const card = presentQuestionCard({
      project: "shop",
      question: "How should expired carts be handled?",
      context: "The cleanup job runs nightly.",
      options: [
        { id: "archive", label: "Archive expired carts", consequence: "Keeps order history intact.", reversible: true, recommended: true },
        { id: "delete", label: "Delete expired carts", consequence: "Permanently removes old cart rows.", reversible: false, recommended: false },
      ],
    });

    assertCleanCardFace("Question card", [
      card.face.stateLabel,
      card.face.project,
      card.face.question,
      card.face.context,
      ...card.face.options.flatMap(opt => [opt.label, opt.consequence, opt.irreversibleWarning]),
    ]);
    expect(card.face.options[0]!.irreversibleWarning).toBeNull();
    expect(card.face.options[1]!.irreversibleWarning).toBe("Can't be undone");
  });

  test("Permission cards (network, worktree setup, live view) stay clean in plain English", () => {
    const network = presentPermissionCard({
      kind: "network",
      project: "shop",
      hosts: ["registry.npmjs.org"],
      why: "Needed to install packages during builds.",
      beforeSummary: "no extra hosts",
      afterSummary: "registry.npmjs.org",
      digestShort: "b4f190ab",
    });
    const setup = presentPermissionCard({
      kind: "worktree-setup",
      project: "shop",
      command: "pnpm install",
    });
    const live = presentPermissionCard({
      kind: "live-view",
      project: "shop",
      why: "Shows live progress while builds run.",
    });

    for (const [name, card] of [["network", network], ["worktree-setup", setup], ["live-view", live]] as const) {
      assertCleanCardFace(`Permission (${name})`, [
        card.face.stateLabel,
        card.face.project,
        card.face.title,
        card.face.body,
        card.face.consequence,
        card.face.commandPreview,
        card.face.declineLabel,
        card.face.approveLabel,
      ]);
    }
    expect(network.face.title).toBe("Allow registry.npmjs.org for shop?");
    expect(setup.face.title).toBe("Install packages before builds start?");
    expect(setup.face.approveLabel).toBe("Approve setup");
  });

  test("Ready / Review card face stays clean and names the exact primary action", () => {
    const card = presentReadyCard({
      project: "shop",
      title: "Fix checkout spacing",
      modelLabel: "Claude Sonnet",
      summary: "Aligned the checkout button with the summary card on /checkout.",
      changes: ["Aligned CTA width to summary column", "Removed negative mobile margin"],
      checksPassed: true,
      fileCount: 2,
      additions: 18,
      deletions: 7,
      prNumber: 14,
      buildNumber: 47,
      commitRange: "8b3f1a2 → 91d4c08",
      usageSummary: "41k in · $0.42",
      runner: "alex-mbp",
    });

    assertCleanCardFace("Ready card", [
      card.face.stateLabel,
      card.face.project,
      card.face.title,
      card.face.modelLabel,
      card.face.summary,
      ...card.face.changes,
      card.face.factStrip,
      card.face.primaryActionLabel,
    ]);
    expect(card.face.factStrip).toBe("Checks passed · 2 files · +18 −7");
    expect(card.face.primaryActionLabel).toBe("Merge PR #14");
    expect(card.details.map(row => row.label)).toEqual(["Build", "Machine", "Commits", "Usage"]);
  });

  test("Attention / Error card face uses three calm lines and folds raw stderr and paths under Details", () => {
    const card = presentAttentionCard({
      project: "shop",
      title: "Fix checkout spacing",
      whatHappened: "Build stopped because tests failed after 2 tries in /Users/alex/.toolroll/worktrees/shop-12.",
      agentSaid: ["Error: Cannot find module './foo'", "    at /Users/alex/.toolroll/worktrees/shop-12/index.ts:4:1"],
      worktreePath: "/Users/alex/.toolroll/worktrees/shop-12",
      buildNumber: 48,
      exitCode: 1,
    });

    assertCleanCardFace("Attention card", [
      card.face.stateLabel,
      card.face.project,
      card.face.title,
      card.face.whatHappened,
      card.face.whatsSafe,
      ...card.face.nextMoves,
    ]);
    expect(card.face.whatHappened).not.toContain("/Users/alex");
    expect(card.details.find(row => row.label === "Project copy")?.value).toBe("/Users/alex/.toolroll/worktrees/shop-12");
    expect(card.details.find(row => row.label === "Technical output")?.value).toContain("Cannot find module");
  });

  test("plainPermissionSummary and profileWordsPlain never emit raw CLI flags", () => {
    const profiles: ExecutionProfile[] = [CLAUDE_BYPASS, CLAUDE_AUTO, CLAUDE_EDITS, GEMINI_YOLO, CODEX_WS];
    for (const profile of profiles) {
      const summary = plainPermissionSummary(profile);
      const words = profileWordsPlain({ profile, profileState: "resolved", unresolvedReason: null, digestVersion: 2 });
      assertCleanCardFace(`profile ${profile.provider}`, [summary, words]);
    }
    expect(plainPermissionSummary(CLAUDE_AUTO)).toBe("Can run commands in this project copy");
    expect(plainPermissionSummary(CLAUDE_EDITS)).toBe("Edits files only");
    expect(sanitizeCardCopy("Reads via Anthropic's sandbox runtime and com.apple.trustd.agent")).toBe(
      "Reads via the local sandbox and a macOS system service",
    );
  });
});

describe("WebUI clean cards & low-friction controls", () => {
  test("PlanSheet folds Why this model and Plan version inside Details (data-terms-usual)", () => {
    const sheet: BrowserPlanSheet = {
      digest: "a9c3f102".repeat(4),
      deliverable: "branch",
      lead: "Align the checkout button with the summary card.",
      approachRest: "",
      coordinator: null,
      reportNote: false,
      originNote: null,
      revisionLead: null,
      revising: false,
      unparsedDocument: null,
      goalShown: null,
      briefShown: null,
      revisionCard: null,
      release: null,
      steps: ["Update footer grid"],
      doneWhen: { criteria: [{ statement: "CTA aligns with summary card", evidence: "screenshot" }], extraProof: [] },
      before: { amendment: null, summaryWarnings: [], revisionNotes: [], revisionChanges: [], warnings: [], riskyRows: [], risks: [], dependencies: [], contractNote: null },
      mayDo: {
        decisions: [{ label: "Agent", words: "Claude Sonnet builds and fixes", lines: [] }],
        whyModel: "Chosen for routine UI changes",
        usualSummary: "sandboxed, writes only its checkout",
        usual: [{ label: "Writes", words: "only its checkout" }],
        versionShort: "a9c3f102",
        record: { run: 12, words: "The plan keeps exactly what you filed." },
      },
    };
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(PlanSheet, { sheet }));
    const details = host.querySelector("details[data-terms-usual]")!;
    expect(details).not.toBeNull();
    expect(details.textContent).toContain("Why this model");
    expect(details.textContent).toContain("Plan version a9c3f102");
    details.remove();
    expect(host.textContent).not.toContain("Why this model");
    expect(host.textContent).not.toContain("a9c3f102");
  });

  test("TaskControlCard keeps worktree paths inside Details and uses Build # instead of Run #", () => {
    const paused: BrowserTaskControl = {
      taskId: "t-1",
      surface: "task",
      inert: false,
      stopElsewhere: false,
      folded: false,
      control: {
        kind: "paused",
        run: 19,
        role: "builder",
        outcome: null,
        committed: true,
        worktree: "/Users/alex/.toolroll/worktrees/shop-19",
        stop: {
          run: 19,
          taskRef: 1,
          requestedBy: "alex",
          requestedVia: "web",
          requestedAt: "2026-11-10T10:00:00.000Z",
          settledAt: "2026-11-10T10:01:00.000Z",
          settlement: "interrupted",
          resumedAt: null,
          resumedBy: null,
          resumedVia: null,
        },
      },
      livePause: null,
    };
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(FormToken.Provider, { value: "csrf" }, createElement(TaskControlCard, { data: paused })));
    const details = host.querySelector("details")!;
    expect(details.textContent).toContain("/Users/alex/.toolroll/worktrees/shop-19");
    details.remove();
    expect(host.textContent).not.toContain("/Users/alex/");

    const stoppedReview: BrowserTaskControl = {
      ...paused,
      control: {
        kind: "review-stopped",
        run: 21,
        sourceRun: 19,
        stop: {
          run: 21,
          taskRef: 1,
          requestedBy: "alex",
          requestedVia: "web",
          requestedAt: "2026-11-10T10:00:00.000Z",
          settledAt: null,
          settlement: null,
          resumedAt: null,
          resumedBy: null,
          resumedVia: null,
        },
      },
    };
    const stoppedHtml = renderToStaticMarkup(createElement(FormToken.Provider, { value: "csrf" }, createElement(TaskControlCard, { data: stoppedReview })));
    expect(stoppedHtml).toContain("Build #21");
    expect(stoppedHtml).not.toContain("Run #21");
  });

  test("TaskLeadCard PR merge keeps its password input under Passwordless and names Merge PR #N", () => {
    const block: BrowserTaskLeadBlock = {
      key: "pull-request",
      pr: {
        taskId: "t-1",
        offer: null,
        view: {
          runId: 47,
          state: "ready",
          tone: "ok",
          label: "Ready to merge",
          prNumber: 14,
          prHref: "https://github.com/acme/shop/pull/14",
          detail: "Checks passed.",
          revisionHref: null,
          mergeCommitShort: null,
          targetBranch: "main",
          canMerge: true,
          mergeMethod: "squash",
          needsAnyway: false,
        },
      },
    };
    const lowFriction = renderToStaticMarkup(
      createElement(
        FormToken.Provider,
        { value: "csrf" },
        createElement(Passwordless.Provider, { value: true }, createElement(TaskLeadCard, { block })),
      ),
    );
    expect(lowFriction).toContain("Merge PR #14");
    // Merge deliberately remains password-gated, including under Passwordless.
    expect(lowFriction).toContain('type="password"');

    const highSecurity = renderToStaticMarkup(
      createElement(
        FormToken.Provider,
        { value: "csrf" },
        createElement(Passwordless.Provider, { value: false }, createElement(TaskLeadCard, { block })),
      ),
    );
    expect(highSecurity).toContain('type="password"');
  });

  test("TaskSectionBody renders <BeforeAfterProof /> for evidence pairs with before/after screenshots", () => {
    const section: BrowserTaskSection = {
      id: "before-and-after",
      title: "Before and after",
      open: true,
      count: 1,
      content: {
        kind: "evidence",
        taskHref: "/t/t-1",
        canAct: false,
        pairs: [
          {
            reading: "fixed",
            words: "Failed on 8b3f1a2 (build #10), passes on 91d4c08 (build #11).",
            beforeRun: 10,
            afterRun: 11,
            screenshots: 2,
            beforeScreenshots: [101],
            afterScreenshots: [202],
          },
        ],
        stepWords: null,
        stepOutput: null,
        failingFirst: false,
        latestFailedRun: null,
        hasRun: true,
        captures: [],
      },
    };
    const html = renderToStaticMarkup(createElement(TaskSectionBody, { section }));
    expect(html).toContain("data-before-after");
    expect(html).toContain("/r/10/evidence/101");
    expect(html).toContain("/r/11/evidence/202");
    expect(html).not.toContain("Before #10");
  });

  test("SummaryView pairs before/after screenshots into <BeforeAfterProof />", () => {
    const html = renderToStaticMarkup(createElement(SummaryView, {
      summary: {
        lead: "screenshots",
        report: null,
        screenshots: [
          { artifactId: 10, caption: "Before: /checkout", commentable: false },
          { artifactId: 11, caption: "After: /checkout", commentable: false },
          { artifactId: 12, caption: "Receipt modal", commentable: false },
        ],
        unavailableShots: [],
        filesLead: null,
        noChangeNote: null,
        agentAccount: null,
        followUps: [],
        details: {
          runId: 47,
          runner: "mac",
          provider: "claude",
          agent: "Claude Sonnet",
          finishedAt: null,
          base: null,
          head: null,
          headSource: null,
          evidenceSources: [],
          publication: { state: "none", words: "", prNumber: null, prUrl: null, ciState: "none", lastCheckAt: null, ciFailing: false },
          links: [],
        },
      },
    }));
    expect(html).toContain("data-before-after");
    expect(html).toContain("/r/47/evidence/10");
    expect(html).toContain("/r/47/evidence/11");
    expect(html).toContain("Receipt modal");
  });
});

describe("<BeforeAfterProof /> interactive comparison", () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  test("defaults to Side-by-Side, toggles to Wipe with clip-path, and supports zoomable Lightbox with Left/Right flip", () => {
    act(() => {
      root.render(createElement(BeforeAfterProof, {
        label: "/checkout (Mobile 390px)",
        before: { src: "/r/10/evidence/1", caption: "Before: /checkout" },
        after: { src: "/r/11/evidence/2", caption: "After: /checkout" },
      }));
    });

    // Default: Side-by-Side
    expect(host.querySelector("[data-ba-side-by-side]")).not.toBeNull();
    expect(host.querySelector("[data-ba-wipe]")).toBeNull();
    expect(host.querySelector('[data-ba-view="side-by-side"]')?.getAttribute("aria-pressed")).toBe("true");

    // Plain-words check on visible text and aria-labels
    const labels = [...host.querySelectorAll("[aria-label]")].map(el => el.getAttribute("aria-label") ?? "");
    assertCleanCardFace("BeforeAfterProof", [host.textContent, ...labels]);

    // Switch to Wipe mode and move slider
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-ba-view="wipe"]')!.click();
    });
    expect(host.querySelector("[data-ba-wipe]")).not.toBeNull();
    const clip = host.querySelector<HTMLElement>("[data-ba-wipe-clip]")!;
    expect(clip.style.clipPath).toBe("inset(0 50% 0 0)");

    const slider = host.querySelector<HTMLInputElement>("[data-ba-wipe-slider]")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "25");
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(clip.style.clipPath).toBe("inset(0 75% 0 0)");

    // Open zoomable lightbox, zoom in, flip Before <-> After with ArrowLeft / ArrowRight, preserve zoom, close with Escape
    act(() => {
      host.querySelector<HTMLButtonElement>("[data-ba-expand]")!.click();
    });
    expect(host.querySelector('[data-ba-lightbox="after"]')).not.toBeNull();
    expect(host.querySelector("[data-ba-zoom-level]")?.textContent).toBe("100%");

    act(() => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!.click();
    });
    expect(host.querySelector("[data-ba-zoom-level]")?.textContent).toBe("150%");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(host.querySelector('[data-ba-lightbox="before"]')).not.toBeNull();
    expect(host.querySelector("[data-ba-zoom-level]")?.textContent).toBe("150%");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(host.querySelector('[data-ba-lightbox="after"]')).not.toBeNull();
    expect(host.querySelector("[data-ba-zoom-level]")?.textContent).toBe("150%");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(host.querySelector("[data-ba-lightbox]")).toBeNull();
  });

  test("pairBeforeAfterShots groups before/after captions cleanly and leaves standalone shots intact", () => {
    const { pairs, rest } = pairBeforeAfterShots([
      { src: "/1.png", href: "/1.png", caption: "checkout-before.png" },
      { src: "/2.png", href: "/2.png", caption: "checkout-after.png" },
      { src: "/3.png", href: "/3.png", caption: "Mobile nav menu" },
    ]);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.before.src).toBe("/1.png");
    expect(pairs[0]!.after.src).toBe("/2.png");
    expect(rest.map(one => one.src)).toEqual(["/3.png"]);
  });
});
