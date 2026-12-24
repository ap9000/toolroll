// @vitest-environment node
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import type { BrowserFocusTask, BrowserPlanSheet, BrowserStepUp } from "../browser-workspace.js";
import { withRenderEnv } from "./render-env.js";
import { renderFocusTaskMarkup } from "./ssr.js";
import { FormToken } from "./ui/post-form.js";
import {
  LocalStepUpContext,
  Passwordless,
  StepUpContext,
  StepUpField,
  stepUpReady,
} from "./ui/step-up.js";
import { FocusTaskCard } from "./ui/task-parts.js";
import { GalleryUseView, KitView } from "./views/flows-extra-view.js";
import { TaskResumeView } from "./views/pages-extra-view.js";
import { TurboSettings } from "./views/turbo-settings.js";
import { ControlPageView } from "./views/settings-pages-view.js";

function renderField(
  proof: string,
  options: {
    value?: string;
    passwordless?: boolean;
    stepUp?: BrowserStepUp;
    localStepUp?: string;
    optional?: boolean;
    label?: string;
    error?: string | null;
  } = {},
): string {
  return renderToStaticMarkup(
    createElement(
      Passwordless.Provider,
      { value: options.passwordless === true },
      createElement(
        StepUpContext.Provider,
        { value: options.stepUp },
        createElement(
          LocalStepUpContext.Provider,
          { value: options.localStepUp },
          createElement(StepUpField, {
            proof,
            value: options.value ?? "",
            onChange: () => {},
            ...(options.optional === undefined ? {} : { optional: options.optional }),
            ...(options.label === undefined ? {} : { label: options.label }),
            ...(options.error === undefined ? {} : { error: options.error }),
          }),
        ),
      ),
    ),
  );
}

const SSO_UNCONFIRMED: BrowserStepUp = {
  label: "Okta",
  fresh: false,
  confirmHref: "/login/sso?reauth=1&return=%2Fsettings",
};

const SSO_CONFIRMED: BrowserStepUp = {
  label: "Okta",
  fresh: true,
  confirmHref: "/login/sso?reauth=1&return=%2Fsettings",
};

describe("StepUpField", () => {
  test("proof mode 'none' renders nothing in every session context", () => {
    expect(renderField("appearance")).toBe("");
    expect(renderField("appearance", { passwordless: true })).toBe("");
    expect(renderField("appearance", { stepUp: SSO_UNCONFIRMED })).toBe("");
    expect(renderField("appearance", { stepUp: SSO_CONFIRMED })).toBe("");
    expect(renderField("appearance", { localStepUp: "/password/set" })).toBe("");
    expect(stepUpReady("appearance", "")).toBe(true);
  });

  test("proof mode 'step-up' asks for password, hides under Passwordless, swaps for SSO, and links localStepUp", () => {
    const plain = renderField("spend-budget");
    expect(plain).toContain('type="password"');
    expect(plain).toContain('name="password"');
    expect(plain).toContain('autoComplete="current-password"');
    expect(plain).toContain("required");
    expect(plain).not.toContain("data-so-typed");

    expect(renderField("spend-budget", { passwordless: true })).toBe("");
    expect(stepUpReady("spend-budget", "", { passwordless: true })).toBe(true);

    const ssoAsk = renderField("spend-budget", { stepUp: SSO_UNCONFIRMED });
    expect(ssoAsk).toContain('type="hidden"');
    expect(ssoAsk).toContain('name="password"');
    expect(ssoAsk).toContain('data-sso-step-up="confirm"');
    expect(ssoAsk).toContain("Confirm with Okta");
    expect(stepUpReady("spend-budget", "", { stepUp: SSO_UNCONFIRMED })).toBe(false);

    const ssoDone = renderField("spend-budget", { stepUp: SSO_CONFIRMED });
    expect(ssoDone).toContain('data-sso-step-up="confirmed"');
    expect(ssoDone).toContain("Confirmed with Okta");
    expect(stepUpReady("spend-budget", "", { stepUp: SSO_CONFIRMED })).toBe(true);

    const local = renderField("spend-budget", { localStepUp: "/password/set?next=%2Fspend" });
    expect(local).toContain("data-local-step-up");
    expect(local).toContain("Set a password to do this.");
    expect(local).toContain('href="/password/set?next=%2Fspend"');
    expect(stepUpReady("spend-budget", "", { localStepUp: "/password/set?next=%2Fspend" })).toBe(false);
  });

  test("proof mode 'credential' stays visible under Passwordless, swaps for SSO, and respects field name", () => {
    const underPasswordless = renderField("people-invite", { passwordless: true });
    expect(underPasswordless).toContain('type="password"');
    expect(underPasswordless).toContain('name="token"');
    expect(underPasswordless).not.toContain("data-so-typed");
    expect(stepUpReady("people-invite", "", { passwordless: true })).toBe(false);
    expect(stepUpReady("people-invite", "secret", { passwordless: true })).toBe(true);

    const ssoAsk = renderField("people-invite", { stepUp: SSO_UNCONFIRMED });
    expect(ssoAsk).toContain('name="token"');
    expect(ssoAsk).toContain('data-sso-step-up="confirm"');

    const ssoDone = renderField("people-invite", { stepUp: SSO_CONFIRMED });
    expect(ssoDone).toContain('data-sso-step-up="confirmed"');

    const local = renderField("people-invite", { localStepUp: "/password/set" });
    expect(local).toContain("data-local-step-up");
  });

  test("proof mode 'typed-password' stays a typed password under Passwordless and SSO, and shows localStepUp when no password exists", () => {
    const sso = renderField("lead-config", { stepUp: SSO_CONFIRMED, passwordless: true });
    expect(sso).toContain('type="password"');
    expect(sso).toContain('name="token"');
    expect(sso).toContain("data-so-typed");
    expect(sso).not.toContain("data-sso-step-up");
    expect(stepUpReady("lead-config", "", { stepUp: SSO_CONFIRMED, passwordless: true })).toBe(false);
    expect(stepUpReady("lead-config", "pw", { stepUp: SSO_CONFIRMED, passwordless: true })).toBe(true);

    const local = renderField("lead-config", { localStepUp: "/password/set" });
    expect(local).toContain("data-local-step-up");
    expect(local).not.toContain('type="password"');
  });

  test("proof mode 'typed-now-operator' stays a typed password under Passwordless and SSO", () => {
    const html = renderField("project-check-access-widen", { stepUp: SSO_CONFIRMED, passwordless: true });
    expect(html).toContain('type="password"');
    expect(html).toContain('name="password"');
    expect(html).toContain("data-so-typed");
    expect(html).not.toContain("data-sso-step-up");
    expect(stepUpReady("project-check-access-widen", "", { stepUp: SSO_CONFIRMED, passwordless: true })).toBe(false);
    expect(stepUpReady("project-check-access-widen", "op-pw", { stepUp: SSO_CONFIRMED, passwordless: true })).toBe(true);

    const local = renderField("project-check-access-widen", { localStepUp: "/password/set" });
    expect(local).toContain("data-local-step-up");
  });

  test("optional 'when' row omits required when optional=true and passes error/label through", () => {
    const html = renderField("permission-default", {
      optional: true,
      label: "Your password",
      error: "Wrong password",
    });
    expect(html).toContain("Your password");
    expect(html).toContain("Wrong password");
    expect(html).not.toContain("required");
    expect(stepUpReady("permission-default", "", { optional: true })).toBe(true);
  });
});

function renderWithContext(
  element: ReactNode,
  options: { passwordless?: boolean; stepUp?: BrowserStepUp; localStepUp?: string; csrf?: string } = {},
): string {
  return withRenderEnv(
    { now: Date.parse("2026-11-30T12:00:00Z"), zone: "UTC", locale: "en-US", width: 1280 },
    () =>
      renderToStaticMarkup(
        createElement(
          FormToken.Provider,
          { value: options.csrf ?? "csrf-test" },
          createElement(
            Passwordless.Provider,
            { value: options.passwordless === true },
            createElement(
              StepUpContext.Provider,
              { value: options.stepUp },
              createElement(
                LocalStepUpContext.Provider,
                { value: options.localStepUp },
                element,
              ),
            ),
          ),
        ),
      ),
  );
}

const SAMPLE_SHEET: BrowserPlanSheet = {
  digest: "d".repeat(32),
  deliverable: "branch",
  lead: "Run checks",
  approachRest: "",
  coordinator: null,
  reportNote: false,
  originNote: null,
  revisionLead: null,
  revising: false,
  unparsedDocument: null,
  goalShown: "Fix bug",
  briefShown: null,
  revisionCard: null,
  release: null,
  steps: ["Edit file"],
  doneWhen: { criteria: [], extraProof: [] },
  before: {
    amendment: null,
    summaryWarnings: [],
    revisionNotes: [],
    revisionChanges: [],
    warnings: [],
    riskyRows: [],
    risks: [],
    dependencies: [],
    contractNote: null,
  },
  mayDo: {
    decisions: [],
    whyModel: null,
    usualSummary: "Normal",
    usual: [],
    versionShort: "v1",
    record: null,
  },
};

const SAMPLE_FOCUS: BrowserFocusTask = {
  id: "t-1",
  executionId: "t-1",
  title: "Fix bug",
  live: null,
  approvalDigest: "d".repeat(32),
  planState: "planned",
  journey: null,
  assignment: null,
  assignmentSentence: null,
  resultHref: null,
  status: { token: "assignment-ready", label: "Ready", detail: "", tone: "attention", action: null },
  hideStatusAction: false,
  liveRunId: null,
  dispatch: null,
  receipt: null,
  checkProgress: null,
  control: {
    taskId: "t-1",
    surface: "chat",
    inert: false,
    stopElsewhere: false,
    folded: false,
    control: { kind: "none" },
    livePause: null,
  },
  agentsStrip: null,
  milestoneProgress: null,
  planRevisions: null,
  approval: {
    kind: "sheet",
    action: "/t/t-1/approve",
    digest: "d".repeat(32),
    nonce: "nonce-1",
    returnTo: "/chat?task=t-1",
    sheet: SAMPLE_SHEET,
    passwordless: false,
    folded: false,
  },
  history: null,
  decisions: [],
  previousResult: null,
  publication: null,
};

test("Turbo changes bind the project, version and whole scope selection, with proof for wider access", () => {
  const project = (enabled: boolean, releases = false, canChange = true) => renderWithContext(createElement(TurboSettings, {
    repo: "/projects/shop",
    turbo: { enabled, version: 7, canChange: true, pausedAt: null, pausedBy: null, changed: null,
      releases: { enabled: releases, canChange, active: releases, note: null }, scopes: [
      { id: "read", label: "Read files", enabled: true },
      { id: "edit", label: "Edit files", enabled: false },
      { id: "git", label: "Local git", enabled: true },
    ] },
  }), { passwordless: true });
  const on = project(true);
  const releaseForm = (html: string) => html.split("</form>").find(part => part.includes('name="action" value="releases"'));
  expect(releaseForm(project(false))).toBeUndefined();
  expect(releaseForm(project(true, false, false))).toBeUndefined();
  for (const [html, value] of [[on, "on"], [project(true, true), "off"]] as const) {
    const form = releaseForm(html);
    expect(form).toContain('action="/settings/project/turbo"');
    expect(form).toContain('name="value" value="' + value + '"');
    expect(form).toContain('name="repo" value="/projects/shop"');
    expect(form).toContain('name="version" value="7"');
    expect(form).not.toContain('name="scope"');
    expect(form?.includes('type="password"')).toBe(value === "on");
    if (value === "on") {
      expect(form).toContain('data-k-sform="project-turbo"');
      expect(form).toContain("Changes to sign-in, permissions, security or data still wait for you.");
    }
  }
  for (const [form, proof, scopes] of [
    [project(false), true, ["read", "git"]],
    [on.split("</form>")[0]!, true, []],
    [on.split("</form>")[1]!, false, ["git"]],
    [on.split("</form>")[2]!, true, ["read", "edit", "git"]],
  ] as const) {
    expect(form).toContain('name="repo" value="/projects/shop"');
    expect(form).toContain('name="version" value="7"');
    expect(form.includes('type="password"')).toBe(proof);
    expect([...form.matchAll(/name="scope" value="([^"]+)"/g)].map(match => match[1])).toEqual(scopes);
  }
});

describe("M3 step-up & /control form regressions", () => {
  test("ControlPageView uses /control/setup-preview, /control/setup-approve, and project-instructions proof", () => {
    const setupHtml = renderWithContext(
      createElement(ControlPageView, {
        view: {
          kind: "settings-control",
          sub: "setup",
          setup: {
            repo: "/repo/demo",
            repoName: "demo",
            projects: [{ repo: "/repo/demo", name: "demo" }],
            provider: "claude",
            providers: [["claude", "Claude"]],
            model: "",
            command: "npm test",
            seconds: "300",
            mode: "standard",
            modeWords: "Standard",
            instructionsInstalled: false,
            instructionsNote: null,
            runners: [],
          },
        },
      }),
    );
    expect(setupHtml).toContain('action="/control/setup-preview"');
    expect(setupHtml).not.toContain('action="/control/preview"');

    const previewHtml = renderWithContext(
      createElement(ControlPageView, {
        view: {
          kind: "settings-control",
          sub: "setup-preview",
          setupPreview: {
            repo: "/repo/demo",
            inputs: { provider: "claude", model: "", command: "npm test", seconds: "300" },
            fingerprint: "fp-1",
            nonce: "n-1",
            models: null,
          },
        },
      }),
    );
    expect(previewHtml).toContain('action="/control/setup-approve"');
    expect(previewHtml).not.toContain('action="/control/approve"');
    expect(previewHtml).toContain('data-k-sform="project-setup"');

    const instructionsHtml = renderWithContext(
      createElement(ControlPageView, {
        view: {
          kind: "settings-control",
          sub: "instructions-preview",
          instructionsPreview: {
            repo: "/repo/demo",
            skillPath: "AGENTS.md",
            content: "# Rules",
            fingerprint: "fp-2",
            nonce: "n-2",
          },
        },
      }),
    );
    expect(instructionsHtml).toContain('action="/control/instructions-approve"');
    expect(instructionsHtml).toContain('data-k-sform="project-instructions"');
  });

  test("TaskResumeView honors Passwordless, StepUpContext (SSO), and LocalStepUpContext", () => {
    const view = {
      kind: "task-resume" as const,
      taskId: "t-1",
      taskTitle: "Fix bug",
      run: 3,
      committed: false,
      nonceValue: "nonce-1",
      returnTo: "task" as const,
      blocked: null,
    };
    expect(renderWithContext(createElement(TaskResumeView, { view }))).toContain('type="password"');
    expect(renderWithContext(createElement(TaskResumeView, { view }), { passwordless: true })).not.toContain('type="password"');

    const ssoAsk = renderWithContext(createElement(TaskResumeView, { view }), { stepUp: SSO_UNCONFIRMED });
    expect(ssoAsk).toContain('type="hidden" name="token" value=""');
    expect(ssoAsk).toContain('data-sso-step-up="confirm"');
    expect(ssoAsk).not.toContain('type="password"');

    const ssoDone = renderWithContext(createElement(TaskResumeView, { view }), { stepUp: SSO_CONFIRMED });
    expect(ssoDone).toContain('data-sso-step-up="confirmed"');
    expect(ssoDone).not.toContain('type="password"');

    const local = renderWithContext(createElement(TaskResumeView, { view }), { localStepUp: "/password/set?next=%2Ft%2Ft-1" });
    expect(local).toContain("data-local-step-up");
    expect(local).toContain('href="/password/set?next=%2Ft%2Ft-1"');
    expect(local).not.toContain('type="password"');
  });

  test("KitView github step and GalleryUseView tools-connect honor StepUpContext, LocalStepUpContext, and Passwordless", () => {
    const kitView = {
      kind: "kit" as const,
      kit: { id: "triage", name: "Triage", promise: "Triage issues", flowName: "Triage", agentDesc: "Agent", toolsWords: null },
      repo: "/repo/demo",
      projectName: "demo",
      backHref: "/flows",
      installed: true,
      canSetUp: true,
      said: null,
      problem: null,
      steps: [{ id: "gh", said: "Connect GitHub", done: false, href: null, action: "github" }],
    };
    expect(renderWithContext(createElement(KitView, { view: kitView }))).toContain('type="password"');
    expect(renderWithContext(createElement(KitView, { view: kitView }), { passwordless: true })).not.toContain('type="password"');
    const kitSso = renderWithContext(createElement(KitView, { view: kitView }), { stepUp: SSO_UNCONFIRMED });
    expect(kitSso).toContain('type="hidden" name="password" value=""');
    expect(kitSso).toContain('data-sso-step-up="confirm"');
    expect(kitSso).not.toContain('type="password"');
    const kitLocal = renderWithContext(createElement(KitView, { view: kitView }), { localStepUp: "/password/set" });
    expect(kitLocal).toContain("data-local-step-up");

    const galleryView = {
      kind: "gallery-use" as const,
      template: { id: "issues", name: "Issues", promise: "Handle issues", asks: [] },
      projects: [{ path: "/repo/demo", name: "demo" }],
      repo: "/repo/demo",
      name: "Issues",
      steps: [],
      needsWords: "",
      tools: [{ id: "linear", label: "Linear", state: "open" as const, zones: ["Triage"] }],
      sendResult: { show: false, key: "send-result", title: "Send result", checked: false },
      preview: null,
      problem: null,
      said: null,
      canAct: true,
    };
    // tools-connect is a credential proof: stays visible under Passwordless, swaps under SSO and localStepUp.
    expect(renderWithContext(createElement(GalleryUseView, { view: galleryView }), { passwordless: true })).toContain('type="password"');
    const gallerySso = renderWithContext(createElement(GalleryUseView, { view: galleryView }), { stepUp: SSO_CONFIRMED });
    expect(gallerySso).toContain('type="hidden" name="password" value=""');
    expect(gallerySso).toContain('data-sso-step-up="confirmed"');
    expect(gallerySso).not.toContain('type="password"');
    expect(renderWithContext(createElement(GalleryUseView, { view: galleryView }), { localStepUp: "/password/set" })).toContain("data-local-step-up");
  });

  test("FocusTaskCard and renderFocusTaskMarkup honor StepUpContext and LocalStepUpContext", () => {
    const env = { now: Date.parse("2026-11-30T12:00:00Z"), zone: "UTC", locale: "en-US", width: 1280 };
    expect(renderFocusTaskMarkup(SAMPLE_FOCUS, "csrf-1", env)).toContain('type="password"');

    const ssoAsk = renderFocusTaskMarkup(SAMPLE_FOCUS, "csrf-1", env, { stepUp: SSO_UNCONFIRMED });
    expect(ssoAsk).toContain('type="hidden" name="token" value=""');
    expect(ssoAsk).toContain('data-sso-step-up="confirm"');
    expect(ssoAsk).not.toContain('type="password"');

    const ssoDone = renderWithContext(createElement(FocusTaskCard, { focus: SAMPLE_FOCUS }), { stepUp: SSO_CONFIRMED });
    expect(ssoDone).toContain('data-sso-step-up="confirmed"');
    expect(ssoDone).not.toContain('type="password"');

    const local = renderFocusTaskMarkup(SAMPLE_FOCUS, "csrf-1", env, { localStepUp: "/password/set?next=%2Fchat" });
    expect(local).toContain("data-local-step-up");
    expect(local).toContain('href="/password/set?next=%2Fchat"');
    expect(local).not.toContain('type="password"');
  });
});
