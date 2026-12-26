/**
 * One console world per test, shared by the server suites: a fresh store (exact agents configured for every phase,
 * as approvals bind routing), the bootstrap approver `alex`, an evidence folder, and a real console listening on a
 * loopback port. `createTestWorld` registers its own beforeEach/afterEach, so a suite holds one stable handle whose
 * fields are refilled per test; the request helpers read them at call time.
 */
import { beforeEach, afterEach, expect } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "../src/store.js";
import { addApprover } from "../src/scope.js";
import { createDecisionServer } from "../src/serve.js";
import type { ServeOptions } from "../src/server/http.js";
import type { DecisionServer } from "../src/server/session.js";
import { T0 } from "./serve-kit.js";

const PHASE_AT = new Date("2026-08-11T00:00:00.000Z");
type Fields = ConstructorParameters<typeof URLSearchParams>[0];
const CSRF = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/;

export type WorldSetup = {
  /** Configure claude/sonnet for build, plan and review before anything else (default true), at `phasesAt`. */
  phases?: boolean;
  phasesAt?: Date;
  /** Add `alex` as the bootstrap approver (default true); `approverAt` is its instant (default serve-kit T0). */
  approver?: boolean;
  approverAt?: Date;
  /** The evidence folder through realpath (default false: the bare mkdtemp path). */
  realEvidence?: boolean;
  /** Close every open connection (streams included) before the console closes. */
  closeAll?: boolean;
  /** Seeding that runs after the store and approver exist, before the console boots. */
  seed?: (world: TestWorld) => void | Promise<void>;
  /** The console's options beyond store and evidenceRoot; `false` boots nothing (the suite calls `boot`). */
  serve?: false | ((world: TestWorld) => Partial<ServeOptions>);
};

export type TestWorld = {
  store: Store;
  server: DecisionServer;
  base: string;
  evidenceRoot: string;
  approverToken: string;
  url(path: string): string;
  /** A temp folder (through realpath when asked) removed after the test. */
  dir(prefix: string, real?: boolean): string;
  /** Close any running console and start one over `{ store, evidenceRoot, ...options }`. */
  boot(options?: Partial<ServeOptions>): Promise<void>;
  /** Sign in by token; the login answers 303 and the session cookie is returned. */
  login(name?: string, token?: string): Promise<string>;
  csrfOf(html: string): string;
  csrfFrom(cookie: string, path?: string): Promise<string>;
  page(path: string, cookie: string): Promise<string>;
  /** A form POST with exactly these headers, redirects not followed. */
  postTo(path: string, headers: Record<string, string>, fields: Fields): Promise<Response>;
  /** A form POST carrying the session and the console's own origin. */
  post(path: string, cookie: string, fields: Fields): Promise<Response>;
  /** A form POST carrying the session and an explicit urlencoded content type. */
  postForm(path: string, cookie: string, fields: Fields): Promise<Response>;
};

export function createTestWorld(setup: WorldSetup = {}): TestWorld {
  let dirs: string[] = [];
  let running: DecisionServer | null = null;
  const world = {
    url: (path: string) => `${world.base}${path}`,
    dir(prefix: string, real = false) {
      const made = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(made);
      return real ? realpathSync(made) : made;
    },
    async boot(options: Partial<ServeOptions> = {}) {
      if (running !== null) await closeServer(running);
      running = createDecisionServer({ store: world.store, evidenceRoot: world.evidenceRoot, ...options });
      world.server = running;
      world.base = await listenLocal(running);
    },
    async login(name = "alex", token = world.approverToken) {
      const response = await fetch(world.url("/login"), { method: "POST", body: new URLSearchParams({ name, token }), redirect: "manual" });
      expect(response.status).toBe(303);
      return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
    },
    csrfOf(html: string) {
      const match = CSRF.exec(html);
      if (match === null) throw new Error("no csrf on the page");
      return match[1] as string;
    },
    async csrfFrom(cookie: string, path = "/") {
      return world.csrfOf(await world.page(path, cookie));
    },
    async page(path: string, cookie: string) {
      return (await fetch(world.url(path), { headers: { cookie } })).text();
    },
    postTo: (path: string, headers: Record<string, string>, fields: Fields) =>
      fetch(world.url(path), { method: "POST", headers, body: new URLSearchParams(fields), redirect: "manual" }),
    post: (path: string, cookie: string, fields: Fields) => world.postTo(path, { cookie, origin: world.base }, fields),
    postForm: (path: string, cookie: string, fields: Fields) =>
      world.postTo(path, { cookie, "content-type": "application/x-www-form-urlencoded" }, fields),
  } as TestWorld;

  beforeEach(async () => {
    world.store = openStore(":memory:");
    if (setup.phases !== false) {
      for (const phase of ["build", "plan", "review"]) world.store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", setup.phasesAt ?? PHASE_AT);
    }
    world.evidenceRoot = world.dir("so-world-ev-", setup.realEvidence === true);
    if (setup.approver !== false) {
      const added = addApprover(world.store, "alex", setup.approverAt ?? T0);
      if (!added.ok) throw new Error("bootstrap failed");
      world.approverToken = added.token;
    }
    await setup.seed?.(world);
    if (setup.serve !== false) await world.boot(setup.serve?.(world) ?? {});
  });

  afterEach(async () => {
    if (setup.closeAll === true) running?.closeAllConnections();
    if (running !== null) await closeServer(running);
    running = null;
    world.store.close();
    for (const one of dirs) rmSync(one, { recursive: true, force: true });
    dirs = [];
  });

  return world;
}

/** Listen on a free loopback port and answer the base URL. */
export async function listenLocal(server: import("node:http").Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  return `http://127.0.0.1:${address.port}`;
}

export function closeServer(server: import("node:http").Server): Promise<void> {
  return new Promise<void>(resolve => server.close(() => resolve()));
}
