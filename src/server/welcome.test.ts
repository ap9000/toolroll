/**
 * The welcome page (/welcome): its three steps from the one model, in plain words, with each step's acts.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { FormToken } from "../browser/ui/index.js";
import { WelcomeView } from "../browser/views/pages-extra-view.js";
import { GENERIC_FIRST_TASKS, welcomeModel, type WelcomeFacts } from "../first-run.js";
import { welcomeViewData, type SampleProblem } from "./welcome.js";

const base: WelcomeFacts = {
  agents: { claude: "connected", codex: "signed-out" }, inUse: "claude", buildsOn: "claude", canChoose: true,
  projects: [], projectRoot: "/Users/sam/Projects", ready: false, hasTask: false, starters: GENERIC_FIRST_TASKS, platform: "darwin",
};
const render = (facts: Partial<WelcomeFacts> = {}, options: { problem?: SampleProblem | null; canAdd?: boolean; inventory?: "full" | "summary" | "none" } = {}) => {
  const view = welcomeViewData(welcomeModel({ ...base, ...facts }), {
    inventory: options.inventory ?? "full",
    canAdd: options.canAdd ?? true,
    problem: options.problem ?? null,
  });
  const markup = renderToStaticMarkup(
    createElement(FormToken.Provider, { value: "t0k" }, createElement(WelcomeView, { view })),
  );
  const dockAt = markup.indexOf('<div class="k-dock">');
  return {
    body: dockAt === -1 ? markup : markup.slice(0, dockAt),
    primary: dockAt === -1 ? null : markup.slice(dockAt),
  };
};
/** Words these screens never say: the product's inside terms. */
const JARGON = /\b(approvers?|builders?|scopes?|digests?|runners?|lead|leads)\b/i;
const words = (page: string) => page.replace(/<[^>]*>/g, " ");

describe("the welcome page", () => {
  test("three steps, Agent · Project · First task, and no password or phone step", () => {
    const { body } = render();
    expect([...body.matchAll(/data-step="([a-z]+)"/g)].map(one => one[1])).toEqual(["agent", "project", "task"]);
    expect(body).not.toMatch(/password|phone|alerts/i);
    expect(body).not.toMatch(/gemini/i);
  });

  test("every state reads in plain words", () => {
    const states: Partial<WelcomeFacts>[] = [
      {}, { agents: { claude: null, codex: null }, inUse: null }, { agents: { claude: "not-installed", codex: "not-installed" }, inUse: null },
      { inUse: "codex", agents: { claude: "connected", codex: "connected" } },
      { projects: [{ name: "shop", path: "/Users/sam/Projects/shop" }] },
      { projects: [{ name: "shop", path: "/Users/sam/Projects/shop" }], ready: true },
      { projects: [{ name: "shop", path: "/Users/sam/Projects/shop" }], ready: true, hasTask: true },
    ];
    for (const facts of states) {
      for (const problem of [null, "exists", "failed", "no-root", "not-added"] as const) {
        const { body, primary } = render(facts, { problem });
        expect(words(body)).not.toMatch(JARGON);
        if (primary !== null) expect(words(primary)).not.toMatch(JARGON);
      }
    }
  });

  test("Agent: each one's state and exact sign-in command; Use this one posts the existing turn-on for exactly that agent", () => {
    const { body, primary } = render({ agents: { claude: "connected", codex: "connected" }, inUse: null });
    expect(body).toContain('data-agent="claude" data-state="signed-in"');
    expect(body).toMatch(/action="\/settings\/lead\/on"[\s\S]*name="agent" value="claude"[\s\S]*name="return" value="\/welcome"/);
    expect(primary).toContain("Use Claude Code");
    const out = render({ agents: { claude: "signed-out", codex: "not-installed" }, inUse: null }).body;
    expect(out).toContain("claude auth login");
    expect(out).toContain("npm install -g @openai/codex &amp;&amp; codex login");
    expect(out).not.toContain("/settings/lead/on");
  });

  test("other agents found on this computer: listed with their sign-in command or what they still need, nothing to click; who the first task goes to", () => {
    const others = [
      { id: "gemini" as const, name: "Gemini CLI", state: "signed-out" as const, how: null, signIn: "gemini", ready: false, next: "To give it tasks, choose its models in Settings → Models." },
      { id: "opencode" as const, name: "OpenCode", state: "signed-in" as const, how: "login file", signIn: null, ready: false, next: "To give it tasks, check it once with one of its models: run `toolroll agents check opencode --model` followed by the model's name." },
      { id: "cursor" as const, name: "Cursor", state: "not-installed" as const, how: null, signIn: null, ready: false, next: null },
    ];
    const { body } = render({ others });
    expect(body).toContain('data-agent="gemini" data-state="signed-out"');
    expect(body).toMatch(/data-agent="gemini"[\s\S]*?gemini<\/code>/);
    expect(body).toContain("To give it tasks, check it once");
    // Not installed: not listed. Only Claude Code and Codex have buttons.
    expect(body).not.toContain('data-agent="cursor"');
    expect(body.match(/name="agent" value="/g) ?? []).toHaveLength(0);
    expect(words(body)).toContain("Your first task goes to Claude Code.");
  });

  test("this computer's agents are an instance operator's to see: anyone else reads who the first task goes to; a token reads neither", () => {
    const facts = { agents: { claude: "connected" as const, codex: "connected" as const }, inUse: null };
    const full = render(facts);
    expect(full.body).toContain('data-agent="codex"');
    const summary = render(facts, { inventory: "summary" });
    expect(summary.body).not.toMatch(/data-agent=|\/settings\/lead\/on/);
    expect(summary.primary ?? "").not.toContain("/settings/lead/on");
    expect(words(summary.body)).toContain("Your first task goes to Claude Code.");
    const nobody = render({ agents: { claude: "signed-out", codex: "not-installed" }, inUse: null }, { inventory: "summary" });
    expect(words(nobody.body)).toContain("No coding agent can take tasks on this computer yet.");
    expect(nobody.body).not.toContain("claude auth login");
    const token = render(facts, { inventory: "none" });
    expect(token.body).not.toMatch(/data-agent=|Claude Code|Codex/);
  });

  test("a token's page doesn't depend on any sign-in: byte for byte the same whether an agent is signed in or not", () => {
    for (const [hasTask, projects] of [[false, []], [true, [{ name: "shop", path: "/Users/sam/Projects/shop" }]], [false, [{ name: "shop", path: "/Users/sam/Projects/shop" }]]] as const) {
      const pages = (["connected", "signed-out", "not-installed", null] as const).map(state =>
        render({ agents: { claude: state, codex: state === "connected" ? "connected" : "not-installed" }, inUse: null, hasTask, projects: [...projects] }, { inventory: "none" }));
      for (const page of pages.slice(1)) { expect(page.body).toBe(pages[0]!.body); expect(page.primary).toBe(pages[0]!.primary); }
      expect(pages[0]!.body).not.toMatch(/data-done="1"[^>]*data-step="agent"|data-step="agent" data-done="1"/);
    }
  });

  test("the agent in use reads In use with no button; only the other signed-in one offers Use this one, as a secondary act", () => {
    const { body, primary } = render({ agents: { claude: "connected", codex: "connected" }, inUse: "claude" });
    const claude = /data-agent="claude"[\s\S]*?(?=data-agent="codex")/.exec(body)![0];
    expect(claude).toContain("In use");
    expect(claude).not.toMatch(/<button|\/settings\/lead\/on/);
    const codex = body.slice(body.indexOf('data-agent="codex"'));
    expect(codex).toMatch(/name="agent" value="codex"/);
    expect(codex.slice(0, codex.indexOf("</form>"))).not.toContain("k-btn-primary");
    expect(primary ?? "").not.toContain("Use ");
  });

  test("Project: a folder, GitHub and the sample; a failed sample says so in fixed words", () => {
    const { body, primary } = render({ agents: { claude: "signed-out", codex: "signed-out" }, inUse: null });
    expect(body).toContain('href="/projects?return=%2Fwelcome"');
    expect(body).toContain('href="/projects/github"');
    expect(body).toMatch(/action="\/welcome\/sample"/);
    expect(body).toContain("/Users/sam/Projects/toolroll-sample");
    expect(primary).toContain("Add a folder");
    expect(render({}, { problem: "exists" }).body).toContain('role="alert"');
    // Someone who can't add projects sees no adding acts but the folder link; no folder means no sample.
    expect(render({}, { canAdd: false }).body).not.toMatch(/\/welcome\/sample|\/projects\/github/);
    expect(render({ projectRoot: null }).body).not.toContain("/welcome/sample");
  });

  test("First task: starters link to New task with the words drafted; nothing here files a task", () => {
    const { body, primary } = render({ projects: [{ name: "shop", path: "/p/shop" }], ready: true });
    for (const one of GENERIC_FIRST_TASKS) expect(body).toContain(`href="/tasks/new?text=${encodeURIComponent(one.draft)}"`);
    expect(body).not.toContain("/tasks/add");
    expect(primary).toContain("Write a task");
  });

  test("a long project name and path stay in the page's words, escaped", () => {
    const long = `${"a-very-long-project-name-".repeat(6)}<b>`;
    const { body } = render({ projects: [{ name: long, path: `/Users/sam/Projects/${long}` }] });
    expect(body).toContain("a-very-long-project-name-a-very-long-project-name-");
    expect(body).not.toContain("<b>");
  });
});
