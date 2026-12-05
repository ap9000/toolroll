/** Settings → Agents' OpenRouter record: when OpenRouter refused /credits and no management key is saved, one short
 * line under the record says so, and the command to fix it stays inside the record's "Manage" disclosure. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { FormToken } from "./browser/ui/index.js";
import { SettingsHomeView } from "./browser/views/settings-home-view.js";
import { OPENROUTER_CREDITS_HINT, type ProviderFacts, type SettingsFacts } from "./settings-data.js";

const render = (providers: ProviderFacts[]): string => renderToStaticMarkup(createElement(FormToken.Provider, { value: "c" }, createElement(SettingsHomeView, { group: "agents", facts: {
  name: "alex", approver: true, operator: true, browser: true, installation: true, said: null, problem: null, theme: "system", accent: "#000000",
  version: null, permission: null, quality: null, providers, workers: [], updates: null, firstResult: null, chat: null, messaging: null,
  push: null, digest: null, telegram: { state: "", current: "", delivery: null, failing: false }, email: null, phone: null, projects: [],
  people: null, passwordless: false, sso: null, access: { sessions: 0, tokens: 0 }, backup: null, local: null, advanced: { on: false, canChange: true },
} satisfies SettingsFacts })));

const openrouter = (hint?: ProviderFacts["hint"]): ProviderFacts => ({
  provider: "openrouter", name: "OpenRouter", tone: "ok", words: "API key saved", connection: null, usage: "Uses the API key · key stored",
  envName: "OPENROUTER_API_KEY", subscriptionCapable: false, mode: "api-key", set: true, ...(hint === undefined ? {} : { hint }),
});

test("the hint is one line under the OpenRouter record, with the save command only inside its disclosure", () => {
  const html = render([openrouter(OPENROUTER_CREDITS_HINT)]);
  expect(html).toContain(`<div class="k-srec-w">${OPENROUTER_CREDITS_HINT.line}</div>`);
  expect(html.split(OPENROUTER_CREDITS_HINT.line)).toHaveLength(2);
  const disclosure = html.slice(html.indexOf("<details"), html.indexOf("</details>"));
  expect(disclosure).toContain(OPENROUTER_CREDITS_HINT.command.replace("<", "&lt;"));
  expect(html.split("openrouter-management")).toHaveLength(2);
});

test("without the hint the record is unchanged: no line, no command", () => {
  for (const html of [render([openrouter()]), render([openrouter(null)])]) {
    expect(html).not.toContain("k-srec-w");
    expect(html).not.toContain("management key");
  }
});
