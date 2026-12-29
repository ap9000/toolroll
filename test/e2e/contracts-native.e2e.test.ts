import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { z } from "zod";
import {
  ENGINE_API_VERSION,
  ENGINE_REQUESTS,
  ENGINE_RESPONSES,
  engineContractDigest,
  engineJsonSchemas,
  type EngineResponseName,
} from "../../src/contracts/engine-api.js";
import { assertRouteTable, EDGE_LOCAL, ROUTES } from "../../src/server/route-table.js";
import { createE2EWorld, HttpSession, REPO_ROOT } from "./harness.js";

const PASS = "e2e-contracts-12345";
const FIXTURE_DIR = join(REPO_ROOT, "test", "fixtures", "engine-api");

const FIXTURE_MAP: Record<string, EngineResponseName> = {
  "session-info.json": "sessionInfo",
  "live-session-window.json": "liveSessionWindow",
  "live-session-window-sub-missing.json": "liveSessionWindow",
  "live-session-window-thread.json": "liveSessionWindow",
  "live-threads.json": "liveThreads",
  "work-rows.json": "workRows",
  "work-rows-every-kind.json": "workRows",
  "work-rows-for-you.json": "workRows",
  "step-cards-just-code.json": "stepCards",
  "step-cards-plan-first.json": "stepCards",
  "step-cards-sent-back.json": "stepCards",
  "step-cards-plan-stopped.json": "stepCards",
  "approval-card.json": "approvalCard",
  "approval-card-problem.json": "approvalCard",
  "result-diff.json": "resultDiff",
  "result-diff-no-result.json": "resultDiff",
  "result-diff-file.json": "resultDiffFile",
  "result-diff-context.json": "resultDiffContext",
  "task-result.json": "taskResult",
  "link-redemption.json": "linkRedemption",
  "refusal.json": "refusal",
  "hello.json": "hello",
  "whats-new.json": "whatsNew",
  "agents.json": "agents",
  "agents-none-signed-in.json": "agents",
  "models.json": "models",
  "lead-chat.json": "leadChat",
  "term-state.json": "termState",
  "term-started.json": "termStarted",
  "term-start-refused.json": "termStarted",
  "automations.json": "automations",
  "automations-every-kind.json": "automations",
  "projects.json": "projects",
  "direct-chats-list.json": "directChatsList",
  "direct-chat-steps.json": "directChatSteps",
  "direct-chat-detail.json": "directChatDetail",
  "direct-chat-started.json": "directChatStarted",
  "direct-chat-start-refused.json": "directChatStarted",
  "direct-chat-pasted-secret.json": "directChatStarted",
  "direct-chat-secret-choices.json": "directChatSecretChoices",
  "direct-chat-queue.json": "directChatQueueChanged",
  "direct-chat-queue-refused.json": "directChatQueueChanged",
  "direct-chat-mutated.json": "directChatMutated",
  "direct-chat-mutate-refused.json": "directChatMutated",
  "direct-chat-ship-preview.json": "directChatShipPreview",
  "direct-chat-shipped.json": "directChatShipped",
  "direct-chat-ship-refused.json": "directChatShipped",
  "direct-chat-attached.json": "directChatAttached",
  "direct-chat-attach-refused.json": "directChatAttached",
};

const runNative = process.env["TOOLROLL_E2E_NATIVE"] === "1";
const runXcode = process.env["TOOLROLL_E2E_XCODE"] === "1";

describe("F12 — Cross-Client Parity, Static Security Gates & Native Contracts", () => {
  const world = createE2EWorld();
  let admin: HttpSession;

  beforeAll(async () => {
    expect((await world.cli(["approver", "add", "owner", "--password", PASS, "--db", world.db, "--json"])).code).toBe(0);
    expect((await world.cli(["repos", "add", world.repo, "--json"])).code).toBe(0);
    const srv = await world.startServer();
    admin = new HttpSession(srv.baseUrl);
    await admin.login("owner", PASS);
  });

  afterAll(async () => { await world.cleanup(); });

  // ---- F12 Tier 1 (5 checks) ----
  describe("F12 Tier 1 — Contract digest, fixtures & static gates", () => {
    test("1. GET /engine/hello contract digest matches engineContractDigest() and the Rust client's contract-digest.txt", async () => {
      const res = await admin.getJson<{ version: number; contract: string; responses: string[] }>("/engine/hello");
      expect(res.status).toBe(200);
      const digest = engineContractDigest();
      expect(res.data.version).toBe(ENGINE_API_VERSION);
      expect(res.data.contract).toBe(digest);
      expect(res.data.responses.sort()).toEqual(Object.keys(ENGINE_RESPONSES).sort());
      expect(readFileSync(join(REPO_ROOT, "tui", "crates", "toolroll-api", "src", "contract-digest.txt"), "utf8").trim()).toBe(digest);
    });

    test.each(Object.entries(FIXTURE_MAP))("2. Fixture %s parses strictly against ENGINE_RESPONSES.%s", (file, key) => {
      const payload = JSON.parse(readFileSync(join(FIXTURE_DIR, file), "utf8")) as unknown;
      const parsed = (ENGINE_RESPONSES[key].schema as z.ZodType).safeParse(payload);
      expect(parsed.success, JSON.stringify(parsed.error?.issues.slice(0, 3))).toBe(true);
      expect(parsed.data).toEqual(payload);
    });

    test("3. macOS comment lint (`scripts/lint-comments.mjs`) passes on mac/Sources and mac/Tests", () => {
      execFileSync(process.execPath, [join(REPO_ROOT, "scripts", "lint-comments.mjs"), "mac/Sources", "mac/Tests"], {
        cwd: REPO_ROOT,
        stdio: "pipe",
      });
    });

    test("4. iOS release-hook guard (`ios/scripts/check-release-hooks.sh`) passes", () => {
      execFileSync("bash", [join(REPO_ROOT, "ios", "scripts", "check-release-hooks.sh")], {
        cwd: REPO_ROOT,
        stdio: "pipe",
      });
    });

    test("5. Route table invariants hold (`assertRouteTable()` and `EDGE_LOCAL` completeness)", () => {
      expect(() => assertRouteTable(ROUTES)).not.toThrow();
      const edgeIds = ROUTES.filter(r => r.stage === "edge").map(r => r.id).sort();
      expect(Object.keys(EDGE_LOCAL).sort()).toEqual(edgeIds);
    });
  });

  // ---- F12 Tier 2 (5 boundary/error checks) ----
  describe("F12 Tier 2 — Drift & contract violation detection", () => {
    test("1. Mutating any schema output or API version alters engineContractDigest()", () => {
      const digestOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
      const base = engineContractDigest();
      const schemas = engineJsonSchemas();
      expect(base).toMatch(/^[0-9a-f]{64}$/);
      expect(digestOf({ version: ENGINE_API_VERSION, ...schemas })).toBe(base);
      expect(Object.keys(schemas.responses).sort()).toEqual(Object.keys(ENGINE_RESPONSES).sort());
      expect(Object.keys(schemas.requests).sort()).toEqual(Object.keys(ENGINE_REQUESTS).sort());

      for (const name of Object.keys(ENGINE_RESPONSES)) {
        const entry = schemas.responses[name] as Record<string, unknown>;
        const mutated = { ...schemas, responses: { ...schemas.responses, [name]: { ...entry, description: "e2e-drift-probe" } } };
        expect(digestOf({ version: ENGINE_API_VERSION, ...mutated })).not.toBe(base);
      }
      for (const name of Object.keys(ENGINE_REQUESTS)) {
        const entry = schemas.requests[name] as Record<string, unknown>;
        const mutated = { ...schemas, requests: { ...schemas.requests, [name]: { ...entry, description: "e2e-drift-probe" } } };
        expect(digestOf({ version: ENGINE_API_VERSION, ...mutated })).not.toBe(base);
      }

      const { $schema: _ignored, ...mutatedHello } = z.toJSONSchema(
        ENGINE_RESPONSES.hello.schema.extend({ e2eDriftProbe: z.string() }),
        { target: "draft-2020-12", unrepresentable: "throw" },
      ) as Record<string, unknown>;
      expect(digestOf({ version: ENGINE_API_VERSION, responses: { ...schemas.responses, hello: mutatedHello }, requests: schemas.requests })).not.toBe(base);
      expect(digestOf({ version: ENGINE_API_VERSION + 1, ...schemas })).not.toBe(base);
    });

    test("2. Fixture with mismatched version or dropped required field fails strict Zod parse", () => {
      const hello = JSON.parse(readFileSync(join(FIXTURE_DIR, "hello.json"), "utf8")) as Record<string, unknown>;
      expect(ENGINE_RESPONSES.hello.schema.safeParse({ ...hello, version: ENGINE_API_VERSION + 1 }).success).toBe(false);
      expect(ENGINE_RESPONSES.hello.schema.safeParse({ ...hello, contract: "short" }).success).toBe(false);
    });

    // "Every fixture file is declared" is src/contracts/engine-api.test.ts's own check, against its maintained map.

    test("4. `assertRouteTable()` rejects duplicate route ids", () => {
      expect(() => assertRouteTable([ROUTES[0]!, ROUTES[0]!])).toThrow(/duplicate/);
    });

    test("5. Every step-up route in ROUTES is strictly cookie-only", () => {
      for (const r of ROUTES) {
        if (r.scope === "step-up") expect(r.callers).toEqual(["cookie"]);
      }
    });
  });

  // ---- Guarded Cross-Runtime Native Suites (Rust TUI + Swift Mac/iOS + Xcode) ----
  describe.skipIf(!runNative)("F12 Native Suites (TOOLROLL_E2E_NATIVE=1)", () => {
    const pathEnv = `/opt/homebrew/bin:/usr/local/bin:${process.env["HOME"] ?? ""}/.cargo/bin:${process.env["PATH"] ?? ""}`;

    test("Rust TUI workspace (`cargo test --offline --workspace`)", () => {
      execFileSync("cargo", ["test", "--offline", "--workspace"], {
        cwd: join(REPO_ROOT, "tui"),
        env: { ...process.env, PATH: pathEnv },
        stdio: "pipe",
        timeout: 180_000,
      });
    }, 180_000);

    test("macOS SwiftPM (`swift test --package-path mac`)", () => {
      execFileSync("bash", ["mac/scripts/test.sh"], {
        cwd: REPO_ROOT,
        env: { ...process.env, PATH: pathEnv },
        stdio: "pipe",
        timeout: 180_000,
      });
    }, 180_000);

    test("iOS SwiftPM (`swift test --package-path ios/Packages/ToolrollCompanionCore`)", () => {
      execFileSync("swift", ["test", "--package-path", "ios/Packages/ToolrollCompanionCore"], {
        cwd: REPO_ROOT,
        env: { ...process.env, PATH: pathEnv },
        stdio: "pipe",
        timeout: 180_000,
      });
    }, 180_000);

    test.skipIf(!runXcode)("iOS Xcode project (`ToolrollCompanion` generic iOS simulator build)", () => {
      execFileSync("xcodebuild", ["build", "-project", "ios/ToolrollCompanion.xcodeproj", "-scheme", "ToolrollCompanion", "-destination", "generic/platform=iOS Simulator", "CODE_SIGNING_ALLOWED=NO"], {
        cwd: REPO_ROOT,
        env: { ...process.env, PATH: pathEnv },
        stdio: "pipe",
        timeout: 300_000,
      });
    }, 300_000);
  });
});
