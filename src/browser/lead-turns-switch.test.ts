// @vitest-environment happy-dom
/**
 * Settings → Lead form: changing the Provider select from a direct API provider to a subscription clears the
 * Daily turns input to blank unless the person typed in that field in this form, while preserving an opted-in
 * subscription cap across subscription switches.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FormToken, Passwordless } from "./ui/index.js";
import { LeadPageView } from "./views/settings-pages-view.js";
import type { LeadViewData } from "./views/settings-types.js";

function leadData(current: LeadViewData["current"]): LeadViewData {
  const subscription = current !== null && current.provider !== "anthropic-api" && current.provider !== "openrouter-api";
  return {
    facts: {
      keyFacts: [
        { provider: "anthropic-api", state: "stored", tail: "…1234" },
        { provider: "openrouter-api", state: "none", tail: null },
      ],
      openrouterModels: null,
      codexEfforts: { astra: ["high"] },
      claudeEfforts: ["low", "medium", "high", "xhigh", "max"],
      csrf: "0".repeat(64),
      returnTo: "/settings/lead",
    },
    current,
    signedIn: "Claude Code",
    command: "claude login",
    words: subscription ? "your Claude Code sign-in" : null,
    subscription,
    models: ["default", "claude-sonnet-5"],
    modelLabels: [
      ["default", "default"],
      ["claude-sonnet-5", "claude-sonnet-5"],
    ],
    keyWords: "One stored key",
    subagents: [],
    subagentMode: false,
  };
}

let root: Root | null = null;
let host: HTMLElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ directions: [] }), { status: 200, headers: { "content-type": "application/json" } })),
  );
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function renderLead(current: LeadViewData["current"]) {
  await act(async () => {
    root ??= createRoot(host);
    root.render(
      createElement(
        FormToken.Provider,
        { value: "0".repeat(64) },
        createElement(
          Passwordless.Provider,
          { value: true },
          createElement(LeadPageView, { data: leadData(current), said: null, problem: null }),
        ),
      ),
    );
  });
  const form = host.querySelector<HTMLFormElement>("#lead-config-form")!;
  const provider = host.querySelector<HTMLSelectElement>("#lead-provider")!;
  const turns = host.querySelector<HTMLInputElement>("#lead-turns")!;
  return { form, provider, turns };
}

function selectValue(select: HTMLSelectElement, value: string) {
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function typeValue(input: HTMLInputElement, value: string) {
  act(() => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("Settings → Lead provider switch turn-limit clearing", () => {
  test("changing Provider directly from anthropic-api (50) to claude-subscription clears Daily turns to blank and marks the form dirty", async () => {
    const { form, provider, turns } = await renderLead({
      provider: "anthropic-api",
      model: "claude-sonnet-5",
      weeklyCeilingMicrousd: 25_000_000,
      dailyTurns: 50,
    });
    expect(provider.value).toBe("anthropic-api");
    expect(turns.value).toBe("50");

    selectValue(provider, "claude-subscription");
    expect(turns.value).toBe("");
    expect(form.hasAttribute("data-dirty")).toBe(true);
    expect(new FormData(form).get("daily-turns")).toBe("");
  });

  test("switching API → API keeps Daily turns, then API → subscription clears it to blank", async () => {
    const { form, provider, turns } = await renderLead({
      provider: "anthropic-api",
      model: "claude-sonnet-5",
      weeklyCeilingMicrousd: 25_000_000,
      dailyTurns: 50,
    });

    selectValue(provider, "openrouter-api");
    expect(turns.value).toBe("50");

    selectValue(provider, "codex-subscription");
    expect(turns.value).toBe("");
    expect(form.hasAttribute("data-dirty")).toBe(true);
    expect(new FormData(form).get("daily-turns")).toBe("");
  });

  test("typing a value in Daily turns before switching from direct API to subscription preserves the typed value", async () => {
    const { form, provider, turns } = await renderLead({
      provider: "anthropic-api",
      model: "claude-sonnet-5",
      weeklyCeilingMicrousd: 25_000_000,
      dailyTurns: 50,
    });
    expect(turns.value).toBe("50");

    typeValue(turns, "20");
    expect(turns.value).toBe("20");

    selectValue(provider, "claude-subscription");
    expect(turns.value).toBe("20");
    expect(new FormData(form).get("daily-turns")).toBe("20");
  });

  test("switching between subscription providers keeps an opted-in subscription turn cap", async () => {
    const { form, provider, turns } = await renderLead({
      provider: "codex-subscription",
      model: "default",
      weeklyCeilingMicrousd: 0,
      dailyTurns: 25,
    });
    expect(provider.value).toBe("codex-subscription");
    expect(turns.value).toBe("25");

    selectValue(provider, "claude-subscription");
    expect(turns.value).toBe("25");
    expect(new FormData(form).get("daily-turns")).toBe("25");
    const same = { provider: "codex-subscription", model: "astra", dailyTurns: 25, weeklyCeilingMicrousd: 0 };
    const missing = await renderLead({ ...same, effortUnavailable: true });
    typeValue(missing.turns, "23");
    expect(missing.provider.value).toBe("codex-subscription");
    expect(new FormData(form).get("effort")).toBeNull();
    selectValue(form.querySelector<HTMLSelectElement>('select[aria-label="Effort"]')!, "high");
    expect(new FormData(form).get("effort")).toBe("high");
    await renderLead({ ...same, provider: "claude-subscription", model: "haiku", effort: "medium" });
    expect(new FormData(form).get("effort")).toBe("medium");
    expect(form.querySelector('option[value="max"]')).toBeNull();
  });
});
