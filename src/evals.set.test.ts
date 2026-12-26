import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { evalHookProblem, storeRewriteProblem } from "./eval-hooks.js";
import { EVALS_ROOT, exactModelProblem, loadEvalSet, planCampaign } from "./evals.js";
import { SET } from "../test/eval-worlds.js";

describe("the shipped eval set", () => {
  test("ten versioned cases, every one a draft awaiting a person: canonical refuses, a diagnostic runs, and pins must be exact", () => {
    expect(SET.cases.map(one => one.id)).toEqual(["paginate", "dedupe", "catalog", "endpoint", "csv-quoting", "merge-config", "math-subtract", "math-divide", "math-multiply", "round2-asks"]);
    expect(SET.cases.every(one => one.validatedBy === null && /^[0-9a-f]{64}$/.test(one.version))).toBe(true);
    const again = loadEvalSet();
    expect(again.ok && again.manifestDigest).toBe(SET.manifestDigest);
    expect(planCampaign(SET, {})).toEqual({ ok: false, problem: expect.stringMatching(/canonical campaign counts only cases a person validated, and every case is still a draft/) });
    const diagnostic = planCampaign(SET, { diagnostic: true });
    expect(diagnostic.ok && diagnostic.plan.canonical).toBe(false);
    // Validated (in a release a person approved), the same set is canonical; one draft left still refuses.
    const validated = { ...SET, cases: SET.cases.map(one => ({ ...one, validatedBy: "alex" })) };
    expect(planCampaign(validated, {})).toMatchObject({ ok: true, plan: { canonical: true, k: 3 } });
    expect(planCampaign({ ...validated, cases: validated.cases.map((one, at) => at === 3 ? { ...one, validatedBy: null } : one) }, {})).toMatchObject({ ok: false, problem: expect.stringMatching(/endpoint is still a draft/) });
  });

  test.each([
    ["sonnet", "an alias"], ["default", "an alias"], ["claude-sonnet", "no version"], ["", "empty"], ["claude-sonnet-4-5 --dangerous", "not an id"],
  ])("a pin of %j (%s) refuses every campaign", model => {
    expect(exactModelProblem({ provider: "claude", model })).not.toBeNull();
    const set = { ...SET, cases: SET.cases.map(one => one.id === "dedupe" ? { ...one, pin: { provider: "claude" as const, model } } : one) };
    expect(planCampaign(set, { diagnostic: true })).toMatchObject({ ok: false, problem: expect.stringMatching(/^case dedupe: /) });
  });

  test("every listed enforcement hook is in place in this tree (a release that drops one needs a person)", () => {
    const root = join(EVALS_ROOT, "..");
    expect(evalHookProblem(file => { try { return readFileSync(join(root, file)); } catch { return null; } })).toBeNull();
  });

  test("a changed file's Store rewrites are compared whole, and a read that fails is never a deletion (PR #263 security scan)", () => {
    const file = (text: string) => (path: string) => path === "src/a.ts" ? Buffer.from(text) : null;
    const long = "k".repeat(240);
    const write = (suffix: string) => `export function f(store) {\n  store[${long}${suffix}] = 1;\n}\n`;
    // The same rewrite the base already had ships; one alike in its first 200 characters but not after needs a person.
    expect(storeRewriteProblem(["src/a.ts"], file(write("1")), file(write("1")))).toBeNull();
    expect(storeRewriteProblem(["src/a.ts"], file(write("2")), file(write("1")))).toMatch(/src\/a\.ts adds/);
    // A construct the base already had still ships beside an ordinary change; a plain change with none ships too.
    expect(storeRewriteProblem(["src/a.ts"], file(`${write("1")}export const more = 2;\n`), file(write("1")))).toBeNull();
    expect(storeRewriteProblem(["src/a.ts"], file("export const answer = (items) => items.map(one => one.id);\n"), file(""))).toBeNull();
    // store.ts is held to it too (PR #263 scan): only its class's own method declarations are exempt.
    expect(storeRewriteProblem(["src/store.ts"], () => Buffer.from("x[k] = 1;\n"), () => null)).toMatch(/src\/store\.ts adds/);
    const storeFile = (after: string) => () => Buffer.from(`export class Store {\n  recordUsage(id) {\n    return id;\n  }\n}\n${after}`);
    expect(storeRewriteProblem(["src/store.ts"], storeFile(""), storeFile(""))).toBeNull();
    expect(storeRewriteProblem(["src/store.ts"], storeFile(""), () => Buffer.from(""))).toBeNull();
    expect(storeRewriteProblem(["src/store.ts"], storeFile("Store.prototype.recordUsage = () => 0;\n"), storeFile(""))).toMatch(/src\/store\.ts adds/);
    // A tree that couldn't be read, or a changed file with no bytes, is a problem: a person decides.
    expect(storeRewriteProblem(["src/a.ts"], null, file(write("1")))).toMatch(/can't be read/);
    expect(storeRewriteProblem(["src/a.ts"], file(write("1")), null)).toMatch(/can't be read/);
    expect(storeRewriteProblem(["src/b.ts"], file(write("1")), file(write("1")))).toMatch(/src\/b\.ts can't be read/);
    // Nothing scanned (no JavaScript or TypeScript changed): nothing to read.
    expect(storeRewriteProblem(["docs/a.md"], null, null)).toBeNull();
  });

  test.each([
    // PR #263 follow-up: a write to a member of Object or Function, the descriptor and assign reflectives, and any
    // decorator (code that runs as a class is defined) in another file need a person.
    ["Object.defineProperty = (o) => o;\n"],
    ["Object.freeze = (o) => o;\n"],
    ["globalThis.Object.create = () => ({});\n"],
    ["Function.prototype.call = function () {};\n"],
    ["Object.prototype.recordIt = 1;\n"],
    ["({ a: Object.keys } = {});\n"],
    ["export const d = Object.getOwnPropertyDescriptor(Object, \"x\");\n"],
    ["export const d = Object.getOwnPropertyDescriptors(Object);\n"],
    ["export const d = Object.assign({}, {});\n"],
    ["const mark = (_: unknown) => undefined;\n@mark\nexport class Other {}\n"],
    ["const mark = (..._: unknown[]) => undefined;\nexport class Other {\n  @mark run() {}\n}\n"],
  ])("a changed file that adds %j needs a person", text => {
    expect(storeRewriteProblem(["src/a.ts"], () => Buffer.from(text), () => Buffer.from(""))).toMatch(/src\/a\.ts adds/);
  });

  test("Store#static holds the class header and refuses any decorator on Store or its members (PR #263 follow-up)", () => {
    const pins = [{ file: "src/store.ts", fn: "Store#static", why: "sealed as the class is defined" }];
    const store = (header: string, member = "") => () => Buffer.from(`const mark = (..._: unknown[]) => undefined;\nclass Base {}\n${header} {\n  static { seal(Store.prototype); }\n${member}  recordUsage() {}\n}\n`);
    const base = store("export class Store");
    expect(evalHookProblem(store("export class Store"), base, [], pins)).toBeNull();
    expect(evalHookProblem(store("export   class  Store"), base, [], pins)).toBeNull();
    for (const changed of ["export class Store extends Base", "export abstract class Store", "class Store", "export class Store<T>"]) {
      expect(evalHookProblem(store(changed), base, [], pins)).toMatch(/Store#static changed/);
    }
    for (const decorated of [store("@mark\nexport class Store"), store("export class Store", "  @mark settle() {}\n"), store("export class Store", "  @mark static early = 1;\n"),
      store("export class Store", "  constructor(@mark db: unknown) {}\n")]) {
      expect(evalHookProblem(decorated, base, [], pins)).toMatch(/no longer has Store#static/);
    }
  });
});
