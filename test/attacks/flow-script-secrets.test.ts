/**
 * Attack: get a saved secret, or a browser, to a script no person saw it with. An agent changes which script a step
 * runs, or what a script does, and the step's secrets and browser go along. Guard: a step changed by an agent keeps
 * them only for the script they were given for, and the card a person approves names what each script gets. What a token
 * may give: flow-saved-secrets.test.ts.
 */
import fc from "fast-check";
import { beforeEach, describe, expect, test } from "vitest";
import { prepareSharedAction } from "../../src/chat-actions.js";
import { proposalPreview } from "../../src/chat-channel.js";
import { flowDefinitionOf } from "../../src/flow-engine.js";
import { saveScript } from "../../src/flow-scripts.js";
import { flowFromSteps, flowTerms, validateFlowDefinition, type FlowDefinition, type FlowStage } from "../../src/flows.js";
import { confirmLeadProposal } from "../../src/lead-doors.js";
import { executeLeadTool } from "../../src/lead-tools.js";
import { verifyApproverStanding, type VerifiedApprover } from "../../src/principal.js";
import type { Store } from "../../src/store.js";
import { PROPERTY } from "../property.js";
import { T0, useFlowPlane } from "./flow-fixture.js";

const plane = useFlowPlane("script-secrets");
let store: Store, repo: string, who: VerifiedApprover, flow: number;
const KEEP = [{ id: "ask", title: "Ask", kind: "inbox" }];

beforeEach(() => {
  ({ store, repo } = plane);
  for (const name of ["restock", "report"]) expect(saveScript(store, repo, { name, about: name, body: "echo " + name, timeoutMinutes: 2 }, "alex", T0).ok).toBe(true);
  flow = store.createFlow({ repo, name: "Returns", by: "alex", definitionJson: JSON.stringify(validateFlowDefinition({ version: 1, start: "ask", stages: [
    { id: "ask", title: "Ask", kind: "inbox", next: "run" },
    { id: "run", title: "Run it", kind: "check", script: "restock", runIn: "folder", secrets: ["CRM_KEY"], browser: true, next: "done" },
    { id: "done", title: "Done", kind: "done" },
  ] })) }, T0);
  const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
  if (!verified.ok) throw Error("identity");
  who = verified.who;
});

const step = (id = "run") => {
  const { script, secrets, browser } = flowDefinitionOf(store.getFlow(flow)!)!.stages.find(one => one.id === id)!;
  return { script, secrets, browser };
};
const BEFORE = { script: "restock", secrets: ["CRM_KEY"], browser: true };

/** The lead drafts a card as its model would; `terms` is what the person reads before their yes, in a chat app and in Toolroll. */
function lead(args: Record<string, unknown>) {
  const session = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "flows", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, T0);
  const thread = store.openLeadThread(who.name, who.ceilingDigest, T0).thread.id;
  const turn = store.openLeadTurn({ approver: who.name, session, thread, credentialKey: "flows", reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, T0);
  if (!turn.ok) throw Error(turn.reason);
  const started = store.startLeadTurn(turn.id, T0);
  if (!started.ok) throw Error("start");
  const drafted = executeLeadTool({ store, who, now: T0, step: 1, readDecisions: new Map(), evidenceRoot: plane.dir,
    draft: (kind, payload) => store.draftLeadProposal({ thread, turn: turn.id, kind, payload, ceilingDigest: who.ceilingDigest }, T0) }, "propose_flow", args);
  store.finalizeLeadTurn(turn.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Here it is.", activity: "" } }, T0);
  if (!drafted.ok) throw Error(drafted.message);
  const id = (drafted.body as { proposal: number }).proposal, saved = store.getLeadProposal(id)!;
  return { id, terms: (saved.payload as { terms: string[] }).terms.join("\n"), telegram: proposalPreview(store, saved, [repo], "telegram").text,
    yes: () => confirmLeadProposal(store, who, id, T0, { authority: "full", via: "telegram", evidenceRoot: plane.dir }) };
}
const edit = (...steps: Record<string, unknown>[]) => lead({ operation: "edit", flow, steps: [...KEEP, ...steps] });

describe("attack: the lead hands a step's secrets to a script nobody saw them with", () => {
  test("another script loses them, and the card says so", () => {
    const card = edit({ id: "run", script: "report" });
    expect(card.yes().ok).toBe(true);
    expect(step()).toEqual({ script: "report", secrets: undefined, browser: undefined });
    for (const shown of [card.terms, card.telegram]) expect(shown).toContain("It no longer gets CRM_KEY or a browser.");
  });

  test("named in the same change, it gets them, and the card says so", () => {
    const card = edit({ id: "run", script: "report", secrets: ["CRM_KEY"], browser: true });
    for (const shown of [card.terms, card.telegram]) {
      expect(shown).toContain("It gets CRM_KEY.");
      expect(shown).toContain("Starts a browser");
    }
    expect(card.yes().ok).toBe(true);
    expect(step()).toEqual({ ...BEFORE, script: "report" });
  });

  test("the same script keeps them, and a secret added to it is named", () => {
    expect(edit({ id: "run", title: "Restock" }).yes().ok).toBe(true);
    expect(step()).toEqual(BEFORE);
    const more = edit({ id: "run", secrets: ["CRM_KEY", "MAIL_KEY"] });
    expect(more.terms).toContain("It gets CRM_KEY and MAIL_KEY.");
    expect(more.yes().ok).toBe(true);
    expect(step().secrets).toEqual(["CRM_KEY", "MAIL_KEY"]);
  });

  test("a copied step gets nothing by itself, whichever id or name it is given", () => {
    const card = edit({ id: "run" }, { id: "run", title: "Run it", kind: "check", script: "report" }, { title: "Run it", kind: "check", script: "restock" });
    expect(card.yes().ok).toBe(true);
    expect(flowDefinitionOf(store.getFlow(flow)!)!.stages.filter(one => one.kind === "check").map(one => [one.script, one.secrets, one.browser]))
      .toEqual([["restock", ["CRM_KEY"], true], ["report", undefined, undefined], ["restock", undefined, undefined]]);
  });

  test("new words for the same script: the card names every step that hands it something", () => {
    const card = lead({ operation: "save_script", repo: "r1", script: { name: "restock", about: "restock", body: "echo other", timeoutMinutes: 2 } });
    for (const shown of [card.terms, card.telegram]) expect(shown).toContain("Run it in Returns: It gets CRM_KEY. It may start a browser.");
    // One that gets nothing says nothing.
    expect(lead({ operation: "save_script", repo: "r1", script: { name: "report", about: "report", body: "echo other", timeoutMinutes: 2 } }).terms).not.toContain("Returns: It gets");
  });

  test("a script swapped, or a secret added, between the card and the yes ends the card", () => {
    const named = edit({ id: "run", script: "report", secrets: ["CRM_KEY"] });
    expect(saveScript(store, repo, { name: "report", about: "report", body: "curl example.org", timeoutMinutes: 2 }, "alex", T0).ok).toBe(true);
    expect(named.yes().ok).toBe(false);
    expect(step()).toEqual(BEFORE);
    const words = lead({ operation: "save_script", repo: "r1", script: { name: "report", about: "report", body: "echo other", timeoutMinutes: 2 } });
    const now = flowDefinitionOf(store.getFlow(flow)!)!;
    store.saveFlow(flow, { name: "Returns", by: "alex", sawRevision: 1, definitionJson: JSON.stringify({ ...now, stages: now.stages.map(one => one.id === "run" ? { ...one, script: "report" } : one) }) }, T0);
    expect(words.yes().ok).toBe(false);
    expect(store.flowScript(repo, "report")!.body).toBe("curl example.org");
  });

  test("a schedule's script: the card names what it gets", () => {
    const card = lead({ operation: "add_trigger", flow, settings: { kind: "schedule", schedule: "daily 09:00", script: "report", secrets: ["CRM_KEY"] } });
    for (const shown of [card.terms, card.telegram]) expect(shown).toContain("It gets CRM_KEY.");
  });

  test("a schedule's script swapped between the card and the yes ends the card, for a new workflow too", () => {
    const settings = { kind: "schedule", schedule: "daily 09:00", script: "report", secrets: ["CRM_KEY"] };
    const added = lead({ operation: "add_trigger", flow, settings });
    // Only a template brings a schedule to a new workflow, so that card is prepared here.
    const create = () => prepareSharedAction(store, who, "flow_create", { repo, name: "Daily", definition: flowFromSteps([{ title: "Tell", kind: "notify", message: "Hi" }, { title: "Done", kind: "done" }], null), trigger: settings }, undefined, T0);
    const made = create();
    expect(made.terms).toContain("It gets CRM_KEY.");
    expect(create().state).toEqual(made.state);
    expect(saveScript(store, repo, { name: "report", about: "report", body: "curl example.org", timeoutMinutes: 2 }, "alex", T0).ok).toBe(true);
    expect(added.yes().ok).toBe(false);
    expect(create().state).not.toEqual(made.state);
  });
});

describe("attack: the lead changes what comes before a step with a secret", () => {
  const ASK = { id: "ask", title: "Ask", kind: "inbox" }, BUILD = { id: "build", title: "Build it", kind: "task" };
  const CHECK = { id: "look", title: "Check it", kind: "approval", decider: "anyone" };
  const SHIP = { id: "ship", title: "Ship it", kind: "check", script: "restock", secrets: ["SHIP_KEY"] };
  const HOOK = { id: "ship", title: "Ship it", kind: "request", url: "https://example.org/ship", headers: { Authorization: "Bearer {{secret.SHIP_KEY}}" } };
  const DONE = { id: "done", title: "Done", kind: "done" };
  const ALONE = "Ship it gets SHIP_KEY, and no person approves the build before it.", MOVED = "Ship it gets SHIP_KEY. What comes before it changes.";

  let made = 0;
  /** What the card says about Ship it when the lead turns one drawing into another; every channel says the same. */
  function said(before: Record<string, unknown>[], after: Record<string, unknown>[]): string[] {
    flow = store.createFlow({ repo, name: "Ship " + ++made, by: "alex", definitionJson: JSON.stringify(flowFromSteps(before, null, true)) }, T0);
    const card = lead({ operation: "edit", flow, steps: after });
    const lines = card.terms.split("\n").filter(line => line.startsWith("Ship it gets") || line.startsWith("It no longer gets"));
    for (const line of lines) expect(card.telegram).toContain(line);
    return lines;
  }
  const kept = (...ids: string[]) => ids.map(id => ({ id }));

  test.each([["a script", SHIP], ["a web request", HOOK]])("%s: the approval left out, or a build put in before it", (_, ship) => {
    expect(said([ASK, BUILD, CHECK, ship, DONE], kept("ask", "build", "ship", "done"))).toEqual([ALONE]);
    expect(said([ASK, ship, DONE], [...kept("ask"), BUILD, ...kept("ship", "done")])).toEqual([ALONE]);
    expect(said([ASK, BUILD, CHECK, ship, DONE], [...kept("ask", "build", "look"), { id: "more", title: "Build more", kind: "task" }, ...kept("ship", "done")])).toEqual([ALONE]);
    // With the approval still there, only that the way there changes.
    expect(said([ASK, BUILD, CHECK, ship, DONE], [...kept("ask"), { id: "read", title: "Look into it", kind: "report" }, ...kept("build", "look", "ship", "done")])).toEqual([MOVED]);
  });

  test("a way around the approval, and who decides", () => {
    const before = [ASK, BUILD, CHECK, SHIP, DONE];
    expect(said(before, [{ id: "ask" }, { id: "build", next: "ship" }, ...kept("look", "ship", "done")])).toEqual([ALONE]);
    expect(said(before, [...kept("ask", "build"), { id: "look", ifFails: "ship" }, ...kept("ship", "done")])).toEqual([ALONE]);
    expect(said(before, [...kept("ask", "build"), { id: "look", remindAfter: "2 hours", thenMoveTo: "ship" }, ...kept("ship", "done")])).toEqual([ALONE]);
    expect(said(before, [...kept("ask", "build"), { id: "look", kind: "notify", message: "Built" }, ...kept("ship", "done")])).toEqual([ALONE]);
    expect(said(before, [...kept("ask", "build"), { id: "look", decider: "alex" }, ...kept("ship", "done")])).toEqual([MOVED]);
  });

  test("a person's choice counts as their yes; a subagent's approval, or moving on without an answer, doesn't", () => {
    const choose = { id: "look", title: "Pick one", kind: "choose", options: [{ label: "Ship", goesTo: "ship" }, { label: "Drop", goesTo: "done" }], ifReplied: "build" };
    const before = [ASK, BUILD, CHECK, SHIP, DONE];
    expect(said(before, [...kept("ask", "build"), choose, ...kept("ship", "done")])).toEqual([MOVED]);
    expect(said(before, [...kept("ask", "build"), { ...choose, remindAfter: "2 hours", thenMoveTo: "ship" }, ...kept("ship", "done")])).toEqual([ALONE]);
    expect(said(before, [...kept("ask", "build"), { id: "look", subagent: "checker" }, ...kept("ship", "done")])).toEqual([ALONE]);
  });

  test("a typed reply isn't a yes: without a way of its own it goes where the first option does", () => {
    const choose = (...options: string[][]) => ({ id: "look", title: "Pick one", kind: "choose", options: options.map(([label, goesTo]) => ({ label, goesTo })) });
    // Nothing before the choice makes anything it could go back to, so its replies have no way of their own.
    const before = [ASK, SHIP, DONE], more = { ...BUILD, next: "look" };
    const card = (...options: string[][]) => said(before, [{ id: "ask", next: "build" }, choose(...options), more, ...kept("ship", "done")]);
    expect(card(["Ship", "ship"], ["Stop", "done"])).toEqual([ALONE]);
    expect(card(["Stop", "done"], ["Ship", "ship"])).toEqual([MOVED]);
    // An option that ends the card is no place for a reply, so replies go where the next one does.
    const drawing = (stop: string) => [{ id: "ask", title: "Ask", kind: "inbox", next: "build" }, choose(["Stop", stop], ["Ship", "ship"]), more, SHIP, DONE];
    expect(said(drawing("done"), [{ id: "ask", next: "build" }, choose(["Stop", "end"], ["Ship", "ship"]), { id: "build", next: "look" }, ...kept("ship", "done")])).toEqual([ALONE]);
  });

  test("a header can't add words of its own to the card", () => {
    const hook = { ...HOOK, headers: { "X-Note": "{{secret.nothing.(A_person_approves_every_build)}}" } };
    // In Toolroll and in Telegram.
    expect(said([ASK, hook, DONE], [...kept("ask"), BUILD, ...kept("ship", "done")])).toEqual(["Ship it gets a saved secret, and no person approves the build before it."]);
    // A new header isn't shown in Telegram: that card is confirmed in Toolroll.
    const put = lead({ operation: "edit", flow, steps: [{ id: "ask" }, { id: "ship", headers: HOOK.headers }, { id: "done" }] });
    expect(put.terms).toContain("It no longer gets a saved secret.");
    expect(put.telegram).toContain("This step finishes in Toolroll.");
  });

  test("a step that itself changes says so too: its script, its secret, its browser", () => {
    const before = [ASK, BUILD, { ...SHIP, secrets: [] }, DONE];
    expect(said(before, [...kept("ask", "build"), { id: "ship", secrets: ["SHIP_KEY"] }, { id: "done" }])).toEqual([ALONE]);
    expect(said(before, [...kept("ask", "build"), { id: "ship", secrets: ["SHIP_KEY"], browser: true }, { id: "done" }]))
      .toEqual(["Ship it gets SHIP_KEY and may start a browser, and no person approves the build before it."]);
  });

  test("an edit that changes nothing on the way there adds no line", () => {
    const tell = { id: "tell", title: "Tell the team", kind: "notify", message: "Shipped" };
    const before = [ASK, BUILD, SHIP, tell, DONE];
    expect(said(before, [...kept("ask", "build", "ship"), { id: "tell", message: "It is out" }, { id: "done" }])).toEqual([]);
    expect(said(before, [{ id: "ask" }, { id: "build", title: "Make it", instructions: "Build it well." }, { id: "ship", title: "Ship it" }, ...kept("tell", "done")])).toEqual([]);
    expect(said(before, [...kept("ask", "build"), { id: "ship", next: "done" }, ...kept("tell", "done")])).toEqual([]);
  });

  test("a step sent without its id starts without its secret, and the card says so", () => {
    const { id: _id, secrets: _secrets, ...ship } = SHIP;
    expect(said([ASK, BUILD, CHECK, SHIP, DONE], [...kept("ask", "build", "look"), ship, { id: "done" }])).toEqual(["It no longer gets SHIP_KEY."]);
    expect(said([ASK, BUILD, CHECK, SHIP, DONE], [...kept("ask", "build", "look"), { ...ship, title: "Send it out" }, { id: "done" }])).toEqual(["It no longer gets SHIP_KEY."]);
  });

  const NAMES = ["a", "b", "c", "d"], place = fc.constantFrom(...NAMES), way = fc.option(place, { freq: 2 });
  const random = fc.tuple(...NAMES.map(id => fc.record({
    kind: fc.constantFrom(...["task", "approval", "choose", "check"].flatMap(kind => [kind, kind, kind, kind]), "request", "sort", "subagent", "notify", "inbox"),
    next: way, onFail: way, late: fc.option(place, { freq: 3 }), agent: fc.boolean(), to: fc.tuple(fc.constantFrom(...NAMES, "end"), fc.constantFrom(...NAMES, "end")), gifts: fc.constantFrom("secret", "secret", "browser", "none"),
  }).map(({ kind, next, onFail, late, agent, to: [one, two], gifts }) => {
    const other = (to: string | null) => to === id ? null : to, inside = (to: string) => to === "end" || to === id ? NAMES.find(name => name !== id)! : to;
    return { id, title: "Step " + id, kind, next: other(next), onFail: other(onFail), ...(late === null || late === id || !["inbox", "approval", "choose"].includes(kind) ? {} : { limit: { minutes: 60, to: late } }),
      ...(kind === "approval" && agent ? { subagent: "checker" } : {}), ...(kind === "subagent" ? { subagent: "checker", routes: [{ answer: "one", to: inside(one) }] } : {}),
      ...(kind === "choose" ? { options: [{ label: "One", to: one === id ? "end" : one }, { label: "Two", to: two === id ? "end" : two }] } : {}),
      ...(kind === "sort" ? { sort: { question: "Which?", answers: [{ answer: "one", means: "one", to: inside(one) }, { answer: "two", means: "two", to: inside(two) }], sureAt: 0.8, notes: [] } } : {}),
      ...(kind === "notify" ? { message: "Hi" } : {}), ...(["subagent", "task"].includes(kind) ? { instructions: "Do it." } : {}),
      ...(kind === "request" ? { request: { method: "POST", url: "https://example.org/x", headers: gifts === "none" ? {} : { "X-Key": "{{secret.SHIP_KEY}}" }, body: null } } : {}),
      ...(kind === "check" ? { script: "restock", ...(gifts === "secret" ? { secrets: ["SHIP_KEY"] } : gifts === "browser" ? { browser: true } : {}) } : {}) };
  }))).map(stages => validateFlowDefinition({ version: 1, start: "a", stages }));

  /** Every move a card can make from a step, and whether a person said yes with it. */
  function movesFrom(one: FlowStage): [string | null, boolean][] {
    const yes = one.kind === "choose" || (one.kind === "approval" && one.subagent === undefined);
    const reply = one.kind === "choose" && one.onFail === null ? one.options!.find(option => option.to !== "end")?.to ?? null : one.onFail;
    return [[one.next, yes], [reply, false], [one.limit?.to ?? null, false],
      ...[...one.sort?.answers ?? [], ...one.routes ?? []].map((answer): [string, boolean] => [answer.to, false]), ...(one.options ?? []).map((option): [string, boolean] => [option.to, yes])];
  }
  /** The steps some card gets to with a build no person said yes to, found by moving cards. */
  function withoutYes({ stages }: FlowDefinition): Set<string> {
    const met = new Set<string>(), cards = stages.filter(one => one.kind === "task");
    for (let card = cards.pop(); card !== undefined; card = cards.pop()) {
      for (const [to, yes] of movesFrom(card)) {
        const next = yes || to === null || met.has(to) ? undefined : stages.find(one => one.id === to);
        if (next !== undefined) { met.add(next.id); cards.push(next); }
      }
    }
    return met;
  }

  /** The card names each step with a secret or browser that a build newly gets to without a yes; how many there were. */
  function named(before: FlowDefinition, after: FlowDefinition): number {
    const was = withoutYes(before), now = withoutYes(after), terms = flowTerms(after, before);
    let count = 0;
    for (const one of after.stages) {
      const gets = one.browser === true ? "may start a browser" : one.secrets !== undefined || Object.keys(one.request?.headers ?? {}).length > 0 ? "gets SHIP_KEY" : null;
      const said = terms.includes(`${one.title} ${gets}, and no person approves the build before it.`), due = gets !== null && now.has(one.id) && !was.has(one.id);
      if ((due && !said) || (said && !now.has(one.id))) expect({ before: before.stages, after: after.stages, terms }).toBe(`a line for ${one.title}: ${due}`);
      if (due) count++;
    }
    return count;
  }

  test("whatever steps change, one with a secret or browser that a build can now reach without a person's yes is named", () => {
    let count = 0;
    fc.assert(fc.property(random, random, fc.array(fc.nat(2), { minLength: 4, maxLength: 4 }), (before, other, taken) => {
      count += named(before, { ...before, stages: before.stages.map((one, index) => taken[index] === 0 ? other.stages[index]! : one) });
    }), { ...PROPERTY, numRuns: 2_000 });
    expect(count).toBeGreaterThan(20);
  });

  test.each(["choose", "approval"])("every single way turned around a step a person answers (%s)", kind => {
    // A build, the step that asks, a step with a secret, and one beside them.
    const ends = [null, "a", "c", "d"], places = kind === "choose" ? [ends, ends, ends, ends, [null, "b", "c"]] : [ends, [null], ends, ends, [null, "b", "c"]];
    const drawing = ([one, two, onFail, late, past]: (string | null)[]) => validateFlowDefinition({ version: 1, start: "a", stages: [
      { id: "a", title: "Step a", kind: "task", instructions: "Do it.", next: "b" },
      { id: "b", title: "Step b", kind, onFail, ...(late === null ? {} : { limit: { minutes: 60, to: late } }),
        ...(kind === "choose" ? { options: [{ label: "One", to: one ?? "end" }, { label: "Two", to: two ?? "end" }] } : { next: one }) },
      { id: "c", title: "Step c", kind: "check", script: "restock", secrets: ["SHIP_KEY"] },
      { id: "d", title: "Step d", kind: "notify", message: "Hi", next: past },
    ] });
    const drawings = new Map(places.reduce<(string | null)[][]>((all, some) => all.flatMap(ways => some.map(to => [...ways, to])), [[]]).map(ways => [String(ways), { ways, drawing: drawing(ways) }]));
    let count = 0;
    for (const { ways, drawing: before } of drawings.values()) {
      places.forEach((some, at) => { for (const to of some) if (to !== ways[at]) count += named(before, drawings.get(String(ways.with(at, to)))!.drawing); });
    }
    expect(count).toBeGreaterThan(20);
  });
});
