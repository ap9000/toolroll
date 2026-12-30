import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { loginReturn } from "./http.js";
import { ROUTES } from "./route-table.js";

test("each signed-in workspace page can return from reconnect, and data routes cannot", () => {
  const { routes } = JSON.parse(readFileSync(new URL("../../test/destinations.json", import.meta.url), "utf8")) as {
    routes: Record<string, { kind: "page" | "mixed" | "data" | "ceremony" | "alias"; path: string }>;
  };
  const missing: string[] = [];
  for (const route of ROUTES) {
    if (route.stage !== "console" || !route.method.startsWith("GET") || !route.callers.includes("cookie")) continue;
    const entry = routes[route.id];
    if (!entry) throw Error("Classify " + route.id + " in the destination manifest");
    if (entry.kind === "data") {
      expect(loginReturn(entry.path), route.id).toBe("/");
      continue;
    }
    // Terminals have their own document and connection. Approval ceremonies mint nonces on GET.
    if (route.id === "term.page" || route.id === "term.session") continue;
    if (entry.kind !== "page" && entry.kind !== "mixed") continue;
    const path = route.id === "task.evidence" ? entry.path + "?print=1" : entry.path;
    if (loginReturn(path) !== path) missing.push(path);
  }
  expect(missing).toEqual([]);
});

test.each([
  ["/flows", "/flows"],
  ["/flows/12?card=3&token=x&csrf=x#step", "/flows/12?card=3"],
  ["/flows/new/blank?repo=%2Fwork%2Fa&api-key=x", "/flows/new/blank?repo=%2Fwork%2Fa"],
  ["/kits/support-desk?repo=%2Fr", "/kits/support-desk?repo=%2Fr"],
  ["/projects/Local%20shop/map?path=src", "/projects/Local%20shop/map?path=src"],
  ...[
    "/flows/0", "/flows/12345678901", "/flows/example", "/flows/1/export", "/flows/1/run", "/flows/1/runs/2/3",
    "/flows/1/insights", "/flows/1?format=json", "/flows/new/?repo=x", "/flows/new/Blank", "/flows/new/blank/save",
    "/flows/new/blank?fragment=rail", "/flows/new/blank%2Fsave", "/flows/new%2Fblank", "/flows/new/blank%0a",
    "/projects/x%2Fremove", "/projects/%2Fpick", "/settings/lead/subagents/2/soul.md", "/recipes/export",
    "/t/task/evidence?format=json", "/t/task/release", "/chat/action/1", "/login/rekey", "/logout", "/join/a",
    "/password/set", "/live", "/term/state", "/work/rows", "/ledger/export", "/ledger?format=csv", "//elsewhere.test",
  ].map((path): [string, string] => [path, "/"]),
] as const)("sign-in returns only to a page for %s", (path, expected) => {
  expect(loginReturn(path)).toBe(expected);
});
