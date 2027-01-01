/**
 * Password freshness (docs/plans/agents-cockpit.md B2): a password verified on this session in the last hour
 * stands in for one typed now ONLY inside an allowlisted act on an allowlisted route, for that person, on a
 * direct local request, on a live session, within its window, after any Forget. An explicit identity-provider re-check
 * stands in for ONE step-up (spent by it). Every fact is read at the moment of the act. And the routes, the call sites
 * and every honouring of an empty password field are exactly where the plan says.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { ROUTES } from "./server/route-table.js";
import { sameVisitCheck } from "./server/people-tokens.js";
import { FRESH_WINDOW_MS, SSO_NOW_MS, freshFacts, freshnessFor, proveAccountNow, spendingOnlyOnSuccess, ssoNowAvailable, withFreshness, type FreshFacts } from "./scope.js";
import { SESSION_ABSOLUTE_MS, SESSION_IDLE_MS, sessionWithinLifetime } from "./server/session.js";
import type { Store } from "./store.js";
import { parseSync } from "rolldown/utils";

const NOW = Date.parse("2026-10-20T10:00:00.000Z");
type Over = { passwordAt?: number | null; ssoReauthAt?: number | null; ssoNow?: number | null; floor?: number; live?: boolean; local?: boolean; allowlisted?: boolean; actor?: string };
/** Live facts over a mutable session, as serve.ts makes them. */
function session(over: Over = {}) {
  const state = { passwordAt: NOW - 60_000 as number | null, ssoReauthAt: null as number | null, ssoNow: null as number | null, floor: 0, live: true, ...over };
  const facts: FreshFacts = { actor: over.actor ?? "alex", local: over.local ?? true, allowlisted: over.allowlisted ?? true, live: () => state.live,
    passwordAt: () => state.passwordAt, ssoReauthAt: () => state.ssoReauthAt, ssoNow: () => state.ssoNow,
    consumeSsoNow: () => { const was = state.ssoNow; state.ssoNow = null; return () => { if (state.ssoNow === null) state.ssoNow = was; }; },
    floor: () => state.floor, stamp: at => { state.passwordAt = at; } };
  return { state, facts };
}
const read = (over: Over, op = true, by = "alex", now = NOW) =>
  freshFacts.run(session(over).facts, () => op ? withFreshness("approve-standard", () => freshnessFor(by, now)) : freshnessFor(by, now));
const NO_STORE = {} as Store;

describe("the window", () => {
  test("only inside an allowlisted act on an allowlisted route, for that person, on a direct local live request, within one hour, after any Forget", () => {
    expect(read({})).toEqual({ method: "fresh-password", at: NOW - 60_000 });
    expect(read({}, false)).toBeNull();
    expect(read({}, true, "robin")).toBeNull();
    expect(read({ local: false })).toBeNull();
    expect(read({ allowlisted: false })).toBeNull();
    expect(read({ live: false })).toBeNull();
    expect(read({ passwordAt: NOW - 59 * 60_000 })?.method).toBe("fresh-password");
    expect(read({ passwordAt: NOW - FRESH_WINDOW_MS - 1 })).toBeNull();
    expect(read({ floor: NOW - 30_000 })).toBeNull();
    expect(read({ passwordAt: null, ssoReauthAt: NOW - 120_000 })).toEqual({ method: "fresh-sso", at: NOW - 120_000 });
    expect(read({ passwordAt: null, ssoReauthAt: 0 })).toBeNull();
    // Not extended by use: a later read sees the same entry time.
    expect(read({}, true, "alex", NOW + 10 * 60_000)).toEqual({ method: "fresh-password", at: NOW - 60_000 });
    expect(read({}, true, "alex", NOW + FRESH_WINDOW_MS)).toBeNull();
  });

  test("a page may preview what its allowlisted form would accept; the preview never authorises", () => {
    const { facts } = session({ allowlisted: false, passwordAt: Date.now() - 60_000 });
    expect(freshFacts.run(facts, () => withFreshness("approve-standard", () => freshnessFor("alex", Date.now(), true)))?.method).toBe("fresh-password");
    expect(freshFacts.run(facts, () => withFreshness("approve-standard", () => proveAccountNow(NO_STORE, "alex", "")))).toEqual({ ok: false, reason: "not-an-approver" });
  });

  test("every fact is read at the moment of the act: Forget, sign-out or a credential change made mid-request is seen", () => {
    const { state, facts } = session({ passwordAt: Date.now() - 60_000 });
    freshFacts.run(facts, () => withFreshness("approve-standard", () => {
      expect(proveAccountNow(NO_STORE, "alex", "").ok).toBe(true);
      state.floor = Date.now();
      expect(proveAccountNow(NO_STORE, "alex", "").ok).toBe(false);
      state.floor = 0; state.live = false;
      expect(proveAccountNow(NO_STORE, "alex", "").ok).toBe(false);
      // A session no longer signed in proves nothing, not even with a password typed (it is never checked).
      expect(proveAccountNow(NO_STORE, "alex", "typed").ok).toBe(false);
    }));
  });
});

test("a session past its idle or absolute lifetime is not live (the one reading lookup and every act share)", () => {
  const now = Date.now();
  expect(sessionWithinLifetime({ lastSeen: now - 1_000, createdAt: now - 60_000 }, now)).toBe(true);
  expect(sessionWithinLifetime({ lastSeen: now - SESSION_IDLE_MS - 1, createdAt: now - 60_000 }, now)).toBe(false);
  expect(sessionWithinLifetime({ lastSeen: now - 1_000, createdAt: now - SESSION_ABSOLUTE_MS - 1 }, now)).toBe(false);
  const serve = readFileSync("src/serve.ts", "utf8");
  const live = /const live = \(\) => \{[\s\S]*?\n {4}\};/.exec(serve)![0];
  expect(live).toContain("sessionWithinLifetime(session, now)");
  expect(readFileSync("src/server/guards.ts", "utf8")).toContain("if (!sessionWithinLifetime(session, now)) {");
});

test("up's worker gate (easy-start C4): a runner registers under a verified password or local mode's owner, decided before any login file is read", () => {
  const operate = readFileSync("src/operate.ts", "utf8");
  const tree = /async function resolveUpApprover\([\s\S]*?\n\}\n/.exec(operate)![0];
  // Local mode is decided first: before the legacy login moves, any login file is read, or anything is prompted.
  const local = tree.indexOf("const local = localOwnerBinding(store);");
  expect(local).toBeGreaterThan(0);
  for (const later of ["migrateLegacyLogin(", "readLoginFile(", "askHidden(", "savedLoginFile("]) expect(tree.indexOf(later), later).toBeGreaterThan(local);
  expect(tree).toContain('if (local !== null) return { approver: local.account, approvers: [local.account], verified: false, passwordFile: null, mintedPassword: null, notes, startAuthority: "local" };');
  // Every other answer is full only with a verified password; the tree's last word is none without one.
  expect(tree.match(/startAuthority: "full"/g)).toHaveLength(3);
  expect(tree).toContain('startAuthority: verified ? "full" : "none" };');
  // The one gate, on the start authority; nothing else stands in for it.
  const up = /async function upCommand\([\s\S]*?\n\}\n/.exec(operate)![0];
  expect(up.match(/approverPlan\.startAuthority === "none"\) return fail\(write, json, "up", "login"/g)).toHaveLength(1);
  expect(up).not.toContain("approverPlan.verified)");
  // The console mints a link only through consoleSignInLink, by the kind its own start was authorised for.
  expect(operate.match(/\.mintSignInLink\(|\.mintLocalLink\(/g)).toHaveLength(3);
  // The third is the console socket's `link` verb (easy start D, `toolroll open`): only ever a local owner's link, which
  // mintLocalLink mints only while local mode is on; it names no account.
  expect(operate).toContain("    () => console_.server.mintLocalLink());");
  expect(/export function consoleSignInLink\([\s\S]*?\n\}\n/.exec(operate)![0]).toMatch(/message\.kind === "local"\) return startAuthority === "local" \? server\.mintLocalLink\(\) : null;\n  return startAuthority === "full" \? server\.mintSignInLink\(message\.account\) : null;/);
});

describe("an explicit identity-provider re-check", () => {
  test("stands in for ONE step-up of any kind within five minutes, and is spent by it", () => {
    const at = Date.now() - 60_000;
    const { state, facts } = session({ passwordAt: null, ssoNow: at });
    freshFacts.run(facts, () => {
      expect(ssoNowAvailable("alex")).toBe(true);
      expect(ssoNowAvailable("robin")).toBe(false);
      // Outside any allowlisted act (a never route): still one step-up.
      expect(proveAccountNow(NO_STORE, "alex", "")).toEqual({ ok: true, method: "sso-now", at });
      expect(state.ssoNow).toBeNull();
      expect(proveAccountNow(NO_STORE, "alex", "").ok).toBe(false);
    });
  });

  test("is spent only if the act it proves happens: a refusal or a throw (a rolled-back transaction) puts it back", () => {
    const at = Date.now() - 60_000;
    const { state, facts } = session({ passwordAt: null, ssoNow: at });
    freshFacts.run(facts, () => {
      const refused = spendingOnlyOnSuccess(() => ({ ok: proveAccountNow(NO_STORE, "alex", "").ok && false }), result => !result.ok);
      expect(refused.ok).toBe(false);
      expect(state.ssoNow).toBe(at);
      expect(() => spendingOnlyOnSuccess(() => { proveAccountNow(NO_STORE, "alex", ""); throw new Error("rolled back"); }, () => false)).toThrow("rolled back");
      expect(state.ssoNow).toBe(at);
      // An inner act that succeeded inside an outer one that then fails (its transaction rolled back): put back.
      expect(() => spendingOnlyOnSuccess(() => { spendingOnlyOnSuccess(() => proveAccountNow(NO_STORE, "alex", ""), result => !result.ok); throw new Error("outer rolled back"); }, () => false)).toThrow("outer rolled back");
      expect(state.ssoNow).toBe(at);
      expect(spendingOnlyOnSuccess(() => proveAccountNow(NO_STORE, "alex", ""), result => !result.ok).ok).toBe(true);
      expect(state.ssoNow).toBeNull();
    });
  });

  test("never when stale, forgotten, signed out or from nowhere", () => {
    for (const over of [{ ssoNow: Date.now() - SSO_NOW_MS - 1 }, { ssoNow: Date.now() - 1_000, floor: Date.now() }, { ssoNow: Date.now() - 1_000, live: false }, { ssoNow: 0 }]) {
      const { facts } = session({ passwordAt: null, ...over });
      expect(freshFacts.run(facts, () => proveAccountNow(NO_STORE, "alex", "").ok)).toBe(false);
    }
    // No facts at all (a machine, a bearer): an empty field is nothing.
    expect(proveAccountNow(NO_STORE, "alex", "").ok).toBe(false);
  });

  test("the provider's check must be made for this visit: never before the visit began (only auth_time's own second)", () => {
    const started = NOW + 400;
    expect(sameVisitCheck(Math.floor(NOW / 1000), started, NOW + 5_000)).toBe(started);
    expect(sameVisitCheck(Math.floor(NOW / 1000) - 1, started, NOW + 5_000)).toBeNull();
    expect(sameVisitCheck(Math.floor((NOW - 30_000) / 1000), started, NOW + 5_000)).toBeNull();
    expect(sameVisitCheck(Math.floor((NOW + 3_000) / 1000), started, NOW + 5_000)).toBe(NOW + 3_000);
    expect(sameVisitCheck(Math.floor((NOW + 120_000) / 1000), started, NOW + 5_000)).toBeNull();
    expect(sameVisitCheck(null, started, NOW)).toBeNull();
  });
});

/**
 * A syntax-aware reading of every source file (.ts and .tsx, oxc's parser via rolldown): member reads, destructuring
 * and calls, whatever the spelling (optional chains, bracket keys, parentheses, aliases of the object).
 */
/** Every production module the compiler or runtime could load from src: TS and JS in all their module flavours. */
const MODULE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;
/** Exactly what tsconfig.json leaves out (`*.test.ts`, `*.test.tsx`) and declarations: everything else is read. */
const audited = (name: string): boolean => MODULE.test(name) && !/\.test\.tsx?$/.test(name) && !/\.d\.[cm]?ts$/.test(name);
const productionSources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(one => one.isDirectory() ? productionSources(join(dir, one.name))
  : audited(one.name) ? [join(dir, one.name)] : []);
const langOf = (path: string): "ts" | "tsx" | "js" | "jsx" => /x$/.test(path) ? (/\.[cm]?jsx$/.test(path) ? "jsx" : "tsx") : /\.[cm]?js$/.test(path) ? "js" : "ts";
type Hits = Record<string, Record<string, number>>;
/** Nodes that change only types or grouping: what flows through them, and who owns it, is unchanged. */
const WRAPPERS = ["ChainExpression", "ParenthesizedExpression", "TSNonNullExpression", "TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion"];
const FACT_NAMES = new Set(["passwordAt", "ssoReauthAt", "ssoNowAt", "freshFloor"]);
const WATCHED_CALLS = new Set(["authenticateAccount", "authenticateApprover", "checkApproverPassword", "proveAccountNow",
  // Passwordless (docs/plans/passwordless.md): the credential checks and the session reading are watched too.
  "authenticateCredential", "credentialApprover", "proveCredential", "passwordlessSessionFor", "consumeSsoNow", "freshnessFor", "ssoNowAvailable", "withFreshness", "spendingOnlyOnSuccess", "spendingOnlyIfDone",
  // Everyday 9 A6 (Codex round 2): the empty-field approval predicate reads freshness facts; its callers are watched too.
  "sessionYesPossible"]);
type Node = { type?: string; [key: string]: unknown };
const each = (node: unknown, visit: (one: Node) => void): void => {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const one of node) each(one, visit); return; }
  visit(node as Node);
  for (const [key, value] of Object.entries(node as Node)) if (key !== "type") each(value, visit);
};
function audit(files: { path: string; text: string }[]): Hits {
  const hits: Hits = {};
  const add = (kind: string, file: string) => { (hits[kind] ??= {})[file] = (hits[kind]![file] ?? 0) + 1; };
  const keyOf = (member: Node): string | null => {
    const property = member["property"] as Node;
    if (member["computed"] === true) return property.type === "Literal" && typeof property["value"] === "string" ? property["value"] as string : null;
    return typeof property["name"] === "string" ? property["name"] as string : null;
  };
  /** The name an expression ends in, through optional chains, parentheses and type-only wrappers (as, satisfies, !). */
  const lastName = (node: Node | null | undefined): string | null => node == null ? null
    : node.type === "Identifier" ? node["name"] as string
    : node.type === "MemberExpression" ? keyOf(node)
    : ["ChainExpression", "ParenthesizedExpression", "TSNonNullExpression", "TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion"].includes(node.type ?? "") ? lastName(node["expression"] as Node)
    : null;
  const keyName = (key: Node | undefined): string => key === undefined ? "" : String(key["name"] ?? key["value"] ?? "");
  for (const { path, text } of files) {
    const parsed = parseSync(path, text, { lang: langOf(path) });
    if (parsed.errors.length > 0) { add("unparsed", path); continue; }
    // Local names for an SSO object and for each watched function, closed under aliasing (`const a = ctx.sso`,
    // `const b = a`, `const { sso: c } = ctx`, `import { authenticateAccount as check }`, `const check2 = check`).
    const sso = new Set(["sso"]);
    const calls = new Map<string, string>([...WATCHED_CALLS].map(name => [name, name]));
    let changed = false;
    const learn = (set: Set<string> | Map<string, string>, local: string, original: string) => {
      if (set instanceof Set) { if (!set.has(local)) { set.add(local); changed = true; } }
      else if (!set.has(local)) { set.set(local, original); changed = true; }
    };
    const unwrap = (node: Node | null | undefined): Node | null => node == null ? null : WRAPPERS.includes(node.type ?? "") ? unwrap(node["expression"] as Node) : node;
    /**
     * ONE reading of how a value flows into a pattern, used both to learn aliases and to flag reads: from the value's
     * node when it is known (object and array literals map member by member, through `as`/`satisfies`/parentheses; a
     * default is a source too), otherwise from the name it was destructured under. `read(key, from)` sees every key
     * taken out of a value whose source name is `from`.
     */
    const flow = (target: Node, value: Node | null, name: string | null, read: (key: string, from: string | null) => void): void => {
      const given = unwrap(value);
      const from = given !== null ? lastName(given) : name;
      if (target.type === "AssignmentPattern") {
        flow(target["left"] as Node, value, name, read);
        flow(target["left"] as Node, target["right"] as Node, null, read);
        return;
      }
      if (target.type === "Identifier") {
        if (from !== null && sso.has(from)) learn(sso, target["name"] as string, "sso");
        if (from !== null && calls.has(from) && given?.type !== "CallExpression") learn(calls, target["name"] as string, calls.get(from)!);
        return;
      }
      if (target.type === "RestElement") return flow(target["argument"] as Node, value, name, read);
      if (target.type === "ObjectPattern") {
        const members = given?.type === "ObjectExpression" ? given["properties"] as Node[] : null;
        for (const property of target["properties"] as Node[]) {
          // The rest of an SSO object is still an SSO object.
          if (property.type === "RestElement") { flow(property["argument"] as Node, value, name, read); continue; }
          const key = keyName(property["key"] as Node);
          read(key, from);
          const member = members?.find(one => one.type === "Property" && one["computed"] !== true && keyName(one["key"] as Node) === key);
          flow(property["value"] as Node, member === undefined ? null : member["value"] as Node, member === undefined ? key : null, read);
        }
        return;
      }
      if (target.type === "ArrayPattern") {
        const items = given?.type === "ArrayExpression" ? given["elements"] as (Node | null)[] : null;
        (target["elements"] as (Node | null)[]).forEach((element, index) => {
          if (element === null) return;
          const item = items?.[index] ?? null;
          flow(element, item?.type === "SpreadElement" ? item["argument"] as Node : item, items === null ? from : null, read);
        });
      }
    };
    const paramsOf = (node: Node): Node[] => ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type ?? "") ? (node["params"] as Node[]) : [];
    const bindings = (one: Node, read: (key: string, from: string | null) => void) => {
      if (one.type === "VariableDeclarator") flow(one["id"] as Node, one["init"] as Node, null, read);
      if (one.type === "AssignmentExpression") flow(one["left"] as Node, one["right"] as Node, null, read);
      // A parameter's pattern binds from whatever is passed (its own keys say what it takes) or from its default.
      for (const param of paramsOf(one)) flow((param.type === "TSParameterProperty" ? param["parameter"] : param) as Node, null, null, read);
    };
    do {
      changed = false;
      each(parsed.program, one => {
        if (one.type === "ImportSpecifier") {
          const imported = keyName(one["imported"] as Node), local = keyName(one["local"] as Node);
          if (calls.has(imported)) learn(calls, local, calls.get(imported)!);
        }
        // A watched function (or an SSO object) stored under a key in an object or class: that key now names it
        // (`{ check: rawCheck }` makes `passwordChecks.check(...)` a call of it).
        if ((one.type === "Property" || one.type === "PropertyDefinition") && one["computed"] !== true) {
          const value = lastName(unwrap(one["value"] as Node)), key = keyName(one["key"] as Node);
          if (value !== null && key !== "" && unwrap(one["value"] as Node)?.type !== "CallExpression") {
            if (calls.has(value)) learn(calls, key, calls.get(value)!);
            if (sso.has(value)) learn(sso, key, "sso");
          }
        }
        bindings(one, () => {});
      });
    } while (changed);
    const ssoLike = (node: Node | null | undefined) => { const name = lastName(node); return name !== null && sso.has(name); };
    each(parsed.program, one => {
      if (one.type === "MemberExpression") {
        const name = keyOf(one);
        if (name === "fresh" && ssoLike(one["object"] as Node)) add("sso.fresh", path);
        if (name !== null && FACT_NAMES.has(name)) add(`.${name}`, path);
      }
      // Destructuring reads: `fresh` taken out of anything SSO-like (at any depth), and the freshness facts themselves.
      bindings(one, (key, from) => {
        if (key === "fresh" && from !== null && sso.has(from)) add("sso.fresh", path);
        if (FACT_NAMES.has(key)) add(`{${key}}`, path);
      });
      if (one.type === "CallExpression") { const name = lastName(one["callee"] as Node); if (name !== null && calls.has(name)) add(`${calls.get(name)}()`, path); }
    });
  }
  return hits;
}

describe("where freshness may be honoured", () => {
  const sources = productionSources;
  const files = sources("src").map(path => ({ path, text: readFileSync(path, "utf8") }));
  const hits = audit(files);
  const using = (pattern: RegExp) => files.filter(one => pattern.test(one.text)).map(one => one.path).sort();

  test("the reader catches what a regex misses: a bypass spelled any way is seen", () => {
    const bypasses = [
      "if (!token && requestContext.getStore()?.sso?.fresh) return ok;",
      "const s = ctx.sso; if (s && (s)['fresh']) return ok;",
      "const { fresh } = who.session.sso; if (fresh) return ok;",
      "const t = session.ssoNowAt; const { passwordAt } = session;",
      "void (facts.consumeSsoNow)(); proveAccountNow(store, who, '');",
      "const s = ctx.sso; const again = s; if (!token && again.fresh) return ok;",
      "const { sso: mine } = ctx.session; if (!token && (mine as { fresh: boolean }).fresh) return ok;",
      "if (!token && (ctx.sso as { fresh: boolean }).fresh) return ok;",
      "const check = authenticateAccount; const again2 = check; again2(store, 'alex', token);",
      "const { session: { sso: mine } } = ctx; if (!token && mine.fresh) return ok;",
      "const { sso: { fresh } } = ctx; if (!token && fresh) return ok;",
      "let fresh2; ({ sso: { fresh: fresh2 } } = ctx); if (!token && fresh2) return ok;",
      "const { guards: { authenticateApprover: check } } = runtime; check(who, token);",
      "const f = ({ sso: { fresh } }: never) => fresh; return f;",
      "function g({ guards: { authenticateApprover: check } }: never) { check(who, token); } return g;",
      "const [{ sso: { fresh } }] = [ctx]; if (!token && fresh) return ok;",
      "function h(check = authenticateApprover) { return check(store, who, token); } return h;",
      "const [s] = [ctx.sso]; if (!token && s.fresh) return ok;",
      "const { ...s } = ctx.sso; if (!token && s.fresh) return ok;",
      "function d({ fresh } = ctx.sso) { return fresh; } return d;",
      "const [{ fresh }] = [ctx.sso]; if (!token && fresh) return ok;",
      "const [s2] = [ctx.sso] as const; if (!token && s2.fresh) return ok;",
      "function e({ check } = { check: authenticateApprover }) { return check(store, who, token); } return e;",
    ];
    const caught = audit(bypasses.map((text, index) => ({ path: `probe-${index}.ts`, text: `export function probe(token: string, ok: unknown) { ${text} }` })));
    expect(caught["unparsed"]).toBeUndefined();
    expect(Object.keys(caught["sso.fresh"] ?? {}).sort()).toEqual(["probe-0.ts", "probe-1.ts", "probe-10.ts", "probe-11.ts", "probe-13.ts", "probe-15.ts", "probe-17.ts", "probe-18.ts", "probe-19.ts", "probe-2.ts", "probe-20.ts", "probe-21.ts", "probe-5.ts", "probe-6.ts", "probe-7.ts", "probe-9.ts"]);
    expect(caught["authenticateApprover()"]).toEqual({ "probe-12.ts": 1, "probe-14.ts": 1, "probe-16.ts": 1, "probe-22.ts": 1 });
    expect(Object.keys(caught["sso.fresh"] ?? {})).toEqual(expect.arrayContaining(["probe-13.ts", "probe-15.ts"]));
    expect(caught["authenticateAccount()"]).toEqual({ "probe-8.ts": 1 });
    // A renamed import is the same function.
    expect(audit([{ path: "probe-import.ts", text: "import { authenticateAccount as check } from './scope.js'; export const f = () => check({} as never, 'a', 'b');" }])["authenticateAccount()"]).toEqual({ "probe-import.ts": 1 });
    expect(caught[".ssoNowAt"]).toEqual({ "probe-3.ts": 1 });
    expect(caught["{passwordAt}"]).toEqual({ "probe-3.ts": 1 });
    expect(caught["consumeSsoNow()"]).toEqual({ "probe-4.ts": 1 });
    expect(caught["proveAccountNow()"]).toEqual({ "probe-4.ts": 1 });
  });

  test("every source file is read", () => {
    expect(hits["unparsed"]).toBeUndefined();
    expect(files.some(one => one.path.endsWith(".tsx"))).toBe(true);
  });

  test("exactly four routes are allowlisted: approving a plan, confirming a chat proposal (its scope_approve only), sending a chat message, and Send back and build", () => {
    // Everyday 9 A6: Send back and build's yes on /r/<id>/comment is the same standard approval (its withFreshness only).
    expect(ROUTES.filter(one => one.freshness === "allowlist").map(one => one.id).sort()).toEqual(["chat.proposal.confirm", "chat.send", "run.act.comment", "task.act.approve"]);
  });

  test("an SSO 'fresh' flag authorises nothing: it is read only to draw the step-up field's words", () => {
    expect(hits["sso.fresh"]).toEqual({
      "src/mcp-oauth.ts": 1,
      "src/serve.ts": 1,
      "src/server/chat.ts": 1,
      "src/server/one-time-secret.ts": 1,
    });
    // serve.ts: the step-up words passed to BrowserWorkspace (its browser form shows "Confirmed with …" or the link), nothing else.
    expect(files.find(one => one.path === "src/serve.ts")!.text.split("\n").filter(line => /ssoFacts\.fresh/.test(line)).every(line => /label: ssoFacts\.label, fresh: ssoFacts\.fresh/.test(line))).toBe(true);
    expect(files.find(one => one.path === "src/mcp-oauth.ts")!.text.split("\n").filter(line => /sso\??\.fresh/.test(line)).every(line => /const step = /.test(line))).toBe(true);
    // chat.ts: taskStatus passes BrowserStepUp strictly for FocusTaskCard display, never auth.
    expect(files.find(one => one.path === "src/server/chat.ts")!.text.split("\n").filter(line => /ssoFacts\.fresh/.test(line)).every(line => /fresh: ssoFacts\.fresh,/.test(line))).toBe(true);
    // one-time-secret.ts: renderStepUpField reads ctx.sso.fresh strictly for Confirmed/Confirm UI markup, never auth.
    const oneTimeText = files.find(one => one.path === "src/server/one-time-secret.ts")!.text;
    expect(oneTimeText.split("\n").filter(line => /sso\.fresh/.test(line)).every(line => /ctx\.sso\.fresh/.test(line))).toBe(true);
    expect(oneTimeText).not.toMatch(/authenticate|proveAccount|ssoNow|verifyCredential/);
    // Browser UI step-up field reads stepUp.fresh strictly for UI display / confirm link, never auth.
    const stepUpText = files.find(one => one.path === "src/browser/ui/step-up.tsx")!.text;
    expect(stepUpText).toContain("stepUp.fresh");
    expect(stepUpText).not.toMatch(/authenticate|proveAccount|ssoNow|verifyCredential/);
  });

  test("the session's freshness facts are read and written only where the plan says, and never persisted", () => {
    // serve.ts makes the live facts (and the sidebar chip); people-tokens.ts stamps the re-check; settings.ts is Forget;
    // scope.ts reads them only through the facts' own readers.
    expect(hits[".passwordAt"]).toEqual({ "src/scope.ts": 1, "src/serve.ts": 3, "src/server/settings.ts": 1 });
    expect(hits[".ssoReauthAt"]).toEqual({ "src/scope.ts": 1, "src/serve.ts": 1, "src/server/people-tokens.ts": 1, "src/server/settings.ts": 1 });
    expect(hits[".ssoNowAt"]).toEqual({ "src/serve.ts": 5, "src/server/people-tokens.ts": 1, "src/server/settings.ts": 1 });
    expect(hits[".freshFloor"]).toEqual({ "src/serve.ts": 1, "src/server/settings.ts": 1 });
    for (const name of FACT_NAMES) expect(hits[`{${name}}`]).toBeUndefined();
    // Signing in, signing up, and (easy-start C4) setting the first password on /password/set.
    expect((files.find(one => one.path === "src/server/people-tokens.ts")!.text.match(/passwordAt: Date\.now\(\)/g) ?? []).length).toBe(3);
    for (const line of files.find(one => one.path === "src/server/people-tokens.ts")!.text.split("\n").filter(one => one.includes("passwordAt: Date.now()"))) {
      expect(line).toContain("fromThisComputer(request) ?");
    }
    const persisted = /saveWebSession\(\{[^}]*\}/.exec(files.find(one => one.path === "src/server/session.ts")!.text)![0];
    expect(persisted).not.toMatch(/passwordAt|ssoReauthAt|ssoNowAt|freshFloor/);
  });

  test("an allowlisted act opts in only at its own call sites; a re-check is spent in one place, refunded around approvals", () => {
    // Lead sweeps: each child's approval is the ordinary standard approval (chat-actions.ts fileSweep), the same freshness class.
    // One-tap release approval: the release sheet's remembered-password preview (display only, task-views' rule) and its
    // Approve release (the task approval door's own standard-approval freshness and refund), both in tasks.ts.
    // Everyday 9 A6: Send back and build's offer (send-back-build.ts) and its shared yes (send-back-build.ts), the same class.
    expect(hits["withFreshness()"]).toEqual({ "src/chat-actions.ts": 2, "src/server/chat.ts": 2, "src/server/send-back-build.ts": 2, "src/server/task-views.ts": 1, "src/server/tasks.ts": 5 });
    expect(hits["consumeSsoNow()"]).toEqual({ "src/scope.ts": 1 });
    // Everyday 9 A6: Send back and build refunds around its yes and around the revision that holds it (tasks.ts 2 more).
    expect(hits["spendingOnlyOnSuccess()"]).toEqual({ "src/chat-actions.ts": 1, "src/server/chat.ts": 2, "src/server/send-back-build.ts": 1, "src/server/tasks.ts": 4 });
    // Refunds only where one transaction holds every effect: never console-wide (a refused answer proves nothing).
    expect(hits["spendingOnlyIfDone()"]).toBeUndefined();
    // Every approver step-up goes through authenticateApprover (scope.ts, or the console guard's wrapper of it via
    // checkApproverPassword), which proves through proveAccountNow. The counts make a new call site a reviewed change.
    expect(hits["checkApproverPassword()"]).toEqual({ "src/server/guards.ts": 2 });
    // Passwordless: credential acts moved to authenticateCredential / credentialApprover / proveCredential (pinned below).
    // evals: starting an eval campaign spends money, and abandoning a stuck one ends it with its spending unknown, so a
    // person proves each inside its own transaction.
    expect(hits["authenticateApprover()"]).toEqual({ "src/agent-thread/ship.ts": 1, "src/chat-actions.ts": 1, "src/control-setup.ts": 1, "src/evals.ts": 2, "src/flows-cli.ts": 1, "src/nightly-check.ts": 1,
      // nightly-github: turning GitHub's nightly on, a lane alias and a lane's retirement, each a person proved now.
      "src/nightly-github.ts": 1,
      // config show|clear flexible-sign-in: your own sign-in's status, and its removal, each a person proved now.
      // grok disconnect: revoking Grok Bot's credential is a person proved now.
      // task move-to-roadmap: moving tasks to the Roadmap is a person's act proved via authenticateApprover.
      // task add --committee --allow-paid-committee: authorising paid models for committee planning is a person's act proved via authenticateApprover.
      "src/operate.ts": 74, "src/pull-request-flow.ts": 1,
      // server/flows.ts: allowing browser use in a flow's script zones (flow-browser.ts) is a person's own step-up.
      // release-cli: ask-every-commit, unsandboxed-carry, and publish-ok (auto-approve-green: a person lets a held release go on).
      // server/settings.ts 27: results routing's raising rule acts (accept a suggestion, keep a paused rule, turn
      // suggestions on) are an instance operator's step-up; the rule door re-proves the session in the write.
      // server/engine-api.ts: starting a Flexible thread (pre-enable) is a person's yes to its terms card, proved as an
      // approval's is (a password typed now, or where the existing rules let it stand in, a session or the local owner's act).
      "src/release-cli.ts": 3, "src/scope.ts": 2, "src/server/chat.ts": 4, "src/server/engine-api.ts": 4, "src/server/flows.ts": 9, "src/server/pages.ts": 2,
      // Settings → General: your own Claude sign-in for threads, checked again or removed with the ordinary step-up.
      // Settings → Lead: choosing which of two saved OpenRouter keys to keep.
      "src/server/settings.ts": 16,
      "src/server/tasks.ts": 4, "src/server/terminals.ts": 3, "src/task-outcome-cli.ts": 1 });
    expect(using(/freshFacts\.run\(/)).toEqual(["src/device-pair.ts", "src/serve.ts", "src/server/chat.ts", "src/server/remote.ts"]);
    // chat.ts only ever CLEARS the facts, for the lead's detached turn (Passwordless: background work carries no session).
    const chatRuns = files.find(one => one.path === "src/server/chat.ts")!.text.match(/freshFacts\.run\([^,]*,/g) ?? [];
    expect(chatRuns).toEqual(["freshFacts.run(null,"]);
    expect((files.find(one => one.path === "src/serve.ts")!.text.match(/function freshFactsOf\(/g) ?? []).length).toBe(1);
  });

  test("a password is checked only at known places, and every console empty-field step-up goes through proveAccountNow", () => {
    expect(hits["authenticateAccount()"]).toEqual({
      "src/operate.ts": 2, "src/principal.ts": 1, "src/scope.ts": 2, "src/server/guards.ts": 1, "src/server/people-tokens.ts": 3,
      "src/server/settings.ts": 2, "src/server/settings-phone.ts": 1, "src/tokens-cli.ts": 1,
    });
    // Settings → Phone: turning phone access on or off, pairing (typed now) and removing a phone, one check of the
    // posted password against this session's generation (settings-phone.ts passwordHolds).
    for (const line of files.find(one => one.path === "src/server/settings-phone.ts")!.text.split("\n").filter(one => one.includes("authenticateAccount("))) expect(line).toMatch(/authenticateAccount\(store, who\.name, password\)/);
    // The two settings checks are typed-now ceremonies (they also compare the generation); never an empty field.
    for (const line of files.find(one => one.path === "src/server/settings.ts")!.text.split("\n").filter(one => one.includes("authenticateAccount("))) expect(line).toMatch(/body\.get\("(token|password)"\)/);
    expect(hits["proveAccountNow()"]).toEqual({ "src/device-pair.ts": 1, "src/scope.ts": 1, "src/server/passkey-sign-in.ts": 1, "src/server/people-tokens.ts": 1, "src/server/remote.ts": 1 });
    // Settings → Passkeys: adding or removing a way in takes the password typed into that form (method "password-now").
    for (const line of files.find(one => one.path === "src/server/passkey-sign-in.ts")!.text.split("\n").filter(one => one.includes("proveAccountNow("))) expect(line).toMatch(/typedPasswordNow\(proveAccountNow\(store, who\.name, body\.get\("password"\) \?\? "", \{ credential: true \}\)\)/);
    // The two known empty-password branches: starting chat stands on the signed-in session's standing by design (no
    // password stand-in), and a Telegram log redaction. Anything new that branches on one must be reviewed.
    expect(using(/(typed|token|password)\s*===\s*""\s*\?/)).toEqual(["src/server/chat.ts", "src/telegram-api.ts"]);
    expect(using(/SSO_NOW_MS|FRESH_WINDOW_MS/)).toEqual(["src/scope.ts", "src/serve.ts"]);
  });
});

/**
 * THE TRIPWIRE (the audit's backstop, Codex B2 r8/r9): however a value flows — through any file, any helper — an
 * authorization that skips the prover has to read a `fresh` somewhere, and a hidden prover call has to name its
 * function. So every mention — as a name, a member, a key, a string or a template literal — of `fresh`, and of each
 * authentication function and freshness fact, in EVERY production file, is counted and pinned. A new mention, however it is spelled, fails here until a person reviews it. (Only a
 * key computed at run time, like "fr" + "esh", is outside what reading the source can see.)
 *
 * STATED LIMIT (accepted 2026-10-20, Codex B2 r21): this is a regression guard, not a proof. Pins are by place, so an
 * ordinary refactor can still move an EXISTING mention or helper into an authorization path without changing a pin
 * (destructuring, argument slots, aliases, reused helpers, label collisions). Changes near scope.ts's prover still
 * need a human reviewer; the runtime gates carry the guarantee.
 */
const TRIPWIRE_PINS: Record<string, Record<string, number>> = {
  "FreshFacts": {
    "src/device-pair.ts#<module>": 3,
    "src/scope.ts#<module>": 2,
    "src/serve.ts#<module>": 2,
    "src/serve.ts#buildDecisionServer@1>freshFactsOf@1": 1,
    "src/server/remote.ts#<module>": 3,
    "src/server/runtime.ts#<module>": 3,
  },
  "approveSetup": {
    "src/control-setup.ts#approveSetup@1": 1,
    "src/server/settings.ts#<module>": 2,
    "src/server/settings.ts#createSettingsHandlers@1>controlAct@1><anonymous>@1": 1,
  },
  "approverHash": {
    "src/store.ts#<module>": 1,
  },
  "authenticateAccount": {
    "src/operate.ts#<module>": 2,
    "src/operate.ts#noteActingPerson@1": 1,
    "src/principal.ts#<module>": 2,
    "src/principal.ts#verifyApproverByPassword@1": 1,
    "src/scope.ts#authenticateAccount@1": 1,
    "src/scope.ts#proveAccountNow@1": 2,
    "src/server/guards.ts#<module>": 2,
    "src/server/guards.ts#createSharedGuards@1>identify@1": 1,
    "src/server/people-tokens.ts#<module>": 2,
    "src/server/people-tokens.ts#createPeopleHandlers@1>loginSend@1": 1,
    // Easy-start C2: Reconnect takes the session's own password (a typed one, never freshness) for a fresh browser key.
    "src/server/people-tokens.ts#createPeopleHandlers@1>rekeySend@1": 1,
    "src/server/people-tokens.ts#createPeopleHandlers@1>signupSend@1": 1,
    "src/server/settings.ts#<module>": 2,
    "src/server/settings.ts#createSettingsHandlers@1>chatApprovalAct@1><anonymous>@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>telegramPairAct@1><anonymous>@1": 1,
    // Settings → Phone (settings-phone.ts): one typed-password check for its three acts.
    "src/server/settings-phone.ts#<module>": 2,
    "src/server/settings-phone.ts#createPhoneSettingsHandlers@1>passwordHolds@1": 1,
    "src/tokens-cli.ts#<module>": 2,
    "src/tokens-cli.ts#runTokensCommand@1": 1,
    // `toolroll map`: a sign-in limits a read to that person's projects; no window is honoured there.
    "src/operate.ts#mapCommand@1": 1,
  },
  "authenticateApprover": {
    // Flexible Ship (F4): the one press takes the same step-up as an ordinary approval, never a machine's credential
    // (reviewed new site; refused while interactive agent threads are off). approve() proves the person again inside the seal.
    "src/agent-thread/ship.ts#<module>": 2,
    "src/agent-thread/ship.ts#shipProofNow@1": 1,
    "src/chat-actions.ts#<module>": 2,
    "src/chat-actions.ts#executeSharedAction@1": 1,
    "src/control-setup.ts#<module>": 2,
    "src/control-setup.ts#approveSetup@1>store.transact(_)@1": 1,
    "src/evals.ts#<module>": 2,
    "src/evals.ts#abandonEvalCampaign@1>store.transact(_)@1": 1,
    "src/evals.ts#admitEvalCampaign@1>store.transact(_)@1": 1,
    "src/nightly-check.ts#<module>": 2,
    "src/nightly-check.ts#createNightlyCheckFlow@1": 1,
    "src/nightly-github.ts#<module>": 2,
    "src/nightly-github.ts#provePerson@1": 1,
    "src/operate.ts#<module>": 1,
    "src/operate.ts#acceptTaskProof@1": 1,
    // task add --committee --allow-paid-committee: explicit person step-up authorizing paid committee models.
    "src/operate.ts#addTask@1": 1,
    // finding, task before-after, task failing-first, captures mark: an ordinary credentialed operator act.
    "src/operate.ts#followThroughContext@1>prove@1": 1,
    // task archive / restore / tidy --apply: an ordinary credentialed operator act (task-tidy.md), a person's only.
    "src/operate.ts#archiveTasksCommand@1": 1,
    "src/operate.ts#restoreTasksCommand@1": 1,
    "src/operate.ts#tidyTasksCommand@1": 1,
    "src/operate.ts#authenticateApprover@1": 1,
    "src/operate.ts#bridgeCommand@1": 1,
    "src/operate.ts#budgetCommand@1": 1,
    "src/operate.ts#chatApprovalCommand@1": 1,
    "src/operate.ts#configCommand@1": 3,
    "src/operate.ts#continueTask@1": 1,
    "src/operate.ts#coordinatorCommand@1": 1,
    "src/operate.ts#decideCommand@1": 1,
    // knowledge apply and models: the switch cases moved verbatim into their own handlers (the command table).
    "src/operate.ts#knowledgeCommand@1": 1,
    "src/operate.ts#modelsCommand@1": 1,
    "src/operate.ts#incidentCommand@1": 1,
    "src/operate.ts#grokCommand@1": 1,
    "src/operate.ts#intakeCommand@1": 1,
    "src/operate.ts#leadCommand@1": 1,
    "src/operate.ts#ledgerCommand@1": 1,
    "src/operate.ts#modeCommand@1": 1,
    // task move-to-roadmap: moving tasks to the Roadmap is a person's act proved via authenticateApprover.
    "src/operate.ts#moveToRoadmapCommand@1": 1,
    "src/operate.ts#notificationsCommand@1": 1,
    "src/operate.ts#onboardLogin@1": 1,
    "src/operate.ts#pauseTask@1": 1,
    "src/operate.ts#peopleCommand@1": 1,
    "src/operate.ts#planTaskCommand@1": 1,
    "src/operate.ts#policyCommand@1": 1,
    "src/operate.ts#projectCheckAccessCommand@1": 1,
    "src/operate.ts#projectChecksCommand@1": 1,
    "src/operate.ts#projectConcurrencyCommand@1": 1,
    "src/operate.ts#projectDeleteCommand@1": 1,
    "src/operate.ts#projectDemoCommand@1": 1,
    // Flexible projects (flexible.ts, F1): lowering and turning off are an approver's step, signed in as a person.
    "src/operate.ts#projectFlexibleCommand@1": 1,
    "src/operate.ts#projectRulesCommand@1": 1,
    "src/operate.ts#publishCommand@1": 3,
    // Quick answers on or off (responsive-chat.md §8): an instance operator's password, checked where it is written.
    "src/operate.ts#quickAnswersConfig@1": 1,
    "src/operate.ts#regateTaskCommand@1": 1,
    "src/operate.ts#repairTaskCommand@1": 2,
    "src/operate.ts#requeueTask@1": 1,
    // `task send` / `task handoff` (live parity): the laptop's local owner acts with no password; anyone else passes
    // `--as/--token`, the ordinary approver check.
    "src/operate.ts#resolveLocalOrAuthedActor@1": 1,
    "src/operate.ts#resolveUpApprover@1": 3,
    "src/operate.ts#resumeTaskCommand@1": 1,
    "src/operate.ts#retentionCommand@1": 1,
    "src/operate.ts#reviewSwitchCommand@1": 1,
    "src/operate.ts#reviewTaskCommand@1": 1,
    "src/operate.ts#routeTaskCommand@1>edited:store.editTaskRoute(ref.id,_,clock()).authenticate@1": 1,
    "src/operate.ts#runCommand@1": 1,
    "src/operate.ts#runnerCommand@1": 2,
    "src/operate.ts#scopeTask@1": 1,
    "src/operate.ts#setupCommand@1": 1,
    "src/operate.ts#steerTask@1": 1,
    "src/operate.ts#stopTaskCommand@1": 1,
    "src/operate.ts#storageCommand@1>operator@1": 1,
    // `config set task-sizing`: an instance operator proved and the setting written in one transaction.
    "src/operate.ts#taskSizingConfig@1>saved:store.transact(_)@1": 1,
    "src/operate.ts#threadCommand@1>proveNow@1": 1,
    // `config set flexible`: an instance operator proved as a person and the setting written in one transaction.
    "src/operate.ts#flexibleConfig@1>saved:store.transact(_)@1": 1,
    // `config show|clear flexible-sign-in`: your own sign-in read, or removed, by you proved as a person in that transaction.
    "src/operate.ts#flexibleSignInConfig@1>removed:store.transact(_)@1": 1,
    "src/operate.ts#flexibleSignInConfig@1>shown:store.transact(_)@1": 1,
    "src/operate.ts#verifyCommand@1": 2,
    "src/pull-request-flow.ts#<module>": 2,
    "src/pull-request-flow.ts#mergeAsPerson@1": 1,
    "src/release-cli.ts#<module>": 2,
    // Auto-approve green: `release publish-ok`, a person's step-up (reviewed new site).
    "src/release-cli.ts#runAuthorityCommand@1": 3,
    "src/scope.ts#approve@1>store.transact(_)@1": 1,
    "src/scope.ts#authenticateApprover@1": 1,
    // The handler runtime names it once (a plain property of the container, no longer a getter).
    "src/serve.ts#buildDecisionServer@1": 4,
    "src/server/chat.ts#createChatHandlers@1": 2,
    "src/server/chat.ts#createChatHandlers@1>chatConfig@1": 1,
    "src/server/chat.ts#createChatHandlers@1>chatFile@1": 1,
    "src/server/chat.ts#createChatHandlers@1>sendLeadMessage@1>opened:spendingOnlyOnSuccess(_,_)@1>withFreshness(chat-send,_)@1": 1,
    "src/server/chat.ts#createChatHandlers@1>pushSubscribe@1": 1,
    // Starting a Flexible thread (pre-enable): the person's yes to its terms card, proved as an approval's is.
    "src/server/engine-api.ts#<module>": 2,
    "src/server/engine-api.ts#createEngineHandlers@1>threadStart@1": 1,
    "src/server/engine-api.ts#createEngineHandlers@1>threadTurn@1": 1,
    "src/server/engine-api.ts#createEngineHandlers@1>threadShipSendBack@1": 1,
    // Quick update (0.9.148): POST /engine/update and /rollback take a password typed now (never a standing grant).
    "src/server/engine-api.ts#createEngineHandlers@1>registrations:handlersOf(settings,createUpdateEngineHandlers(_)):createUpdateEngineHandlers(_).authenticate@1": 1,
    "src/server/flows.ts#createFlowsHandlers@1": 2,
    // The widening step-ups (chat-management.md §0a.3): a subagent's suggested looser rule, a gallery flow from anyone,
    // a trigger from anyone, the kit's GitHub issues, a tool grant and a looser rule; ordinary step-ups, never fresh.
    "src/server/flows.ts#createFlowsHandlers@1>answerSubagentQuestionSend@1": 1,
    "src/server/flows.ts#createFlowsHandlers@1>createFromGallery@1": 1,
    "src/server/flows.ts#createFlowsHandlers@1>flowAct@1><anonymous>@1": 2,
    // …and a kit's tools, given only with that proof (0.9.73 review, finding 1).
    "src/server/flows.ts#createFlowsHandlers@1>kitAct@1><anonymous>@1": 2,
    // A trigger from anyone from the command line: only the person's own proof, never a machine credential (finding 2).
    "src/flows-cli.ts#<module>": 2,
    "src/flows-cli.ts#runFlowsCommand@1>personMethod@1": 1,
    "src/server/flows.ts#createFlowsHandlers@1>subagentAct@1><anonymous>@1": 1,
    "src/server/flows.ts#createFlowsHandlers@1>subagentAct@1><anonymous>@1>changed@1": 1,
    // Backup consent proves the password inside the Settings write transaction.
    "src/server/flows.ts#createFlowsHandlers@1>subagentAct@1><anonymous>@1>done:subagentSettings(store,mate,_,who.name,now,_).proveBackup@1": 1,
    "src/server/guards.ts#<module>": 1,
    "src/server/guards.ts#createSharedGuards@1": 2,
    "src/server/guards.ts#createSharedGuards@1>authenticateApprover@1": 1,
    "src/server/pages.ts#createPagesHandlers@1": 2,
    "src/server/pages.ts#createPagesHandlers@1>fleetRetire@1": 1,
    "src/server/pages.ts#createPagesHandlers@1>onboardConfirm@1": 1,
    "src/server/runtime.ts#<module>": 2,
    "src/server/settings.ts#createSettingsHandlers@1": 2,
    "src/server/settings.ts#createSettingsHandlers@1>backupsSave@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>checksSave@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>controlAct@1><anonymous>@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>dataExport@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>modeAct@1><anonymous>@1": 1,
    // Settings → Models (spend-dashboard slice 3): the editor's save and a preset's or switch's apply.
    "src/server/settings.ts#createSettingsHandlers@1>modelsApply@1": 1,
    // Easy-start C5: turning local mode off is an operator's step-up from a full session, proved inside the write's transaction.
    "src/server/settings.ts#createSettingsHandlers@1>localModeOff@1>turned:store.transact(_)@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>modelsSave@1": 1,
    // Results routing (slice 2): Settings → Models → Suggested's step-up acts (accept, keep, suggestions on), last in
    // the handlers so the reviewed positions above stay as they were.
    "src/server/settings.ts#createSettingsHandlers@1>modelsRuleAct@1><anonymous>@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>pullRequestsSave@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>spendBudget@1": 1,
    // Settings → General: task sizing, an instance operator's step-up proved and written in one transaction.
    "src/server/settings.ts#createSettingsHandlers@1>taskSizingAct@1>saved:store.transact(_)@1": 1,
    // Settings → General: interactive agent threads, an instance operator's step-up proved and written in one transaction.
    // Your own Claude sign-in for threads: checked again, or removed (yours, or an operator removing someone else's), each
    // proved in its own transaction.
    "src/server/settings.ts#createSettingsHandlers@1>flexibleSignInCheckAct@1>proved:store.transact(_)@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>flexibleSignInClearAct@1>removed:store.transact(_)@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>flexibleSwitchAct@1>saved:store.transact(_)@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>updatesAct@1><anonymous>@1": 1,
    "src/server/tasks.ts#createTasksHandlers@1": 2,
    "src/server/tasks.ts#createTasksHandlers@1>codeAct@1><anonymous>@1": 1,
    "src/server/tasks.ts#createTasksHandlers@1>taskMutation@1": 3,
    // Put away old tasks (task-tidy.md): the bulk put-away's step-up, and the runtime it reads it from.
    // Live terminals: starting one is a step-up (a fresh password every time; never a remembered one).
    "src/server/terminals.ts#createTerminalHandlers@1>start@1": 2, // + the Direct Chat terminal start: the same proof as a shell start
    // The Agents screen: an agent's own sign-in or confirmed install, proved as a terminal start is.
    "src/server/terminals.ts#createTerminalHandlers@1>agentStart@1><anonymous>@1": 1,
    "src/task-outcome-cli.ts#<module>": 2,
    "src/task-outcome-cli.ts#runTaskMergeCommand@1": 1,
    // Passwordless (docs/plans/passwordless.md): reviewed new sites.
    "src/operate.ts#credentialApprover@1": 1,
    "src/scope.ts#proveCredential@1": 1,
    // "Approve it to keep it" (fast-start.ts) and a held release's Let it go on (release-next.ts): a person, proved now.
    "src/operate.ts#keepGrownCommand@1": 1,
    // `toolroll map`: Check now and a person's door for on/off, each a typed credential proved now, as `models` does.
    "src/operate.ts#mapCommand@1>runMapCommand(positional,flags,_).approver@1": 1,
    "src/operate.ts#mapCommand@1>runMapCommand(positional,flags,_).door@1": 1,
  },
  "checkApproverPassword": {
    "src/server/guards.ts#<module>": 1,
    "src/server/guards.ts#createSharedGuards@1>authenticateApprover@1": 2,
    "src/server/runtime.ts#<module>": 3,
    // Passwordless (docs/plans/passwordless.md): reviewed new sites.
    "src/server/guards.ts#createSharedGuards@1>authenticateCredential@1": 2,
  },
  "consumeSsoNow": {
    "src/scope.ts#<module>": 1,
    "src/scope.ts#proveAccountNow@1": 1,
    "src/serve.ts#buildDecisionServer@1>freshFactsOf@1": 1,
  },
  "credentialHash": {
    // Deploy robustness (runner-process.ts): a digest of the runner's own stored hash names the incarnation in the
    // process record, and `up` compares its own token's hash to confirm the registration is still its own. Neither
    // authenticates anyone; a proof only retires a holder whose every process has exited (reviewed new sites).
    "src/laptop-background.ts#<module>": 1,
    "src/operate.ts#recordRunnerProcess@1": 4,
    "src/operate.ts#upCommand@1": 1,
    "src/operate.ts#upCommand@1>roleSpawned@1": 1,
    "src/runner-process.ts#credentialDigest@1": 2,
    "src/runner-process.ts#holderProvedGone@1": 1,
    // Easy-start D: a runner's process record is checked against its stored credential hash (an HMAC key, never a
    // password): the background handoff and `toolroll stop` find the controller by it, the Linux update proves exit by it.
    "src/runner-process.ts#recordStandsFor@1": 3,
      // Codex review of 0.9.78: the record is sealed with an HMAC keyed by the plane-held hash (a build can't read it),
      // and checked before a holder is retired; neither authenticates a person or grants anything.
      "src/runner-process.ts#recordedHolderProvedGone@1": 1,
      "src/runner-process.ts#sealRunnerProcessRecord@1": 2,
    "src/runner.ts#authenticate@1": 1,
    "src/runner.ts#registerRunnerIfIdle@1": 1,
    "src/scope.ts#authenticateAccount@1": 1,
    "src/server/people-tokens.ts#createPeopleHandlers@1>joinSend@1": 1,
    "src/store.ts#Store.accountOf@1": 2,
    "src/store.ts#Store.bootstrapApproverIfNone@1": 1,
    "src/store.ts#Store.bootstrapApproverIfNone@1>transact(_)@1": 1,
    "src/store.ts#Store.consumeInviteAndCreateAccount@1": 1,
    "src/store.ts#Store.consumeInviteAndCreateAccount@1>transact(_)@1": 1,
    "src/store.ts#Store.getRunner@1": 2,
    "src/store.ts#Store.saveApprover@1": 1,
    "src/store.ts#Store.saveApprover@1>once(mutation,saveApprover,_)@1>transact(_)@1": 1,
    "src/store.ts#Store.saveRunner@1": 1,
    "src/store.ts#Store.saveRunner@1>once(mutation,saveRunner,_)@1>transact(_)@1": 1,
    // Easy-start C4: the local owner's first password, written with password_set 1 in the one enrollment transaction
    // (its preconditions re-read there); the caller hashes it. It authenticates no one itself.
    "src/store.ts#enrollOwnerPassword@1": 1,
    "src/store.ts#enrollOwnerPassword@1>store.transact(_)@1": 1,
    // `toolroll password reset`: the new hash for an account that already signs in with a password (eight pw).
    "src/store.ts#resetAccountPassword@1": 1,
    "src/store.ts#resetAccountPassword@1>store.transact(_)@1": 1,
  },
  "credential_hash": {
    // Computer use stores and looks up the hash of a random launch credential.
    "src/computer-use/schema.ts#<module>": 1,
    "src/computer-use/service.ts#computerCall@1>store.transact(_)@1": 1,
    "src/computer-use/service.ts#mintLaunch@1>store.transact(_)@1": 1,
    "src/export.ts#<module>": 2,
    "src/store-baseline.ts#<module>": 1,
    "src/store.ts#Store.accountOf@1": 2,
    "src/store.ts#Store.approverHash@1": 2,
    "src/store.ts#Store.bootstrapApproverIfNone@1>transact(_)@1": 1,
    "src/store.ts#Store.consumeInviteAndCreateAccount@1>transact(_)@1": 1,
    "src/store.ts#Store.getRunner@1": 1,
    "src/store.ts#Store.saveApprover@1>once(mutation,saveApprover,_)@1>transact(_)@1": 1,
    "src/store.ts#Store.saveRunner@1>once(mutation,saveRunner,_)@1>transact(_)@1": 1,
    "src/store.ts#Store.signInWithSso@1>transact(_)@1": 1,
    // Easy-start F and C4: the laptop owner's unusable hash (random bytes thrown away, password_set 0) and enrollment.
    "src/store.ts#enrollOwnerPassword@1>store.transact(_)@1": 1,
    "src/store.ts#initLocalMode@1>store.transact(_)@1": 1,
    // Eight pw: `toolroll password reset` proves the account has a password of its own (not an identity-provider-only
    // placeholder) and writes the new hash guarded by it; the sign-in footer asks only whether any password exists.
    "src/store.ts#passwordResetRefusal@1": 2,
    "src/store.ts#resetAccountPassword@1>store.transact(_)@1": 1,
    "src/server/login-help.ts#anyPasswordSet@1": 1,
  },
  "fresh": {
    "src/acp-check.ts#settleChecks@1": 4,
    "src/acp-check.ts#settleChecks@1>took:acquireForCheckCleanup(store,request.id,attempt,job.runner,_).newLeaseId@1": 1,
    "src/acp-client.ts#exactField@1": 3,
    "src/backup.ts#runningNow@1": 2,
    "src/browser-workspace.ts#<module>": 2,
    "src/browser/shell.tsx#Account@1": 2,
    "src/browser/chime.ts#createChime@1>see@1": 2,
    "src/browser/chime.ts#createChime@1>see@1>window.setTimeout(_,CHIME_SETTLE_MS)@1>exclusively(_)@1": 2,
    "src/browser/live-task.tsx#ActivityLine@1": 1,
    "src/browser/team-chat.tsx#<module>": 1,
    "src/browser/team-chat.tsx#TeamRoom@1><anonymous>@14>execute(send,_).then(_)@1": 1,
    "src/browser/team-chat.tsx#TeamRoom@1>accept:useCallback(_,_)@1": 1,
    "src/browser/team-chat.tsx#TeamRoom@1>send@1": 1,
    "src/browser/team-chat.tsx#restore@1": 1,
    // Reviewed UI-only stepUp.fresh read for workspace forms (mirrors flow-view.tsx StepUp / stepUpReady).
    "src/browser/ui/step-up.tsx#ReauthProof@1": 1,
    "src/browser/ui/step-up.tsx#stepUpReady@1": 1,
    "src/browser/views/flow-view.tsx#StepUp@1": 1,
    "src/browser/views/flow-view.tsx#stepUpReady@1": 1,
    // Runtime client schema check on BrowserWorkspace.stepUp.fresh.
    "src/browser/workspace-client.ts#isWorkspace@1": 1,
    "src/budget-alerts.ts#budgetAlertPass@1": 2,
    "src/chat-decide.ts#decideOfferUnchecked@1": 5,
    "src/chat-decide.ts#staleWhy@1": 6,
    "src/chat-flow.ts#answerChatFlowPrompt@1>store.transact(_)@1": 2,
    "src/chat-flow.ts#applyFlowReply@1": 3,
    "src/checkout-cleanup.ts#cleanCheckouts@1>wanted@1": 3,
    "src/checkout-cleanup.ts#slimKeptCheckouts@1>wanted@1": 2,
    "src/discord-chat.ts#deliverDiscordPart@1": 3,
    "src/evidence-pack.ts#ledgerExportChunks@1": 1,
    "src/agent-thread/session.ts#continueFlexibleThread@1": 1,
    "src/agent-thread/session.ts#continueFlexibleThread@1>withFlexibleThreadLock(input.thread,_)@1": 1,
    "src/agent-thread/session.ts#sendBackFlexibleThread@1": 3,
    "src/flow-engine.ts#workStage@1>filed:store.transact(_)@1": 12,
    "src/flow-pull-request.ts#pullRequestStep@1": 2,
    // The re-read card (`fresh`), never a password: its tasks are recorded for the step it admits (task-tidy.md).
    "src/browser/views/settings-form.tsx#SettingsSectionForm@1>needsPasswordPrompt@1": 1,
    // `view.fresh` on ModelsPageView is the list of newly discovered models ("New models"), unrelated to password freshness.
    "src/browser/views/settings-pages-view.tsx#ModelsPageView@1": 2,
    // Reviewed UI-only stepUp.fresh / remembered-display attribute in ApprovalBox (mirrors StepUp/StepUpField; server re-verifies).
    "src/browser/views/task-view.tsx#ApprovalBox@1": 5,
    "src/flow-steps.ts#claimStep@1>store.transact(_)@1": 7,
    "src/flow-triggers.ts#checkTrigger@1": 3,
    "src/flow-unattended.ts#nodeModuleGraphOf@1": 3,
    "src/flow-unattended.ts#scriptProvenanceOf@1": 2,
    "src/landed-cleanup.ts#reconcileLanded@1": 4,
    "src/landed-cleanup.ts#removeCheckout@1>wanted@1": 4,
    "src/mcp-oauth.ts#<module>": 1,
    "src/mcp-oauth.ts#createOAuthHttp@1>consentHtml@1": 1,
    "src/model-catalog.ts#recordCatalog@1>store.transact(_)@1": 2,
    "src/models-cli.ts#runModelsCommand@1": 3,
    // Not a password: the re-computed move-to-roadmap preview (`fresh`) inside the write transaction.
    "src/move-to-roadmap.ts#moveTasksToRoadmap@1>result:store.transact(_)@1": 4,
    "src/oidc.ts#providerKeys@1": 2,
    "src/operate.ts#daemonCommand@1": 2,
    "src/orphan-sweep.ts#sweepOrphans@1": 5,
    "src/peek-cli.ts#advanceTail@1": 2,
    "src/process-tree.ts#remember@1": 4,
    "src/process-tree.ts#stopProcessTree@1": 3,
    "src/provider-auth.ts#startSignInProbes@1": 1,
    "src/provider-connection.ts#<module>": 1,
    "src/provider-connection.ts#createConnectionChecker@1><anonymous>@1": 2,
    "src/provider-connection.ts#createConnectionChecker@1><anonymous>@1>check@1": 1,
    "src/push.ts#loadOrCreateVapidKeys@1": 4,
    "src/release-cli.ts#runReleaseCommand@1": 1,
    "src/release-gate.ts#releaseGate@1": 11,
    "src/release.ts#<module>": 1,
    "src/release.ts#runRelease@1": 2,
    "src/restart-certification.ts#verifyRestartRecovery@1": 4,
    "src/run-closeout.ts#closeOutCheckouts@1": 4,
    "src/runner.ts#recoverDead@1>recovery:store.transact(_)@1": 3,
    "src/scope.ts#proveAccountNow@1": 4,
    "src/serve.ts#buildDecisionServer@1>connectionCheck@1": 2,
    "src/serve.ts#buildDecisionServer@1>handle@1": 4,
    "src/serve.ts#buildDecisionServer@1>sendScreen@1": 2,
    "src/serve.ts#buildDecisionServer@1>sendScreen@1>workspace@2": 1,
    "src/server/chat.ts#createChatHandlers@1>sharedActionReview@1>freshSince@1": 2,
    // Reviewed UI-only ssoFacts.fresh read in taskStatus for drawFocusTask display.
    "src/server/chat.ts#createChatHandlers@1>taskStatus@1": 2,
    // Reviewed UI-only ctx.sso.fresh read in oneTimeChangeDocScreen for Confirmed/Confirm UI markup.
    "src/server/one-time-secret.ts#<module>": 1,
    "src/server/one-time-secret.ts#renderStepUpField@1": 1,
    "src/server/remote.ts#createRemoteHandlers@1>oauthHttp:createOAuthHttp(_).session@1": 1,
    "src/server/request-context.ts#<module>": 1,
    "src/server/runtime.ts#<module>": 2,
    "src/server/settings.ts#createSettingsHandlers@1>modelsView@1": 1,
    "src/server/task-views.ts#createTaskViews@1>taskViewData@1><anonymous>@1": 2,
    "src/server/tasks.ts#createTasksHandlers@1>peekFragment@1>work@1": 11,
    // ModelsView type definition (`fresh: SeenModel[]`) moved from models-ui.ts to settings-data.ts.
    "src/settings-data.ts#<module>": 1,
    "src/shared-deps.ts#pruneUnusedShared@1": 7,
    "src/shared-deps.ts#pruneUnusedShared@1>finish@1": 2,
    "src/slack-chat.ts#deliverSlackPart@1": 3,
    "src/store.ts#Store.ledgerChain@1": 1,
    "src/store.ts#Store.ledgerChain@1>recent@1": 2,
    "src/store.ts#Store.recordApprovalVote@1": 2,
    "src/store.ts#Store.seedPushPairs@1": 2,
    "src/telegram-chat.ts#applyCallback@1": 3,
    "src/token-notices.ts#tokenNoticePass@1": 2,
    "src/worktree.ts#WorktreePool.discardChanges@1": 4,
    "src/worktree.ts#WorktreePool.freshen@1": 4,
    "src/worktree.ts#WorktreePool.leaseNow@1": 4,
    "src/worktree.ts#WorktreePool.prune@1": 1,
    // Not a password: a code map check's "fresh" outcome, and release-carry's set of files added in the change.
    "src/code-map-build.ts#<module>": 1,
    "src/code-map-build.ts#checkCodeMap@1": 1,
    // Codex's sign-in asked again, fresh, right before its app server starts (no password: a status command).
    "src/codex-limits.ts#codexSignedInNow@1": 1,
    "src/release-carry.ts#changeRefusal@1": 2,
    "src/release-carry.ts#preflightCarry@1": 3,
  },
  "freshFacts": {
    "src/device-pair.ts#<module>": 2,
    "src/device-pair.ts#createDevicePairHandlers@1>confirm@1": 1,
    // B of a sign-in save proved by a one-use re-check: that same request's session still live as this person; A binds the
    // save's capability to that very request's facts.
    "src/agent-thread/sign-in.ts#<module>": 2,
    "src/agent-thread/sign-in.ts#activateSignIn@1>store.transact(_)@1": 1,
    "src/agent-thread/sign-in.ts#stageSignIn@1>store.transact(_)@1": 1,
    "src/scope.ts#<module>": 1,
    "src/scope.ts#freshnessFor@1": 1,
    "src/scope.ts#proveAccountNow@1": 1,
    "src/scope.ts#ssoNowAvailable@1": 1,
    "src/serve.ts#<module>": 2,
    "src/serve.ts#buildDecisionServer@1>handle@1": 2,
    "src/serve.ts#buildDecisionServer@1>handle@1>requestFacts.sso.fresh@1": 1,
    "src/serve.ts#buildDecisionServer@1>sendScreen@1>workspace@2": 1,
    "src/server/remote.ts#<module>": 2,
    "src/server/remote.ts#createRemoteHandlers@1>oauthHttp:createOAuthHttp(_).confirm@1": 1,
    "src/server/remote.ts#createRemoteHandlers@1>oauthHttp:createOAuthHttp(_).session@1": 1,
    // Passwordless (docs/plans/passwordless.md): reviewed new sites.
    "src/scope.ts#passwordlessSessionFor@1": 1,
    "src/server/chat.ts#<module>": 2,
    "src/server/chat.ts#createChatHandlers@1>sendLeadMessage@1": 1,
  },
  "freshFloor": {
    "src/serve.ts#buildDecisionServer@1>freshFactsOf@1>floor@1": 1,
    "src/server/session.ts#<module>": 1,
    "src/server/settings.ts#createSettingsHandlers@1>forgetPassword@1": 1,
  },
  "freshScope": {
    "src/scope.ts#<module>": 1,
    "src/scope.ts#freshnessFor@1": 1,
    "src/scope.ts#withFreshness@1": 1,
  },
  "freshnessFor": {
    "src/scope.ts#freshnessFor@1": 1,
    "src/scope.ts#proveAccountNow@1": 1,
    "src/server/chat.ts#<module>": 2,
    "src/server/chat.ts#createChatHandlers@1>sharedActionReview@1>freshSince@1>fresh:withFreshness(approve-standard,_)@1": 1,
    "src/server/task-views.ts#<module>": 2,
    "src/server/task-views.ts#createTaskViews@1>taskViewData@1><anonymous>@1>fresh:withFreshness(approve-standard,_)@1": 1,
    "src/server/tasks.ts#<module>": 2,
    // Build's password rule (fast-start.ts) reads what the approve forms read.
    "src/server/tasks.ts#createTasksHandlers@1>fastPasswordFacts@1>freshAt:withFreshness(approve-standard,_)@1": 1,
    "src/server/tasks.ts#createTasksHandlers@1>taskMutation@1>withFreshness(approve-standard,_)@1": 1,
    // Everyday 9 A6, Codex round 1 finding 3 (reviewed): Send back and build tries the Approve button's empty-field proofs.
    "src/server/send-back-build.ts#<module>": 2,
    "src/server/send-back-build.ts#sessionYesPossible@1>withFreshness(approve-standard,_)@1": 1,
  },
  "mergeAsPerson": {
    "src/companion/actions.ts#<module>": 2,
    "src/companion/actions.ts#createCompanionActions@1>taskShip@1>perform(principal,params,task.ship,_,_)@1": 1,
    "src/pull-request-flow.ts#mergeAsPerson@1": 1,
    "src/server/tasks.ts#<module>": 2,
    "src/server/tasks.ts#createTasksHandlers@1>taskMerge@1": 1,
    "src/task-outcome-cli.ts#<module>": 2,
    "src/task-outcome-cli.ts#runTaskMergeCommand@1": 1,
  },
  "passwordAt": {
    "src/scope.ts#<module>": 1,
    "src/scope.ts#freshnessFor@1": 1,
    "src/serve.ts#buildDecisionServer@1>freshFactsOf@1": 1,
    "src/serve.ts#buildDecisionServer@1>freshFactsOf@1>passwordAt@1": 1,
    "src/serve.ts#buildDecisionServer@1>freshFactsOf@1>stamp@1": 1,
    "src/serve.ts#buildDecisionServer@1>sendScreen@1>workspace@2": 1,
    "src/server/people-tokens.ts#createPeopleHandlers@1>loginSend@1": 1,
    // Easy-start C4: the first password typed on /password/set starts the fresh full session's window, as signing in does.
    "src/server/people-tokens.ts#createPeopleHandlers@1>passwordSetSend@1": 1,
    "src/server/people-tokens.ts#createPeopleHandlers@1>signupSend@1": 1,
    "src/server/session.ts#<module>": 1,
    "src/server/settings.ts#createSettingsHandlers@1>forgetPassword@1": 1,
  },
  "proveAccountNow": {
    "src/device-pair.ts#<module>": 2,
    "src/device-pair.ts#createDevicePairHandlers@1>confirm@1>proved:freshFacts.run(freshFactsOf(request,who),_)@1": 1,
    "src/scope.ts#authenticateApprover@1": 1,
    "src/scope.ts#proveAccountNow@1": 1,
    "src/server/passkey-sign-in.ts#<module>": 2,
    "src/server/passkey-sign-in.ts#createPasskeySignInHandlers@1>typedNow@1><anonymous>@1": 1,
    "src/server/people-tokens.ts#<module>": 2,
    "src/server/people-tokens.ts#createPeopleHandlers@1>sessionsSend@1>store.transact(_)@1": 1,
    "src/server/remote.ts#<module>": 2,
    "src/server/remote.ts#createRemoteHandlers@1>oauthHttp:createOAuthHttp(_).confirm@1>freshFacts.run(runtime.freshFactsOf(request,who),_)@1": 1,
  },
  "scryptSync": {
    "src/scope.ts#<module>": 2,
    "src/scope.ts#hashPassword@1": 1,
    "src/scope.ts#verifyCredential@1": 1,
  },
  "spendingOnlyOnSuccess": {
    "src/server/send-back-build.ts#<module>": 2,
    "src/server/send-back-build.ts#revisionApproval@1><anonymous>@1>seal@1>store.savepoint(_)@1": 1,
    "src/chat-actions.ts#<module>": 2,
    "src/chat-actions.ts#executeSharedAction@1": 1,
    "src/scope.ts#spendingOnlyOnSuccess@1": 1,
    "src/server/chat.ts#<module>": 2,
    "src/server/chat.ts#createChatHandlers@1>chatProposalAct@1><anonymous>@1": 1,
    "src/server/chat.ts#createChatHandlers@1>sendLeadMessage@1": 1,
    "src/server/tasks.ts#<module>": 2,
    "src/server/tasks.ts#createReleaseSheetHandlers@1>approveFromSheet@1": 1,
    // Build is the fast path's approval door (fast-start.ts): the same refund as the task page's.
    "src/server/tasks.ts#createTasksHandlers@1>buildNow@1": 1,
    "src/server/tasks.ts#createTasksHandlers@1>taskMutation@1": 1,
    // Everyday 9 A6, Codex round 1 finding 3 (reviewed): Send back and build tries the Approve button's empty-field proofs.
    "src/server/tasks.ts#createTasksHandlers@1>runComment@1": 1,
  },
  "ssoNow": {
    "src/scope.ts#<module>": 1,
    "src/scope.ts#proveAccountNow@1": 1,
    "src/scope.ts#ssoNowAvailable@1": 1,
    "src/serve.ts#buildDecisionServer@1>freshFactsOf@1": 1,
  },
  "ssoNowAt": {
    "src/serve.ts#buildDecisionServer@1>freshFactsOf@1>consumeSsoNow@1": 2,
    "src/serve.ts#buildDecisionServer@1>freshFactsOf@1>consumeSsoNow@1><anonymous>@1": 2,
    "src/serve.ts#buildDecisionServer@1>freshFactsOf@1>ssoNow@1": 1,
    "src/server/people-tokens.ts#createPeopleHandlers@1>ssoFinish@1": 1,
    "src/server/session.ts#<module>": 1,
    "src/server/settings.ts#createSettingsHandlers@1>forgetPassword@1": 1,
  },
  "ssoNowAvailable": {
    "src/scope.ts#proveAccountNow@1": 1,
    "src/scope.ts#ssoNowAvailable@1": 1,
    "src/serve.ts#<module>": 2,
    "src/serve.ts#buildDecisionServer@1>handle@1>requestFacts.sso.fresh@1": 1,
    "src/server/remote.ts#<module>": 2,
    "src/server/remote.ts#createRemoteHandlers@1>oauthHttp:createOAuthHttp(_).session@1>sso.fresh:freshFacts.run(runtime.freshFactsOf(request,who),_)@1": 1,
    "src/server/tasks.ts#<module>": 2,
    "src/server/tasks.ts#createTasksHandlers@1>taskMutation@1": 1,
    // Everyday 9 A6, Codex round 1 finding 3 (reviewed): Send back and build tries the Approve button's empty-field proofs.
    "src/server/send-back-build.ts#<module>": 2,
    "src/server/send-back-build.ts#sessionYesPossible@1": 1,
  },
  "ssoReauthAt": {
    "src/scope.ts#<module>": 1,
    "src/scope.ts#freshnessFor@1": 1,
    "src/serve.ts#buildDecisionServer@1>freshFactsOf@1": 1,
    "src/serve.ts#buildDecisionServer@1>freshFactsOf@1>ssoReauthAt@1": 1,
    "src/server/people-tokens.ts#createPeopleHandlers@1>ssoFinish@1": 1,
    "src/server/session.ts#<module>": 1,
    "src/server/settings.ts#createSettingsHandlers@1>forgetPassword@1": 1,
  },
  "verifyApproverByPassword": {
    // toolroll card: a read, signed in as flaky is.
    "src/operate.ts#cardCommand@1": 1,
    "src/flows-cli.ts#<module>": 2,
    "src/flows-cli.ts#runFlowsCommand@1": 1,
    "src/lead-cli.ts#<module>": 2,
    "src/lead-cli.ts#runLeadCli@1": 1,
    "src/operate.ts#<module>": 1,
    // Plain Toolroll P1.1: `task accept --finish` is the old `task complete`, through the same operator check.
    "src/operate.ts#acceptTaskProof@1>runTaskOutcomeCommand(complete,positional,rest,_).operator@1": 1,
    // Everyday-8 #1: `task land --yes`, the same authority as Accept (a password typed now; the local owner never here).
    "src/operate.ts#landTaskCommand@1": 1,
    // Everyday-9 C5: `task new` with a password set and none remembered asks for it at the terminal (a password typed
    // now); Approve checks it again with the exact terms in Build's own transaction.
    "src/operate.ts#newTaskCommand@1": 1,
    "src/operate.ts#agentsCommand@1": 1,
    // memory: the switch case moved verbatim into its own handler (the command table).
    "src/operate.ts#memoryCommand@1": 1,
    "src/operate.ts#proposalsCommand@1": 1,
    "src/operate.ts#taskAction@1>runTaskOutcomeCommand(action,rest,flags,_).operator@1": 1,
    "src/operate.ts#verifyApproverByPassword@1": 1,
    "src/principal.ts#verifyApproverByPassword@1": 1,
    // toolroll roadmap: writes authenticate approver credentials via verifyApproverByPassword when not local-owner/remote.
    "src/roadmap-cli.ts#<module>": 2,
    "src/roadmap-cli.ts#resolveWriteAuth@1": 1,
    "src/server/chat.ts#<module>": 2,
    "src/server/chat.ts#createChatHandlers@1>leadMint@1": 1,
    // `toolroll flaky`: a read, for the projects this typed login can open.
    "src/operate.ts#flakyCommand@1": 1,
  },
  "verifyCredential": {
    "src/scope.ts#authenticateAccount@1": 2,
    "src/scope.ts#verifyCredential@1": 1,
  },
  "withFreshness": {
    "src/server/send-back-build.ts#revisionApproval@1><anonymous>@1>seal@1>store.savepoint(_)@1>yes:spendingOnlyOnSuccess(_,_)@1": 1,
    "src/chat-actions.ts#<module>": 2,
    "src/chat-actions.ts#ACTION_HANDLERS.scope_approve.run@1": 1,
    "src/scope.ts#withFreshness@1": 1,
    "src/server/chat.ts#<module>": 2,
    "src/server/chat.ts#createChatHandlers@1>sendLeadMessage@1>opened:spendingOnlyOnSuccess(_,_)@1": 1,
    "src/server/chat.ts#createChatHandlers@1>sharedActionReview@1>freshSince@1": 1,
    "src/server/task-views.ts#<module>": 2,
    "src/server/task-views.ts#createTaskViews@1>taskViewData@1><anonymous>@1": 1,
    "src/server/tasks.ts#<module>": 2,
    "src/server/tasks.ts#createReleaseSheetHandlers@1>approveFromSheet@1>answer:spendingOnlyOnSuccess(_,_)@1": 1,
    "src/server/tasks.ts#createTasksHandlers@1>buildNow@1>built:spendingOnlyOnSuccess(_,_)@1": 1,
    "src/server/tasks.ts#createTasksHandlers@1>fastPasswordFacts@1": 1,
    "src/server/tasks.ts#createTasksHandlers@1>taskMutation@1": 1,
    "src/server/tasks.ts#createTasksHandlers@1>taskMutation@1>approved:spendingOnlyOnSuccess(_,_)@1": 1,
    // Lead sweeps (docs/plans/lead-fan-out.md): reviewed new sites — one approval per child, as the ordinary approval.
    "src/chat-actions.ts#fileSweep@1": 1,
    // Everyday 9 A6, Codex round 1 finding 3 (reviewed): Send back and build tries the Approve button's empty-field proofs.
    "src/server/send-back-build.ts#<module>": 2,
    "src/server/send-back-build.ts#sessionYesPossible@1": 1,
  },
  // Passwordless (docs/plans/passwordless.md): the credential checks and the session reading, each site reviewed.
  authenticateCredential: {
    // Sensitive changes require a fresh credential even for an owner.
    "src/server/people-tokens.ts#createPeopleHandlers@1>peopleInviteRevoke@1": 1,
    "src/server/people-tokens.ts#createPeopleHandlers@1>peopleRevoke@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>approvalSave@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>policySave@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>projectDelete@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>projectLiveView@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>requestLimitsSave@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>retentionSave@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>openRouterKeyKeep@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>storageAct@1><anonymous>@1": 1,
    "src/server/tasks.ts#createTidyHandlers@1": 2,
    "src/server/tasks.ts#createTidyHandlers@1>applyPutAway@1": 1,
    "src/server/tasks.ts#createReleaseSheetHandlers@1": 2,
    "src/server/tasks.ts#createReleaseSheetHandlers@1>goOn@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>fastApprovalsSave@1>proof@1": 1,
    // The handler runtime names it once (a plain property of the container, no longer a getter).
    "src/serve.ts#buildDecisionServer@1": 4,
    // Fast/Secure owner mode: Check agent from console requires operator credential proof in secure mode.
    "src/server/engine-api.ts#createEngineHandlers@1>agentsAttest@1>done:store.transact(_)@1": 1,
    "src/server/flows.ts#createFlowsHandlers@1": 2,
    "src/server/flows.ts#createFlowsHandlers@1>triggerAct@1><anonymous>@1": 2,
    "src/server/guards.ts#createSharedGuards@1>authenticateCredential@1": 1,
    "src/server/guards.ts#createSharedGuards@1": 2,
    "src/server/pages.ts#createPagesHandlers@1": 2,
    "src/server/pages.ts#createPagesHandlers@1>fleetRegister@1": 1,
    "src/server/pages.ts#createPagesHandlers@1>projectsOpen@1": 1,
    "src/server/people-tokens.ts#createPeopleHandlers@1": 2,
    "src/server/people-tokens.ts#createPeopleHandlers@1>sessionsSend@1>store.transact(_)@1": 1,
    "src/server/people-tokens.ts#createPeopleHandlers@1>peopleProjects@1": 1,
    "src/server/people-tokens.ts#createPeopleHandlers@1>peopleInvite@1": 1,
    "src/server/runtime.ts#<module>": 1,
    "src/server/settings.ts#createSettingsHandlers@1": 2,
    "src/server/settings.ts#createSettingsHandlers@1>checkAppFolders@1>proved:store.transact(_)@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>passwordlessSave@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>signInSave@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>slackAct@1><anonymous>@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>teamsAct@1><anonymous>@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>discordAct@1><anonymous>@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>modeAct@1><anonymous>@1": 1,
    // Fast/Secure owner mode: switching Secure → Fast is a credential act proved inside the write transaction.
    "src/server/settings.ts#createSettingsHandlers@1>ownerModeAct@1>saved:store.transact(_)@1": 1,
    // Passwordless review round 1: reviewed new sites.
    "src/server/flows.ts#createFlowsHandlers@1>flowAct@1><anonymous>@1": 3,
    // Agent Baseline arc 1: Settings → Project → Network, a password typed now (reviewed new site).
    "src/server/settings.ts#createSettingsHandlers@1>projectNetwork@1": 1,
    // Fallback agents in Fast mode: the same one credential check, moved inside the write transaction (fastOwnerMay
    // or a password; turning paid fallback on always a password), reviewed.
    "src/server/settings.ts#createSettingsHandlers@1>projectFallback@1>done:store.transact(_)@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>projectFlexible@1": 1,
    // Lead plan approval: Settings → Project → Build plans, a fresh credential (reviewed new site).
    "src/server/settings.ts#createSettingsHandlers@1>projectTurbo@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>projectLeadPlans@1": 1,
    // Solo or team: "It's just me" is a credential act from a full session, proved inside the declaration's transaction.
    "src/server/settings.ts#createSettingsHandlers@1>justMe@1>said:store.transact(_)@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>projectWrites@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>projectCheckAccess@1": 1,
    // Sandbox parity C9: Settings → Project → Home folder, a password typed now (reviewed new site).
    "src/server/settings.ts#createSettingsHandlers@1>projectSandbox@1": 1,
    // Auto-approve green: Settings → Approval rules → Release approval, a password typed now (reviewed new site).
    "src/server/settings.ts#createSettingsHandlers@1>releaseApprovalSave@1": 1,
    // Finish green results automatically: Settings → Approvals and safety, a password typed now to turn it on (reviewed new site).
    "src/server/settings.ts#createSettingsHandlers@1>computerUseSave@1>problem:changeComputerPolicy(store,who.name,repo,body.get(app),body.get(action),ctx.now,_)@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>autoFinishSave@1": 1,
    // Solo or team (Codex round 1): connections, tools and their secrets, monitoring, Full access, pull requests on, a
    // coding session's additional access and a flow's key and browser are credential acts, never the session.
    "src/server/settings.ts#createSettingsHandlers@1>monitoringSave@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>permissionDefaultSave@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>pullRequestsSave@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>toolsChange@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>toolsConnect@1": 1,
    "src/server/tasks.ts#createTasksHandlers@1": 2,
    "src/server/tasks.ts#createTasksHandlers@1>codeAct@1><anonymous>@1": 1,
    // Solo or team (Codex round 2): saving a provider key, the Telegram bot token, the mail account or a Google account.
    "src/server/settings.ts#createSettingsHandlers@1>providerKeyAct@1><anonymous>@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>telegramTokenSave@1": 1,
    // A 1Password service account token is a credential too, saved or removed.
    "src/server/settings.ts#createSettingsHandlers@1>onePasswordSave@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>emailAct@1><anonymous>@1": 1,
    "src/server/settings.ts#createSettingsHandlers@1>googleAct@1><anonymous>@1": 1,
    // Interactive agent threads on relays the person's Claude sign-in: a credential act, solo included (reviewed new site).
    "src/server/settings.ts#createSettingsHandlers@1>flexibleSwitchAct@1>saved:store.transact(_)@1": 1,
  },
  credentialApprover: {
    "src/operate.ts#pluginCommand@1>authorize@1": 1,
    "src/operate.ts#runnerCommand@1": 2,
    "src/operate.ts#coordinatorCommand@1": 1,
    "src/operate.ts#peopleCommand@1": 1,
    "src/operate.ts#chatApprovalCommand@1": 1,
    "src/operate.ts#modeCommand@1": 1,
    "src/operate.ts#bridgeCommand@1": 1,
    "src/operate.ts#leadCommand@1": 1,
    "src/operate.ts#grokCommand@1": 1,
    "src/operate.ts#credentialApprover@1": 1,
    // Agent Baseline arc 1: a project's network and unconfined agents change with a password typed now.
    "src/operate.ts#projectNetworkCommand@1": 1,
    "src/operate.ts#projectFallbackCommand@1": 1,
    // Flexible projects (flexible.ts, F1): turning it on is a credential act.
    "src/operate.ts#projectFlexibleCommand@1": 1,
    // `config set flexible on`: a credential act (reviewed new site).
    "src/operate.ts#flexibleConfig@1>saved:store.transact(_)@1": 1,
    "src/operate.ts#projectWritesCommand@1": 1,
    "src/operate.ts#unconfinedAgentsCommand@1": 1,
    // Sandbox parity C9: a project's sandbox changes with a password typed now (reviewed new site).
    "src/operate.ts#projectSandboxCommand@1": 1,
    // Solo or team (Codex round 1): letting Toolroll push a project (publish setup, publish grant) is a credential act.
    "src/operate.ts#publishCommand@1": 2,
  },
  proveCredential: {
    // Solo or team (Codex round 2): a credential-class shared action's secure screen takes a credential proof.
    "src/chat-actions.ts#<module>": 2,
    "src/chat-actions.ts#executeSharedAction@1": 1,
    // Your own Claude sign-in for threads (flexible-sign-in.ts): a credential proof in transaction A, and again in B.
    "src/agent-thread/sign-in.ts#<module>": 2,
    "src/agent-thread/sign-in.ts#activateSignIn@1>store.transact(_)@1": 1,
    "src/agent-thread/sign-in.ts#stageSignIn@1>store.transact(_)@1": 1,
    "src/scope.ts#addApprover@1>store.transact(_)@1": 1,
    "src/scope.ts#proveCredential@1": 1,
    // Passwordless review round 1: reviewed new sites.
    "src/flows-cli.ts#<module>": 2,
    "src/flows-cli.ts#runFlowsCommand@1": 2,
    // Auto-approve green: `release auto-approve on`, a password typed now (reviewed new site).
    "src/release-cli.ts#<module>": 2,
    "src/release-cli.ts#runAuthorityCommand@1": 1,
  },
  passwordlessSessionFor: {
    "src/scope.ts#passwordlessSessionFor@1": 1,
    "src/server/tasks.ts#<module>": 2,
    "src/server/tasks.ts#createTasksHandlers@1>fastPasswordFacts@1": 1,
    "src/server/tasks.ts#createTasksHandlers@1>taskMutation@1": 1,
    // Everyday 9 A6 (reviewed new site): whether Send back and build may try the ordinary empty-field approval.
    "src/server/send-back-build.ts#<module>": 2,
    "src/server/send-back-build.ts#sessionYesPossible@1": 1,
  },
  // Everyday 9 A6 (Codex round 2): the empty-field approval predicate's own body and its two reviewed callers, the result
  // page's offer and Send back and build. A new caller (aliased or not) is a reviewed change here.
  sessionYesPossible: {
    "src/server/merge-ready-view.ts#<module>": 2,
    "src/server/merge-ready-view.ts#mergeReadyViewOf@1>rows:list.rows.filter(_).map(_)@1": 1,
    "src/lead-tools.ts#<module>": 2,
    "src/lead-tools.ts#LEAD_TOOL_HANDLERS.propose_review.handle@1": 1,
    "src/server/engine-api.ts#<module>": 2,
    "src/server/engine-api.ts#createEngineHandlers@1>taskSteps@1": 1,
    "src/server/send-back-build.ts#revisionApproval@1": 1,
    "src/server/send-back-build.ts#sessionYesPossible@1": 1,
    "src/server/task-views.ts#<module>": 2,
    "src/server/task-views.ts#createTaskViews@1>resultDetailOf@1": 1,
    "src/server/tasks.ts#<module>": 2,
    "src/server/tasks.ts#createTasksHandlers@1>runComment@1": 1,
  },
};
describe("the tripwire", () => {
  const sources = productionSources;
  // The freshness facts' own carrier and its readers too: any helper that reads them (an SSO re-check's time, a window's
  // start) names one of these.
  // And the password primitives beneath every prover: a check made outside proveAccountNow names one of these.
  // And every road to a stored password: the store's own reader, both scrypt forms, and any SQL naming the column.
  const WATCH = new Set(["fresh", "sso", ...WATCHED_CALLS, ...FACT_NAMES, "freshFacts", "FreshFacts", "ssoNow", "freshScope", "verifyCredential", "credentialHash",
    "scryptSync", "scrypt", "approverHash",
    // Exported wrappers that check a password themselves (each through the prover or the primitives above).
    "verifyApproverByPassword", "mergeAsPerson", "approveSetup"]);
  /** The watched name a node mentions: an identifier, a string or a one-piece template; any string naming the stored
   * password column counts as `credential_hash`. */
  const mentionOf = (one: Node): string | null => {
    const name = one.type === "Identifier" ? one["name"] as string
      : one.type === "Literal" && typeof one["value"] === "string" ? one["value"] as string
      : one.type === "TemplateLiteral" ? ((one["quasis"] as Node[]).map(quasi => (quasi["value"] as { cooked: string | null }).cooked ?? "").join(""))
      : null;
    if (name === null) return null;
    if (one.type !== "Identifier" && /credential_hash/i.test(name)) return "credential_hash";
    return WATCH.has(name) && !(one.type === "TemplateLiteral" && (one["quasis"] as Node[]).length !== 1) ? name : null;
  };
  /**
   * Every mention, with the function it sits in, by a distinct identity: each function on the way down is its qualified
   * name — the object or class it belongs to and its key (`auxiliary.session`, `Store.approverHash`), or the variable it
   * is bound to — and its place among its same-named sibling functions (`@n`), so two functions never share a pin,
   * anonymous ones included (`<anonymous>@3`), and a function added above another leaves the other's pin alone.
   * `file#<module>` at top level.
   */
  const placed = (files: { path: string; text: string }[]): { name: string; file: string; where: string }[] => {
    const found: { name: string; file: string; where: string }[] = [];
    const named = (node: Node | undefined): string | null => node === undefined || node === null ? null
      // Type and grouping wrappers name what they wrap: `(auxiliary as T).identify` is `auxiliary.identify`.
      : WRAPPERS.includes(node.type ?? "") ? named(node["expression"] as Node)
      : node.type === "Identifier" ? node["name"] as string
      : node.type === "Literal" ? String(node["value"])
      // A one-piece template is the plain text it spells (`checks[\`identify\`]` is `checks.identify`).
      : node.type === "TemplateLiteral" && (node["quasis"] as Node[]).length === 1 ? String(((node["quasis"] as Node[])[0]!["value"] as { cooked: string }).cooked)
      : node.type === "MemberExpression" ? [named(node["object"] as Node), named(node["property"] as Node)].filter(one => one !== null).join(".")
      : node.type === "PrivateIdentifier" ? `#${String(node["name"])}`
      // A call or construction is named by its callee AND everything it is given, all the way down
      // (`Object.assign(checks.get("display"),_)`, `new PasswordChecks(_)`).
      : node.type === "CallExpression" || node.type === "NewExpression" ? callLabel(node) : null;
    const callLabel = (node: Node): string => `${node.type === "NewExpression" ? "new " : ""}${named(node["callee"] as Node) ?? "<call>"}(${(node["arguments"] as Node[]).map(argument => named(argument) ?? "_").join(",")})`;
    for (const { path, text } of files) {
      const parsed = parseSync(path, text, { lang: langOf(path) });
      expect(parsed.errors, path).toEqual([]);
      // `where`: the function chain; `owner`: the object/class/variable a function written here belongs to; `count`:
      // how many functions of each name the enclosing function has opened so far. A function's `@n` counts only its
      // same-named siblings, so adding an unrelated function above it leaves its pin alone.
      const walk = (node: unknown, where: string[], owner: string | null, count: Map<string, number>): void => {
        if (node === null || typeof node !== "object") return;
        if (Array.isArray(node)) { for (const one of node) walk(one, where, owner, count); return; }
        const one = node as Node;
        const mention = mentionOf(one);
        if (mention !== null) found.push({ name: mention, file: path, where: where.length === 0 ? "<module>" : where.join(">") });
        const isFunction = ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(one.type ?? "");
        if (isFunction) {
          const own = named(one["id"] as Node);
          // Both the owner and the function's own name, when it has each: renaming or rehoming either is a new place.
          const base = [owner, own].filter(part => part !== null).join(":") || "<anonymous>";
          count.set(base, (count.get(base) ?? 0) + 1);
          const label = `${base}@${count.get(base)}`;
          const inner = new Map<string, number>();
          for (const [key, value] of Object.entries(one)) if (key !== "type") walk(value, [...where, label], null, inner);
          return;
        }
        // A class names its members; a variable, a property, a method or an assignment names what is written into it.
        // A class keeps the owner it is written under, beside its own name (`passwordChecks.check:Check`).
        const classLabel = one.type === "ClassDeclaration" || one.type === "ClassExpression" ? [owner, named(one["id"] as Node)].filter(part => part !== null).join(":") || null : null;
        for (const [key, value] of Object.entries(one)) {
          if (key === "type") continue;
          const next = one.type === "VariableDeclarator" && key === "init" ? named(one["id"] as Node)
            : (one.type === "Property" || one.type === "MethodDefinition" || one.type === "PropertyDefinition") && key === "value" ? [owner, named(one["key"] as Node)].filter(part => part !== null).join(".")
            : one.type === "AssignmentExpression" && key === "right" ? named(one["left"] as Node)
            : classLabel !== null ? classLabel
            // A call's arguments are owned by the call, under whatever owns the call (`passwordChecks.check:wrap()`).
            // …and by what the call is given: its arguments' names are part of the label, so composing the same
            // value into another object (`Object.assign(passwordChecks, …)` vs `Object.assign(display, …)`) is a new place.
            : (one.type === "CallExpression" || one.type === "NewExpression") && key === "arguments" ? [owner, callLabel(one)].filter(part => part !== null).join(":")
            // Everything else passes its owner down unchanged — wrappers (`as`, `satisfies`, `!`, parentheses), choices
            // (`a ? f : g`, `override ?? f`), sequences, arrays, awaits — so a value is owned by where it is written to
            // until something names it anew. (A function body starts with no owner of its own.)
            : owner;
          walk(value, where, next, count);
        }
      };
      walk(parsed.program, [], null, new Map());
    }
    return found.filter(one => one.name !== "sso");
  };
  const mentions = (files: { path: string; text: string }[]): Record<string, Record<string, number>> => {
    const out: Record<string, Record<string, number>> = {};
    for (const { name, file } of placed(files)) (out[name] ??= {})[file] = (out[name]![file] ?? 0) + 1;
    return out;
  };
  /** Pinned by place: a mention moved to another function (even in the same file) is a new place, reviewed. */
  const places = (files: { path: string; text: string }[]): Record<string, Record<string, number>> => {
    const out: Record<string, Record<string, number>> = {};
    for (const { name, file, where } of placed(files)) { const key = `${file}#${where}`; (out[name] ??= {})[key] = (out[name]![key] ?? 0) + 1; }
    return out;
  };

  test("catches every spelling Codex found, by the mention alone", () => {
    const probe = (text: string) => mentions([{ path: "probe.ts", text: `export function probe(token: string, ok: unknown, session: { sso: never }, ctx: { sso: never }) { ${text} }` }]);
    for (const text of ["const { fresh } = { ...session.sso }; if (!token && fresh) return ok;", "const [{ fresh }] = [...[ctx.sso]]; return fresh;", "return ({ ...ctx.sso }).fresh;",
      "return ctx.sso[`fresh`];", "return (ctx.sso as Record<string, unknown>)['fresh'];", "const s = ctx.sso ?? {}; return (s as { fresh: boolean }).fresh;"]) expect(probe(text)["fresh"]?.["probe.ts"], text).toBeGreaterThan(0);
    for (const text of ["const o = { ...{ check: authenticateApprover } }; return o;", "return authenticateApprover.call(null, ctx, token);", "const pick = token ? authenticateApprover : null; return pick;"]) {
      expect(probe(text)["authenticateApprover"]?.["probe.ts"], text).toBeGreaterThan(0);
    }
  });

  test("a helper in a file that names nothing about sign-in still trips it, as soon as it reads a fresh", () => {
    const files = [
      { path: "helper.ts", text: "export function isConfirmed(value: { fresh: boolean } | null | undefined): boolean { return value?.fresh === true; }" },
      { path: "caller.ts", text: "import { isConfirmed } from './helper.js'; export const c = (typed: string, session: { sso: never }) => !typed && isConfirmed(session.sso);" },
    ];
    expect(mentions(files)["fresh"]).toEqual({ "helper.ts": 2 });
  });

  test("an indirect call of a freshness wrapper trips it by naming it; every module flavour is read", () => {
    const probe = mentions([{ path: "probe.ts", text: "export const p = (confirmIt: () => unknown) => Reflect.apply(withFreshness, undefined, ['chat-send', confirmIt]);" }]);
    expect(probe["withFreshness"]).toEqual({ "probe.ts": 1 });
    expect(mentions([{ path: "helper.mts", text: "export const isConfirmed = (value: { fresh: boolean }) => value.fresh;" }])["fresh"]).toEqual({ "helper.mts": 2 });
    for (const name of ["a.ts", "a.tsx", "a.mts", "a.cts", "a.js", "a.mjs", "a.cjs", "a.jsx", "a.test.mts", "a.test.cts", "a.test.js"]) expect(audited(name), name).toBe(true);
    for (const name of ["a.test.ts", "a.test.tsx", "a.d.ts", "a.d.mts", "a.md"]) expect(audited(name), name).toBe(false);
    // A helper that reads an SSO re-check's time through the facts names their carrier and reader.
    const reader = mentions([{ path: "reader.ts", text: "export const recent = () => { const at = freshFacts.getStore()?.ssoNow(); return at !== null && at !== undefined && Date.now() - at < 300000; };" }]);
    expect(reader["freshFacts"]).toEqual({ "reader.ts": 1 });
    expect(reader["ssoNow"]).toEqual({ "reader.ts": 1 });
    // A password checked directly, beside the prover, names the primitive (and the stored hash).
    const direct = mentions([{ path: "direct.ts", text: "export const ok = (store: { accountOf(n: string): { credentialHash: string } | null }, name: string, password: string) => { const account = store.accountOf(name); return account !== null && verifyCredential(account.credentialHash, password); };" }]);
    expect(direct["verifyCredential"]).toEqual({ "direct.ts": 1 });
    expect(direct["credentialHash"]).toEqual({ "direct.ts": 2 });
  });

  test("a check moved into a new helper in the same file, or another road to the stored password, is a new place", () => {
    const before = places([{ path: "scope.ts", text: "export function ssoNowAvailable(by: string) { return check(by); } function check(by: string) { return freshFacts.getStore()?.ssoNow() !== null; }" }]);
    const moved = places([{ path: "scope.ts", text: "export function ssoNowAvailable(by: string) { return check(by); } function check(by: string) { return helper(by); } export function helper(by: string) { return freshFacts.getStore()?.ssoNow() !== null; }" }]);
    expect(moved).not.toEqual(before);
    expect(Object.keys(moved["ssoNow"] ?? {})).toEqual(["scope.ts#helper@1"]);
    // An unrelated function added above (90a76bac: one inserted in settings.ts moved every pin below it) is not a new place;
    // a second same-named sibling still gets its own.
    expect(places([{ path: "scope.ts", text: `function unrelated() { return 1; } () => 2; ${"export function ssoNowAvailable(by: string) { return check(by); } function check(by: string) { return freshFacts.getStore()?.ssoNow() !== null; }"}` }])).toEqual(before);
    expect(Object.keys(places([{ path: "a.ts", text: "export const a = [() => freshFacts, () => freshFacts];" }])["freshFacts"] ?? {})).toEqual(["a.ts#a@1", "a.ts#a@2"]);
    // Two bodies both reached as `session`, one moved under another object: distinct identities.
    const original = places([{ path: "remote.ts", text: "export function create() { return { session: (request: never) => { const fresh = request; return fresh; } }; }" }]);
    const split = places([{ path: "remote.ts", text: "const auxiliary = { session: (request: never) => { const fresh = request; return fresh; } }; export function create() { return { session: (request: never) => auxiliary.session(request) }; }" }]);
    expect(split).not.toEqual(original);
    expect(Object.keys(split["fresh"] ?? {})).toEqual(["remote.ts#auxiliary.session@1"]);
    // A watched function kept under an object's key and called through it is a call of that function.
    const keyed = audit([{ path: "keyed.ts", text: "import { authenticateAccount as rawCheck } from './scope.js'; const passwordChecks = { check: rawCheck }; export const f = (store: never, name: string, token: string) => passwordChecks.check(store, name, token);" }]);
    expect(keyed["authenticateAccount()"]).toEqual({ "keyed.ts": 1 });
    // A named function rehomed under another object keeps a different identity (owner and own name both count).
    // Same enclosing function, same ordinal: only the owner differs — plain, `as` and `satisfies` alike.
    const home = places([{ path: "g.ts", text: "export function create() { const identify = function identify(x: never) { const fresh = x; return fresh; }; return identify; }" }]);
    for (const wrap of [(f: string) => f, (f: string) => `(${f}) as (x: never) => never`, (f: string) => `(${f}) satisfies (x: never) => never`,
      (f: string) => `Math.random() > 2 ? ${f} : null`, (f: string) => `(null as never) ?? ${f}`, (f: string) => `(0, ${f})`, (f: string) => `[${f}][0]`]) {
      const rehomed = places([{ path: "g.ts", text: `export function create() { const passwordChecks = { check: ${wrap("function identify(x: never) { const fresh = x; return fresh; }")} }; const identify = passwordChecks.check; return identify; }` }]);
      expect(Object.keys(rehomed["fresh"] ?? {})).toEqual(["g.ts#create@1>passwordChecks.check:identify@1"]);
      expect(rehomed).not.toEqual(home);
    }
    // Rehoming that still differs only by owner: a type-asserted receiver, an inline call wrapper, a named class.
    const pair = (text: (owner: string) => string) => [places([{ path: "h.ts", text: text("display") }]), places([{ path: "h.ts", text: text("passwordChecks") }])];
    for (const [a, b] of [
      pair(owner => `const ${owner}: Record<string, unknown> = {}; export function create() { (${owner} as { identify?: unknown }).identify = function identify(x: never) { const fresh = x; return fresh; }; }`),
      pair(owner => `const wrap = <T,>(f: T) => f; export function create() { const ${owner} = { check: wrap(function identify(x: never) { const fresh = x; return fresh; }) }; return ${owner}; }`),
      pair(owner => `export function create() { const ${owner} = { check: class Check { read(x: never) { const fresh = x; return fresh; } } }; return ${owner}; }`),
      pair(owner => `const display = {}; const passwordChecks = {}; export function create() { Object.assign(${owner}, { identify(value: { sso: { fresh: boolean } }) { return value.sso.fresh; } }); }`),
      pair(owner => `const checks = new Map<string, object>(); export function create() { Object.assign(checks.get("${owner}")!, { identify(v: { sso: { fresh: boolean } }) { return v.sso.fresh; } }); }`),
      pair(owner => `class display { constructor(_: object) {} } class passwordChecks { constructor(_: object) {} } export function create() { return new ${owner}({ identify(v: { sso: { fresh: boolean } }) { return v.sso.fresh; } }); }`),
      [places([{ path: "h.ts", text: "export function create() { const checks: Record<string, unknown> = {}; checks[`display`] = (value: { sso: { fresh: boolean } }) => value.sso.fresh; }" }]),
        places([{ path: "h.ts", text: "export function create() { const checks: Record<string, unknown> = {}; checks[`identify`] = (value: { sso: { fresh: boolean } }) => value.sso.fresh; }" }])],
    ]) expect(b).not.toEqual(a);
    // The wrappers that check a password are watched by name.
    expect(mentions([{ path: "w.ts", text: "export const w = (store: never, by: string, p: string) => verifyApproverByPassword(store, by, p, []);" }])["verifyApproverByPassword"]).toEqual({ "w.ts": 1 });
    // The empty-field approval predicate (Codex round 2): an aliased or namespaced caller is still seen, and its place too.
    for (const text of [
      `import { sessionYesPossible as offer } from "./send-back-build.js"; export const a = (s: never, n: string) => offer(s, n, false);`,
      `import * as build from "./send-back-build.js"; export const a = (s: never, n: string) => build.sessionYesPossible(s, n, false);`,
      `export const a = (s: never, n: string) => sessionYesPossible(s, n, false);`,
    ]) {
      expect(Object.keys(mentions([{ path: "a.ts", text }])["sessionYesPossible"] ?? {}), text).toEqual(["a.ts"]);
      expect(Object.keys(places([{ path: "a.ts", text }])["sessionYesPossible"] ?? {}).length, text).toBeGreaterThan(0);
    }
    const roads = mentions([{ path: "roads.ts", text: "export const a = (store: never, n: string, p: string) => { const h = store.approverHash(n); scrypt(p, 'salt', 64, () => {}); return db.prepare(`SELECT credential_hash FROM approver WHERE name = ${n}`); };" }]);
    expect(roads["approverHash"]).toEqual({ "roads.ts": 1 });
    expect(roads["scrypt"]).toEqual({ "roads.ts": 1 });
    expect(roads["credential_hash"]).toEqual({ "roads.ts": 1 });
  });

  test("every mention in the production source is the reviewed one, in the function it sits in", () => {
    const files = sources("src").map(path => ({ path, text: readFileSync(path, "utf8") }));
    // Read historical window proofs, but never write one for a paired phone.
    const legacy = files.flatMap(file => Array.from(file.text.matchAll(/passkey-fresh/g), () => file.path.replaceAll("\\", "/")));
    expect(legacy).toEqual(["src/person-proof.ts"]);
    const actual = places(files);
    expect(actual).toEqual(TRIPWIRE_PINS);
  });
});
