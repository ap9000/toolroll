import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import tsMod from "typescript-parser";
import { afterEach, describe, expect, test, vi } from "vitest";
import { startOpener } from "./browser-open.js";
import { CanvasCaptureManager } from "./canvas-capture.js";
import { superviseController } from "./controller-supervisor.js";
import { spawnOwnedUp } from "./easy-start.js";
import { spawnWithLink } from "./engine-handoff.js";
import { run, withSandboxEnv } from "./exec.js";
import { exec as githubExec } from "./github-read.js";
import { checkModels } from "./model-catalog.js";
import { isLeadTokenEnvName } from "./names.js";
import { spawnLook } from "./protected-storage.js";
import { forkSweep } from "./storage-sweep-process.js";
import { openStore } from "./store.js";
import { subscriptionSessionCapability } from "./subscription-chat.js";

const ts = (tsMod as unknown as { default?: typeof tsMod }).default ?? tsMod;
const ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));
const SRC_ROOT = join(ROOT, "src");
const NODE = process.execPath;

const POISON: Record<string, string> = {
  TOOLROLL_LEAD_TOKEN: "lt_secret_toolroll",
  STANDING_ORDERS_LEAD_TOKEN: "lt_secret_legacy",
  CUSTOM_LEAD_TOKEN: "lt_secret_custom",
  TOOLROLL_LEAD_TOKEN_FILE: "/tmp/lead.token",
  STANDING_ORDERS_LEAD_TOKEN_FILE: "/tmp/legacy-lead.token",
  LEAD_TOKEN_FILE: "/tmp/bare-lead.token",
};
const POISON_KEYS = Object.keys(POISON);

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      server.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

// ---------------------------------------------------------------- lint check

/**
 * Reviewed raw-env exceptions in src/. Every entry MUST name its file and the
 * concrete security reason why inheriting `process.env` is intentional.
 */
const REVIEWED_RAW_ENV_ALLOWLIST: Readonly<Record<string, { kind: string; reason: string }>> = {
  "src/release-cli.ts:continueWith": {
    kind: "spawn",
    reason: "Self-handoff to the newly deployed `toolroll release` CLI; preserving process.env keeps the child's person-only TOOLROLL_LEAD_TOKEN refusal guard active.",
  },
};

function walkSrc(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkSrc(full));
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(name) && !/\.test\.(ts|tsx|js|mjs)$/.test(name)) out.push(full);
  }
  return out;
}

function enclosingName(node: tsMod.Node): string {
  let cur: tsMod.Node | undefined = node.parent;
  while (cur) {
    if (ts.isFunctionDeclaration(cur) && cur.name) return cur.name.text;
    if (ts.isMethodDeclaration(cur) && ts.isIdentifier(cur.name)) return cur.name.text;
    if (
      ts.isVariableDeclaration(cur)
      && ts.isIdentifier(cur.name)
      && cur.initializer !== undefined
      && (ts.isArrowFunction(cur.initializer) || ts.isFunctionExpression(cur.initializer))
    ) {
      return cur.name.text;
    }
    cur = cur.parent;
  }
  return "<top>";
}

const CP_FUNCS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]);

describe("spawn / Worker environment hygiene lint", () => {
  test("every child_process and Worker launch in src/ passes an explicit sanitized env (except reviewed allowlist)", () => {
    const violations: string[] = [];
    const matchedAllowlist = new Set<string>();

    for (const full of walkSrc(SRC_ROOT)) {
      const rel = relative(ROOT, full).replace(/\\/g, "/");
      const text = readFileSync(full, "utf8");
      if (!/(child_process|worker_threads)/.test(text)) continue;

      const sf = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true);
      const cpBindings = new Map<string, string>();
      const promisifiedBindings = new Map<string, string>();
      const workerBindings = new Set<string>();

      const collect = (node: tsMod.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          const mod = node.moduleSpecifier.text;
          if (/^(node:)?child_process$/.test(mod)) {
            const nb = node.importClause?.namedBindings;
            if (nb && ts.isNamedImports(nb)) {
              for (const el of nb.elements) {
                const orig = (el.propertyName ?? el.name).text;
                if (CP_FUNCS.has(orig)) cpBindings.set(el.name.text, orig);
              }
            }
          }
          if (/^(node:)?worker_threads$/.test(mod)) {
            const nb = node.importClause?.namedBindings;
            if (nb && ts.isNamedImports(nb)) {
              for (const el of nb.elements) {
                const orig = (el.propertyName ?? el.name).text;
                if (orig === "Worker") workerBindings.add(el.name.text);
              }
            }
          }
        }
        if (
          ts.isVariableDeclaration(node)
          && node.initializer
          && ts.isAwaitExpression(node.initializer)
          && ts.isCallExpression(node.initializer.expression)
          && node.initializer.expression.expression.kind === ts.SyntaxKind.ImportKeyword
        ) {
          const arg = node.initializer.expression.arguments[0];
          if (arg && ts.isStringLiteral(arg) && /^(node:)?child_process$/.test(arg.text) && ts.isObjectBindingPattern(node.name)) {
            for (const el of node.name.elements) {
              const orig = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : ts.isIdentifier(el.name) ? el.name.text : "";
              if (CP_FUNCS.has(orig) && ts.isIdentifier(el.name)) cpBindings.set(el.name.text, orig);
            }
          }
        }
        if (
          ts.isVariableDeclaration(node)
          && ts.isIdentifier(node.name)
          && node.initializer
          && ts.isCallExpression(node.initializer)
          && ts.isIdentifier(node.initializer.expression)
          && node.initializer.expression.text === "promisify"
        ) {
          const arg = node.initializer.arguments[0];
          if (arg && ts.isIdentifier(arg) && cpBindings.has(arg.text)) {
            promisifiedBindings.set(node.name.text, cpBindings.get(arg.text)!);
          }
        }
        ts.forEachChild(node, collect);
      };
      collect(sf);

      const checkCall = (node: tsMod.Node, kind: string, optsArg: tsMod.Expression | undefined): void => {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const allowKey = `${rel}:${enclosingName(node)}`;
        const allow = REVIEWED_RAW_ENV_ALLOWLIST[allowKey];
        const flag = (problem: string): void => {
          if (allow && allow.kind === kind) {
            matchedAllowlist.add(allowKey);
            return;
          }
          violations.push(`${rel}:${line} [${kind} in ${enclosingName(node)}] ${problem}`);
        };

        if (!optsArg) {
          flag("omits options/env (inherits process.env implicitly)");
          return;
        }
        let expr = optsArg;
        while (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isParenthesizedExpression(expr)) {
          expr = expr.expression;
        }
        if (!ts.isObjectLiteralExpression(expr)) {
          // Options helper objects verified in checkout-proof.ts (`options`) and teardown-git.ts (`plainNow()`).
          const helperText = expr.getText(sf).trim();
          if (helperText === "options" && rel === "src/checkout-proof.ts") return;
          if (helperText === "plainNow()" && rel === "src/teardown-git.ts") return;
          flag(`non-literal options (${helperText}); pass an explicit env property`);
          return;
        }
        const envProp = expr.properties.find(
          p => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && ts.isIdentifier(p.name) && p.name.text === "env",
        );
        if (!envProp) {
          const hasFixedSpread = rel === "src/teardown-git.ts" && expr.properties.some(
            p => ts.isSpreadAssignment(p) && p.expression.getText(sf).trim() === "fixed",
          );
          if (!hasFixedSpread) {
            flag("options object has no explicit env property (inherits process.env implicitly)");
          }
          return;
        }
        const envText = ts.isShorthandPropertyAssignment(envProp)
          ? envProp.name.text
          : ts.isPropertyAssignment(envProp)
            ? envProp.initializer.getText(sf).replace(/\s+/g, " ")
            : envProp.getText(sf).replace(/\s+/g, " ");
        if (!/withoutLeadTokenEnv|withoutProtectedEnv/.test(envText) && /\bprocess\.env\b(?!\[|\.)/.test(envText)) {
          flag(`passes unsanitized process.env (${envText})`);
        }
      };

      const visit = (node: tsMod.Node): void => {
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          let kind: string | undefined;
          if (ts.isIdentifier(callee)) {
            kind = cpBindings.get(callee.text) ?? promisifiedBindings.get(callee.text);
          } else if (ts.isParenthesizedExpression(callee) && ts.isBinaryExpression(callee.expression) && callee.expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
            const rhs = callee.expression.right;
            if (ts.isIdentifier(rhs)) kind = cpBindings.get(rhs.text);
          }
          if (kind !== undefined) {
            const optsIdx = (kind === "exec" || kind === "execSync") ? 1 : 2;
            let optsArg = node.arguments[optsIdx];
            if (optsArg && (ts.isArrowFunction(optsArg) || ts.isFunctionExpression(optsArg))) optsArg = undefined;
            checkCall(node, kind, optsArg);
          }
        }
        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && workerBindings.has(node.expression.text)) {
          checkCall(node, "new Worker", node.arguments?.[1]);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    expect(violations).toEqual([]);
    for (const key of Object.keys(REVIEWED_RAW_ENV_ALLOWLIST)) {
      expect(matchedAllowlist.has(key), `stale allowlist entry: ${key}`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------- real spawns

describe("real child processes never receive lead-token env variables", () => {
  function stubPoison(): void {
    for (const [k, v] of Object.entries(POISON)) vi.stubEnv(k, v);
  }

  test("model-catalog runtime version check runner strips lead tokens from spawned CLI children", async () => {
    stubPoison();
    const root = tempDir("so-spawn-catalog-");
    const binDir = join(root, "bin");
    mkdirSync(binDir, { recursive: true });
    const dumpFile = join(root, "claude-env.json");
    const fakeClaude = join(binDir, "claude");
    writeFileSync(
      fakeClaude,
      `#!${NODE}\n` +
        `const fs = require("node:fs");\n` +
        `const seen = Object.keys(process.env).filter(k => /lead_token/i.test(k));\n` +
        `fs.writeFileSync(${JSON.stringify(dumpFile)}, JSON.stringify(seen));\n` +
        `console.log("2.1.0");\n`,
    );
    chmodSync(fakeClaude, 0o755);

    vi.stubEnv("PATH", `${binDir}:${process.env["PATH"] ?? "/usr/bin:/bin"}`);
    const store = openStore(":memory:");
    try {
      await checkModels(store, new Date("2026-12-04T12:00:00.000Z"), {
        path: binDir,
        fetcher: (async () => new Response(JSON.stringify({ data: [], version: "2.1.0" }), { status: 200 })) as typeof fetch,
      });
      expect(existsSync(dumpFile)).toBe(true);
      expect(JSON.parse(readFileSync(dumpFile, "utf8"))).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("canvas-capture dev-server and headless browser spawns strip lead tokens from repository code", async () => {
    stubPoison();
    const root = tempDir("so-spawn-canvas-");
    const repo = join(root, "project");
    const fakeHome = join(root, "home");
    const binDir = join(root, "bin");
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    const port = await freePort();
    const serverEnvFile = join(root, "dev-server-env.json");
    const browserEnvFile = join(root, "browser-env.json");

    // Fake `npm` on PATH so CanvasCaptureManager spawns it directly at line 477 without relying on external npm state.
    const fakeNpm = join(binDir, "npm");
    writeFileSync(
      fakeNpm,
      `#!${NODE}\n` +
        `const fs = require("node:fs");\n` +
        `const seen = Object.keys(process.env).filter(k => /lead_token/i.test(k));\n` +
        `fs.writeFileSync(${JSON.stringify(serverEnvFile)}, JSON.stringify({ seen, port: process.env.PORT ?? null }));\n` +
        `setInterval(() => {}, 1000);\n`,
    );
    chmodSync(fakeNpm, 0o755);
    vi.stubEnv("PATH", `${binDir}:${process.env["PATH"] ?? "/usr/bin:/bin"}`);

    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({ name: "fixture-web", scripts: { dev: `node server.mjs --port ${port}` } }),
    );

    // 1x1 valid PNG so imageMime() accepts the fake browser screenshot.
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const fakeBrowser = join(root, "fake-chrome");
    writeFileSync(
      fakeBrowser,
      `#!${NODE}\n` +
        `const fs = require("node:fs");\n` +
        `const seen = Object.keys(process.env).filter(k => /lead_token/i.test(k));\n` +
        `fs.writeFileSync(${JSON.stringify(browserEnvFile)}, JSON.stringify(seen));\n` +
        `const shot = process.argv.find(a => a.startsWith("--screenshot="));\n` +
        `if (shot) fs.writeFileSync(shot.slice("--screenshot=".length), Buffer.from(${JSON.stringify(pngBase64)}, "base64"));\n`,
    );
    chmodSync(fakeBrowser, 0o755);

    let settleDone!: () => void;
    let settleFail!: (err: Error) => void;
    const done = new Promise<void>((resolve, reject) => {
      settleDone = resolve;
      settleFail = reject;
    });
    const manager = new CanvasCaptureManager({
      home: () => fakeHome,
      browser: () => fakeBrowser,
      // Fact-based readiness: false before transientServer spawns, true once the spawned dev server writes its env file.
      probe: async () => existsSync(serverEnvFile),
      onUpdated: () => {
        const st = manager.status("proj-1", repo);
        if (st.state === "done") settleDone();
        else if (st.state === "failed") settleFail(new Error(st.error ?? "capture failed"));
      },
    });
    manager.start({ projectId: "proj-1", repo, target: "web" });
    await done;

    expect(JSON.parse(readFileSync(serverEnvFile, "utf8"))).toEqual({ seen: [], port: String(port) });
    expect(JSON.parse(readFileSync(browserEnvFile, "utf8"))).toEqual([]);
  });

  test("storage-sweep forkSweep strips lead tokens from forked child process", async () => {
    stubPoison();
    const root = tempDir("so-spawn-sweep-");
    const probe = join(root, "probe.mjs");
    writeFileSync(
      probe,
      `const seen = Object.keys(process.env).filter(k => /lead_token/i.test(k));\n` +
        `process.send?.({ seen });\n` +
        `process.disconnect?.();\n`,
    );
    const child = forkSweep(probe);
    const msg = await new Promise<{ seen: string[] }>((resolve, reject) => {
      child.once("message", raw => resolve(raw as { seen: string[] }));
      child.once("error", reject);
      child.once("exit", code => { if (code !== 0) reject(new Error(`fork exited ${code}`)); });
    });
    expect(msg.seen).toEqual([]);
  });

  test("exec.run (without env), withSandboxEnv(undefined), github-read.exec, protected-storage.spawnLook, engine-handoff, browser-open, controller-supervisor, and easy-start.spawnOwnedUp all strip lead tokens", async () => {
    stubPoison();
    const root = tempDir("so-spawn-others-");
    const dumpScript = "process.stdout.write(JSON.stringify(Object.keys(process.env).filter(k=>/lead_token/i.test(k))));";

    // withSandboxEnv(undefined, {}, false) must return sanitized env, never undefined
    const sbEnv = withSandboxEnv(undefined, {}, false);
    expect(sbEnv).toBeDefined();
    for (const k of POISON_KEYS) expect(sbEnv[k]).toBeUndefined();

    // exec.run without options.env (plain and processGroup)
    const plain = await run(NODE, ["-e", dumpScript], { timeoutMs: 10_000 });
    expect(plain.code).toBe(0);
    expect(JSON.parse(plain.stdout)).toEqual([]);

    const grouped = await run(NODE, ["-e", dumpScript], { processGroup: true, timeoutMs: 10_000 });
    expect(grouped.code).toBe(0);
    expect(JSON.parse(grouped.stdout)).toEqual([]);

    // github-read.exec without options.env
    const gh = await githubExec(NODE, ["-e", dumpScript], { timeoutMs: 10_000 });
    expect(gh.code).toBe(0);
    expect(JSON.parse(gh.stdout)).toEqual([]);

    // protected-storage.spawnLook
    const look = await spawnLook(NODE, ["-e", dumpScript], 10_000);
    expect(look.outcome).toBe("done");
    expect(JSON.parse(look.stdout)).toEqual([]);

    // engine-handoff.spawnWithLink without options.env
    const linkFile = join(root, "link-env.json");
    const link = `http://127.0.0.1:4180/login/once/${"A".repeat(43)}`;
    const linkChild = spawnWithLink(
      NODE,
      ["-e", `require("node:fs").writeFileSync(${JSON.stringify(linkFile)}, JSON.stringify(Object.keys(process.env).filter(k=>/lead_token/i.test(k))));`],
      link,
      { stdio: ["ignore", "ignore", "ignore"] },
    );
    await new Promise<void>(resolve => linkChild.once("close", () => resolve()));
    expect(JSON.parse(readFileSync(linkFile, "utf8"))).toEqual([]);

    // browser-open.startOpener without options.env
    const openFile = join(root, "open-env.json");
    const started = startOpener(
      NODE,
      ["-e", `require("node:fs").writeFileSync(${JSON.stringify(openFile)}, JSON.stringify(Object.keys(process.env).filter(k=>/lead_token/i.test(k))));`],
      { platform: "darwin" },
    );
    expect(started).toBe(true);
    await vi.waitFor(() => expect(existsSync(openFile)).toBe(true), { timeout: 10_000 });
    expect(JSON.parse(readFileSync(openFile, "utf8"))).toEqual([]);

    // controller-supervisor.superviseController without args.env
    const ctrlFile = join(root, "ctrl-env.json");
    const ac = new AbortController();
    await superviseController({
      file: NODE,
      argv: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(ctrlFile)}, JSON.stringify(Object.keys(process.env).filter(k=>/lead_token/i.test(k))));`],
      signal: ac.signal,
      onState: state => {
        if (state.phase === "backoff") ac.abort();
      },
    });
    expect(JSON.parse(readFileSync(ctrlFile, "utf8"))).toEqual([]);

    // easy-start.spawnOwnedUp
    const upEntry = join(root, "fake-up.mjs");
    writeFileSync(upEntry, `console.log(JSON.stringify(Object.keys(process.env).filter(k => /lead_token/i.test(k)))); process.exit(0);\n`);
    const up = spawnOwnedUp([], { cwd: root, databaseFile: join(root, "state.db"), entry: upEntry });
    expect(await up.exited).toBe(0);
    expect(JSON.parse(up.tail()[0]!)).toEqual([]);

    // subscription-chat.defaultProbeHelp via subscriptionSessionCapability("gemini-subscription")
    const agyDump = join(root, "agy-env.json");
    const fakeAgy = join(root, "fake-agy.sh");
    writeFileSync(
      fakeAgy,
      `#!/bin/sh\nexec ${JSON.stringify(NODE)} -e ${JSON.stringify(`require("node:fs").writeFileSync(${JSON.stringify(agyDump)}, JSON.stringify(Object.keys(process.env).filter(k => /lead_token/i.test(k)))); console.log("--conversation");`)}\n`,
    );
    chmodSync(fakeAgy, 0o755);
    expect(subscriptionSessionCapability("gemini-subscription", () => fakeAgy)).toEqual({ kind: "agy-conversation", binary: fakeAgy });
    expect(JSON.parse(readFileSync(agyDump, "utf8"))).toEqual([]);

    // Sanity check helper itself
    for (const k of POISON_KEYS) expect(isLeadTokenEnvName(k)).toBe(true);
  });
});
