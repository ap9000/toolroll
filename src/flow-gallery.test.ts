/**
 * The flow gallery: Flows → New and Settings → Flows show every template grouped, each is created from its page
 * with sample answers (its zones, triggers and scripts, exactly as previewed), and every template validates and
 * never merges without a person — against a real store and a real console.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "./store.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { describeTrigger, triggerConfigOf } from "./flow-triggers.js";
import { saveScript } from "./flow-scripts.js";
import { advanceFlows, flowDefinitionOf } from "./flow-engine.js";
import { reachableWithout } from "./flow-reach.js";
import { validateFlowDefinition } from "./flows.js";
import { NewFlowView, GalleryUseView } from "./browser/views/flows-extra-view.js";
import { newFlowViewData, galleryUseViewData } from "./server/flows.js";
import { BLANK, buildFromGallery, galleryAdmitsAnyone, GALLERY, galleryDiagram, galleryToolsOf, LINEAR_KEY, previewGallery, useGalleryTemplate, SEND_RESULT, type GalleryAnswers } from "./flow-gallery.js";
import { codeOutput } from "./flow-code.js";
import { addToolTo, setToolSecrets } from "./project-tools.js";
import { connectedSpec, connectionsOf, ONE_CLICK } from "./mcp-connect.js";

const T0 = new Date("2026-10-01T09:00:00.000Z");
/** Sample answers a person might give, none of them the defaults. */
const SAMPLE: GalleryAnswers = { label: "bug-report", branch: "release", time: "23:00", schedule: "weekdays 03:00", command: "npm run journeys -- --real-models", outdated: "pip", team: "web" };
let dir: string, repo: string, plain: string, store: Store;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-gallery-")));
  repo = join(dir, "shop");
  plain = join(dir, "notes");
  mkdirSync(repo);
  mkdirSync(plain);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://github.com/alex/shop.git"]);
  execFileSync("git", ["init", "-q", plain]);
  store = openStore(join(dir, "orders.db"));
  store.upsertProject(repo, "shop", T0, { remoteUrl: "https://github.com/alex/shop.git" });
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

describe("flow gallery", () => {
  test("c2: every template validates, its triggers check out, and nothing merges without a person", () => {
    for (const template of [...GALLERY, BLANK]) {
      for (const answers of [{}, SAMPLE]) {
        const preview = previewGallery(store, template, repo, answers, "alex");
        const { definition } = preview.built;
        expect(validateFlowDefinition(JSON.parse(JSON.stringify(definition))), template.id).toEqual(definition);
        expect(preview.startsFrom, template.id).toHaveLength(template.triggers.length);
        expect(preview.built.does.join(" "), template.id).not.toMatch(/\{\{/);
        expect(JSON.stringify(preview.built.triggers), template.id).not.toMatch(/\{\{(ask|script|github)/);
        // No template merges anything; a pull request it opens waits for a person.
        expect(definition.stages.filter(one => one.merge !== undefined), template.id).toEqual([]);
        expect(preview.built.never, template.id).toMatch(/^(Never|Does nothing)/);
        // Every new template's pull requests open only after a person decided or chose (the plane review's fix, and a build asked for
        // by a button, a labelled issue or a failed deploy, is a task under the usual approvals).
        if (!["morning-plane-review", "issues-to-prs", "figma-to-pr", "linear-to-prs", "failed-deploy"].includes(template.id)) {
          const unapproved = reachableWithout(definition.stages, definition.start, one => one.kind === "approval" || one.kind === "choose");
          expect(definition.stages.filter(one => one.kind === "pull-request" && unapproved.has(one.id)).map(one => one.id), template.id).toEqual([]);
        }
      }
      expect(validateFlowDefinition(galleryDiagram(template))).toBeTruthy();
    }
    // Answers fill in where they belong; bad ones are refused in plain words.
    const bash = buildFromGallery(store, GALLERY.find(one => one.id === "overnight-bug-bash")!, repo, SAMPLE);
    expect(bash.definition.stages[0]).toMatchObject({ kind: "wait", wait: { for: "hours", from: "23:00", to: "06:00" } });
    expect(bash.triggers).toEqual([{ kind: "github", watch: "issues", label: "bug-report" }]);
    expect(bash.does[0]).toBe("Watches issues labelled “bug-report” in alex/shop, from people with write access.");
    const issues = GALLERY.find(one => one.id === "issues-to-prs")!;
    const original = previewGallery(store, issues, repo, SAMPLE, "alex");
    store.upsertProject(repo, "shop", T0, { remoteUrl: "https://github.com/shop/other.git" });
    expect(previewGallery(store, issues, repo, SAMPLE, "alex").digest).not.toBe(original.digest);
    const input = { by: "alex", now: T0, dir, previewed: original.digest };
    expect(useGalleryTemplate(store, issues, repo, SAMPLE, input).ok).toBe(false);
    expect(store.listFlows([repo])).toHaveLength(0);
    store.upsertProject(repo, "shop", T0, { remoteUrl: "https://github.com/alex/shop.git" });
    for (const template of [...GALLERY, BLANK]) {
      const preview = previewGallery(store, template, repo, SAMPLE, "alex");
      // Named after the preview was drawn: the name is typed beside the button, so it creates at once.
      const installed = useGalleryTemplate(store, template, repo, SAMPLE, { ...input, previewed: preview.digest, name: `My ${template.name}`,
        ...(galleryAdmitsAnyone(template) ? { widening: "proved" as const } : {}) });
      if (!installed.ok) throw Error(installed.said);
      expect(store.getFlow(installed.flow)!.name).toBe(`My ${template.name}`);
      const starts = store.flowTriggers(installed.flow).map(row => describeTrigger(triggerConfigOf(row)!, store));
      expect(starts, template.id).toEqual(preview.startsFrom);
      expect(flowDefinitionOf(store.getFlow(installed.flow)!), template.id).toEqual(preview.built.definition);
    }
    const upkeep = buildFromGallery(store, GALLERY.find(one => one.id === "weekly-upkeep")!, repo, SAMPLE);
    expect(upkeep.scripts[0]!.body).toContain("pip list --outdated");
    const reviewed = previewGallery(store, upkeep.template, repo, SAMPLE, "alex");
    // What each switch can add is on the page that creates it, all off.
    for (const [option, steps] of [["Skip major bumps", "Update them"], ...["Security audit", "CLI versions", "Swift packages"].map(one => [one, "Update them and Do the extras"])]) expect(reviewed.steps.join("\n")).toMatch(new RegExp(`Option · ${option}, for ${steps}\\nOn → adds “.+”\\nOff \\(set now\\) → adds nothing`));
    const script = upkeep.scripts[0]!;
    expect(saveScript(store, repo, { ...script, timeoutMinutes: 5 }, "alex", T0).ok).toBe(true);
    expect(useGalleryTemplate(store, upkeep.template, repo, SAMPLE, { ...input, previewed: reviewed.digest }).ok).toBe(false);
    expect(upkeep.does[0]).toBe("Checks for outdated pip packages every weekday at 03:00, with no AI.");
    expect(() => buildFromGallery(store, GALLERY.find(one => one.id === "fix-ci")!, repo, { branch: "no spaces please" })).toThrow("That branch name isn't valid.");
    expect(() => buildFromGallery(store, GALLERY.find(one => one.id === "nightly-journeys")!, repo, { schedule: "whenever" })).toThrow("Say when like");
    expect(() => buildFromGallery(store, GALLERY.find(one => one.id === "fix-ci")!, plain, {})).toThrow("doesn't have this project's GitHub address yet");
  });

  test("Weekly upkeep does an option's work even when every package is current, and nothing at all with them off", () => {
    const { definition } = buildFromGallery(store, GALLERY.find(one => one.id === "weekly-upkeep")!, repo, SAMPLE);
    // The packages are current: the check passed, and this is where it leads.
    const current = definition.stages.find(one => one.id === "outdated")!.next!;
    const run = (on: string[]) => {
      const options = definition.options!.map(one => ({ ...one, value: on.includes(one.id) ? "on" : "off" }));
      const flow = store.createFlow({ repo, name: `Upkeep ${on.join()}`, by: "alex", definitionJson: JSON.stringify({ ...definition, options }) }, T0);
      const card = store.addFlowCard({ flow, title: "This week", description: null, stage: current, by: "alex", byKind: "person" }, T0);
      for (let pass = 0; pass < 2; pass++) advanceFlows(store, repo, T0);
      const { state, task } = store.getFlowCard(card)!;
      return { state, goal: task === null ? null : store.getScope(task)!.goal };
    };
    for (const off of [[], ["skip-major"]]) expect(run(off)).toEqual({ state: "done", goal: null });
    for (const [id, says] of [["security", "security audit"], ["cli-versions", "command-line tools"], ["swift-packages", "Swift packages"]] as const) {
      const { state, goal } = run([id]);
      expect(state).toBe("active");
      expect(goal).toContain(says);
      expect(goal).not.toContain("What's outdated");
    }
  });

  test("c2: the integration templates put each tool to work: existing zones and triggers, a person decides, research only reads, nothing merges", () => {
    // Each: its tools, the zones that use them, its zones in order, and how cards start.
    const TEN: Record<string, { tools: string[]; uses: string[]; kinds: string[]; trigger: string }> = {
      "ui-inspiration": { tools: ["mobbin"], uses: ["Find examples"], kinds: ["report", "choose", "task", "pull-request", "send", "done"], trigger: "schedule" },
      "metrics-digest": { tools: ["posthog"], uses: ["Read the numbers"], kinds: ["report", "send", "done"], trigger: "schedule" },
      "fix-drop-off": { tools: ["posthog"], uses: ["Find the drop-off"], kinds: ["report", "choose", "task", "pull-request", "send", "done"], trigger: "schedule" },
      "outage-to-cause": { tools: ["betterstack"], uses: ["Find the cause"], kinds: ["report", "choose", "task", "pull-request", "done"], trigger: "webhook" },
      "figma-to-pr": { tools: ["figma-desktop"], uses: ["Build the frame"], kinds: ["task", "pull-request", "send", "done"], trigger: "button" },
      "worker-errors": { tools: ["cloudflare"], uses: ["Read the errors", "Find the cause"], kinds: ["report", "sort", "report", "choose", "task", "pull-request", "done", "done"], trigger: "schedule" },
      "failed-deploy": { tools: ["vercel"], uses: ["Find the cause"], kinds: ["report", "task", "pull-request", "send", "done"], trigger: "webhook" },
      "linear-to-prs": { tools: ["linear"], uses: ["Comment on the issue"], kinds: ["task", "pull-request", "check", "tool", "done"], trigger: "linear" },
      "support-to-fix": { tools: ["intercom"], uses: ["Rank the bugs"], kinds: ["report", "choose", "task", "pull-request", "send", "done"], trigger: "schedule" },
      "error-to-fix": { tools: ["sentry"], uses: ["Find the cause"], kinds: ["sort", "report", "task", "approval", "pull-request", "inbox", "done", "done"], trigger: "webhook" },
    };
    const tooled = GALLERY.filter(one => (one.tools ?? []).length > 0);
    expect(tooled.map(one => one.id).sort()).toEqual(Object.keys(TEN).sort());
    for (const template of tooled) {
      const want = TEN[template.id]!;
      // A tool is a one-click service or the Figma desktop app, nothing else.
      expect(template.tools, template.id).toEqual(want.tools);
      for (const tool of template.tools!) expect([...ONE_CLICK.map(one => one.id), "figma-desktop"], template.id).toContain(tool);
      // Laid out from steps by flowFromSteps, never drawn by hand.
      expect(template.steps, template.id).toBeDefined();
      expect(template.definition, template.id).toBeUndefined();
      const preview = previewGallery(store, template, repo, SAMPLE, "alex");
      const { definition, triggers } = preview.built;
      expect(definition.stages.map(one => one.kind), template.id).toEqual(want.kinds);
      expect(triggers.map(one => one["kind"]), template.id).toEqual([want.trigger]);
      expect(preview.startsFrom, template.id).toHaveLength(1);
      expect(definition.stages.some(one => one.merge !== undefined), template.id).toBe(false);
      expect(template.never, template.id).toMatch(/^Never/);
      // Its preview names its tools, the zones that use them, and that this project hasn't connected them.
      expect(preview.tools, template.id).toEqual(want.tools.map(id => ({ id, label: expect.any(String), state: "open", zones: want.uses })));
      for (const state of ["unreachable", "unchecked", "sign-in"] as const) {
        expect(galleryToolsOf(template, definition, want.tools.map(id => ({ id, state }))).map(row => row.state)).toEqual(want.tools.map(() => state));
      }
      // Research names its tool and only reads.
      for (const stage of definition.stages.filter(one => one.kind === "report")) {
        expect(stage.instructions, `${template.id} ${stage.id}`).toMatch(/[Rr]ead only/);
        expect(want.uses, `${template.id} ${stage.id}`).toContain(stage.title);
      }
      // A person decides with a choice: each has a way to build and a way to ignore, and a reply goes to the build.
      for (const stage of definition.stages.filter(one => one.kind === "choose")) {
        expect(stage.options!.map(one => one.label).at(-1), template.id).toBe("Ignore");
        expect(definition.stages.find(one => one.id === stage.onFail)?.kind, template.id).toBe("task");
      }
    }
    // Answers land: a weekly schedule, a Linear team and label, the comment through Linear's own tool.
    const linear = buildFromGallery(store, GALLERY.find(one => one.id === "linear-to-prs")!, repo, SAMPLE);
    expect(linear.triggers).toEqual([{ kind: "linear", team: "WEB", label: "bug-report" }]);
    expect(linear.definition.stages.find(one => one.kind === "tool")!.tool).toEqual({ server: "linear", name: "create_comment", args: JSON.stringify({ issueId: "{{stage.issue-key}}", body: "A pull request is ready: {{stage.pull-request}}" }) });
    // The issue key comes from the card's source as the Linear trigger stored it, never guessed: none skips the comment.
    const key = linear.definition.stages.find(one => one.id === "issue-key")!;
    expect(key).toMatchObject({ kind: "check", runIn: "folder", routes: [{ answer: "Found", to: "comment" }, { answer: "None", to: "done" }] });
    expect(linear.scripts).toEqual([expect.objectContaining({ name: "linear-issue-key", body: LINEAR_KEY })]);
    const keyOf = (source: unknown, description: string) => codeOutput(execFileSync("/bin/sh", ["-c", LINEAR_KEY], { input: JSON.stringify({
      card: { id: 1, title: "Fix it", description, email: null, note: null, owner: "alex", source },
      outputs: { build: { zone: "Build it", text: '"source":{"kind":"linear","label":"Linear ENG-999"}' } } }), encoding: "utf8" }), {});
    expect(keyOf({ kind: "linear", label: "Linear ENG-123", url: "https://linear.app/x/issue/ENG-123" }, "From Linear ENG-123:\n\nIt breaks.")).toEqual({ output: "ENG-123", goTo: "Found" });
    expect(keyOf(null, "Mentions ENG-77 and \"label\":\"Linear ENG-55\"")).toEqual({ output: "none", goTo: "None" });
    expect(keyOf({ kind: "github", label: "Linear ENG-1", url: null }, "")).toEqual({ output: "none", goTo: "None" });
    expect(() => buildFromGallery(store, GALLERY.find(one => one.id === "linear-to-prs")!, repo, { team: "eng team" })).toThrow("Say the Linear team as its short key, like ENG.");
    expect(buildFromGallery(store, GALLERY.find(one => one.id === "metrics-digest")!, repo, SAMPLE).triggers).toEqual([{ kind: "schedule", schedule: expect.stringMatching(/^weekdays 03:00/), title: "Metrics digest" }]);
    // Connected, the preview says so and names no missing tool.
    expect(addToolTo(store, repo, connectedSpec("posthog")!, "connected by signing in", "alex", T0, { home: dir })).toMatchObject({ ok: true });
    const previewTools = () => previewGallery(store, GALLERY.find(one => one.id === "metrics-digest")!, repo, {}, "alex", dir).tools;
    expect(previewTools()[0]?.state).toBe("not-connected");
    setToolSecrets(repo, "posthog", { OAUTH_ACCESS_TOKEN: "fixture" }, dir);
    expect(previewTools()[0]?.state).toBe("unchecked");
    store.recordProjectToolTest(repo, "posthog", JSON.stringify({ at: T0.toISOString(), ok: true, tools: [], problem: null }));
    expect(previewTools()).toEqual([{ id: "posthog", label: "PostHog", state: "connected", zones: ["Read the numbers"] }]);
    // The card: each tool's mark and state for the chosen project; without one, the mark alone.
    const emptyRecipes = { error: null, rows: [], project: null, projectName: null, revision: 0, recent: [] };
    const html = renderToStaticMarkup(createElement(NewFlowView, {
      view: newFlowViewData({ store, repo, projects: [{ path: repo, name: "shop" }], canUse: true, group: "all", connections: connectionsOf(store, repo, dir), ask: { value: "", error: null }, recipes: emptyRecipes, starters: null, said: null, problem: null }),
    }));
    expect(html).toMatch(/<li data-tool="posthog" data-state="connected"[^>]*><span class="brand-mark" data-connected="true" aria-hidden="true">/);
    expect(html).toMatch(/<li data-tool="figma-desktop" data-state="open"[^>]*><span class="brand-mark" data-connected="false" aria-hidden="true"><svg/);
    const unchosen = renderToStaticMarkup(createElement(NewFlowView, {
      view: newFlowViewData({ store, repo: null, projects: [{ path: repo, name: "shop" }], canUse: true, group: "all", connections: connectionsOf(store, repo, dir), ask: { value: "", error: null }, recipes: emptyRecipes, starters: null, said: null, problem: null }),
    }));
    expect(unchosen).toContain('<li data-tool="posthog" data-state="unknown">');
  });

  test("c1: the gallery shows the templates grouped, and each is created from its page with sample answers", async () => {
    const alex = addApprover(store, "alex", T0);
    if (!alex.ok) throw new Error("alex");
    store.upsertProject(repo, "shop", T0);
    const server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repo, configDir: dir });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address !== "object") throw new Error("listen");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const cookie = (await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: alex.token }), redirect: "manual" }))
        .headers.getSetCookie().map(one => one.split(";")[0]!).find(one => one.startsWith("standing-orders_session="))!;
      const get = async (path: string) => (await fetch(`${base}${path}`, { headers: { cookie } })).text();
      const post = (path: string, form: Record<string, string>) => fetch(`${base}${path}`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, redirect: "manual", body: new URLSearchParams(form) });

      // Flows → New renders a Use this for every template.
      const gallery = await get("/flows/new");
      expect(gallery.match(/aria-label="Use [^"]+"><span class="k-face">Use this<\/span><\/a>/g)!.length).toBeGreaterThanOrEqual(GALLERY.length);
      for (const template of GALLERY) expect(gallery).toContain(`href="/flows/new/${template.id}?repo=${encodeURIComponent(repo)}"`);
      // Settings → Flows lands on New flow's starter flows, beside the templates.
      const settings = await get(`/settings/flows?repo=${encodeURIComponent(repo)}`);
      expect(settings).toContain('data-starter="ci-fix"');
      expect(await get(`/flows/new?repo=${encodeURIComponent(repo)}`)).toContain(`href="/flows/new/weekly-upkeep?repo=${encodeURIComponent(repo)}"`);

      // Each template, from its page: preview the sample answers, then create exactly that.
      for (const template of [...GALLERY, BLANK]) {
        const page = await get(`/flows/new/${template.id}?repo=${encodeURIComponent(repo)}`);
        expect(page, template.id).toContain("What it will do");
        expect(page, template.id).toContain(template.never.replace(/'/g, "&#x27;"));
        const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
        const answers = Object.fromEntries(template.asks.map(ask => [ask.key, SAMPLE[ask.key]!]));
        const previewed = await post(`/flows/new/${template.id}`, { csrf, repo, name: "", intent: "preview", ...answers });
        expect(previewed.status, template.id).toBe(200);
        const shown = await previewed.text();
        const digest = /name="previewed" value="([^"]*)"/.exec(shown)![1]!;
        expect(digest, template.id).not.toBe("");
        const before = store.listFlows([repo]).length;
        // A template that brings in items from anyone takes the password (chat-management.md §0a.3).
        if (galleryAdmitsAnyone(template)) {
          const unproved = await post(`/flows/new/${template.id}`, { csrf, repo, name: "", intent: "create", previewed: digest, ...answers });
          expect(await unproved.text(), template.id).toContain("Enter your Toolroll password");
        }
        const made = await post(`/flows/new/${template.id}`, { csrf, repo, name: "", intent: "create", previewed: digest, ...answers, ...(galleryAdmitsAnyone(template) ? { password: alex.token } : {}) });
        expect(made.status, template.id).toBe(303);
        const flow = store.getFlow(Number(/^\/flows\/(\d+)$/.exec(made.headers.get("location") ?? "")?.[1]))!;
        expect(store.listFlows([repo])).toHaveLength(before + 1);
        expect(flow, template.id).toMatchObject({ name: template.name, owner: "alex", state: "active" });
        const definition = flowDefinitionOf(flow)!;
        expect(definition, template.id).toEqual(buildFromGallery(store, template, repo, answers).definition);
        const triggers = store.flowTriggers(flow.id).map(one => JSON.parse(one.configJson) as Record<string, unknown>);
        expect(triggers.map(one => one["kind"]), template.id).toEqual(template.triggers.map(one => one["kind"]));
        for (const trigger of triggers) expect(trigger["zone"], template.id).toBe(definition.start);
        for (const stage of definition.stages.filter(one => one.kind === "check")) expect(store.flowScript(repo, stage.script!), template.id).not.toBeNull();
      }
      // The answers landed where they belong.
      const byName = (name: string) => store.listFlows([repo]).find(one => one.name === name)!;
      expect(store.flowTriggers(byName("Fix failing CI").id).map(one => JSON.parse(one.configJson))).toEqual([expect.objectContaining({ kind: "github", watch: "checks", branch: "release", repo: "alex/shop" })]);
      expect(store.flowTriggers(byName("Dependency PR babysitter").id).map(one => JSON.parse(one.configJson))).toEqual([expect.objectContaining({ watch: "pulls", label: "bug-report", from: "anyone" })]);
      expect(store.flowTriggers(byName("Nightly real-model journeys").id).map(one => JSON.parse(one.configJson))).toEqual([expect.objectContaining({ kind: "schedule", schedule: expect.stringMatching(/^weekdays:03:00(@.+)?$/), title: "Nightly journeys" })]);
      expect(store.flowScript(repo, "nightly-journeys")).toMatchObject({ body: "npm run journeys -- --real-models", timeoutMinutes: 60 });
      expect(store.flowTriggers(byName("Morning plane review").id).map(one => JSON.parse(one.configJson))).toEqual([expect.objectContaining({ kind: "plane-review", schedule: expect.stringMatching(/^daily:23:00/) })]);
      expect(store.flowTriggers(byName("Error to fix").id).map(one => JSON.parse(one.configJson))).toEqual([expect.objectContaining({ kind: "webhook", sender: "sentry", titleField: null })]);

      // Answers changed after the preview are previewed again, not made.
      const page = await get(`/flows/new/fix-ci?repo=${encodeURIComponent(repo)}`);
      const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
      const stale = /name="previewed" value="([^"]*)"/.exec(page)![1]!;
      const count = store.listFlows([repo]).length;
      const changed = await post("/flows/new/fix-ci", { csrf, repo, name: "", intent: "create", previewed: stale, branch: "develop" });
      expect(changed.status).toBe(200);
      expect(await changed.text()).toContain("This workflow changed. Check the preview before creating it.");
      expect(store.listFlows([repo])).toHaveLength(count);
      // "Send me the result": off by default on every template's page; ticked, the flow ends with it.
      const research = await get(`/flows/new/research?repo=${encodeURIComponent(repo)}`);
      expect(research).toContain(`<input type="checkbox" data-send-result="" name="send-result" value="yes"/><span>Send me the result`);
      const ticked = await post("/flows/new/research", { csrf, repo, name: "Answers", intent: "preview", "send-result": "yes" });
      const tickedPage = await ticked.text();
      expect(tickedPage).toMatch(/<input type="checkbox"[^>]*data-send-result=""[^>]*checked=""/);
      expect(tickedPage).toContain(SEND_RESULT.does);
      const made = await post("/flows/new/research", { csrf, repo, name: "Answers", intent: "create", "send-result": "yes", previewed: /name="previewed" value="([^"]*)"/.exec(tickedPage)![1]! });
      expect(made.status).toBe(303);
      const answers = flowDefinitionOf(store.getFlow(Number(/^\/flows\/(\d+)$/.exec(made.headers.get("location") ?? "")?.[1]))!)!;
      expect(answers.stages.map(one => [one.id, one.kind, one.next])).toEqual([["inbox", "inbox", "research"], ["research", "report", "check"], ["check", "approval", "share"], ["share", "notify", "send-result"], ["send-result", "send", "done"], ["done", "done", null]]);
      // A project with no recorded GitHub address can't use a GitHub template: the page says why and offers no Create.
      const fixCi = GALLERY.find(one => one.id === "fix-ci")!;
      let problem = "";
      try { previewGallery(store, fixCi, plain, {}, "alex"); } catch (error) { problem = (error as Error).message; }
      const offGitHub = renderToStaticMarkup(createElement(GalleryUseView, {
        view: galleryUseViewData({ template: fixCi, projects: [plain], repo: plain, answers: {}, name: fixCi.name, preview: null, problem, diagram: galleryDiagram(fixCi), tools: galleryToolsOf(fixCi, galleryDiagram(fixCi), null), said: null, canAct: true }),
      }));
      expect(offGitHub).toContain("Toolroll doesn&#x27;t have this project&#x27;s GitHub address yet.");
      expect(offGitHub).not.toContain('value="create"');
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
